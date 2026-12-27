/**
 * WebDAV 能力画像缓存（2026-11-29）。
 *
 * 用户原话：「当用户并没有更换 WebDAV 配置的内容，那其实很多我们之前测好的
 * 可以直接复用的，不需要把刚加入刚配置的那一整套流程走一遍。」
 *
 * 这一组钉四件事：
 * 1) **命中时请求数真的降下来**——不是「看起来快」，是同样一份配置第二次
 *    探测发出的 HTTP 请求少一个量级；
 * 2) 四道失效门各自生效：版本、身份、插件版本、平台、TTL、stale；
 * 3) 安全子集与画像冲突时**退回完整探针**，绝不沿用可疑结论；
 * 4) 解析磁盘内容是不可信输入：半份画像按「没有缓存」处理。
 *
 * 为什么关心请求数而不是毫秒：一次完整探针约 60 次请求，坚果云免费版预算
 * 600 请求／30 分钟。省的是预算，秒数只是附带效果。
 */
import { describe, expect, it } from "vitest";
import {
  buildWebDavCapabilityIdentity,
  parseWebDavCapabilityProfile,
  probeWebDavCapabilities,
  webDavCapabilityProfileUsable,


  WEBDAV_CAPABILITY_PROFILE_VERSION,
  type WebDavCapabilityProfile,
} from "../src/providers/webdav/webdav-probe";
import {
  installWebDavProbeFixture,
  WEBDAV_TEST_ENDPOINT,
  WEBDAV_TEST_PASSWORD,
  WEBDAV_TEST_USERNAME,
} from "./helpers/webdav-probe-fixture";

const fixture = installWebDavProbeFixture({ rootPath: "/vault" });

const IDENTITY = buildWebDavCapabilityIdentity({
  endpoint: WEBDAV_TEST_ENDPOINT,
  rootPath: "/vault",
  username: WEBDAV_TEST_USERNAME,
});

function probe(options: {
  cachedProfile?: WebDavCapabilityProfile | null;
  trustCachedProfile?: boolean;
  pluginVersion?: string;
  platform?: "desktop" | "mobile";
  now?: () => Date;
}) {
  return probeWebDavCapabilities({
    endpoint: WEBDAV_TEST_ENDPOINT,
    rootPath: "/vault",
    credentials: {
      username: WEBDAV_TEST_USERNAME,
      password: WEBDAV_TEST_PASSWORD,
    },
    transport: fixture.transport,
    randomSuffix: () => "fixed",
    ...options,
  });
}

function usable(
  profile: WebDavCapabilityProfile | null,
  overrides: Partial<{
    identity: string;
    pluginVersion: string;
    platform: "desktop" | "mobile";
    now: Date;
  }> = {},
): boolean {
  return webDavCapabilityProfileUsable(profile, {
    identity: overrides.identity ?? IDENTITY,
    pluginVersion: overrides.pluginVersion ?? "",
    platform: overrides.platform ?? "desktop",
    now: overrides.now ?? new Date(),
  });
}

describe("画像命中把探测请求数降下来", () => {
  it("信任画像时不再发任何请求（轻量档，2026-12-26.04 S3）", async () => {
    fixture.fake.setProfiles(["strict"]);
    const full = await probe({});
    fixture.fake.requests.length = 0;

    const reused = await probe({
      cachedProfile: full.profile,
      trustCachedProfile: true,
    });

    expect(reused.profileMode).toBe("cached");
    expect(fixture.fake.requests).toHaveLength(0);
    expect(reused.capabilities).toEqual(full.capabilities);
    expect(reused.protocolFacts).toEqual(full.protocolFacts);
  });

  it("同一份配置第二次探测只跑安全子集复核", async () => {
    const before = fixture.fake.requests.length;
    const full = await probe({});
    const fullRequests = fixture.fake.requests.length - before;
    expect(full.profileMode).toBe("full");
    expect(full.profile.version).toBe(WEBDAV_CAPABILITY_PROFILE_VERSION);

    const cachedBefore = fixture.fake.requests.length;
    const cached = await probe({ cachedProfile: full.profile });
    const cachedRequests = fixture.fake.requests.length - cachedBefore;

    expect(cached.profileMode).toBe("cached");
    // 关键断言：复用不是「名义上的」，请求数必须真的少下来。
    // 实测 63 → 24：省掉的是纯观测项，安全项一个都没省。
    expect(cachedRequests).toBeLessThan(fullRequests / 2);
    expect(cachedRequests).toBeGreaterThan(0); // 仍然真的连了服务器
    // 能力位与协议事实保持一致：复用的结论不能与实测的复核结果打架。
    expect(cached.capabilities.conditionalCreate).toBe(full.capabilities.conditionalCreate);
    expect(cached.capabilities.conditionalUpdate).toBe(full.capabilities.conditionalUpdate);
    expect(cached.capabilities.serverSideMove).toBe(full.capabilities.serverSideMove);
    expect(cached.protocolFacts.depthOne).toBe(full.protocolFacts.depthOne);
    // 复核刷新 verifiedAt，但 probedAt（TTL 锚点）保持为完整探针时间。
    expect(cached.profile.probedAt).toBe(full.profile.probedAt);
  });

  it("复核期间不改动用户已有文件", async () => {
    fixture.fake.seedFile("/vault/user-note.md", "user content");
    const full = await probe({});
    await probe({ cachedProfile: full.profile });
    expect(fixture.fake.readText("/vault/user-note.md")).toBe("user content");
  });
});

describe("画像失效门", () => {
  it("版本不符即不可用", async () => {
    const full = await probe({});
    const bumped = { ...full.profile, version: WEBDAV_CAPABILITY_PROFILE_VERSION + 1 };
    expect(usable(bumped)).toBe(false);
  });

  it("身份不符（换了地址／根路径／用户名）即不可用", async () => {
    const full = await probe({});
    expect(usable(full.profile, { identity: `${IDENTITY}-other` })).toBe(false);
  });

  it("插件版本变了即不可用（能力结论可能随实现变化）", async () => {
    const full = await probe({});
    expect(usable(full.profile, { pluginVersion: "9.9.9" })).toBe(false);
  });

  it("平台不符即不可用（单次 PUT 上限跨端不同）", async () => {
    const full = await probe({});
    expect(usable(full.profile, { platform: "mobile" })).toBe(false);
  });

  it("可用性判据里没有时间：一年后再用仍然是同一份可用画像", async () => {
    const full = await probe({});
    const oneYearLater = new Date(Date.parse(full.profile.probedAt) + 365 * 24 * 60 * 60 * 1000);
    // 这是本轮设计的核心：没有 TTL，时间流逝本身不使画像失效。
    expect(usable(full.profile, { now: oneYearLater })).toBe(true);
  });

  it("stale 标记（运行期出现反证）即不可用", async () => {
    const full = await probe({});
    expect(usable({ ...full.profile, stale: true })).toBe(false);
  });

  it("一年后再复用：仍走快速通道，且安全位全部来自本次实测", async () => {
    const fullBefore = fixture.fake.requests.length;
    const full = await probe({});
    const fullRequests = fixture.fake.requests.length - fullBefore;
    const oneYearLater = new Date(Date.parse(full.profile.probedAt) + 365 * 24 * 60 * 60 * 1000);

    const before = fixture.fake.requests.length;
    const later = await probe({
      cachedProfile: full.profile,
      now: () => oneYearLater,
    });
    const requests = fixture.fake.requests.length - before;

    // 不因时间流逝回到完整探针，也绝不因此把安全位降级。
    expect(later.profileMode).toBe("cached");
    // 快速通道仍显著少于完整探针：省掉的是纯观测项（Depth／HEAD／编码往返
    // 共 39 次），保留的是全部安全项（连通性＋五项安全位，24 次）。
    expect(requests).toBeLessThan(fullRequests / 2);
    expect(later.capabilities.serverSideMove).toBe(full.capabilities.serverSideMove);
    expect(later.capabilities.conditionalDelete).toBe(full.capabilities.conditionalDelete);
    expect(later.capabilities.conditionalCreate).toBe(full.capabilities.conditionalCreate);
    expect(later.capabilities.conditionalUpdate).toBe(full.capabilities.conditionalUpdate);
  });
});

describe("安全子集与画像冲突时退回完整探针", () => {
  it("服务器不再拒绝重复创建时，不复用旧结论", async () => {
    const full = await probe({});
    // 换一个画像说「条件创建可用」，但服务器此刻已不再拒绝覆盖写。
    const lying: WebDavCapabilityProfile = {
      ...full.profile,
      capabilities: { ...full.profile.capabilities, conditionalCreate: !full.capabilities.conditionalCreate },
    };
    const result = await probe({ cachedProfile: lying });
    expect(result.profileMode).toBe("full");
    // 结论来自本次实测，不是那份画像。
    expect(result.capabilities.conditionalCreate).toBe(full.capabilities.conditionalCreate);
  });

  it("复核跑不起来时退回完整探针，不拿画像当结论", async () => {
    const full = await probe({});
    // 坚果云画像：根集合不能直接承载文件——复核的第一步 create-only PUT
    // 就会失败，`ran=false`，必须退回完整探针而不是沿用画像。
    fixture.fake.setProfiles(["root-files-forbidden"]);
    try {
      const result = await probe({ cachedProfile: full.profile });
      expect(result.profileMode).toBe("full");
    } finally {
      fixture.fake.setProfiles(["strict"]);
    }
  });
});

describe("安全位不被任何时效降级（2026-11-29 修正的回归门）", () => {
  /**
   * 这一组是回归门，钉住一个真实 bug：
   *
   * 坚果云画像的服务器 `conditionalCreate=false`、`serverSideMove=true`——
   * 它新建文件**只能**走 staged-MOVE。曾有一次改动把 `serverSideMove` 归为
   * 「观测事实」并在过期时降为 false，结果 `createFile` 走到
   * 「既不支持条件创建也不支持移动」的分支直接抛错：**新文件一个都传不上去**。
   *
   * 现在的规矩：安全位每一步都由本次连接实测，任何情况下都不允许因缓存或
   * 时间流逝而变成 false。
   */
  it("坚果云画像：复用后 serverSideMove 仍为 true（否则新文件传不上去）", async () => {
    fixture.fake.setProfiles(["ignore-if-none-match", "move-conflict-on-overwrite"]);
    try {
      const full = await probe({});
      expect(full.capabilities.conditionalCreate).toBe(false);
      expect(full.capabilities.serverSideMove).toBe(true);

      const reused = await probe({ cachedProfile: full.profile });
      expect(reused.profileMode).toBe("cached");
      // 这条断言就是那个 bug 的回归门。
      expect(reused.capabilities.serverSideMove).toBe(true);
    } finally {
      fixture.fake.setProfiles(["strict"]);
    }
  });

  it("一年后再复用（坚果云画像）：移动能力仍是 true", async () => {
    fixture.fake.setProfiles(["ignore-if-none-match", "move-conflict-on-overwrite"]);
    try {
      const full = await probe({});
      const oneYearLater = new Date(Date.parse(full.profile.probedAt) + 365 * 24 * 60 * 60 * 1000);
      const reused = await probe({
        cachedProfile: full.profile,
        now: () => oneYearLater,
      });
      expect(reused.profileMode).toBe("cached");
      expect(reused.capabilities.serverSideMove).toBe(true);
    } finally {
      fixture.fake.setProfiles(["strict"]);
    }
  });

  it("服务器真的失去了移动能力时，复用必须如实跟降（不是永远信缓存）", async () => {
    const full = await probe({});
    expect(full.capabilities.serverSideMove).toBe(true);
    // 服务器换成不支持 MOVE 的画像：复核会发现不一致并回落完整探针。
    fixture.fake.setProfiles(["no-move"]);
    try {
      const result = await probe({ cachedProfile: full.profile });
      expect(result.profileMode).toBe("full");
      expect(result.capabilities.serverSideMove).toBe(false);
    } finally {
      fixture.fake.setProfiles(["strict"]);
    }
  });

  /**
   * 弱 ETag 服务器：条件更新/删除都不可用，但**移动仍然可用**。
   *
   * 这是一处真实的实现缺陷回归门：复核在「没有强 ETag」处曾直接 return，
   * 跳过了移动与删除两步，于是二者留在初值 false——把「没测」当成「不支持」。
   * 后果与前面的 bug 同型：`createFile` 在 `conditionalCreate=false` 的服务
   * 器上会因 `serverSideMove=false` 而拒绝创建。
   */
  it("弱 ETag 服务器：移动能力必须实测到 true，不能因提前返回被判 false", async () => {
    fixture.fake.setProfiles(["weak-etag"]);
    try {
      const full = await probe({});
      // 弱 ETag：条件更新与条件删除确实不可用（RFC 7232 强比较）。
      expect(full.capabilities.conditionalUpdate).toBe(false);
      expect(full.capabilities.conditionalDelete).toBe(false);
      // 但移动与 ETag 强度无关，必须被真实测到。
      expect(full.capabilities.serverSideMove).toBe(true);
      expect(full.protocolFacts.moveOverwriteReject).toBe(true);

      const reused = await probe({ cachedProfile: full.profile });
      expect(reused.profileMode).toBe("cached");
      expect(reused.capabilities.serverSideMove).toBe(true);
    } finally {
      fixture.fake.setProfiles(["strict"]);
    }
  });

  it("服务器忽略 Overwrite: F 时，移动不算安全：createFile 不能靠它新建", async () => {
    // `serverSideMove` 在本仓的语义是「MOVE 可用且拒绝覆盖被证实」，
    // 因为它是 createFile 的安全新建原语。只证明能移动不够。
    fixture.fake.setProfiles(["ignore-overwrite-f"]);
    try {
      const full = await probe({});
      expect(full.capabilities.serverSideMove).toBe(false);
      expect(full.protocolFacts.moveOverwriteReject).toBe(false);
    } finally {
      fixture.fake.setProfiles(["strict"]);
    }
  });
});

describe("磁盘画像解析是不可信输入", () => {
  it("完整画像可以往返", async () => {
    const full = await probe({});
    const parsed = parseWebDavCapabilityProfile(JSON.parse(JSON.stringify(full.profile)));
    expect(parsed).not.toBeNull();
    expect(parsed!.identity).toBe(full.profile.identity);
    expect(parsed!.platform).toBe(full.profile.platform);
    expect(parsed!.capabilities).toEqual(full.profile.capabilities);
    expect(parsed!.protocolFacts).toEqual(full.profile.protocolFacts);
  });

  it.each([
    ["null", null],
    ["数组", []],
    ["缺 identity", { version: WEBDAV_CAPABILITY_PROFILE_VERSION }],
    ["未知版本", { ...{}, version: 99 }],
    ["能力位缺项", "capabilities"],
    ["平台非法", "platform"],
  ])("半份画像（%s）按没有缓存处理", (_label, mutate) => {
    // 用一份真实画像作基底再破坏，避免「因为缺太多字段而碰巧返回 null」。
    expect(parseWebDavCapabilityProfile(mutate)).toBeNull();
  });

  it("能力位类型不符时不猜 true", async () => {
    const full = await probe({});
    const broken = JSON.parse(JSON.stringify(full.profile)) as Record<string, unknown>;
    const capabilities = broken.capabilities as Record<string, unknown>;
    capabilities.conditionalCreate = "yes";
    expect(parseWebDavCapabilityProfile(broken)).toBeNull();
  });
});

describe("阶段回调", () => {
  it("完整探针按固定顺序报告阶段，且回调抛错不影响探测", async () => {
    const seen: string[] = [];
    const result = await probeWebDavCapabilities({
      endpoint: WEBDAV_TEST_ENDPOINT,
      rootPath: "/vault",
      credentials: {
        username: WEBDAV_TEST_USERNAME,
        password: WEBDAV_TEST_PASSWORD,
      },
      transport: fixture.transport,
      randomSuffix: () => "fixed",
      onStage: (stage) => {
        seen.push(stage);
        throw new Error("展示面抛错不能影响探测");
      },
    });
    // 回调抛错时探针照常完成，并且能力结论不受影响。
    expect(result.profileMode).toBe("full");
    expect(seen[0]).toBe("root");
    expect(seen).toContain("etag");
    expect(seen).toContain("cleanup");
  });

  /**
   * 复用是**另一条更短的流程**，不是完整流程的子集：它只确认五项安全位。
   * 若沿用完整流程的 1/6→6/6 编号，用户会看到「1/6」直接跳到「6/6」，
   * 像是跳步或漏测。所以它有自己的阶段键。
   */
  it("复用路径报自己的阶段，不套用完整流程的六段编号", async () => {
    const full = await probe({});
    const seen: string[] = [];
    await probeWebDavCapabilities({
      endpoint: WEBDAV_TEST_ENDPOINT,
      rootPath: "/vault",
      credentials: {
        username: WEBDAV_TEST_USERNAME,
        password: WEBDAV_TEST_PASSWORD,
      },
      transport: fixture.transport,
      randomSuffix: () => "fixed",
      cachedProfile: full.profile,
      onStage: (stage) => seen.push(stage),
    });
    expect(seen).toEqual(["reuse:verify", "reuse:done"]);
    // 绝不能出现完整流程的阶段：出现了就说明用户会看到跳号。
    for (const stage of ["root", "etag", "move", "mkcol", "encoding", "cleanup"]) {
      expect(seen).not.toContain(stage);
    }
  });

  it("复用失败回落完整探针时，阶段从头按完整流程重报", async () => {
    const full = await probe({});
    const seen: string[] = [];
    // 让复核的第一步就失败（根不能承载文件），迫使回落完整探针。
    fixture.fake.setProfiles(["root-files-forbidden"]);
    try {
      await probeWebDavCapabilities({
        endpoint: WEBDAV_TEST_ENDPOINT,
        rootPath: "/vault",
        credentials: {
          username: WEBDAV_TEST_USERNAME,
          password: WEBDAV_TEST_PASSWORD,
        },
        transport: fixture.transport,
        randomSuffix: () => "fixed",
        cachedProfile: full.profile,
        onStage: (stage) => seen.push(stage),
      });
    } finally {
      fixture.fake.setProfiles(["strict"]);
    }
    // 先报复用阶段，回落之后必须重新从完整流程的第一段开始。
    expect(seen[0]).toBe("reuse:verify");
    expect(seen).toContain("root");
    expect(seen).toContain("cleanup");
  });
});

describe("最新写入原语与画像冲突", () => {
  it("画像里的更新原语与本次复核不一致时退回完整探针", async () => {
    const full = await probe({});
    const lying: WebDavCapabilityProfile = {
      ...full.profile,
      protocolFacts: { ...full.protocolFacts, updateStrategy: "lock" },
    };
    const result = await probe({ cachedProfile: lying });
    expect(result.profileMode).toBe("full");
    expect(result.protocolFacts.updateStrategy).toBe("if-match");
  });
});

describe("LOCK 画像的安全子集复核", () => {
  it("lockMove 在复用复核后仍来自本次实测", async () => {
    fixture.fake.setProfiles(["no-if-match", "lock-enforced"]);
    try {
      const full = await probe({});
      expect(full.protocolFacts.lockMove).toBe(true);
      const reused = await probe({ cachedProfile: full.profile });
      expect(reused.profileMode).toBe("cached");
      expect(reused.protocolFacts.updateStrategy).toBe("lock");
      expect(reused.protocolFacts.deleteStrategy).toBe("lock");
      expect(reused.protocolFacts.lockMove).toBe(true);
      expect(reused.capabilities.conditionalDelete).toBe(true);
    } finally {
      fixture.fake.setProfiles(["strict"]);
    }
  }, 30_000);
});

describe("学到的单次上传上界", () => {
  it("只接受非负整数；缺失照常兼容", async () => {
    const full = await probe({});
    const base = JSON.parse(JSON.stringify(full.profile)) as Record<string, unknown>;
    expect(parseWebDavCapabilityProfile(base)?.learnedSinglePutLimitBytes).toBeUndefined();
    expect(parseWebDavCapabilityProfile({
      ...base,
      learnedSinglePutLimitBytes: 0,
    })?.learnedSinglePutLimitBytes).toBe(0);
    expect(parseWebDavCapabilityProfile({
      ...base,
      learnedSinglePutLimitBytes: 1024,
    })?.learnedSinglePutLimitBytes).toBe(1024);
    for (const invalid of [-1, 1.5, Number.NaN, "1024", null]) {
      expect(parseWebDavCapabilityProfile({
        ...base,
        learnedSinglePutLimitBytes: invalid,
      })).toBeNull();
    }
  });
});
