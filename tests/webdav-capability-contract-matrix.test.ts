/**
 * WebDAV 能力合同的参数化矩阵（通用性证据底座）。
 *
 * 要证的只有一句话：**探针不误授**——探针判为可用的每一位条件能力，服务器都
 * 必须真正执行。标准答案不从被测代码里取，而是按 fake 每个画像旋钮的真实行为
 * 独立推导（`contractOf`），所以这里的绿不依赖任何一台服务器的数字。
 *
 * 覆盖面：8 个写原语维度做两两组合覆盖，另加每个旋钮单独一格与几个必须钉住
 * 的叠加形态。每格跑三条路径并要求安全事实完全一致：
 * - 完整探针；
 * - 缓存自己的画像＋安全子集复核（省请求的复用路径，允许回落完整探针）；
 * - 缓存「全授予」画像（相当于带着别的服务器的结论）＋复核：现测结果不得
 *   继承画像里的任何授予。
 *
 * 格子与标准答案在 `./helpers/webdav-contract-cells`，与引擎层矩阵共用。
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  probeWebDavCapabilities,
  type WebDavCapabilityProfile,
  type WebDavProbeResult,
} from "../src/providers/webdav/webdav-probe";
import {
  installWebDavProbeFixture,
  WEBDAV_TEST_PASSWORD,
  WEBDAV_TEST_USERNAME,
} from "./helpers/webdav-probe-fixture";
import {
  CELLS,
  cartesianProduct,
  contractOf,
  enforcedStrategies,
  expectedFacts,
  pairKeys,
  safetyFacts,
  singleKnobCells,
  type Cell,
  type SafetyFacts,
} from "./helpers/webdav-contract-cells";

const fixture = installWebDavProbeFixture();

function probe(
  profiles: Cell["profiles"],
  cachedProfile: WebDavCapabilityProfile | null = null,
): Promise<WebDavProbeResult> {
  fixture.fake.reset();
  fixture.fake.setProfiles(profiles);
  return probeWebDavCapabilities({
    endpoint: fixture.endpoint,
    rootPath: fixture.rootPath === "/" ? undefined : fixture.rootPath,
    credentials: { username: WEBDAV_TEST_USERNAME, password: WEBDAV_TEST_PASSWORD },
    transport: fixture.transport,
    randomSuffix: () => "fixed",
    cachedProfile,
  });
}

function assertFacts(cell: Cell, path: string, actual: SafetyFacts): void {
  const expected = expectedFacts(cell.profiles);
  const enforced = enforcedStrategies(contractOf(cell.profiles));
  const unsafe = (actual.updateStrategy !== "none"
      && !enforced.update.includes(actual.updateStrategy))
    || (actual.deleteStrategy !== "none" && !enforced.delete.includes(actual.deleteStrategy))
    || (actual.conditionalDelete && actual.deleteStrategy === "none")
    || (actual.conditionalUpdate && actual.updateStrategy === "none");
  const granted = (facts: SafetyFacts): number => Number(facts.conditionalCreate)
    + Number(facts.conditionalUpdate)
    + Number(facts.conditionalDelete)
    + Number(facts.serverSideMove)
    + Number(facts.lockMove);
  const verdict = unsafe
    ? "误授"
    : granted(actual) < granted(expected)
      ? "过度拒绝"
      : "策略不同";
  expect(actual, `${cell.label}｜${path}｜${verdict}`).toEqual(expected);
}

/** 严格服务器的画像：四位全授予，当作「别的服务器的结论」用。 */
let allGrantedProfile: WebDavCapabilityProfile | null = null;

beforeAll(async () => {
  allGrantedProfile = (await probe([])).profile;
});

describe("WebDAV 能力合同矩阵：探针不误授", () => {
  it("矩阵自身成立：两两覆盖盖住全部维度值对，且格数有界", () => {
    const everyPair = new Set(cartesianProduct().flatMap(pairKeys));
    const covered = new Set(CELLS.flatMap((cell) => cell.pairs));
    expect([...covered].sort()).toEqual([...everyPair].sort());
    expect(CELLS.length).toBeGreaterThan(singleKnobCells().length);
    expect(CELLS.length).toBeLessThan(70);
  });

  it.each(CELLS)("$label", async (cell) => {
    const full = await probe(cell.profiles);
    expect(full.profileMode).toBe("full");
    assertFacts(cell, "完整探针", safetyFacts(full));

    // 复用自己的画像：允许回落完整探针，但结论不能变。
    const reused = await probe(cell.profiles, full.profile);
    assertFacts(cell, "复用自己的画像", safetyFacts(reused));

    // 带着全授予画像：现测结果不得继承画像里的任何授予。
    if (allGrantedProfile === null) throw new Error("all-granted profile was not probed");
    const foreign = await probe(cell.profiles, allGrantedProfile);
    assertFacts(cell, "带着全授予画像", safetyFacts(foreign));
  }, 60_000);
});
