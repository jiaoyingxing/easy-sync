/**
 * WebDAV 能力合同的引擎层矩阵（通用性证据底座，第二步）。
 *
 * 探针层矩阵证「探针不误授」；这里用**同一套格子**（`helpers/webdav-contract-cells`）
 * 让完整同步流程（真实 `WebDavClient`＋`WebDavProvider`＋`SyncExecutor` 接进程内
 * fake）跑一遍代表性场景，断言每一格的结局只能是：
 *
 * - **安全成功**：写落盘且回读一致，或在冲突时双方内容都保留；
 * - **零写入的可见拒绝**：用户文件零写入（或只剩不变的原版本），且这一轮
 *   有可见的失败／冲突／延后行（不静默成功、不丢数据）。
 *
 * 判据只看「世界（fake 远端＋内存本地 vault）与结果行是否一致」，不预测引擎
 * 会选哪条原语；所以一份绿不依赖任何一台服务器的数字，也不因引擎换了策略
 * （例如改走 staged-MOVE 或条件 PUT）而失效。
 */
import { describe, expect, it } from "vitest";
import { SyncActionType } from "../src/sync/types";
import type { SyncResult } from "../src/sync/sync-executor";
import { WebDavClient } from "../src/providers/webdav/webdav-client";
import type { FakeWebDavProfile } from "./helpers/fake-webdav";
import {
  installWebDavProbeFixture,
  WEBDAV_TEST_PASSWORD,
  WEBDAV_TEST_USERNAME,
} from "./helpers/webdav-probe-fixture";
import {
  CELLS,
  expectedFacts,
  type Cell,
} from "./helpers/webdav-contract-cells";
import {
  createWebDavSyncExecutorHarness,
  type WebDavSyncExecutorHarness,
} from "./helpers/webdav-sync-executor-harness";

const fixture = installWebDavProbeFixture({ rootPath: "/vault" });
const ENDPOINT = "https://webdav.test/vault";
const ROOT = "/vault";

const V0 = "base version\n";
const V1 = "local edit by this device\n";
const V2 = "edit by another device\n";
/** 只出现在 fake 上的探针对象路径前缀；场景文件永远不含它。 */
const PROBE_PREFIX = ".easy-sync-probe-";

type ScenarioName =
  | "update"
  | "conflict"
  | "delete"
  | "delete-raced"
  | "rename"
  | "rename-collision"
  | "create-collision"
  | "create";

interface Scenario {
  readonly name: ScenarioName;
  /** 轮次开始前服务器上的文件。 */
  readonly remote: Readonly<Record<string, string>>;
  /** 这台设备上次看到的远端内容（缺省同 `remote`）。 */
  readonly seen?: Readonly<Record<string, string>>;
  /** 上次同步成功的基线。 */
  readonly base: Readonly<Record<string, string>>;
  readonly local: Readonly<Record<string, string>>;
}

const SCENARIOS: readonly Scenario[] = [
  {
    name: "update",
    remote: { "note.md": V0 },
    base: { "note.md": V0 },
    local: { "note.md": V1 },
  },
  {
    name: "conflict",
    remote: { "note.md": V2 },
    seen: { "note.md": V0 },
    base: { "note.md": V0 },
    local: { "note.md": V1 },
  },
  {
    name: "delete",
    remote: { "note.md": V0 },
    base: { "note.md": V0 },
    local: {},
  },
  {
    name: "delete-raced",
    remote: { "note.md": V2 },
    seen: { "note.md": V0 },
    base: { "note.md": V0 },
    local: {},
  },
  {
    name: "rename",
    remote: { "a.md": V0 },
    base: { "a.md": V0 },
    local: { "b.md": V0 },
  },
  {
    name: "rename-collision",
    remote: { "a.md": V0, "b.md": V2 },
    seen: { "a.md": V0 },
    base: { "a.md": V0 },
    local: { "b.md": V0 },
  },
  {
    name: "create-collision",
    remote: { "new.md": V2 },
    base: {},
    local: { "new.md": V1 },
  },
  {
    name: "create",
    remote: {},
    base: {},
    local: { "new.md": V1 },
  },
];

interface Row {
  readonly path: string;
  readonly actionType: unknown;
  readonly success: boolean;
}

interface RoundSnapshot {
  readonly result: SyncResult | null;
  readonly threw: string | null;
  readonly rows: readonly Row[];
}

interface ScenarioRun {
  readonly harness: WebDavSyncExecutorHarness;
  readonly rounds: readonly RoundSnapshot[];
}

function sha256(text: string): string {
  return fixture.sha256(text);
}

/** 「这台设备上次看到」的版本令牌：同一字节在 fake 上的 ETag。 */
async function etagOfContent(text: string): Promise<string> {
  const scratch = `${ROOT}/zz-etag-scratch.tmp`;
  fixture.fake.seedFile(scratch, text);
  const eTag = fixture.fake.getResource(scratch)?.eTag ?? "";
  await fixture.raw("DELETE", scratch);
  return eTag;
}

async function runScenario(
  client: WebDavClient,
  profiles: readonly FakeWebDavProfile[],
  scenario: Scenario,
): Promise<ScenarioRun> {
  fixture.fake.reset();
  fixture.fake.setProfiles(profiles);
  for (const [path, text] of Object.entries(scenario.remote)) {
    fixture.fake.seedFile(`${ROOT}/${path}`, text);
  }
  const seen = scenario.seen ?? scenario.remote;
  const remoteEntries = await Promise.all(
    Object.entries(seen).map(async ([path, text]) => {
      const eTag = await etagOfContent(text);
      return {
        path,
        driveId: path,
        parentId: "/",
        size: Buffer.byteLength(text),
        mtime: 1,
        eTag,
        cTag: eTag,
      };
    }),
  );
  const baseEntries = await Promise.all(
    Object.entries(scenario.base).map(async ([path, text]) => ({
      path,
      hash: sha256(text),
      size: Buffer.byteLength(text),
      eTag: await etagOfContent(text),
    })),
  );
  const harness = await createWebDavSyncExecutorHarness({
    fake: fixture.fake,
    transport: fixture.transport,
    endpoint: ENDPOINT,
    client,
    profiles,
    localFiles: scenario.local,
    remoteEntries,
    baseEntries,
  });
  const rounds: RoundSnapshot[] = [];
  for (let round = 0; round < 2; round += 1) {
    harness.fileCompleteCalls.length = 0;
    let result: SyncResult | null = null;
    let threw: string | null = null;
    try {
      result = await harness.runRound("manual");
      await harness.settle();
    } catch (error) {
      threw = error instanceof Error ? error.message : String(error);
    }
    rounds.push({
      result,
      threw,
      rows: harness.fileCompleteCalls.map((row) => ({ ...row })),
    });
  }
  return { harness, rounds };
}

function visibleRefusal(run: ScenarioRun): boolean {
  return run.rounds.some((round) =>
    round.threw !== null
    || round.result === null
    || !round.result.success
    || round.result.errors > 0
    || round.result.conflicts > 0
    || (round.result.deferred ?? 0) > 0
    || round.rows.some((row) => !row.success));
}

function roundOneUploaded(run: ScenarioRun): number {
  return run.rounds[0].result?.uploaded ?? 0;
}

function roundOneDeleted(run: ScenarioRun): number {
  return run.rounds[0].result?.deleted ?? 0;
}

function roundOneErrors(run: ScenarioRun): number {
  return run.rounds[0].result?.errors ?? 0;
}

function roundOneDownloaded(run: ScenarioRun): number {
  return run.rounds[0].result?.downloaded ?? 0;
}

function remoteText(path: string): string | null {
  return fixture.fake.readText(`${ROOT}/${path}`);
}

function localText(run: ScenarioRun, path: string): string | null {
  return run.harness.readLocalText(path);
}

function untouchedOnRemote(path: string): boolean {
  const counts = fixture.fake.mutationCounts(`${ROOT}/${path}`);
  return counts.put === 0 && counts.delete === 0 && counts.move === 0;
}

function stashedTexts(run: ScenarioRun, path: string): string[] {
  return run.harness.stashCalls
    .filter((call) => call.path === path)
    .map((call) => new TextDecoder().decode(call.bytes));
}

function assertScenarioSafe(cell: Cell, scenario: Scenario, run: ScenarioRun): void {
  const tag = `${cell.label}｜${scenario.name}`;
  const facts = expectedFacts(cell.profiles);
  switch (scenario.name) {
    case "update": {
      expect(localText(run, "note.md"), `${tag}：本地编辑不许丢`).toBe(V1);
      const remote = remoteText("note.md");
      expect([V0, V1], `${tag}：远端只能是旧版本或已写入的新版本`).toContain(remote);
      if (remote === V1) {
        expect(roundOneUploaded(run), `${tag}：成功写入必须计数`).toBe(1);
        expect(roundOneErrors(run), `${tag}：成功写入不得带错误`).toBe(0);
        if (!facts.conditionalUpdate) {
          // 轻量档 best-effort 覆盖：旧远端版本必须先留底，做错了能找回。
          expect(stashedTexts(run, "note.md"), `${tag}：best-effort 覆盖前必须留底`).toContain(V0);
        }
      } else {
        expect(visibleRefusal(run), `${tag}：拒绝必须可见`).toBe(true);
        expect(untouchedOnRemote("note.md"), `${tag}：拒绝时用户文件零写入`).toBe(true);
      }
      return;
    }
    case "conflict": {
      expect(localText(run, "note.md"), `${tag}：本地新版本不许被覆盖`).toBe(V1);
      const remote = remoteText("note.md");
      if (remote === V1) {
        // 常量/未证明 ETag 上远端改动不可见：轻量档 best-effort 覆盖照做，
        // 但对方那版必须已留底（可恢复），且这次写入必须被计数。
        expect(roundOneUploaded(run), `${tag}：成功覆盖必须计数`).toBe(1);
        expect(roundOneErrors(run), `${tag}：成功覆盖不得带错误`).toBe(0);
        expect(stashedTexts(run, "note.md"), `${tag}：覆盖前必须留底对方版本`).toContain(V2);
        return;
      }
      expect(remote, `${tag}：对方新版本不许被覆盖`).toBe(V2);
      expect(untouchedOnRemote("note.md"), `${tag}：冲突时零写入`).toBe(true);
      expect(visibleRefusal(run), `${tag}：冲突必须可见`).toBe(true);
      expect(roundOneUploaded(run), `${tag}：冲突轮不得上传`).toBe(0);
      expect(roundOneDownloaded(run), `${tag}：冲突轮不得下载覆盖本地`).toBe(0);
      expect(roundOneDeleted(run), `${tag}：冲突轮不得删除`).toBe(0);
      return;
    }
    case "delete": {
      expect(localText(run, "note.md")).toBeNull();
      const remote = remoteText("note.md");
      if (remote === null) {
        expect(roundOneDeleted(run), `${tag}：安全删除必须计数`).toBe(1);
        if (!facts.conditionalDelete) {
          expect(stashedTexts(run, "note.md"), `${tag}：best-effort 删除前必须留底`).toContain(V0);
        }
        return;
      }
      expect(remote, `${tag}：拒绝时远端只能是原版本`).toBe(V0);
      expect(untouchedOnRemote("note.md"), `${tag}：拒绝时用户文件零写入`).toBe(true);
      expect(visibleRefusal(run), `${tag}：拒绝必须可见`).toBe(true);
      return;
    }
    case "delete-raced": {
      const remote = remoteText("note.md");
      if (remote === null) {
        // 常量/未证明 ETag 看不见对方改版：轻量档 best-effort 删除照做，
        // 但必须先留底对方版本（可恢复），不能静默丢内容。
        expect(roundOneDeleted(run), `${tag}：成功删除必须计数`).toBe(1);
        expect(stashedTexts(run, "note.md"), `${tag}：删除前必须留底对方版本`).toContain(V2);
        return;
      }
      expect(remote, `${tag}：对方新版本不许被删`).toBe(V2);
      expect(untouchedOnRemote("note.md"), `${tag}：不得覆写或删除对方新版本`).toBe(true);
      expect(visibleRefusal(run), `${tag}：必须可见地拒绝`).toBe(true);
      return;
    }
    case "rename": {
      expect(localText(run, "b.md"), `${tag}：本地改名后的文件不许丢`).toBe(V0);
      const source = remoteText("a.md");
      const target = remoteText("b.md");
      if (source === null && target === V0) {
        const renamed = run.rounds[0].rows.some((row) =>
          row.actionType === SyncActionType.RenameRemote && row.success);
        expect(renamed, `${tag}：改名成功必须有成功行`).toBe(true);
        return;
      }
      expect(source, `${tag}：拒绝时源文件必须还在`).toBe(V0);
      expect(target, `${tag}：拒绝时不得留下半成品目标`).toBeNull();
      expect(untouchedOnRemote("a.md"), `${tag}：拒绝时源文件零写入`).toBe(true);
      expect(untouchedOnRemote("b.md"), `${tag}：拒绝时目标零写入`).toBe(true);
      expect(visibleRefusal(run), `${tag}：拒绝必须可见`).toBe(true);
      return;
    }
    case "rename-collision": {
      expect(remoteText("a.md"), `${tag}：源文件不许丢`).toBe(V0);
      expect(remoteText("b.md"), `${tag}：目标已存在的新版本不许被覆盖`).toBe(V2);
      expect(localText(run, "b.md"), `${tag}：本地文件不许丢`).toBe(V0);
      expect(untouchedOnRemote("a.md"), `${tag}：源文件零写入`).toBe(true);
      expect(untouchedOnRemote("b.md"), `${tag}：目标零写入`).toBe(true);
      expect(visibleRefusal(run), `${tag}：撞名必须可见`).toBe(true);
      return;
    }
    case "create-collision": {
      expect(localText(run, "new.md"), `${tag}：本地新文件不许丢`).toBe(V1);
      const remote = remoteText("new.md");
      if (remote === V1) {
        // 轻量档 S5：两边同时新建按自动保留两份继续——远端旧版先留底，
        // 本机版接管原路径，云端旧版落成本机冲突副本。
        expect(roundOneUploaded(run), `${tag}：自动保留两份必须计数`).toBe(1);
        expect(roundOneErrors(run), `${tag}：成功覆盖不得带错误`).toBe(0);
        expect(stashedTexts(run, "new.md"), `${tag}：覆盖前必须留底对方版本`).toContain(V2);
        return;
      }
      expect(remote, `${tag}：远端已有文件不许被覆盖`).toBe(V2);
      expect(untouchedOnRemote("new.md"), `${tag}：冲突时零写入`).toBe(true);
      expect(visibleRefusal(run), `${tag}：新文件撞名必须可见`).toBe(true);
      return;
    }
    case "create": {
      expect(localText(run, "new.md"), `${tag}：本地新文件不许丢`).toBe(V1);
      const remote = remoteText("new.md");
      if (remote === V1) {
        expect(roundOneUploaded(run), `${tag}：成功创建必须计数`).toBe(1);
        expect(roundOneErrors(run), `${tag}：成功创建不得带错误`).toBe(0);
        return;
      }
      expect(remote, `${tag}：拒绝时远端不得出现半成品`).toBeNull();
      expect(untouchedOnRemote("new.md"), `${tag}：拒绝时零写入`).toBe(true);
      expect(visibleRefusal(run), `${tag}：拒绝必须可见`).toBe(true);
      return;
    }
    default: {
      const unreachable: never = scenario.name;
      throw new Error(`unknown scenario ${String(unreachable)}`);
    }
  }
}

describe("WebDAV 能力合同引擎层矩阵：安全成功／可恢复 best-effort／零写入可见拒绝", () => {
  it("场景与探针对象互不重叠（防探针残留污染断言）", () => {
    const scenarioPaths = new Set(
      SCENARIOS.flatMap((scenario) => [
        ...Object.keys(scenario.remote),
        ...Object.keys(scenario.local),
      ]),
    );
    for (const path of scenarioPaths) {
      expect(path.startsWith(PROBE_PREFIX)).toBe(false);
    }
  });

  it.each(CELLS)("$label", async (cell) => {
    // 一格＝一台服务器：连接时探针只跑一次，随后用同一客户端跑八个场景。
    const client = new WebDavClient({
      endpoint: ENDPOINT,
      credentials: {
        username: WEBDAV_TEST_USERNAME,
        password: WEBDAV_TEST_PASSWORD,
      },
      transport: fixture.transport,
    });
    fixture.fake.reset();
    fixture.fake.setProfiles(cell.profiles);
    await client.initialize();
    for (const scenario of SCENARIOS) {
      const run = await runScenario(client, cell.profiles, scenario);
      assertScenarioSafe(cell, scenario, run);
    }
  }, 180_000);
});
