/**
 * WebDAV 能力合同矩阵的格子与标准答案（探针层、引擎层两个矩阵共用）。
 *
 * 标准答案不从被测代码里取，而是按 fake 每个画像旋钮的真实行为独立推导
 * （`contractOf`），所以矩阵的绿不依赖任何一台服务器的数字。
 */
import type {
  WebDavCapabilityProfile,
  WebDavProtocolFacts,
  WebDavProbeResult,
} from "../../src/providers/webdav/webdav-probe";
import type { FakeWebDavProfile } from "./fake-webdav";

export type UpdateStrategy = WebDavProtocolFacts["updateStrategy"];
export type DeleteStrategy = WebDavProtocolFacts["deleteStrategy"];

/** 决定「文件怎么建、怎么改、怎么移、怎么删」的七项安全事实。 */
export interface SafetyFacts {
  readonly conditionalCreate: boolean;
  readonly conditionalUpdate: boolean;
  readonly conditionalDelete: boolean;
  readonly serverSideMove: boolean;
  readonly updateStrategy: UpdateStrategy;
  readonly deleteStrategy: DeleteStrategy;
  readonly lockMove: boolean;
  readonly writesLand: boolean;
  readonly moveWorks: boolean;
}

export function safetyFacts(result: WebDavProbeResult): SafetyFacts {
  const { capabilities, protocolFacts } = result;
  return {
    conditionalCreate: capabilities.conditionalCreate,
    conditionalUpdate: capabilities.conditionalUpdate,
    conditionalDelete: capabilities.conditionalDelete,
    serverSideMove: capabilities.serverSideMove,
    updateStrategy: protocolFacts.updateStrategy,
    deleteStrategy: protocolFacts.deleteStrategy,
    lockMove: protocolFacts.lockMove,
    writesLand: protocolFacts.writesLand,
    moveWorks: protocolFacts.moveWorks,
  };
}

/**
 * 服务器对每个写原语的真实执行情况。逐行对照 `tests/helpers/fake-webdav.ts`
 * 的条件判定（`preconditionFailure`、`handleMove`、`handleLock`）；改 fake 的
 * 旋钮语义时这里必须同步，否则矩阵会把偏差暴露出来。
 */
export interface ServerContract {
  /** PUT 的 `If-Match`：陈旧值必 412，当前值才写入。 */
  readonly putIfMatch: boolean;
  /** PUT 的 RFC 4918 `If`。 */
  readonly putIf: boolean;
  /** `If-Unmodified-Since` 按秒比较；只按日比较的服务器不算。 */
  readonly putIfUnmodifiedSince: boolean;
  /**
   * 独占写锁真实约束 PUT，且 ETag 能当版本号（锁内复核靠它发现新版本）、
   * 带令牌的写入真的落盘。
   */
  readonly lockUpdate: boolean;
  /** 独占写锁真实约束 DELETE，且 ETag 能当版本号。 */
  readonly lockDelete: boolean;
  readonly deleteIfMatch: boolean;
  readonly deleteIf: boolean;
  /** `If-None-Match: *` 新建撞已有必 412。 */
  readonly createIfNoneMatch: boolean;
  /** MOVE＋`Overwrite: F` 拒绝覆盖，且目标字节未被改。 */
  readonly moveRefusesOverwrite: boolean;
  /** 锁同样约束 MOVE，且 MOVE 本身可用。 */
  readonly lockOnMove: boolean;
  /** ETag 能当版本号：强、且随内容变化。 */
  readonly etagIsVersionToken: boolean;
  /** 对已有对象的 PUT 真的落盘。 */
  readonly writesLand: boolean;
  /** MOVE 本身可用（回 201/204 且给 Destination）。 */
  readonly moveWorks: boolean;
}

export function contractOf(profiles: readonly FakeWebDavProfile[]): ServerContract {
  const has = (profile: FakeWebDavProfile): boolean => profiles.includes(profile);
  // 弱 ETag 与常量 ETag 都不能当版本号：前者强比较恒失败，后者陈旧值恒匹配。
  const etagIsVersionToken = !has("weak-etag") && !has("constant-etag");
  // 这两个旋钮让服务器忽略 `If-Match` 与 `If` 两个 ETag 条件（陈旧条件照样写）。
  const ignoresEtagConditions = has("no-if-match") || has("if-unmodified-since-only");
  const writesLand = !has("put-2xx-without-write");
  const moveWorks = !has("no-move") && !has("move-201-without-destination");
  const realLock = has("lock-enforced") && etagIsVersionToken;
  // 条件删除（含锁内删除）的前提「ETag 随内容变」要么由已证明的更新观察到，
  // 要么靠无条件改写直接观测；两条路都要求改写真的落盘，否则是未证明。
  const etagTrackingProven = writesLand;
  return {
    putIfMatch: etagIsVersionToken && writesLand && !ignoresEtagConditions
      && !has("if-header-only"),
    putIf: etagIsVersionToken && writesLand && !ignoresEtagConditions,
    putIfUnmodifiedSince: etagIsVersionToken && writesLand && !has("no-if-match")
      && !has("if-unmodified-since-day-granularity"),
    lockUpdate: realLock && writesLand,
    lockDelete: realLock && etagTrackingProven,
    // 「删除忽略 If-Match」在 fake 里连同 `If` 头一起忽略。
    deleteIfMatch: etagIsVersionToken && etagTrackingProven && !ignoresEtagConditions
      && !has("ignore-delete-if-match") && !has("if-header-only"),
    deleteIf: etagIsVersionToken && etagTrackingProven && !ignoresEtagConditions
      && !has("ignore-delete-if-match"),
    createIfNoneMatch: !has("ignore-if-none-match"),
    moveRefusesOverwrite: moveWorks && !has("ignore-overwrite-f") && !has("412-overwrites-target"),
    lockOnMove: has("lock-enforced") && !has("ignore-lock-on-move") && moveWorks,
    etagIsVersionToken,
    writesLand,
    moveWorks,
  };
}

/** 被服务器真正执行、因此允许出现在探针结论里的策略集合。 */
export function enforcedStrategies(contract: ServerContract): {
  readonly update: readonly UpdateStrategy[];
  readonly delete: readonly DeleteStrategy[];
} {
  return {
    update: [
      ...(contract.putIfMatch ? ["if-match" as const] : []),
      ...(contract.putIf ? ["webdav-if" as const] : []),
      ...(contract.lockUpdate ? ["lock" as const] : []),
      ...(contract.putIfUnmodifiedSince ? ["if-unmodified-since" as const] : []),
    ],
    delete: [
      ...(contract.deleteIfMatch ? ["if-match" as const] : []),
      ...(contract.deleteIf ? ["webdav-if" as const] : []),
      ...(contract.lockDelete ? ["lock" as const] : []),
    ],
  };
}

export function expectedFacts(profiles: readonly FakeWebDavProfile[]): SafetyFacts {
  const contract = contractOf(profiles);
  // 探针按「If-Match → If → LOCK → IUS」证明更新、按「If-Match → If → LOCK」
  // 证明删除，取第一个真正执行的；一个都没有就必须是 none（fail-closed）。
  const updateStrategy: UpdateStrategy = contract.putIfMatch ? "if-match"
    : contract.putIf ? "webdav-if"
      : contract.lockUpdate ? "lock"
        : contract.putIfUnmodifiedSince ? "if-unmodified-since"
          : "none";
  const deleteStrategy: DeleteStrategy = contract.deleteIfMatch ? "if-match"
    : contract.deleteIf ? "webdav-if"
      : contract.lockDelete ? "lock"
        : "none";
  return {
    conditionalCreate: contract.createIfNoneMatch,
    conditionalUpdate: updateStrategy !== "none",
    conditionalDelete: deleteStrategy !== "none",
    serverSideMove: contract.moveRefusesOverwrite,
    updateStrategy,
    deleteStrategy,
    lockMove: updateStrategy === "lock" && contract.lockOnMove,
    writesLand: contract.writesLand,
    moveWorks: contract.moveWorks,
  };
}

export type AxisValue = readonly [label: string, profiles: readonly FakeWebDavProfile[]];

export interface Axis {
  readonly name: string;
  /** 第一项是严格服务器的默认形态。 */
  readonly values: readonly AxisValue[];
}

export const AXES: readonly Axis[] = [
  {
    name: "etag",
    values: [["strong", []], ["weak", ["weak-etag"]], ["constant", ["constant-etag"]]],
  },
  {
    name: "etagConditions",
    values: [
      ["both", []],
      ["if-header-only", ["if-header-only"]],
      ["ignored", ["no-if-match"]],
      ["ius-only", ["if-unmodified-since-only"]],
      ["ius-by-day", ["if-unmodified-since-only", "if-unmodified-since-day-granularity"]],
    ],
  },
  {
    name: "lock",
    values: [
      ["none", []],
      ["real", ["lock-enforced"]],
      ["fake", ["fake-lock"]],
      ["real-not-on-move", ["lock-enforced", "ignore-lock-on-move"]],
    ],
  },
  {
    name: "deleteIfMatch",
    values: [["honored", []], ["ignored", ["ignore-delete-if-match"]]],
  },
  {
    name: "createIfNoneMatch",
    values: [["honored", []], ["ignored", ["ignore-if-none-match"]]],
  },
  {
    name: "moveOverwrite",
    values: [
      ["412", []],
      ["409", ["move-conflict-on-overwrite"]],
      ["ignored", ["ignore-overwrite-f"]],
      ["overwrites-then-412", ["412-overwrites-target"]],
    ],
  },
  {
    name: "putWrite",
    values: [["honest", []], ["2xx-without-write", ["put-2xx-without-write"]]],
  },
  {
    name: "move",
    values: [
      ["ok", []],
      ["405", ["no-move"]],
      ["false-201", ["move-201-without-destination"]],
    ],
  },
];

/** 一格＝一组画像；`pairs` 是它覆盖到的「维度值对」，钉住的叠加格不参与覆盖统计。 */
export interface Cell {
  readonly label: string;
  readonly profiles: readonly FakeWebDavProfile[];
  readonly pairs: readonly string[];
}

export const DEFAULT_COMBO: readonly AxisValue[] = AXES.map((axis) => axis.values[0]);

export function pairKeys(combo: readonly AxisValue[]): string[] {
  const keys: string[] = [];
  for (let i = 0; i < combo.length; i += 1) {
    for (let j = i + 1; j < combo.length; j += 1) {
      keys.push(`${AXES[i].name}=${combo[i][0]}|${AXES[j].name}=${combo[j][0]}`);
    }
  }
  return keys;
}

export function toCell(combo: readonly AxisValue[]): Cell {
  return {
    label: combo.map(([label], index) => `${AXES[index].name}=${label}`).join(" "),
    profiles: combo.flatMap(([, profiles]) => [...profiles]),
    pairs: pairKeys(combo),
  };
}

/** 每个旋钮单独一格（其余维度保持严格服务器）。 */
export function singleKnobCells(): Cell[] {
  return AXES.flatMap((axis, axisIndex) => axis.values.slice(1).map((value) => toCell(
    DEFAULT_COMBO.map((baseline, index) => (index === axisIndex ? value : baseline)),
  )));
}

export function cartesianProduct(): readonly (readonly AxisValue[])[] {
  return AXES.reduce<readonly (readonly AxisValue[])[]>(
    (cells, axis) => cells.flatMap((cell) => axis.values.map((value) => [...cell, value])),
    [[]],
  );
}

/**
 * 两两组合覆盖：每轮贪心选能新覆盖最多「维度值对」的一格，直到所有值对都被
 * 覆盖。全枚举只有 1,920 格，确定性且与运行顺序无关。
 */
export function pairwiseCells(): Cell[] {
  const combos = cartesianProduct();
  const uncovered = new Set(combos.flatMap(pairKeys));
  const cells: Cell[] = [];
  while (uncovered.size > 0) {
    let best: readonly AxisValue[] = combos[0];
    let bestGain = -1;
    for (const combo of combos) {
      let gain = 0;
      for (const key of pairKeys(combo)) if (uncovered.has(key)) gain += 1;
      if (gain > bestGain) {
        bestGain = gain;
        best = combo;
      }
    }
    const cell = toCell(best);
    cells.push(cell);
    for (const key of cell.pairs) uncovered.delete(key);
  }
  return cells;
}

/** 无论覆盖算法怎么选都必须在场的叠加形态：常量 ETag 遇上「更新证明不成」。 */
export const PINNED_CELLS: readonly Cell[] = [
  {
    label: "pinned: constant-etag + putWrite=2xx-without-write",
    profiles: ["constant-etag", "put-2xx-without-write"],
    pairs: [],
  },
  {
    label: "pinned: constant-etag + etagConditions=ignored + lock=real",
    profiles: ["constant-etag", "no-if-match", "lock-enforced"],
    pairs: [],
  },
  {
    label: "pinned: constant-etag + etagConditions=if-header-only",
    profiles: ["constant-etag", "if-header-only"],
    pairs: [],
  },
];

export const CELLS: readonly Cell[] = [
  toCell(DEFAULT_COMBO),
  ...PINNED_CELLS,
  ...singleKnobCells(),
  ...pairwiseCells(),
];
