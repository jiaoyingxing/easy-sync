/**
 * 云端连接测试（C1）：把坐标 + 凭据折成一次真实的 WebDAV 连接测试。
 *
 * 与 W1 的探针同一套客户端：`WebDavClient.initialize()` 会依次验证根集合
 * 存在、根可写、能力探针。返回值只保留用户可见所需的两件事（成功／失败类别），
 * 不把能力位带出这一层——能力是内部执行依据，不进界面。
 *
 * 边界：
 * - 只接受已通过 `validateWebDavCoordinates` 的坐标；本层不重复校验 URL 形态，
 *   但会在组装 endpoint 时再次拒绝非 HTTPS。
 * - 传输层由调用方注入（生产＝宿主 `requestUrl`，测试＝loopback fake），
 *   所以本模块不直接依赖 `obsidian`。
 * - 失败一律折成 `CloudConnectionFailureKind`；不把服务端原文、URL 查询串或
 *   凭据写进返回值。
 */
import { WebDavClient } from "../providers/webdav/webdav-client";
import {
  decodeWebDavPathname,
  WebDavProbeConfigError,
} from "../providers/webdav/webdav-probe";
import { RemoteError, RemoteErrorType } from "../remote/errors";
import type {
  WebDavCapabilityProfile,
  WebDavProbeProfileMode,
  WebDavProbeStage,
  WebDavTransport,
} from "../providers/webdav/webdav-probe";
import type {
  CloudConnectionFailureKind,
  WebDavCloudCoordinatesV1,
} from "./cloud-settings";

interface WebDavConnectionTestInput {
  readonly coordinates: WebDavCloudCoordinatesV1;
  readonly password: string;
  readonly transport: WebDavTransport;
  /** 测试用注入；缺省真实时钟。 */
  readonly now?: () => Date;
  /**
   * 上次持久化的能力画像（2026-11-29）。命中时只跑安全子集复核：切换或
   * 重存同一份配置不再重复 60 次探测请求，直接复用已测好的结论。
   */
  readonly cachedProfile?: WebDavCapabilityProfile | null;
  /** 插件版本；参与画像校验（升级后能力结论可能变化）。 */
  readonly pluginVersion?: string;
  /** 探针阶段回调：弹窗状态行按它翻成「现在在做哪一步」。 */
  readonly onStage?: (stage: WebDavProbeStage) => void;
}

interface WebDavConnectionTestResult {
  readonly ok: boolean;
  readonly failureKind?: CloudConnectionFailureKind;
  /**
   * 本次产出的画像（成功时）。调用方负责持久化，供下次配置复用；
   * `profileMode` 说明这次是完整探针还是画像＋安全子集复核。
   */
  readonly profile?: WebDavCapabilityProfile;
  readonly profileMode?: WebDavProbeProfileMode;
}

/**
 * 执行一次连接测试。
 *
 * 测试会写一个探针文件并删除它（根可写检查），以及 W1 能力探针的临时对象；
 * 测试结束会尽力清理。测试不动用户已有文件。
 */
export async function testWebDavConnection(
  input: WebDavConnectionTestInput,
): Promise<WebDavConnectionTestResult> {
  if (input.coordinates.url.length === 0 || input.password.length === 0) {
    return { ok: false, failureKind: "config" };
  }
  let client: WebDavClient;
  try {
    client = new WebDavClient({
      endpoint: input.coordinates.url,
      rootPath: resolveRootPath(input.coordinates),
      credentials: {
        username: input.coordinates.username,
        password: input.password,
      },
      transport: input.transport,
      ...(input.now ? { now: input.now } : {}),
      ...(input.cachedProfile ? { cachedProfile: input.cachedProfile } : {}),
      ...(input.pluginVersion ? { pluginVersion: input.pluginVersion } : {}),
      ...(input.onStage ? { onProbeStage: input.onStage } : {}),
    });
  } catch (error) {
    return { ok: false, failureKind: classifyTestFailure(error).kind };
  }
  try {
    const probe = await client.initialize();
    // 探针通过即视为连接可用；受限能力不影响「能连上」这个结论，
    // 也不在本层产生任何用户可见说明。
    return probe.capabilities
      ? {
        ok: true,
        profile: probe.profile,
        profileMode: probe.profileMode,
      }
      : { ok: false, failureKind: "unknown" };
  } catch (error) {
    return { ok: false, failureKind: classifyTestFailure(error).kind };
  }
}

/** 同步根＝地址自带路径 + 用户根前缀（均以集合路径表示）。 */
export function resolveRootPath(
  coordinates: WebDavCloudCoordinatesV1,
): string {
  const base = safePathname(coordinates.url);
  const prefix = coordinates.rootPrefix;
  const joined = [base, prefix]
    .filter((part) => part.length > 0)
    .join("/")
    .replace(/\/{2,}/gu, "/");
  const trimmed = joined.replace(/^\/+/u, "").replace(/\/+$/u, "");
  return trimmed.length === 0 ? "/" : `/${trimmed}`;
}

/**
 * 诊断报告头的 WebDAV 身份行。endpoint 取 `URL.origin`，rootPath 复用这里的
 * 同步根解析，保证与报告外的连接/引导同源；异常只给可读占位，不泄漏输入。
 * 只在生成报告时按需加载，不进入启动静态执行路径。
 */
export function formatWebDavReportIdentity(
  coordinates: WebDavCloudCoordinatesV1 | null,
): string[] {
  let endpoint = coordinates === null ? "未配置" : "不可用";
  let rootPath = endpoint;
  if (coordinates !== null) {
    try {
      const o = new URL(coordinates.url).origin;
      if (o !== "null") {
        endpoint = o;
        rootPath = resolveRootPath(coordinates);
      }
    } catch {
      // 保留占位：报告不能因一条坏坐标而生成失败。
    }
  }
  return [
    "**云端**: WebDAV",
    `**服务地址（endpoint）**: ${endpoint}`,
    `**根路径（rootPath）**: ${rootPath}`,
  ];
}

/**
 * 失败分类：把传输层、探针与中性 `RemoteError` 都折成少数几类。
 *
 * 分类只用于选一句用户可见的话；`service` 保留 HTTP 状态语义但不带原文。
 */
export function classifyTestFailure(
  error: unknown,
): { readonly kind: CloudConnectionFailureKind } {
  if (error instanceof WebDavProbeConfigError) {
    // 配置层拒绝：非 HTTPS、URL 内嵌凭据、空凭据、点段路径。
    return { kind: "config" };
  }
  if (error instanceof RemoteError) {
    return { kind: failureKindForRemoteError(error) };
  }
  const status = readStatusCode(error);
  if (status !== null) return { kind: failureKindForStatus(status) };
  // 传输层把超时／连不上折成 status 0；其余未识别错误按 unknown。
  const name = error instanceof Error ? error.name : "";
  if (name === "TypeError" || name === "AbortError") {
    return { kind: "network" };
  }
  return { kind: "unknown" };
}

function failureKindForRemoteError(error: RemoteError): CloudConnectionFailureKind {
  switch (error.type) {
    case RemoteErrorType.Unauthorized:
    case RemoteErrorType.AuthExpired:
      return "authRejected";
    case RemoteErrorType.Forbidden:
      return "forbidden";
    case RemoteErrorType.NotFound:
      return "notFound";
    case RemoteErrorType.RateLimited:
      return "rateLimited";
    case RemoteErrorType.NetworkError:
      return "network";
    case RemoteErrorType.InsufficientStorage:
      // 507 是确定的「远端空间已满」答复（2026-11-30）：与普通 5xx 分开，
      // 否则界面会建议用户重启网关或换服务，而真正要做的是腾空间。
      return "storageFull";
    case RemoteErrorType.ServerError:
    case RemoteErrorType.Conflict:
    case RemoteErrorType.PreconditionFailed:
    case RemoteErrorType.RangeNotSatisfiable:
      return "service";
    default:
      return error.statusCode > 0
        ? failureKindForStatus(error.statusCode)
        : "unknown";
  }
}

function failureKindForStatus(status: number): CloudConnectionFailureKind {
  if (status === 0) return "network";
  if (status === 401) return "authRejected";
  if (status === 403) return "forbidden";
  if (status === 404) return "notFound";
  if (status === 429) return "rateLimited";
  // 未带类型的 507 同样是「空间已满」；其余 4xx/5xx 沿用原分档。
  if (status === 507) return "storageFull";
  if (status >= 400 && status < 500) return "config";
  if (status >= 500) return "service";
  return "unknown";
}

/** 从若干客户端错误类里读出 HTTP 状态；无状态返回 null。 */
function readStatusCode(error: unknown): number | null {
  if (typeof error !== "object" || error === null) return null;
  const record = error as { status?: unknown; statusCode?: unknown };
  for (const candidate of [record.status, record.statusCode]) {
    if (typeof candidate === "number" && Number.isFinite(candidate)) {
      return candidate;
    }
  }
  return null;
}

function safePathname(url: string): string {
  try {
    // 坐标可能保存百分号编码；这里还原成段路径，客户端随后只编码一次。
    return decodeWebDavPathname(new URL(url).pathname)
      .replace(/^\/+/u, "")
      .replace(/\/+$/u, "");
  } catch {
    return "";
  }
}
