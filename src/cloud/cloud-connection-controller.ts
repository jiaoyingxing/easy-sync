/**
 * WebDAV 连接控制器（C3）：把「坐标 + 凭据 + 连接测试」串成一次可提交的动作。
 *
 * 分工：
 * - `cloud-settings.ts` 管形状与校验；`cloud-secrets.ts` 管密码；
 *   `cloud-connection-test.ts` 管真实测试；本模块只负责顺序与失败边界。
 * - 写入顺序固定为「先坐标（`data.json`）→ 再凭据（SecretStorage）→ 再测试」；
 *   任一步失败都保留前一步的结果并把原因原样返回，绝不让界面显示「已保存」
 *   而实际没落盘。
 * - 凭据轮换先把 `credentialRevision` 加一（旧测试结论立即失效），再写密码；
 *   这样崩溃恢复后最坏是「未测试」，不会带着旧结论继续用新密码。
 *
 * 本模块不碰 DOM、不碰 `main.ts`：所有副作用经端口注入，便于单测与后续接线。
 */
import {
  bumpCredentialRevision,
  markWebDavTested,
  validateWebDavCoordinates,
  type WebDavCloudConnectionV1,
} from "./cloud-settings";
import { CloudSecretStorageUnavailableError } from "./cloud-secrets";
import { testWebDavConnection } from "./cloud-connection-test";
import type {
  WebDavCapabilityProfile,
  WebDavProbeStage,
  WebDavTransport,
} from "../providers/webdav/webdav-probe";

/** 提交入参：界面传进来的原始值。 */
export interface CloudDraft {
  readonly url: string;
  readonly username: string;
  readonly rootPrefix: string;
  /** 空串＝保留已保存的密码。 */
  readonly password: string;
}

/** 提交结果；`ok` 为真时连接记录已落盘且测试通过。 */
type CloudSubmitResult =
  | {
    readonly ok: true;
    readonly connection: WebDavCloudConnectionV1;
  }
  | { readonly ok: false; readonly reason: CloudSubmitFailure };

export type CloudSubmitFailure =
  | "urlInvalid"
  | "usernameInvalid"
  | "rootPrefixInvalid"
  | "passwordRequired"
  | "secretUnavailable"
  | "saveFailed"
  | "testFailed";

interface CloudConnectionPorts {
  /** 读取当前连接记录（没有则 null）。 */
  readonly readConnection: () => WebDavCloudConnectionV1 | null;
  /** 写入连接记录（坐标 + 测试结果）；失败抛错。 */
  readonly writeConnection: (connection: WebDavCloudConnectionV1 | null) => Promise<void>;
  readonly readPassword: () => Promise<string | null>;
  readonly writePassword: (password: string) => Promise<void>;
  readonly transport: WebDavTransport;
  readonly now: () => number;
  /**
   * 能力画像的落盘端口（2026-11-29）。**可选**：没接线时每次完整探针，
   * 行为与之前逐字相同；接上之后同一份配置的重复保存只跑安全子集复核。
   *
   * 读写都必须容错：read 抛错＝没有缓存（完整探针），write 抛错只记诊断
   * ——画像丢了最多是下一次慢一点，绝不能让「保存配置」失败。
   */
  readonly readCapabilityProfile?: () => Promise<WebDavCapabilityProfile | null>;
  readonly writeCapabilityProfile?: (profile: WebDavCapabilityProfile) => Promise<void>;
  /** 插件版本；参与画像校验。 */
  readonly pluginVersion?: string;
  /** 探针阶段回调：界面按它显示「正在做什么」。 */
  readonly onProbeStage?: (stage: WebDavProbeStage) => void;
}

interface CloudConnectionController {
  /** 保存 + 测试。成功后返回新记录；失败返回原因，不写半状态。 */
  submit(draft: CloudDraft): Promise<CloudSubmitResult>;
}

export function createCloudConnectionController(
  ports: CloudConnectionPorts,
): CloudConnectionController {
  return {
    async submit(draft) {
      const validated = validateWebDavCoordinates({
        url: draft.url,
        username: draft.username,
        rootPrefix: draft.rootPrefix,
      });
      if (validated.error) return { ok: false, reason: validated.error };
      const coordinates = validated.value!;

      // 密码：留空＝沿用；首次配置留空＝拒绝（不猜）。
      const typedPassword = draft.password.length > 0 ? draft.password : null;
      const existingPassword = typedPassword === null
        ? await ports.readPassword()
        : null;
      const password = typedPassword ?? existingPassword;
      if (password === null || password.length === 0) {
        return { ok: false, reason: "passwordRequired" };
      }

      const previous = ports.readConnection();
      const base: WebDavCloudConnectionV1 = previous
        ? {
          ...previous,
          coordinates,
          // 坐标或密码变化都让旧测试结论失效：换密码走 bump，换坐标清 null。
          lastTest: null,
        }
        : { coordinates, credentialRevision: 0, lastTest: null };
      const next = typedPassword !== null ? bumpCredentialRevision(base) : base;

      // 先写坐标：写盘失败就什么都不做，界面保持「未保存」。
      try {
        await ports.writeConnection(next);
      } catch {
        return { ok: false, reason: "saveFailed" };
      }

      // 再写密码：缺安全存储时大声失败，并把刚写的坐标回滚成上一版，
      // 避免「坐标在、密码没在」的半状态被当成可连接。
      if (typedPassword !== null) {
        try {
          await ports.writePassword(typedPassword);
        } catch (error) {
          await ports.writeConnection(previous).catch(() => undefined);
          return {
            ok: false,
            reason: error instanceof CloudSecretStorageUnavailableError
              ? "secretUnavailable"
              : "saveFailed",
          };
        }
      }

      // 最后测试：失败也落盘（`ok:false` + 原因），冷启动能如实显示。
      //
      // 2026-11-29：测试前先读能力画像。坐标与凭据都没变、画像未过期时只跑
      // 安全子集复核（几次请求），不再重复整套约 60 次请求的探测——这正是
      // 用户要求的「没换配置就别把流程再走一遍」。
      const cachedProfile = await readProfileQuietly(ports);
      const result = await testWebDavConnection({
        coordinates,
        password,
        transport: ports.transport,
        now: () => new Date(ports.now()),
        cachedProfile,
        ...(ports.pluginVersion ? { pluginVersion: ports.pluginVersion } : {}),
        ...(ports.onProbeStage ? { onStage: ports.onProbeStage } : {}),
      });
      // 画像落盘失败不能把已成功的连接测试变成失败：最坏是下次重探。
      if (result.ok && result.profile) {
        // 用户显式重新测试/保存连接：清掉运行期从 413 学到的上界，下一次同步
        // 重新尝试被跳过的文件（服务器上限可能已经变化）。
        await writeProfileQuietly(ports, withoutLearnedUploadLimit(result.profile));
      }
      const tested = markWebDavTested(next, {
        ok: result.ok,
        ...(result.failureKind ? { failureKind: result.failureKind } : {}),
        testedAt: ports.now(),
      });
      try {
        await ports.writeConnection(tested);
      } catch {
        return { ok: false, reason: "saveFailed" };
      }
      if (!result.ok) return { ok: false, reason: "testFailed" };
      return { ok: true, connection: tested };
    },
  };
}

/** 读画像：端口缺失或读失败都按「没有缓存」处理（完整探针）。 */
async function readProfileQuietly(
  ports: CloudConnectionPorts,
): Promise<WebDavCapabilityProfile | null> {
  if (!ports.readCapabilityProfile) return null;
  try {
    return await ports.readCapabilityProfile();
  } catch {
    return null;
  }
}

/** 写画像：失败只影响下一次的速度，绝不让保存失败。 */
async function writeProfileQuietly(
  ports: CloudConnectionPorts,
  profile: WebDavCapabilityProfile,
): Promise<void> {
  if (!ports.writeCapabilityProfile) return;
  try {
    await ports.writeCapabilityProfile(profile);
  } catch {
    // 丢弃即可：下一次保存会重新完整探测。
  }
}

/** 重新测试/保存连接时去掉运行期学到的 413 上界；只保留探针与画像事实。 */
function withoutLearnedUploadLimit(
  profile: WebDavCapabilityProfile,
): WebDavCapabilityProfile {
  if (profile.learnedSinglePutLimitBytes === undefined) return profile;
  return {
    version: profile.version,
    identity: profile.identity,
    pluginVersion: profile.pluginVersion,
    platform: profile.platform,
    probedAt: profile.probedAt,
    verifiedAt: profile.verifiedAt,
    stale: profile.stale,
    staleReason: profile.staleReason,
    capabilities: profile.capabilities,
    protocolFacts: profile.protocolFacts,
    security: profile.security,
  };
}
