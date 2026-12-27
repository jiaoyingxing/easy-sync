/**
 * WebDAV 最小合同探针（W1）。
 *
 * 只回答「这些协议原语与条件语义在这台服务器上是否成立」，不接同步引擎、
 * 不写用户内容、不解释 planner：
 *
 * - `PROPFIND` `Depth: 0|1|infinity`，成功码必须是 **207**（200 不是 WebDAV
 *   multistatus，按失败处理）；
 * - `ETag` 强度：`W/"…"` 弱 ETag 不能用于 `If-Match`（RFC 7232 强比较），
 *   因此同时把 `conditionalUpdate` 与 `conditionalDelete` 判为 false；
 * - `If-Match`／`If-None-Match`、条件 `DELETE`、`MOVE`＋`Overwrite: F`、
 *   `MKCOL`、路径编码（空格、`#`、`%`、`+`、中文、emoji）；
 * - 安全边界：只接受 `https://`，只发 Basic（用户名＋密码／应用密码），
 *   拒绝把凭据放进 URL，拒绝匿名访问。
 *
 * 设计依据：`docs/temp/20261117-145947 S3与WebDAV V1切片设计.md` §13.2；
 * 能力位矩阵见该单 §3.1。探针结果**非权威**：可丢弃、每会话重探。任何一项
 * 没有观察到预期语义就降级为 false，不把「先查再写」伪装成条件写；但
 * 「网络没答上来」不等于「服务器说不支持」——后者才是 `false` 的证据，
 * 前者把相关能力记为**待确认**，由写入路径重探（2026-11-29 现场判据）。
 *
 * 本模块只交付 W1 的最小探针，不包含 §13.2 的完整错误映射表、Range 探测
 * 与 sidecar 身份账本；这些仍属 W1 后续切片。
 *
 * XML 走 `src/providers/xml.ts`（S3 与 WebDAV 共用同一窄解析器），生产与
 * 测试不各用一套。传输通过 `WebDavTransport` 注入：生产用
 * `createRequestUrlWebDavTransport`（宿主 `requestUrl`），测试用 Node `fetch`
 * 适配器。重试只覆盖读取与「确定未执行」的短暂失败（见 `send`）。
 */
import { requestUrl, type RequestUrlParam, type RequestUrlResponse } from "obsidian";
import { compatClearTimeout, compatSetTimeout, type TimeoutHandle } from "../../obsidian-compat";
import type { ProviderCapabilities } from "../../sync/provider-capabilities";
import {
  isWebDavTransientStatus,
  webDavRequestRetryDelayMs,
} from "./webdav-errors";
import {
  childText,
  decodeXmlBytes,
  findChild,
  findChildren,
  parseXml,
  XmlParseError,
  type XmlElement,
} from "../xml";
import { normalizeWebDavPathSyntax } from "./webdav-path-normalize";
import {
  tryWebDavConditionalDelete,
  tryWebDavConditionalUpdate,
  tryWebDavLockDelete,
  tryWebDavLockMove,
  tryWebDavLockUpdate,
  type WebDavLockMoveProbeIo,
  type WebDavLockProbeIo,
} from "./webdav-lock";

/** 探针配置／安全边界不满足；发出任何请求之前抛出。 */
export class WebDavProbeConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebDavProbeConfigError";
  }
}

/** 服务端返回了无法解释的 WebDAV 响应。 */
export class WebDavProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebDavProtocolError";
  }
}

interface WebDavCredentials {
  readonly username: string;
  /** 密码或应用密码（App Password）；不允许为空。 */
  readonly password: string;
}

/**
 * 安全边界：HTTPS only、Basic only、无匿名。
 *
 * 返回解析后的 URL 供调用方继续取 origin；任何一条不满足都在发请求前抛
 * `WebDavProbeConfigError`。`App Password` 与普通密码在协议上是同一个
 * Basic 密码，本层无法区分，只能在设置页提示用户优先使用应用密码。
 */
export function assertWebDavProbeSecurity(
  endpoint: string,
  credentials: WebDavCredentials,
): URL {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new WebDavProbeConfigError(`WebDAV endpoint "${endpoint}" is not an absolute URL`);
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new WebDavProbeConfigError(
      "WebDAV credentials must not be embedded in the endpoint URL",
    );
  }
  if (url.protocol !== "https:") {
    throw new WebDavProbeConfigError(
      `WebDAV probe refuses ${url.protocol} endpoints; HTTPS is required (plaintext HTTP is not accepted)`,
    );
  }
  if (url.search.length > 0 || url.hash.length > 0) {
    throw new WebDavProbeConfigError(
      "WebDAV endpoint must not contain a query or fragment; pass the collection URL as endpoint/rootPath",
    );
  }
  if (credentials.username.trim().length === 0 || credentials.password.length === 0) {
    throw new WebDavProbeConfigError(
      "WebDAV probe requires Basic authentication with a non-empty username and password/app password; anonymous access is not supported",
    );
  }
  return url;
}

/** RFC 7617 Basic：按 UTF-8 字节编码用户名与密码，再做 Base64。 */
export function buildWebDavBasicAuthorization(username: string, password: string): string {
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  let binary = "";
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]);
  }
  return `Basic ${btoa(binary)}`;
}

/** 规范化 WebDAV 路径：`\`→`/`、去空段与前导／尾随 `/`，拒绝 `.`／`..`。 */
export function normalizeWebDavPath(path: string): string {
  const normalized = normalizeWebDavPathSyntax(path);
  if (normalized === null) {
    throw new WebDavProbeConfigError(`WebDAV path "${path}" contains a dot segment`);
  }
  return normalized;
}

/**
 * 路径编码：逐段 `encodeURIComponent`，保留 `/` 分隔。
 *
 * `#`、`%`、`+`、空格、中文、emoji 都会被编码；`/` 不会被编码成 `%2F`
 * （那是路径分隔符，不是文件名字符）。
 */
export function encodeWebDavPath(path: string): string {
  const normalized = normalizeWebDavPath(path);
  if (normalized === "/") return "/";
  const encoded = normalized.slice(1).split("/").map((segment) => {
    try {
      return encodeURIComponent(segment);
    } catch {
      throw new WebDavProbeConfigError(
        `WebDAV path segment in "${path}" is not encodable (lone surrogate?)`,
      );
    }
  });
  return `/${encoded.join("/")}`;
}

/**
 * 把 URL pathname 还原成段路径：逐段解码一次，保留 `/` 分隔。
 *
 * 坐标层可能保存百分号编码（例如中文集合名），而 `WebDavClient` 的路径模型
 * 是解码后的段路径，最后由 `encodeWebDavPath` 统一编码一次。两侧必须共用
 * 这一个函数，否则会把 `%` 当普通字符二次编码。
 *
 * 单段解码失败时保留原段（与 `WebDavClient` 既有行为一致），不在这里抛错；
 * URL 形态的合法性由 `validateWebDavCoordinates` 负责。
 */
export function decodeWebDavPathname(pathname: string): string {
  return pathname
    .split("/")
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })
    .join("/");
}

/** 拼接根集合与相对路径；两边都会规范化并拒绝 `.`／`..`。 */
export function joinWebDavPath(root: string, relative: string): string {
  const rootPath = normalizeWebDavPath(root);
  const relativePath = normalizeWebDavPath(relative);
  if (relativePath === "/") return rootPath;
  return rootPath === "/" ? relativePath : `${rootPath}${relativePath}`;
}

/** 构造绝对请求 URL；endpoint 只提供 origin，集合根由 `rootPath` 承担。 */
export function buildWebDavUrl(endpoint: string, path: string): string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new WebDavProbeConfigError(`WebDAV endpoint "${endpoint}" is not an absolute URL`);
  }
  return `${url.origin}${encodeWebDavPath(path)}`;
}

/** 服务端 `href` → 本地路径；href 可以是绝对 URL 或绝对路径。 */
export function decodeWebDavHref(href: string, baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(href, baseUrl);
  } catch {
    throw new WebDavProtocolError(`WebDAV href "${href}" is not a valid URL`);
  }
  const decoded = url.pathname.split("/").map((segment) => {
    let value: string;
    try {
      value = decodeURIComponent(segment);
    } catch {
      throw new WebDavProtocolError(`WebDAV href "${href}" contains invalid percent-encoding`);
    }
    // A segment that decodes to a separator is not a name the local filesystem
    // can represent at this path: treating it as a folder boundary would turn
    // one remote entry into a phantom subtree (the endpoint-config decoder
    // already rejects the same shape). Fail closed instead of reinterpreting.
    if (value.includes("/") || value.includes("\\")) {
      throw new WebDavProtocolError(
        `WebDAV href "${href}" encodes a path separator inside a segment`,
      );
    }
    return value;
  });
  const joined = decoded.join("/");
  const normalized = joined.length === 0 ? "/" : joined.startsWith("/") ? joined : `/${joined}`;
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
}

/** 弱 ETag 判定（`W/"…"`）。弱 ETag 不能用于 `If-Match`。 */
export function isWeakETag(eTag: string): boolean {
  return /^\s*W\//i.test(eTag);
}

/**
 * RFC 4918 `If` 头的最小构造：`If: (["etag"])`。
 *
 * 传进来的 ETag 已含引号（如 `"abc"`），所以外层不再补引号；方括号包住
 * 实体标签。只支持「当前 ETag 必须匹配」这一种状态列表，不构造 Not 前缀
 * 或锁令牌形式。
 */
export function buildWebDavIfHeader(eTag: string): string {
  return `([${eTag}])`;
}

export const WEBDAV_PROPFIND_BODY = [
  `<?xml version="1.0" encoding="utf-8"?>`,
  `<d:propfind xmlns:d="DAV:">`,
  `  <d:prop>`,
  `    <d:displayname/>`,
  `    <d:resourcetype/>`,
  `    <d:getetag/>`,
  `    <d:getcontentlength/>`,
  `    <d:getlastmodified/>`,
  `  </d:prop>`,
  `</d:propfind>`,
].join("\n");

export interface WebDavMultiStatusEntry {
  /** 响应里的原始 href。 */
  readonly href: string;
  /** 解码后的绝对路径。 */
  readonly path: string;
  /**
   * `response/status` 或 `propstat/status` 的 HTTP 码。只有 2xx `propstat`
   * 才代表成功描述；错误 propstat-only 条目保留其错误码；缺状态不产出条目。
   */
  readonly status: number;
  readonly isCollection: boolean;
  readonly eTag: string | null;
  readonly contentLength: number | null;
  readonly lastModified: string | null;
  readonly displayName: string | null;
}

/**
 * 解析 `207 Multistatus`。根元素不是 `multistatus`、条目缺 `href` 或缺状态
 * （response/status 与 propstat/status 都缺失）时抛 `WebDavProtocolError`——
 * 不返回半份结果，也不把缺状态条目当成正常资源。
 *
 * 只有 2xx `propstat` 才能提供属性与「资源存在」证据：混合 propstat 时不能被
 * 另一个错误 propstat 覆盖成不存在，错误 propstat 的 `<prop>` 也不会被读取。
 * 没有 2xx propstat 时按条目错误处理（response 的显式非 2xx 状态优先，否则取
 * 首个 propstat 状态）；即使 response/status 写 200，错误 propstat-only 也
 * 不算成功。
 */
export function parseWebDavMultiStatus(
  xml: string,
  baseUrl: string,
): WebDavMultiStatusEntry[] {
  let root: XmlElement;
  try {
    root = parseXml(xml);
  } catch (error) {
    if (error instanceof XmlParseError) {
      throw new WebDavProtocolError(`WebDAV multistatus XML is invalid: ${error.message}`);
    }
    throw error;
  }
  if (root.localName !== "multistatus") {
    throw new WebDavProtocolError(
      `Expected WebDAV multistatus root, got <${root.localName}>; HTTP 200 is not a valid PROPFIND success`,
    );
  }
  const entries: WebDavMultiStatusEntry[] = [];
  for (const response of findChildren(root, "response")) {
    const href = childText(response, "href")?.trim();
    if (!href) {
      throw new WebDavProtocolError("WebDAV multistatus response is missing href");
    }
    const propstats = findChildren(response, "propstat");
    const responseStatus = parseStatusLine(childText(response, "status"));
    let firstPropstatStatus: number | null = null;
    let status: number | null = null;
    let props: XmlElement | null = null;
    let hasSuccessPropstat = false;
    for (const propstat of propstats) {
      const propstatStatus = parseStatusLine(childText(propstat, "status"));
      if (propstatStatus === null) continue;
      if (firstPropstatStatus === null) firstPropstatStatus = propstatStatus;
      if (
        propstatStatus >= 200
        && propstatStatus < 300
        && !hasSuccessPropstat
      ) {
        // 2xx propstat 是「资源存在」的直接证据；混合 propstat 时不能被
        // 另一个 404 propstat 覆盖成「不存在」。
        hasSuccessPropstat = true;
        props = findChild(propstat, "prop");
        status = propstatStatus;
      }
    }
    if (!hasSuccessPropstat) {
      if (propstats.length > 0) {
        // 只有错误 propstat：不读取错误 propstat 的 <prop>，也不让
        // response/status 的 2xx 把错误 propstat-only 条目洗成成功。
        status = responseStatus !== null
          && !(responseStatus >= 200 && responseStatus < 300)
          ? responseStatus
          : firstPropstatStatus;
      } else {
        status = responseStatus;
      }
    }
    if (status === null) {
      throw new WebDavProtocolError(
        `WebDAV multistatus response has no status: ${href}`,
      );
    }
    const resourceType = props ? findChild(props, "resourcetype") : null;
    const rawLength = props ? childText(props, "getcontentlength") : null;
    const contentLength = rawLength === null ? null : Number.parseInt(rawLength, 10);
    entries.push({
      href,
      path: decodeWebDavHref(href, baseUrl),
      status,
      isCollection: resourceType !== null && findChild(resourceType, "collection") !== null,
      eTag: props ? childText(props, "getetag") : null,
      contentLength: Number.isFinite(contentLength) ? contentLength : null,
      lastModified: props ? childText(props, "getlastmodified") : null,
      displayName: props ? childText(props, "displayname") : null,
    });
  }
  return entries;
}

function parseStatusLine(value: string | null): number | null {
  if (!value) return null;
  const match = /HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(value);
  return match ? Number.parseInt(match[1], 10) : null;
}

export type WebDavPlatform = "desktop" | "mobile";

/**
 * WebDAV 单次 PUT 的客户端切路阈值。
 *
 * 2026-11-24 真实坚果云探针：8／16／32／64／100 MiB 单次 PUT 均返回 201，
 * 读回长度一致；失败模式不是服务器拒绝大请求，而是客户端 30 秒 deadline
 * 先到。`Content-Range` 不是续传（每次都会整体替换），因此没有私有分块/
 * 断点续传，只有整文件 PUT。
 *
 * 桌面按实测门取 100 MiB；移动端按 B 验收初始门取 32 MiB，真机内存读数
 * 出来前不继续抬高。
 */
export const WEBDAV_MAX_SINGLE_PUT_BYTES_DESKTOP = 100 * 1024 * 1024;
export const WEBDAV_MAX_SINGLE_PUT_BYTES_MOBILE = 32 * 1024 * 1024;

/** 传输 deadline 的保守下限；实测生产路径 32 MiB 上传约 365 KiB/s。 */
export const WEBDAV_MIN_TRANSFER_BYTES_PER_SECOND = 256 * 1024;

function webdavMaxSinglePutBytes(
  platform: WebDavPlatform = "desktop",
): number {
  return platform === "mobile"
    ? WEBDAV_MAX_SINGLE_PUT_BYTES_MOBILE
    : WEBDAV_MAX_SINGLE_PUT_BYTES_DESKTOP;
}

/**
 * 14 位能力的 fail-closed 基线：静态事实写死，条件位全部 false，等探针在
 * 真实响应上逐项改为 true。`rangeDownload` 保持 false：真实坚果云 Range GET
 * 返回 206，但执行器目前没有消费 Range 的下载/续传路径，等 B2b 接上再打开。
 */
export function webdavCapabilities(
  platform: WebDavPlatform = "desktop",
): Readonly<ProviderCapabilities> {
  return Object.freeze({
    stableIdentity: false,
    conditionalCreate: false,
    conditionalUpdate: false,
    conditionalDelete: false,
    serverSideMove: false,
    deltaCursor: false,
    folderEntity: true,
    contentChecksum: false,
    contentVersionToken: false,
    versionHistory: false,
    recycleBin: false,
    rangeDownload: false,
    resumableUpload: false,
    maxSinglePutBytes: webdavMaxSinglePutBytes(platform),
  });
}

/**
 * 更新已有文件时实际被探针证明可用的条件原语。
 *
 * `if-match`：HTTP ETag 强比较；`webdav-if`：RFC 4918 的 `If` 状态列表；
 * `lock`：先用独占写锁串行化再复核 ETag；`if-unmodified-since`：按
 * Last-Modified 的时间条件（秒级，仅在锁、ETag 条件都不可用时才尝试）。
 * 该值来自本次安全子集实测，不取自画像缓存。
 */
type WebDavUpdateStrategy =
  | "if-match"
  | "webdav-if"
  | "lock"
  | "if-unmodified-since"
  | "none";

/** 删除已有文件时实际被探针证明可用的条件原语。 */
type WebDavDeleteStrategy = "if-match" | "webdav-if" | "lock" | "none";

/** 协议事实：不是 14 位能力，但同样决定这轮能不能安全地做。 */
export interface WebDavProtocolFacts {
  readonly rootReadable: boolean;
  /** Depth 0 只返回探针集合自身（恰好 1 条）。 */
  readonly depthZero: boolean;
  /** Depth 1 恰好返回探针集合＋直接子项，不夹带更深层。 */
  readonly depthOne: boolean;
  /** Depth infinity 确实包含嵌套后代；Depth 1 未通过时恒为 false。 */
  readonly depthInfinity: boolean;
  readonly head: boolean;
  readonly etagPresent: boolean;
  readonly weakETag: boolean;
  /** 目标已存在时 `MOVE`＋`Overwrite: F` 返回 412 或 409，且目标字节未被改。 */
  readonly moveOverwriteReject: boolean;
  /** `MOVE` Destination 对六类字符的编码往返；MOVE 不可用时为 false。 */
  readonly moveDestinationEncoding: boolean;
  /** `MKCOL` 只建最后一级：父级缺失 409、已存在 405。 */
  readonly mkcolSingleLevel: boolean;
  /** PUT／PROPFIND href 对六类字符的往返一致（不含 MOVE）。 */
  readonly pathEncodingRoundTrip: boolean;
  /** 本次探针选定的更新原语；客户端据此发送对应的条件头。 */
  readonly updateStrategy: WebDavUpdateStrategy;
  /** 本次探针选定的删除原语；客户端据此发送对应的条件头。 */
  readonly deleteStrategy: WebDavDeleteStrategy;
  /** 仅在 `updateStrategy="lock"` 时另行实测：带锁令牌的 MOVE 与解锁成立。 */
  readonly lockMove: boolean;
}

interface WebDavProbeObservation {
  readonly step: string;
  readonly expected: string;
  readonly observed: string;
  readonly passed: boolean;
}

/**
 * Capability bits the probe actually tries to prove. A bit left `false` by a
 * transient failure is *not* evidence that the server lacks it; the client
 * re-probes before a write that depends on it.
 */
export type WebDavProbedCapability =
  | "conditionalCreate"
  | "conditionalUpdate"
  | "conditionalDelete"
  | "serverSideMove";

const WEBDAV_PROBED_CAPABILITIES: readonly WebDavProbedCapability[] = [
  "conditionalCreate",
  "conditionalUpdate",
  "conditionalDelete",
  "serverSideMove",
];

interface WebDavProbeSecurityFacts {
  /** 客户端强制使用的协议；不是对服务端证书的观测。 */
  readonly clientScheme: "https";
  /** 客户端强制使用的认证方式；不是对服务端认证配置的观测。 */
  readonly clientAuthentication: "basic";
  /** 未带 Authorization 的 PROPFIND 是否被服务端拒绝（401／403）。 */
  readonly anonymousRejected: boolean;
}

/** 本次能力结论来自完整探针还是「缓存画像＋安全子集复核」。 */
export type WebDavProbeProfileMode = "full" | "cached";

export interface WebDavProbeResult {
  readonly capabilities: Readonly<ProviderCapabilities>;
  readonly protocolFacts: Readonly<WebDavProtocolFacts>;
  readonly security: Readonly<WebDavProbeSecurityFacts>;
  readonly observations: readonly WebDavProbeObservation[];
  /**
   * Probed bits that stayed `false` while at least one probe request failed
   * transiently. Their `false` means "not proven", not "server said no".
   */
  readonly uncertainCapabilities: readonly WebDavProbedCapability[];
  /**
   * The root itself could not be read because of transient failures; this
   * probe is not a usable base for a sync session (retry the connection).
   */
  readonly inconclusive: boolean;
  readonly probedAt: string;
  /** 本次结论对应的能力画像（可直接持久化）。 */
  readonly profile: WebDavCapabilityProfile;
  readonly profileMode: WebDavProbeProfileMode;
}

// ---- 能力画像（跨启动缓存） ----

/**
 * 画像 schema 版本；结构变化时递增。旧版本文件一律按「没有缓存」处理。
 */
export const WEBDAV_CAPABILITY_PROFILE_VERSION = 3;

/**
 * 一台服务器（身份＝origin＋根路径＋用户名）的能力画像。
 *
 * 刻意不是用户设置：它是可丢弃、可重算的缓存，写在本账本 sidecar 目录，
 * 不进 `data.json`，也不进远端同步范围。
 *
 * **没有任何时间有效期**（2026-11-29 用户定案）。判据只有「是不是同一台
 * 服务器、这套插件、这个平台」，以及有没有被运行期反证过（`stale`）。把画像
 * 里的事实分成两类就清楚为什么不需要时效：
 *
 * - **安全位**（条件创建／条件更新／强 ETag／条件删除／服务端移动＋拒绝覆盖）
 *   决定「文件怎么建、怎么改、怎么移、怎么删」。它们**每次连接都由
 *   `probeSafetySubset` 重新实测**，与画像不符即回落完整探针。既然每次都在
 *   实测，就没有「过期」这回事，也不需要任何时间闸。
 * - **纯观测事实**（Depth 层级、HEAD 长度、MKCOL 单级、编码往返）不进任何
 *   安全判定（全仓除探针外无消费者，只进诊断）。它们没有时效性可言：一个
 *   三年前的编码结论错不了数据，真的变了也不影响写入正确性。
 *
 * 所以「到期就重跑」既没有守住任何东西，又要用户白白等一次几十请求的验证。
 * 曾经出现过的 7 天 TTL 是早期草稿的产物，已删除。
 */
export interface WebDavCapabilityProfile {
  readonly version: number;
  /** `buildWebDavCapabilityIdentity` 的折叠结果。 */
  readonly identity: string;
  /** 写入画像时的插件版本；升级后能力结论可能变化，必须重探。 */
  readonly pluginVersion: string;
  /** 平台不同则 `maxSinglePutBytes` 不同，不能跨端复用。 */
  readonly platform: WebDavPlatform;
  /** 最近一次完整探针时间（观测事实的 TTL 锚点）。 */
  readonly probedAt: string;
  /** 最近一次安全子集复核时间；只用于诊断。 */
  readonly verifiedAt: string;
  /** 运行期出现反证后置 true；下一次构建必须重探。 */
  readonly stale: boolean;
  readonly staleReason: string | null;
  readonly capabilities: Readonly<ProviderCapabilities>;
  readonly protocolFacts: Readonly<WebDavProtocolFacts>;
  readonly security: Readonly<WebDavProbeSecurityFacts>;
  /** 本机从真实 413 学到的最小失败大小减一（保守上界）；只在本机画像，不跨设备。 */
  readonly learnedSinglePutLimitBytes?: number;
}

/**
 * 画像身份＝origin＋根集合路径＋用户名。
 *
 * 与 `buildWebDavScopeFields` 覆盖同一组身份字段（密码刻意不参与：改密码
 * 不该让一个仍然成立的服务器结论作废）。本地磁盘目录名另有一个非加密哈希
 * （`cloudBookDirectory`），两者一一对应但不是同一个串。
 */
export function buildWebDavCapabilityIdentity(input: {
  readonly endpoint: string;
  readonly rootPath: string;
  readonly username: string;
}): string {
  return [
    "easysync/webdav-capability/v1",
    new URL(input.endpoint).origin,
    normalizeWebDavPath(input.rootPath),
    input.username.trim(),
  ].join("|");
}

/**
 * 画像可替代完整探针的判据。调用方只通过 `webDavCapabilityProfileUsable`
 * 使用它，不单独持有这个形状。
 */
interface WebDavCapabilityProfileCheck {
  readonly identity: string;
  readonly pluginVersion: string;
  readonly platform: WebDavPlatform;
  readonly now: Date;
}

/**
 * 画像可替代完整探针的判据。
 *
 * 只看「这份画像属于这台服务器、这套插件、这个平台，且不是被反证过」：
 * 结构版本、身份、插件版本、平台、`stale` 标记。**不含任何有效期**——
 * 时效性不是靠时间闸，而是靠「安全位每次连接都实测」：见
 * `WEBDAV_CAPABILITY_PROFILE_VERSION` 上方的分类说明。
 *
 * `now` 保留在形状里只为诊断与日志；它不参与可判定。
 *
 * 任何读取／解析失败都由调用方折成「没有缓存」。
 */
export function webDavCapabilityProfileUsable(
  profile: WebDavCapabilityProfile | null | undefined,
  check: WebDavCapabilityProfileCheck,
): boolean {
  if (!profile) return false;
  if (profile.version !== WEBDAV_CAPABILITY_PROFILE_VERSION) return false;
  if (profile.stale === true) return false;
  if (profile.identity !== check.identity) return false;
  if (profile.pluginVersion !== check.pluginVersion) return false;
  if (profile.platform !== check.platform) return false;
  return Number.isFinite(Date.parse(profile.probedAt));
}

/**
 * 解析持久化画像。
 *
 * 磁盘内容是不可信输入：只接受已知字段与已知能力位，任何缺项／类型不符都
 * 返回 null（＝没有缓存），绝不把半份画像当成事实。
 */
export function parseWebDavCapabilityProfile(
  raw: unknown,
): WebDavCapabilityProfile | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.version !== WEBDAV_CAPABILITY_PROFILE_VERSION) return null;
  const identity = stringField(record.identity);
  const pluginVersion = stringField(record.pluginVersion);
  const platform = record.platform === "desktop" || record.platform === "mobile"
    ? record.platform
    : null;
  const probedAt = stringField(record.probedAt);
  const verifiedAt = stringField(record.verifiedAt);
  if (
    identity === null
    || pluginVersion === null
    || platform === null
    || probedAt === null
    || verifiedAt === null
  ) {
    return null;
  }
  const capabilities = parseProfileCapabilities(record.capabilities);
  const protocolFacts = parseProfileProtocolFacts(record.protocolFacts);
  const security = parseProfileSecurity(record.security);
  if (!capabilities || !protocolFacts || !security) return null;
  const learnedRaw = record.learnedSinglePutLimitBytes;
  if (learnedRaw !== undefined && (
    typeof learnedRaw !== "number" || !Number.isSafeInteger(learnedRaw) || learnedRaw < 0
  )) return null;
  return {
    version: WEBDAV_CAPABILITY_PROFILE_VERSION,
    identity,
    pluginVersion,
    platform,
    probedAt,
    verifiedAt,
    stale: record.stale === true,
    staleReason: stringField(record.staleReason),
    capabilities,
    protocolFacts,
    security,
    ...(learnedRaw !== undefined ? { learnedSinglePutLimitBytes: learnedRaw } : {}),
  };
}

function stringField(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function boolField(
  record: Record<string, unknown>,
  key: string,
): boolean | null {
  const value = record[key];
  return typeof value === "boolean" ? value : null;
}

function parseProfileCapabilities(raw: unknown): Readonly<ProviderCapabilities> | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const keys = [
    "stableIdentity",
    "conditionalCreate",
    "conditionalUpdate",
    "conditionalDelete",
    "serverSideMove",
    "deltaCursor",
    "folderEntity",
    "contentChecksum",
    "contentVersionToken",
    "versionHistory",
    "recycleBin",
    "rangeDownload",
    "resumableUpload",
  ] as const;
  const parsed: Record<string, boolean> = {};
  for (const key of keys) {
    const value = boolField(record, key);
    if (value === null) return null;
    parsed[key] = value;
  }
  const maxSinglePutBytes = record.maxSinglePutBytes;
  if (typeof maxSinglePutBytes !== "number" || !Number.isFinite(maxSinglePutBytes)) {
    return null;
  }
  return Object.freeze({
    ...(parsed as unknown as Omit<ProviderCapabilities, "maxSinglePutBytes">),
    maxSinglePutBytes,
  });
}

function parseProfileProtocolFacts(
  raw: unknown,
): Readonly<WebDavProtocolFacts> | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const keys = [
    "rootReadable",
    "depthZero",
    "depthOne",
    "depthInfinity",
    "head",
    "etagPresent",
    "weakETag",
    "moveOverwriteReject",
    "moveDestinationEncoding",
    "mkcolSingleLevel",
    "pathEncodingRoundTrip",
    "lockMove",
  ] as const;
  const parsed: Record<string, boolean> = {};
  for (const key of keys) {
    const value = boolField(record, key);
    if (value === null) return null;
    parsed[key] = value;
  }
  const updateStrategy = updateStrategyField(record.updateStrategy);
  const deleteStrategy = deleteStrategyField(record.deleteStrategy);
  if (updateStrategy === null || deleteStrategy === null) return null;
  return Object.freeze({
    ...(parsed as unknown as Omit<
      WebDavProtocolFacts,
      "updateStrategy" | "deleteStrategy"
    >),
    updateStrategy,
    deleteStrategy,
  });
}

function updateStrategyField(value: unknown): WebDavUpdateStrategy | null {
  switch (value) {
    case "if-match":
    case "webdav-if":
    case "lock":
    case "if-unmodified-since":
    case "none":
      return value;
    default:
      return null;
  }
}

function deleteStrategyField(value: unknown): WebDavDeleteStrategy | null {
  switch (value) {
    case "if-match":
    case "webdav-if":
    case "lock":
    case "none":
      return value;
    default:
      return null;
  }
}

function parseProfileSecurity(
  raw: unknown,
): Readonly<WebDavProbeSecurityFacts> | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.clientScheme !== "https" || record.clientAuthentication !== "basic") {
    return null;
  }
  const anonymousRejected = boolField(record, "anonymousRejected");
  if (anonymousRejected === null) return null;
  return Object.freeze({
    clientScheme: "https",
    clientAuthentication: "basic",
    anonymousRejected,
  } as const);
}

export interface WebDavHttpRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: ArrayBuffer;
  readonly deadlineMs: number;
}

export interface WebDavHttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: ArrayBuffer;
}

export type WebDavTransport = (request: WebDavHttpRequest) => Promise<WebDavHttpResponse>;

export type RequestUrlFunction = (params: RequestUrlParam) => Promise<RequestUrlResponse>;

/**
 * 生产传输：`requestUrl({throw:false})` 保留 4xx／5xx 响应体；`requestUrl`
 * 不可中断、整包缓冲，所以本层自建 deadline，超时折成 `status: 0`（网络错误）。
 * 超时后请求可能仍在宿主侧运行，诊断必须如实说明。
 */
export function createRequestUrlWebDavTransport(options: {
  readonly requestUrlFn?: RequestUrlFunction;
} = {}): WebDavTransport {
  const requestUrlFn = options.requestUrlFn ?? requestUrl;
  return async (request: WebDavHttpRequest): Promise<WebDavHttpResponse> => {
    const deadlineMs = Number.isFinite(request.deadlineMs) && request.deadlineMs > 0
      ? request.deadlineMs
      : 60_000;
    const pending = Promise.resolve().then(() =>
      requestUrlFn({
        url: request.url,
        method: request.method,
        headers: { ...request.headers },
        body: request.body,
        throw: false,
      }),
    );
    let timer: TimeoutHandle | undefined;
    const timeout = new Promise<"deadline">((resolve) => {
      timer = compatSetTimeout(() => resolve("deadline"), deadlineMs);
    });
    try {
      const result = await Promise.race([pending, timeout]);
      if (result === "deadline") {
        pending.catch(() => undefined);
        return emptyResponse(0);
      }
      return {
        status: Number.isFinite(result.status) ? result.status : 0,
        headers: result.headers ?? {},
        body: result.arrayBuffer instanceof ArrayBuffer ? result.arrayBuffer : new ArrayBuffer(0),
      };
    } catch {
      return emptyResponse(0);
    } finally {
      if (timer !== undefined) compatClearTimeout(timer);
    }
  };
}

function emptyResponse(status: number): WebDavHttpResponse {
  return { status, headers: {}, body: new ArrayBuffer(0) };
}

/**
 * 探针阶段：只用于告诉用户「现在在做哪一步」（2026-11-29 用户要求）。
 *
 * 粒度刻意是**整段**而非逐请求：一次完整探针约 63 次 HTTP 请求，逐请求报数
 * 只会变成滚屏噪音；用户要知道的是「还在动、还差几步」。
 *
 * 两组阶段对应两条**不同长度**的流程，编号互不沿用：
 * - `root`…`cleanup`：完整探针（首次配置），界面写「(2/6)」；
 * - `reuse:verify`／`reuse:done`：命中画像后的安全复核（约 24 次请求），
 *   界面写「正在复核上次已测过的服务器…」。
 *
 * 不复用同一套编号是因为：让复用显示「1/6→6/6」会像跳步或漏测，而它本来就
 * 只做五项安全位的确认，不该假装自己在走完整流程。
 */
export type WebDavProbeStage =
  | "root"
  | "depth"
  | "etag"
  | "move"
  | "mkcol"
  | "encoding"
  | "cleanup"
  | "reuse:verify"
  | "reuse:done";

interface WebDavProbeConfig {
  /** 服务器 origin；若 URL 自带路径且未给 `rootPath`，该路径作为集合根。 */
  readonly endpoint: string;
  /** 远端根集合路径；缺省取 endpoint 的 pathname。 */
  readonly rootPath?: string;
  readonly credentials: WebDavCredentials;
  readonly transport: WebDavTransport;
  readonly requestDeadlineMs?: number;
  /** 宿主平台；只影响 `maxSinglePutBytes` 的静态能力位，缺省桌面。 */
  readonly platform?: WebDavPlatform;
  readonly now?: () => Date;
  readonly randomSuffix?: () => string;
  /**
   * 上次持久化的能力画像。身份／插件版本／平台／TTL 全部命中且未标 stale
   * 时只跑安全子集复核（mini-probe）；否则跑完整探针。
   */
  readonly cachedProfile?: WebDavCapabilityProfile | null;
  /** 插件版本；参与画像校验。缺省空串（只与同样缺省的调用方匹配）。 */
  readonly pluginVersion?: string;
  /**
   * 阶段回调。进入某个阶段**之前**触发一次；不参与任何判定，回调抛错也不
   * 影响探针本身——展示面出错不能把「界面没刷新」变成「服务器探测失败」。
   */
  readonly onStage?: (stage: WebDavProbeStage) => void;
}

interface ProbeState {
  anonymousRejected: boolean;
  rootReadable: boolean;
  depthZero: boolean;
  depthOne: boolean;
  depthInfinity: boolean;
  head: boolean;
  conditionalCreate: boolean;
  conditionalUpdate: boolean;
  conditionalDelete: boolean;
  updateStrategy: WebDavUpdateStrategy;
  deleteStrategy: WebDavDeleteStrategy;
  lockMove: boolean;
  etagPresent: boolean;
  weakETag: boolean;
  serverSideMove: boolean;
  moveSupported: boolean;
  moveOverwriteReject: boolean;
  moveDestinationEncoding: boolean;
  mkcolSingleLevel: boolean;
  pathEncodingRoundTrip: boolean;
}

interface ProbeContext {
  readonly baseUrl: string;
  readonly rootPath: string;
  readonly authorization: string;
  readonly transport: WebDavTransport;
  readonly deadlineMs: number;
  readonly prefix: string;
  readonly prefixPath: string;
  readonly created: string[];
  readonly observations: WebDavProbeObservation[];
  /** Any request exhausted its retries while still failing transiently. */
  transientFailure: boolean;
  /**
   * Cleanup and residual checks run after the capability facts are fixed;
   * their transient failures must not turn a conclusive `false` into
   * "uncertain".
   */
  trackTransientFailures: boolean;
  /** Clock for `Retry-After` parsing; production is the wall clock. */
  readonly now: () => Date;
}

interface PropfindResult {
  readonly response: WebDavHttpResponse;
  readonly entries: WebDavMultiStatusEntry[];
  readonly error: string | null;
}

interface SendOptions {
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: ArrayBuffer;
  /** 仅用于「服务端是否拒绝匿名」观测；正常探针请求一律带 Basic。 */
  readonly includeAuthorization?: boolean;
  /** 预期会出现的瞬态状态（如锁拒绝 423）：不重试，也不记 ctx.transientFailure。 */
  readonly expectedFailureStatuses?: readonly number[];
}

const FIRST_BODY = "easysync-webdav-probe-v1";
const COLLISION_BODY = "easysync-webdav-probe-collision";
const MOVE_SOURCE_BODY = "easysync-webdav-probe-move-source";
const MOVE_TARGET_BODY = "easysync-webdav-probe-move-target";
const DATE_STALE_BODY = "easysync-webdav-probe-date-stale";
const DATE_FRESH_BODY = "easysync-webdav-probe-date-fresh";
const PROBE_REQUEST_DEADLINE_MS = 30_000;
/**
 * If-Unmodified-Since 只有 HTTP-date 的秒级精度。使用旧 Last-Modified 当条件
 * 之前先等过它所在的那一秒，重新读到的 ETag/Last-Modified 仍与期望一致，之后
 * 任何新写入的时间戳才会严格晚于条件值。客户端写入与探针共用同一常数。
 */
export const WEBDAV_DATE_PRECONDITION_SETTLE_MS = 1_100;

/**
 * 逐会话探针。任何一步失败都只降级对应能力并留下 observation，不中断整组；
 * 探针对象在 `finally` 中尽力清理，清理后复扫一次根集合确认没有残留。
 *
 * 有可用画像时只跑安全子集复核（条件创建／条件更新／强 ETag）；复核结果与
 * 画像冲突、或复核本身跑不起来时，退回完整探针并用新结果替换画像。
 */
export async function probeWebDavCapabilities(
  config: WebDavProbeConfig,
): Promise<WebDavProbeResult> {
  const endpointUrl = assertWebDavProbeSecurity(config.endpoint, config.credentials);
  const rootPath = normalizeWebDavPath(
    config.rootPath !== undefined
      ? config.rootPath
      : decodeWebDavHref(endpointUrl.pathname === "" ? "/" : endpointUrl.pathname, endpointUrl.origin),
  );
  const platform = config.platform ?? "desktop";
  const pluginVersion = config.pluginVersion ?? "";
  const identity = buildWebDavCapabilityIdentity({
    endpoint: config.endpoint,
    rootPath,
    username: config.credentials.username,
  });
  // 前缀先算出来再进 ctx：`ProbeContext` 是只读视图，不在构造后回写字段
  // （清理与残留复扫都按 `prefixPath` 判归属，写错一次就会漏清探针对象）。
  const prefix = `.easy-sync-probe-${
    config.randomSuffix ? config.randomSuffix() : randomSuffix()
  }`;
  const ctx: ProbeContext = {
    baseUrl: endpointUrl.origin,
    rootPath,
    authorization: buildWebDavBasicAuthorization(
      config.credentials.username,
      config.credentials.password,
    ),
    transport: config.transport,
    deadlineMs: Number.isFinite(config.requestDeadlineMs) && (config.requestDeadlineMs ?? 0) > 0
      ? (config.requestDeadlineMs as number)
      : PROBE_REQUEST_DEADLINE_MS,
    prefix,
    prefixPath: joinWebDavPath(rootPath, prefix),
    created: [],
    observations: [],
    transientFailure: false,
    trackTransientFailures: true,
    now: config.now ?? (() => new Date()),
  };

  const cached = webDavCapabilityProfileUsable(config.cachedProfile, {
    identity,
    pluginVersion,
    platform,
    now: config.now ? config.now() : new Date(),
  })
    ? config.cachedProfile ?? null
    : null;
  if (cached) {
    // 复用路径只跑安全子集（五项安全位，约 24 次请求）。它**不是**完整流程
    // 的子集编号：如果沿用 1/6→6/6，用户会看到「1/6」立刻跳到「6/6」，
    // 像是跳步或漏测。所以这里报独立的复用阶段，由界面翻成「正在复核上次
    // 已测过的服务器…」，与完整流程的六段区分开。
    notifyStage(config, "reuse:verify");
    const verified = await probeSafetySubset(ctx, cached, config.now ?? (() => new Date()));
    if (verified) {
      notifyStage(config, "reuse:done");
      return verified;
    }
    // 复核失败 → 回落完整探针，阶段从这里重新按完整流程报。完整探针是一次
    // 全新的证据采集：小探针的瞬态失败与观察记录不得泄漏进它的 uncertain /
    // stale 判定（否则一次小探针抖动会让完整探针的成功结论也被标成待确认）。
    ctx.transientFailure = false;
    ctx.trackTransientFailures = true;
    ctx.observations.length = 0;
  }
  return await probeFullCapabilities(ctx, config, {
    identity,
    pluginVersion,
    platform,
  });
}

/**
 * 阶段通知：绝不让展示面影响探测。
 *
 * 回调由界面提供（弹窗状态行）；它自己抛错时吞掉——「界面没刷新」不是
 * 「连接测试失败」，两者混在一起会让一个纯显示 bug 变成用户以为服务器坏了。
 */
function notifyStage(config: WebDavProbeConfig, stage: WebDavProbeStage): void {
  if (!config.onStage) return;
  try {
    config.onStage(stage);
  } catch {
    // 展示面异常一律忽略。
  }
}

interface ProfileStamp {
  readonly identity: string;
  readonly pluginVersion: string;
  readonly platform: WebDavPlatform;
}

/** 完整探针；结果构成一份新的画像（`stale=false`）。 */
async function probeFullCapabilities(
  ctx: ProbeContext,
  config: WebDavProbeConfig,
  stamp: ProfileStamp,
): Promise<WebDavProbeResult> {
  const state: ProbeState = {
    anonymousRejected: false,
    rootReadable: false,
    depthZero: false,
    depthOne: false,
    depthInfinity: false,
    head: false,
    conditionalCreate: false,
    conditionalUpdate: false,
    conditionalDelete: false,
    updateStrategy: "none",
    deleteStrategy: "none",
    lockMove: false,
    etagPresent: false,
    weakETag: false,
    serverSideMove: false,
    moveSupported: false,
    moveOverwriteReject: false,
    moveDestinationEncoding: false,
    mkcolSingleLevel: false,
    pathEncodingRoundTrip: false,
  };

  try {
    notifyStage(config, "root");
    await runRootChecks(ctx, state);
    if (state.rootReadable) {
      notifyStage(config, "etag");
      await runEtagChecks(ctx, state);
      notifyStage(config, "move");
      await runMoveChecks(ctx, state);
      if (state.updateStrategy === "lock") {
        const lockMove = await tryLockMoveProbe(ctx);
        state.lockMove = lockMove.applied;
        record(ctx, "move:lock", "exclusive write lock refuses MOVE without its token, accepts the token MOVE, and releases", lockMove.observed, lockMove.applied);
      }
      notifyStage(config, "mkcol");
      await runMkcolChecks(ctx, state);
      notifyStage(config, "encoding");
      await runEncodingChecks(ctx, state);
    }
  } finally {
    // Residual cleanup happens after every capability fact is already fixed;
    // its own transient failures must not widen the uncertainty set.
    ctx.trackTransientFailures = false;
    await cleanupProbeResources(ctx);
  }

  if (state.rootReadable) {
    notifyStage(config, "cleanup");
    await recordResiduals(ctx);
  }

  const capabilities = Object.freeze({
    ...webdavCapabilities(config.platform),
    conditionalCreate: state.conditionalCreate,
    conditionalUpdate: state.conditionalUpdate,
    conditionalDelete: state.conditionalDelete,
    serverSideMove: state.serverSideMove,
  });
  const protocolFacts = Object.freeze({
    rootReadable: state.rootReadable,
    depthZero: state.depthZero,
    depthOne: state.depthOne,
    depthInfinity: state.depthInfinity,
    head: state.head,
    etagPresent: state.etagPresent,
    weakETag: state.weakETag,
    moveOverwriteReject: state.moveOverwriteReject,
    moveDestinationEncoding: state.moveDestinationEncoding,
    mkcolSingleLevel: state.mkcolSingleLevel,
    pathEncodingRoundTrip: state.pathEncodingRoundTrip,
    updateStrategy: state.updateStrategy,
    deleteStrategy: state.deleteStrategy,
    lockMove: state.lockMove,
  });
  const security = Object.freeze({
    clientScheme: "https",
    clientAuthentication: "basic",
    anonymousRejected: state.anonymousRejected,
  } as const);
  const probedAt = (config.now ? config.now() : new Date()).toISOString();
  const uncertainCapabilities = ctx.transientFailure
    ? WEBDAV_PROBED_CAPABILITIES.filter((key) => !capabilities[key])
    : [];
  return {
    capabilities,
    protocolFacts,
    security,
    observations: [...ctx.observations],
    probedAt,
    uncertainCapabilities,
    inconclusive: ctx.transientFailure && !state.rootReadable,
    profile: Object.freeze({
      version: WEBDAV_CAPABILITY_PROFILE_VERSION,
      identity: stamp.identity,
      pluginVersion: stamp.pluginVersion,
      platform: stamp.platform,
      probedAt,
      verifiedAt: probedAt,
      // A probe that could not prove a bit (network gap) must not be reused
      // across startups as if the server had said "unsupported".
      stale: uncertainCapabilities.length > 0,
      staleReason: uncertainCapabilities.length > 0
        ? "transient-uncertainty"
        : null,
      capabilities,
      protocolFacts,
      security,
    }),
    profileMode: "full",
  };
}

interface SafetyProbeState {
  /** 第一步 create-only PUT 是否真的执行成功；false＝复核跑不起来。 */
  ran: boolean;
  conditionalCreate: boolean;
  conditionalUpdate: boolean;
  updateStrategy: WebDavUpdateStrategy;
  deleteStrategy: WebDavDeleteStrategy;
  lockMove: boolean;
  etagPresent: boolean;
  weakETag: boolean;
  /** null＝没有强 ETag，无法观测内容变化是否换 ETag。 */
  etagChangesWithContent: boolean | null;
  /**
   * 服务端移动 + 拒绝覆盖（2026-11-29 修正）。
   *
   * **这是安全位，不是观测事实**：`createFile` 在 `conditionalCreate=false`
   * 的服务器（坚果云画像）上完全依赖它；`moveFile` 更是无条件依赖它。
   * 曾经它只存在于缓存里，配合「过期降级为 false」会让这类服务器直接
   * 变成「连新文件都传不上去」。现在每次连接都实测。
   */
  movedOverwriteRejected: boolean;
  moveSupported: boolean;
  /** 条件删除（`If-Match` 在 DELETE 上被尊重）。同样每次实测。 */
  conditionalDelete: boolean;
  /** 复核是否真的跑到了「移动」这一段（前面的步骤失败则没有）。 */
  moveChecked: boolean;
  /** 复核是否真的跑到了「条件删除」这一段。 */
  deleteChecked: boolean;
}

/**
 * 安全子集复核（mini-probe）。
 *
 * 验证**全部会决定写法的安全事实**，只有纯观测事实才取自画像：
 * 1. 条件创建：`If-None-Match: *` 能建、第二次创建被 412/409 拒绝且旧字节未变；
 * 2. 条件更新：`If-Match: <当前 ETag>` 能写、陈旧 ETag 被 412 拒绝
 *    （只认 RFC 4918 `If` 的服务器按同一条回退路径复核）；
 * 3. 强 ETag：ETag 存在、不是 `W/`，且内容变化后 ETag 随之变化；
 * 4. 服务端移动 + 拒绝覆盖：目标是新名字时 MOVE 成功、目标已存在时被拒且
 *    目标字节未变（2026-11-29 补：这一项曾被误当观测事实）；
 * 5. 条件删除：DELETE 上的陈旧 `If-Match` 被拒（同样曾被误当观测事实）。
 *
 * 返回 null 表示「不能只靠画像」——复核跑不起来、任一安全位未真正测到（例如
 * 检查被瞬态失败打断）、或结果与画像冲突——调用方必须退回完整探针；未测出
 * 的位不得在 cached 模式下被当成干净的 `false` 持久化。任何分支都先清理探针
 * 对象并复扫残留。
 */
async function probeSafetySubset(
  ctx: ProbeContext,
  cached: WebDavCapabilityProfile,
  now: () => Date,
): Promise<WebDavProbeResult | null> {
  const state: SafetyProbeState = {
    ran: false,
    conditionalCreate: false,
    conditionalUpdate: false,
    updateStrategy: "none",
    deleteStrategy: "none",
    lockMove: false,
    etagPresent: false,
    weakETag: false,
    etagChangesWithContent: null,
    movedOverwriteRejected: false,
    moveSupported: false,
    conditionalDelete: false,
    moveChecked: false,
    deleteChecked: false,
  };
  let transientDuringChecks = false;
  try {
    await runSafetyChecks(ctx, state);
  } finally {
    // Cleanup and the residual scan run after every safety fact is fixed; their
    // own transient failures must not mark the subset inconclusive. Snapshot the
    // safety-phase flag before cleanup clears it.
    ctx.trackTransientFailures = false;
    transientDuringChecks = ctx.transientFailure;
    await cleanupProbeResources(ctx);
  }
  await recordResiduals(ctx);

  if (!state.ran) {
    record(
      ctx,
      "profile:mini-probe",
      "safety subset re-verified against the cached profile",
      "could not run; falling back to the full probe",
      false,
    );
    return null;
  }
  // A safety check that did not complete, or whose stage ended on a transient
  // response, leaves its bit at the fail-closed default even though the server
  // never said "unsupported". Never persist that as a clean `false` under
  // cached-profile mode (`stale=false`, empty uncertain): the cached profile may
  // have said `true`, and a healthy server would then reject every new file with
  // `WebDavUnsafeCreateError`. Fall back to the full probe, which records the
  // unproven bits as uncertain and the profile as `stale`.
  if (!state.moveChecked || !state.deleteChecked || transientDuringChecks) {
    record(
      ctx,
      "profile:mini-probe",
      "every safety check completed without a transient failure",
      [
        state.moveChecked ? null : "move check did not complete",
        state.deleteChecked ? null : "delete check did not complete",
        transientDuringChecks ? "a safety-stage request failed transiently" : null,
      ].filter((part): part is string => part !== null).join("; ")
        + "; falling back to the full probe",
      false,
    );
    return null;
  }
  const mismatch = safetySubsetMismatch(cached, state);
  if (mismatch !== null) {
    record(
      ctx,
      "profile:mini-probe",
      "safety subset matches the cached profile",
      `${mismatch}; falling back to the full probe`,
      false,
    );
    return null;
  }

  // 五条**安全位**全部来自本次实测，一个都不取自缓存——
  // 它们决定文件怎么建、怎么改、怎么移、怎么删，不能靠「上次测过」。
  // 弱 ETag 下条件删除同样不可用（RFC 7232 强比较）。
  const staticCapabilities = webdavCapabilities(cached.platform);
  const capabilities = Object.freeze({
    ...staticCapabilities,
    conditionalCreate: state.conditionalCreate,
    conditionalUpdate: state.conditionalUpdate,
    conditionalDelete: state.conditionalDelete,
    serverSideMove: state.moveSupported,
  });
  // 纯观测事实（Depth、HEAD、MKCOL 单级、编码往返）继续取自画像：它们不进
  // 任何安全判定，只进诊断，所以没有理由每次重测——这也是复用省下的大头。
  const protocolFacts = Object.freeze({
    ...cached.protocolFacts,
    // 本次实测的两项覆盖画像。
    rootReadable: true,
    etagPresent: state.etagPresent,
    weakETag: state.weakETag,
    // 移动拒绝覆盖本次也实测了（与 serverSideMove 同一次 MOVE）。
    moveOverwriteReject: state.movedOverwriteRejected,
    updateStrategy: state.updateStrategy,
    deleteStrategy: state.deleteStrategy,
    lockMove: state.lockMove,
  });
  const verifiedAt = now().toISOString();
  const profile = Object.freeze({
    ...cached,
    verifiedAt,
    stale: false,
    staleReason: null,
    capabilities,
    protocolFacts,
  });
  return {
    capabilities,
    protocolFacts,
    security: cached.security,
    observations: [...ctx.observations],
    probedAt: verifiedAt,
    uncertainCapabilities: [],
    inconclusive: false,
    profile,
    profileMode: "cached",
  };
}

/**
 * 关键位与画像不一致时给出可诊断的原因；一致返回 null。
 *
 * 调用前 `probeSafetySubset` 已确保移动／删除检查真正跑完且安全阶段没有瞬态
 * 失败，所以这里的 `moveChecked`／`deleteChecked` 条件只是防御性保留。
 */
function safetySubsetMismatch(
  cached: WebDavCapabilityProfile,
  state: SafetyProbeState,
): string | null {
  const facts = cached.protocolFacts;
  const capabilities = cached.capabilities;
  if (facts.etagPresent !== state.etagPresent) {
    return `etagPresent ${facts.etagPresent} -> ${state.etagPresent}`;
  }
  if (facts.weakETag !== state.weakETag) {
    return `weakETag ${facts.weakETag} -> ${state.weakETag}`;
  }
  if (capabilities.conditionalCreate !== state.conditionalCreate) {
    return `conditionalCreate ${capabilities.conditionalCreate} -> ${state.conditionalCreate}`;
  }
  if (capabilities.conditionalUpdate !== state.conditionalUpdate) {
    return `conditionalUpdate ${capabilities.conditionalUpdate} -> ${state.conditionalUpdate}`;
  }
  if (facts.updateStrategy !== state.updateStrategy) {
    return `updateStrategy ${facts.updateStrategy} -> ${state.updateStrategy}`;
  }
  // 2026-11-29 修正：这两项是安全位（决定新建与移动能否发生），
  // 与画像不一致说明服务器行为变了、整份画像不可信。
  if (state.moveChecked && capabilities.serverSideMove !== state.moveSupported) {
    return `serverSideMove ${capabilities.serverSideMove} -> ${state.moveSupported}`;
  }
  if (
    state.deleteChecked
    && capabilities.conditionalDelete !== state.conditionalDelete
  ) {
    return `conditionalDelete ${capabilities.conditionalDelete} -> ${state.conditionalDelete}`;
  }
  if (facts.deleteStrategy !== state.deleteStrategy) {
    return `deleteStrategy ${facts.deleteStrategy} -> ${state.deleteStrategy}`;
  }
  if (facts.lockMove !== state.lockMove) {
    return `lockMove ${facts.lockMove} -> ${state.lockMove}`;
  }
  if (state.etagChangesWithContent === false) {
    return "ETag did not change with the content";
  }
  return null;
}

/**
 * mini-probe 的实测主体。与完整探针共用 `tryConditionalUpdate`／`readETag`，
 * 保证两条路径看到的是同一套证据口径。
 */
async function runSafetyChecks(
  ctx: ProbeContext,
  state: SafetyProbeState,
): Promise<void> {
  const basePath = joinWebDavPath(ctx.rootPath, `${ctx.prefix}-base.md`);
  const create = await send(ctx, "PUT", basePath, {
    headers: { "If-None-Match": "*", "Content-Type": "text/plain; charset=utf-8" },
    body: toArrayBuffer(FIRST_BODY),
  });
  if (!isSuccess(create.status)) {
    record(
      ctx,
      "safety:create",
      "201/204 for a fresh create-only PUT",
      `HTTP ${create.status}`,
      false,
    );
    return;
  }
  ctx.created.push(basePath);
  state.ran = true;
  record(ctx, "safety:create", "201/204 for a fresh create-only PUT", `HTTP ${create.status}`, true);

  const collision = await send(ctx, "PUT", basePath, {
    headers: { "If-None-Match": "*", "Content-Type": "text/plain; charset=utf-8" },
    body: toArrayBuffer(COLLISION_BODY),
  });
  if (collision.status === 412) {
    const readBack = await send(ctx, "GET", basePath);
    state.conditionalCreate = readBack.status === 200 && textBody(readBack) === FIRST_BODY;
    record(
      ctx,
      "safety:create-collision",
      "HTTP 412 and the existing bytes unchanged",
      `HTTP ${collision.status}; bytes ${state.conditionalCreate ? "unchanged" : "changed"}`,
      state.conditionalCreate,
    );
  } else {
    state.conditionalCreate = false;
    record(
      ctx,
      "safety:create-collision",
      "HTTP 412",
      `HTTP ${collision.status}; the server accepted the collision write`,
      false,
    );
  }

  const baseETag = await readETag(ctx, basePath);
  state.etagPresent = baseETag !== null;
  state.weakETag = baseETag !== null && isWeakETag(baseETag);
  if (baseETag === null || state.weakETag) {
    state.conditionalUpdate = false;
    record(
      ctx,
      "safety:etag",
      "a strong ETag from PROPFIND",
      baseETag === null ? "missing" : `weak ETag ${baseETag}`,
      false,
    );
    // 「条件更新不可用」是确定结论，但**移动与删除还没测**。这两项与 ETag
    // 强度无关（移动靠 Overwrite: F），不能因为提前返回就当成不支持——
    // 那会让弱 ETag 服务器被误判成「无法安全新建文件」。
    await runSafetyMoveCheck(ctx, state);
    await runSafetyDeleteCheck(ctx, state);
    return;
  }
  record(ctx, "safety:etag", "a strong ETag from PROPFIND", `ETag ${baseETag}`, true);

  const ifMatchUpdate = await tryConditionalUpdate(ctx, basePath, "If-Match", baseETag);
  record(
    ctx,
    "safety:update-stale",
    "HTTP 412 for stale If-Match",
    ifMatchUpdate.staleRejected ? "HTTP 412" : ifMatchUpdate.observed,
    ifMatchUpdate.staleRejected,
  );
  if (ifMatchUpdate.applied) {
    record(ctx, "safety:update-current", "2xx and updated bytes read back", ifMatchUpdate.observed, true);
  }
  state.conditionalUpdate = ifMatchUpdate.applied;
  state.updateStrategy = ifMatchUpdate.applied ? "if-match" : "none";

  // 只认 RFC 4918 If 头的服务器：与完整探针走同一条回退路径。
  if (!state.conditionalUpdate) {
    const fallbackETag = await readETag(ctx, basePath);
    if (fallbackETag === null) {
      record(ctx, "safety:update-rfc4918-if", "ETag from PROPFIND", "no ETag", false);
    } else {
      const ifUpdate = await tryConditionalUpdate(ctx, basePath, "If", fallbackETag);
      state.conditionalUpdate = ifUpdate.applied;
      if (ifUpdate.applied) state.updateStrategy = "webdav-if";
      record(
        ctx,
        "safety:update-rfc4918-if",
        "stale If rejected and current If applies with updated bytes",
        ifUpdate.observed,
        ifUpdate.applied,
      );
    }
  }

  if (!state.conditionalUpdate && !ctx.transientFailure) {
    const lockUpdate = await tryLockConditionalUpdate(ctx, basePath);
    state.conditionalUpdate = lockUpdate.applied;
    if (lockUpdate.applied) state.updateStrategy = "lock";
    record(
      ctx,
      "safety:update-lock",
      "exclusive write lock refuses writes without its token, accepts the token write, and unlocks",
      lockUpdate.observed,
      lockUpdate.applied,
    );
  }

  if (!state.conditionalUpdate && !ctx.transientFailure) {
    const dateUpdate = await tryDateConditionalUpdate(ctx, basePath);
    state.conditionalUpdate = dateUpdate.applied;
    if (dateUpdate.applied) state.updateStrategy = "if-unmodified-since";
    record(
      ctx,
      "safety:update-date",
      "stale If-Unmodified-Since rejected; settled current date applies with changed Last-Modified and ETag; post-write stale date rejected",
      dateUpdate.observed,
      dateUpdate.applied,
    );
  }

  if (state.conditionalUpdate) {
    const updatedETag = await readETag(ctx, basePath);
    const changed = updatedETag !== null
      && updatedETag !== baseETag
      && !isWeakETag(updatedETag);
    state.etagChangesWithContent = changed;
    if (!changed) {
      state.conditionalUpdate = false;
      state.updateStrategy = "none";
    }
    record(
      ctx,
      "safety:etag-change",
      "the ETag changes when the content changes",
      changed
        ? `ETag changed to ${updatedETag}`
        : updatedETag === null
          ? "no ETag after the update"
          : `ETag still ${updatedETag}`,
      changed,
    );
  }

  // ── 4. 服务端移动 + 拒绝覆盖（安全位）────────────────────────────
  //
  // 这一项决定两件事：`createFile` 在无条件创建的服务器上走 staged-MOVE；
  // `moveFile` 无条件依赖它。它曾被归为「观测事实」，配合过期降级会把坚果云
  // 画像的服务器变成「新文件传不上去」。现在每次连接实测。
  await runSafetyMoveCheck(ctx, state);
  if (state.updateStrategy === "lock") {
    const lockMove = await tryLockMoveProbe(ctx);
    state.lockMove = lockMove.applied;
    record(ctx, "safety:move-lock", "exclusive write lock refuses MOVE without its token, accepts the token MOVE, and releases", lockMove.observed, lockMove.applied);
  }
  // ── 5. 条件删除（安全位）────────────────────────────────────────
  //
  // 删除的 `If-Match` 是否被尊重，决定「先复核版本再删」还是「原子条件删」。
  await runSafetyDeleteCheck(ctx, state);
}

/**
 * 移动安全位实测：在探针自己的前缀下建源/目标，先验「目标已存在时被拒且
 * 目标字节未变」，再验「目标不存在时移动成功、源消失、目标出现」。
 *
 * 与完整探针的 `runMoveChecks` 同一套证据口径，但只保留安全位所需的部分
 * （不测编码往返），请求数更少。
 */
async function runSafetyMoveCheck(
  ctx: ProbeContext,
  state: SafetyProbeState,
): Promise<void> {
  const sourcePath = joinWebDavPath(ctx.rootPath, `${ctx.prefix}-s-move-src.md`);
  const targetPath = joinWebDavPath(ctx.rootPath, `${ctx.prefix}-s-move-dst.md`);
  const freshPath = joinWebDavPath(ctx.rootPath, `${ctx.prefix}-s-move-fresh.md`);

  const sourcePut = await send(ctx, "PUT", sourcePath, {
    headers: { "If-None-Match": "*", "Content-Type": "text/plain; charset=utf-8" },
    body: toArrayBuffer(MOVE_SOURCE_BODY),
  });
  if (!isSuccess(sourcePut.status)) {
    // 探针文件都建不出来＝这一步没测成，不是「不支持」。不标 checked。
    state.moveSupported = false;
    state.movedOverwriteRejected = false;
    record(ctx, "safety:move-setup", "2xx for the MOVE source PUT", `HTTP ${sourcePut.status}`, false);
    return;
  }
  ctx.created.push(sourcePath);

  const targetPut = await send(ctx, "PUT", targetPath, {
    headers: { "If-None-Match": "*", "Content-Type": "text/plain; charset=utf-8" },
    body: toArrayBuffer(MOVE_TARGET_BODY),
  });
  if (!isSuccess(targetPut.status)) {
    state.moveSupported = false;
    state.movedOverwriteRejected = false;
    record(ctx, "safety:move-setup", "2xx for the MOVE target PUT", `HTTP ${targetPut.status}`, false);
    return;
  }
  ctx.created.push(targetPath);
  const blocked = await send(ctx, "MOVE", sourcePath, {
    headers: { Destination: buildWebDavUrl(ctx.baseUrl, targetPath), Overwrite: "F" },
  });
  // 412 是 RFC 4918；坚果云用 409 表达同一拒绝。两者都必须回读目标字节。
  if (blocked.status === 412 || blocked.status === 409) {
    const targetRead = await send(ctx, "GET", targetPath);
    const unchanged = targetRead.status === 200 && textBody(targetRead) === MOVE_TARGET_BODY;
    state.movedOverwriteRejected = unchanged;
    record(
      ctx,
      "safety:move-overwrite",
      "HTTP 412/409 and the destination bytes unchanged",
      `HTTP ${blocked.status}; destination ${unchanged ? "unchanged" : "was modified"}`,
      unchanged,
    );
  } else if (isMoveSuccess(blocked.status)) {
    // 服务器忽略了 Overwrite: F——目标被改写。`serverSideMove` 在本仓的语义是
    // 「MOVE 可用**且**拒绝覆盖被证实」（完整探针同样把两者绑在一起，见
    // `runMoveChecks`），因为它是 `createFile` 的「安全新建」原语：只证明能
    // 移动、不证明不覆盖，就不足以安全地新建文件。所以这里判不支持。
    state.movedOverwriteRejected = false;
    state.moveSupported = false;
    state.moveChecked = true;
    record(
      ctx,
      "safety:move-overwrite",
      "HTTP 412/409 when the destination exists",
      `HTTP ${blocked.status}; Overwrite: F was ignored`,
      false,
    );
    removeCreated(ctx, sourcePath);
    return;
  } else {
    state.movedOverwriteRejected = false;
    state.moveSupported = false;
    state.moveChecked = true;
    record(
      ctx,
      "safety:move-overwrite",
      "HTTP 412/409 when the destination exists",
      `HTTP ${blocked.status}`,
      false,
    );
    return;
  }
  if (!state.movedOverwriteRejected) {
    // 目标被改写：移动不能作为安全新建原语。
    state.moveSupported = false;
    state.moveChecked = true;
    return;
  }

  const applied = await send(ctx, "MOVE", sourcePath, {
    headers: { Destination: buildWebDavUrl(ctx.baseUrl, freshPath), Overwrite: "F" },
  });
  const movedOk = isMoveSuccess(applied.status);
  if (movedOk) {
    ctx.created.push(freshPath);
    removeCreated(ctx, sourcePath);
  }
  const oldGone = movedOk && await isResourceAbsent(ctx, sourcePath);
  const freshRead = movedOk ? await propfind(ctx, freshPath, "0") : null;
  const newThere = freshRead !== null
    && freshRead.response.status === 207
    && freshRead.error === null
    && findPresentEntry(freshRead, freshPath) !== undefined;
  state.moveSupported = movedOk && oldGone && newThere;
  state.moveChecked = true;
  record(
    ctx,
    "safety:move-applied",
    "2xx, source absent and destination present",
    `HTTP ${applied.status}; source ${oldGone ? "absent" : "still present"}; destination ${
      newThere ? "present" : "missing"
    }`,
    state.moveSupported,
  );
}

/**
 * 条件删除安全位实测：陈旧 `If-Match` 必须被 412 拒绝，当前 ETag 能删掉。
 *
 * 建一个独立对象做（不能复用上面那些还要继续用的探针文件）。
 * 服务器没有强 ETag 时直接判 false——没有 ETag 就没有条件删除。
 */
async function runSafetyDeleteCheck(
  ctx: ProbeContext,
  state: SafetyProbeState,
): Promise<void> {
  if (!state.etagPresent || state.weakETag) {
    // 没有强 ETag 就没有 If-Match 可构造：结论确定为「不支持」，且是**实测过**
    // 的确定结论（ETag 强度本身就是本次实测的）。所以这里可以标 checked。
    state.conditionalDelete = false;
    state.deleteChecked = true;
    record(
      ctx,
      "safety:delete",
      "a strong ETag to build If-Match from",
      state.etagPresent ? "weak ETag only" : "no ETag",
      false,
    );
    return;
  }
  const path = joinWebDavPath(ctx.rootPath, `${ctx.prefix}-s-del.md`);
  const put = await send(ctx, "PUT", path, {
    headers: { "If-None-Match": "*", "Content-Type": "text/plain; charset=utf-8" },
    body: toArrayBuffer("easysync-safety-delete"),
  });
  if (!isSuccess(put.status)) {
    // 探针对象建不出来＝这一步**没测成**，不是「不支持」。不标 checked，
    // 让冲突判定跳过它，而不是拿 false 去和画像比对。
    state.conditionalDelete = false;
    record(ctx, "safety:delete", "2xx for the DELETE probe PUT", `HTTP ${put.status}`, false);
    return;
  }
  ctx.created.push(path);
  const eTag = await readETag(ctx, path);
  if (eTag === null) {
    state.conditionalDelete = false;
    state.deleteChecked = true;
    record(ctx, "safety:delete", "ETag from PROPFIND", "no ETag", false);
    return;
  }
  const result = await tryConditionalDelete(ctx, path, "If-Match", eTag);
  if (result.staleRejected && result.deleted) {
    state.conditionalDelete = true;
    state.deleteStrategy = "if-match";
    state.deleteChecked = true;
    record(
      ctx,
      "safety:delete",
      "HTTP 412 for stale If-Match, then deleted with the current one",
      result.observed,
      true,
    );
    removeCreated(ctx, path);
    return;
  }
  record(
    ctx,
    "safety:delete",
    "HTTP 412 for stale If-Match, then deleted with the current one",
    result.observed,
    false,
  );
  if (result.deleted || await isResourceAbsent(ctx, path)) {
    removeCreated(ctx, path);
  }

  // 只认 RFC 4918 If 头的服务器：换一个独立对象重测，不能用已删掉的那个。
  const ifPath = joinWebDavPath(ctx.rootPath, `${ctx.prefix}-s-if-del.md`);
  const ifPut = await send(ctx, "PUT", ifPath, {
    headers: { "If-None-Match": "*", "Content-Type": "text/plain; charset=utf-8" },
    body: toArrayBuffer("easysync-safety-delete"),
  });
  if (!isSuccess(ifPut.status)) {
    state.conditionalDelete = false;
    state.deleteChecked = true;
    record(ctx, "safety:delete-rfc4918-if", "2xx for the DELETE probe PUT", `HTTP ${ifPut.status}`, false);
    return;
  }
  ctx.created.push(ifPath);
  const ifETag = await readETag(ctx, ifPath);
  if (ifETag === null) {
    state.conditionalDelete = false;
    state.deleteChecked = true;
    record(ctx, "safety:delete-rfc4918-if", "ETag from PROPFIND", "no ETag", false);
    return;
  }
  const ifResult = await tryConditionalDelete(ctx, ifPath, "If", ifETag);
  state.conditionalDelete = ifResult.deleted;
  state.deleteStrategy = ifResult.deleted ? "webdav-if" : "none";
  state.deleteChecked = true;
  record(
    ctx,
    "safety:delete-rfc4918-if",
    "stale If rejected and current If deletes; PROPFIND confirms absence",
    ifResult.observed,
    ifResult.deleted,
  );
  if (ifResult.deleted || await isResourceAbsent(ctx, ifPath)) {
    removeCreated(ctx, ifPath);
  }
  if (!state.conditionalDelete && !ctx.transientFailure) {
    const lockDeletePath = joinWebDavPath(ctx.rootPath, `${ctx.prefix}-s-lock-del.md`);
    const createLockDelete = await send(ctx, "PUT", lockDeletePath, {
      headers: { "If-None-Match": "*", "Content-Type": "text/plain; charset=utf-8" },
      body: toArrayBuffer("easysync-webdav-probe-lock-delete"),
    });
    if (!isSuccess(createLockDelete.status)) {
      state.conditionalDelete = false;
      state.deleteChecked = true;
      record(ctx, "safety:delete-lock", "2xx for the LOCK delete probe PUT", `HTTP ${createLockDelete.status}`, false);
      return;
    }
    ctx.created.push(lockDeletePath);
    const lockDelete = await tryLockConditionalDelete(ctx, lockDeletePath);
    state.conditionalDelete = lockDelete.applied;
    state.deleteStrategy = lockDelete.applied ? "lock" : "none";
    state.deleteChecked = true;
    record(
      ctx,
      "safety:delete-lock",
      "LOCK, DELETE without token refused 423, token DELETE removes the resource",
      lockDelete.observed,
      lockDelete.applied,
    );
    if (lockDelete.applied || await isResourceAbsent(ctx, lockDeletePath)) {
      removeCreated(ctx, lockDeletePath);
    }
  }
}

async function runRootChecks(ctx: ProbeContext, state: ProbeState): Promise<void> {
  const anonymous = await send(ctx, "PROPFIND", ctx.rootPath, {
    headers: {
      Depth: "0",
      "Content-Type": "application/xml; charset=utf-8",
      Accept: "application/xml",
    },
    body: toArrayBuffer(WEBDAV_PROPFIND_BODY),
    includeAuthorization: false,
  });
  state.anonymousRejected = anonymous.status === 401 || anonymous.status === 403;
  record(
    ctx,
    "auth:anonymous",
    "HTTP 401/403 without Authorization",
    `HTTP ${anonymous.status}`,
    state.anonymousRejected,
  );

  const root = await propfind(ctx, ctx.rootPath, "0");
  if (root.response.status !== 207) {
    record(
      ctx,
      "propfind:root",
      "HTTP 207 Multistatus",
      `HTTP ${root.response.status}`,
      false,
    );
    return;
  }
  if (root.error !== null) {
    record(ctx, "propfind:root", "parse 207 multistatus", root.error, false);
    return;
  }
  const rootEntry = root.entries.find((entry) => entry.path === ctx.rootPath) ?? root.entries[0];
  state.rootReadable = rootEntry !== undefined
    && entryIsPresent(rootEntry)
    && rootEntry.isCollection;
  record(
    ctx,
    "propfind:root",
    "HTTP 207 with a collection response",
    rootEntry === undefined
      ? "207 with no response entries"
      : `207; ${rootEntry.isCollection ? "collection" : "not a collection"}`,
    state.rootReadable,
  );
  if (!state.rootReadable) return;

  await runDepthChecks(ctx, state);
}

/**
 * Depth 用探针自己的三层小树做差分，而不是数用户根集合的条数：
 *
 * - Depth 0 必须恰好返回 1 条（探针集合自身）；
 * - Depth 1 必须恰好返回 3 条（集合＋两个直接子项），且不包含嵌套文件；
 * - Depth infinity 必须返回 4 条并包含嵌套文件。
 *
 * 这样服务器静默忽略或截断 Depth、或每次只返回同一份根时，三项都会失败；
 * 同时避免对用户根做 `Depth: infinity` 全量遍历（§13.7 的内存／超时风险）。
 */
async function runDepthChecks(ctx: ProbeContext, state: ProbeState): Promise<void> {
  const depthRoot = joinWebDavPath(ctx.rootPath, `${ctx.prefix}-depth`);
  const depthChild = joinWebDavPath(depthRoot, "child");
  const depthFile = joinWebDavPath(depthRoot, "direct.md");
  const depthNested = joinWebDavPath(depthChild, "nested.md");
  const fileHeaders = {
    "If-None-Match": "*",
    "Content-Type": "text/plain; charset=utf-8",
  };

  const rootMkcol = await send(ctx, "MKCOL", depthRoot);
  if (rootMkcol.status !== 201) {
    record(ctx, "depth:setup", "MKCOL probe collection returns 201", `HTTP ${rootMkcol.status}`, false);
    return;
  }
  ctx.created.push(depthRoot);

  const childMkcol = await send(ctx, "MKCOL", depthChild);
  if (childMkcol.status !== 201) {
    record(ctx, "depth:setup", "MKCOL child collection returns 201", `HTTP ${childMkcol.status}`, false);
    return;
  }
  ctx.created.push(depthChild);

  const directPut = await send(ctx, "PUT", depthFile, {
    headers: fileHeaders,
    body: toArrayBuffer("easysync-depth-direct"),
  });
  if (!isSuccess(directPut.status)) {
    record(ctx, "depth:setup", "PUT direct file returns 2xx", `HTTP ${directPut.status}`, false);
    return;
  }
  ctx.created.push(depthFile);

  const nestedPut = await send(ctx, "PUT", depthNested, {
    headers: fileHeaders,
    body: toArrayBuffer("easysync-depth-nested"),
  });
  if (!isSuccess(nestedPut.status)) {
    record(ctx, "depth:setup", "PUT nested file returns 2xx", `HTTP ${nestedPut.status}`, false);
    return;
  }
  ctx.created.push(depthNested);

  const zero = await propfind(ctx, depthRoot, "0");
  const zeroEntry = zero.response.status === 207
    ? zero.entries.find((entry) => entry.path === depthRoot) ?? zero.entries[0]
    : undefined;
  const zeroOk = zero.response.status === 207
    && zero.error === null
    && zero.entries.length === 1
    && zeroEntry !== undefined
    && zeroEntry.path === depthRoot
    && entryIsPresent(zeroEntry)
    && zeroEntry.isCollection;
  state.depthZero = zeroOk;
  record(
    ctx,
    "depth:0",
    "exactly one response: the probe collection",
    describeDepth(zero),
    zeroOk,
  );

  const one = await propfind(ctx, depthRoot, "1");
  const onePaths = new Set(one.response.status === 207 ? one.entries.map((entry) => entry.path) : []);
  const oneOk = one.response.status === 207
    && one.error === null
    && one.entries.length === 3
    && one.entries.every(entryIsPresent)
    && onePaths.has(depthRoot)
    && onePaths.has(depthChild)
    && onePaths.has(depthFile)
    && !onePaths.has(depthNested);
  state.depthOne = zeroOk && oneOk;
  record(
    ctx,
    "depth:1",
    "exactly the collection plus its two direct children",
    describeDepth(one),
    oneOk,
  );

  const infinity = await propfind(ctx, depthRoot, "infinity");
  const infinityPaths = new Set(
    infinity.response.status === 207 ? infinity.entries.map((entry) => entry.path) : [],
  );
  const infinityOk = infinity.response.status === 207
    && infinity.error === null
    && infinity.entries.length === 4
    && infinity.entries.every(entryIsPresent)
    && infinityPaths.has(depthRoot)
    && infinityPaths.has(depthChild)
    && infinityPaths.has(depthFile)
    && infinityPaths.has(depthNested);
  state.depthInfinity = state.depthOne && infinityOk;
  record(
    ctx,
    "depth:infinity",
    "includes the nested descendant",
    describeDepth(infinity),
    infinityOk,
  );
}

function describeDepth(result: PropfindResult): string {
  if (result.error !== null) return `207 parse error: ${result.error}`;
  if (result.response.status !== 207) return `HTTP ${result.response.status}`;
  const paths = result.entries.map((entry) => entry.path).join(", ");
  return `HTTP 207; ${result.entries.length} response(s): ${paths || "(none)"}`;
}

async function runEtagChecks(ctx: ProbeContext, state: ProbeState): Promise<void> {
  const basePath = joinWebDavPath(ctx.rootPath, `${ctx.prefix}-base.md`);

  const create = await send(ctx, "PUT", basePath, {
    headers: { "If-None-Match": "*", "Content-Type": "text/plain; charset=utf-8" },
    body: toArrayBuffer(FIRST_BODY),
  });
  if (!isSuccess(create.status)) {
    record(
      ctx,
      "conditionalCreate:first",
      "201/204 for a fresh create-only PUT",
      `HTTP ${create.status}`,
      false,
    );
    return;
  }
  // 只有创建成功才登记清理，避免碰巧占用同一路径的用户对象。
  ctx.created.push(basePath);
  record(ctx, "conditionalCreate:first", "201/204 for a fresh create-only PUT", `HTTP ${create.status}`, true);

  const head = await send(ctx, "HEAD", basePath);
  const headLength = headerValue(head.headers, "content-length");
  state.head = head.status === 200 && headLength === String(FIRST_BODY.length);
  record(
    ctx,
    "head",
    "HEAD 200 with the created Content-Length",
    `HTTP ${head.status}; length ${headLength ?? "missing"}`,
    state.head,
  );

  const collision = await send(ctx, "PUT", basePath, {
    headers: { "If-None-Match": "*", "Content-Type": "text/plain; charset=utf-8" },
    body: toArrayBuffer(COLLISION_BODY),
  });
  if (collision.status === 412) {
    const readBack = await send(ctx, "GET", basePath);
    const unchanged = readBack.status === 200 && textBody(readBack) === FIRST_BODY;
    state.conditionalCreate = unchanged;
    record(
      ctx,
      "conditionalCreate:collision",
      "HTTP 412 and the existing bytes unchanged",
      `HTTP ${collision.status}; bytes ${unchanged ? "unchanged" : "changed"}`,
      unchanged,
    );
  } else {
    state.conditionalCreate = false;
    record(
      ctx,
      "conditionalCreate:collision",
      "HTTP 412",
      `HTTP ${collision.status}; the server accepted the collision write`,
      false,
    );
  }

  const baseETag = await readETag(ctx, basePath);
  state.etagPresent = baseETag !== null;
  if (baseETag === null) {
    record(ctx, "etag:present", "getetag present", "missing", false);
    return;
  }
  state.weakETag = isWeakETag(baseETag);
  if (state.weakETag) {
    state.conditionalUpdate = false;
    state.conditionalDelete = false;
    record(
      ctx,
      "conditionalUpdate:weak-etag",
      "weak ETag disables If-Match (RFC 7232 strong comparison)",
      `ETag ${baseETag}`,
      true,
    );
    record(
      ctx,
      "conditionalDelete:weak-etag",
      "weak ETag disables If-Match (RFC 7232 strong comparison)",
      `ETag ${baseETag}`,
      true,
    );
    return;
  }

  const ifMatchUpdate = await tryConditionalUpdate(ctx, basePath, "If-Match", baseETag);
  record(
    ctx,
    "conditionalUpdate:stale",
    "HTTP 412 for stale If-Match",
    ifMatchUpdate.staleRejected ? "HTTP 412" : ifMatchUpdate.observed,
    ifMatchUpdate.staleRejected,
  );
  if (ifMatchUpdate.staleRejected) {
    record(
      ctx,
      "conditionalUpdate:current",
      "2xx and updated bytes read back",
      ifMatchUpdate.observed,
      ifMatchUpdate.applied,
    );
  }
  state.conditionalUpdate = ifMatchUpdate.applied;
  state.updateStrategy = ifMatchUpdate.applied ? "if-match" : "none";

  // 只认 RFC 4918 If 头的服务器（设计 §13.2、§15.1 的 Nextcloud 场景）：
  // If-Match 没证明成功时，再按 `If: (["etag"])` 构造一次。
  if (!state.conditionalUpdate) {
    const fallbackETag = await readETag(ctx, basePath);
    if (fallbackETag === null) {
      record(ctx, "conditionalUpdate:rfc4918-if", "ETag from PROPFIND", "no ETag", false);
    } else {
      const ifUpdate = await tryConditionalUpdate(ctx, basePath, "If", fallbackETag);
      state.conditionalUpdate = ifUpdate.applied;
      if (ifUpdate.applied) state.updateStrategy = "webdav-if";
      record(
        ctx,
        "conditionalUpdate:rfc4918-if",
        "stale If rejected and current If applies with updated bytes",
        ifUpdate.observed,
        ifUpdate.applied,
      );
    }
  }

  if (!state.conditionalUpdate && !ctx.transientFailure) {
    const lockUpdate = await tryLockConditionalUpdate(ctx, basePath);
    state.conditionalUpdate = lockUpdate.applied;
    if (lockUpdate.applied) state.updateStrategy = "lock";
    record(
      ctx,
      "conditionalUpdate:lock",
      "exclusive write lock refuses writes without its token, accepts the token write, and unlocks",
      lockUpdate.observed,
      lockUpdate.applied,
    );
  }

  if (!state.conditionalUpdate && !ctx.transientFailure) {
    const dateUpdate = await tryDateConditionalUpdate(ctx, basePath);
    state.conditionalUpdate = dateUpdate.applied;
    if (dateUpdate.applied) state.updateStrategy = "if-unmodified-since";
    record(
      ctx,
      "conditionalUpdate:date",
      "stale If-Unmodified-Since rejected; settled current date applies with changed Last-Modified and ETag; post-write stale date rejected",
      dateUpdate.observed,
      dateUpdate.applied,
    );
  }

  // A strong ETag is only a content version token if it actually changes when
  // the content does. The mini-probe already checks this; the full probe must
  // apply the same evidence (W2), otherwise a server that hands out one constant
  // strong ETag forever would still be marked conditionalUpdate/Delete=true:
  // stale If-Match would keep matching newer bytes and stale deletes would
  // remove newer versions. When the post-update ETag did not change, reject
  // both conditional capabilities and skip the delete probe.
  let constantStrongETag: string | null = null;
  if (state.conditionalUpdate) {
    const updatedETag = await readETag(ctx, basePath);
    const changed = updatedETag !== null
      && updatedETag !== baseETag
      && !isWeakETag(updatedETag);
    record(
      ctx,
      "conditionalUpdate:etag-change",
      "the strong ETag changes when the content changes",
      changed
        ? `ETag changed to ${updatedETag}`
        : updatedETag === null
          ? "no ETag after the update"
          : `ETag still ${updatedETag}`,
      changed,
    );
    if (!changed) {
      state.conditionalUpdate = false;
      state.updateStrategy = "none";
      constantStrongETag = updatedETag ?? baseETag;
    }
  }

  if (constantStrongETag !== null) {
    state.conditionalDelete = false;
    record(
      ctx,
      "conditionalDelete:etag-change",
      "the strong ETag changes when the content changes",
      `ETag stayed ${constantStrongETag}; a stale If-Match could still match newer bytes, so conditional delete is unsafe`,
      false,
    );
    return;
  }

  const deleteETag = await readETag(ctx, basePath);
  if (deleteETag !== null) {
    const ifMatchDelete = await tryConditionalDelete(ctx, basePath, "If-Match", deleteETag);
    record(
      ctx,
      "conditionalDelete:stale",
      "HTTP 412 for stale If-Match",
      ifMatchDelete.staleRejected ? "HTTP 412" : ifMatchDelete.observed,
      ifMatchDelete.staleRejected,
    );
    if (ifMatchDelete.staleRejected) {
      record(
        ctx,
        "conditionalDelete:current",
        "204 and PROPFIND confirms absence after a current If-Match",
        ifMatchDelete.observed,
        ifMatchDelete.deleted,
      );
    }
    state.conditionalDelete = ifMatchDelete.deleted;
    state.deleteStrategy = ifMatchDelete.deleted ? "if-match" : "none";
    if (ifMatchDelete.deleted || await isResourceAbsent(ctx, basePath)) {
      removeCreated(ctx, basePath);
    }
  } else {
    record(ctx, "conditionalDelete:current", "ETag from PROPFIND", "no ETag", false);
  }

  if (!state.conditionalDelete) {
    const ifDeletePath = joinWebDavPath(ctx.rootPath, `${ctx.prefix}-if-delete.md`);
    const createIfDelete = await send(ctx, "PUT", ifDeletePath, {
      headers: { "If-None-Match": "*", "Content-Type": "text/plain; charset=utf-8" },
      body: toArrayBuffer("easysync-webdav-probe-if-delete"),
    });
    if (!isSuccess(createIfDelete.status)) {
      record(
        ctx,
        "conditionalDelete:rfc4918-if",
        "create-only PUT for the If-header probe",
        `HTTP ${createIfDelete.status}`,
        false,
      );
      return;
    }
    ctx.created.push(ifDeletePath);
    const ifDeleteETag = await readETag(ctx, ifDeletePath);
    if (ifDeleteETag === null) {
      record(ctx, "conditionalDelete:rfc4918-if", "ETag from PROPFIND", "no ETag", false);
      return;
    }
    const ifDelete = await tryConditionalDelete(ctx, ifDeletePath, "If", ifDeleteETag);
    state.conditionalDelete = ifDelete.deleted;
    if (ifDelete.deleted) state.deleteStrategy = "webdav-if";
    record(
      ctx,
      "conditionalDelete:rfc4918-if",
      "stale If rejected and current If deletes; PROPFIND confirms absence",
      ifDelete.observed,
      ifDelete.deleted,
    );
    if (ifDelete.deleted || await isResourceAbsent(ctx, ifDeletePath)) {
      removeCreated(ctx, ifDeletePath);
    }
  }
  if (!state.conditionalDelete && !ctx.transientFailure) {
    const lockDeletePath = joinWebDavPath(ctx.rootPath, `${ctx.prefix}-lock-delete.md`);
    const createLockDelete = await send(ctx, "PUT", lockDeletePath, {
      headers: { "If-None-Match": "*", "Content-Type": "text/plain; charset=utf-8" },
      body: toArrayBuffer("easysync-webdav-probe-lock-delete"),
    });
    if (!isSuccess(createLockDelete.status)) {
      record(ctx, "conditionalDelete:lock", "2xx for the LOCK delete probe PUT", `HTTP ${createLockDelete.status}`, false);
      return;
    }
    ctx.created.push(lockDeletePath);
    const lockDelete = await tryLockConditionalDelete(ctx, lockDeletePath);
    state.conditionalDelete = lockDelete.applied;
    if (lockDelete.applied) state.deleteStrategy = "lock";
    record(
      ctx,
      "conditionalDelete:lock",
      "LOCK, DELETE without token refused 423, token DELETE removes the resource",
      lockDelete.observed,
      lockDelete.applied,
    );
    if (lockDelete.applied || await isResourceAbsent(ctx, lockDeletePath)) {
      removeCreated(ctx, lockDeletePath);
    }
  }
}

async function tryConditionalUpdate(
  ctx: ProbeContext,
  path: string,
  headerName: "If-Match" | "If",
  currentETag: string,
): Promise<{ staleRejected: boolean; applied: boolean; observed: string }> {
  return await tryWebDavConditionalUpdate(
    webDavLockProbeIo(ctx, path),
    headerName,
    currentETag,
  );
}

/**
 * If-Unmodified-Since 实测。只有强 ETag 与可解析的 Last-Modified 才试：过期
 * 日期须 412；等该 Last-Modified 所在秒过去、复读同一版本后用旧日期写入新
 * 正文，要求 Last-Modified 与 ETag 随内容变化；写入成功后再用写入前的旧日期
 * 写一次并须 412。只按同一天内比较的服务器会接受这次旧日期写入，不能被授予
 * 按秒的日期条件。
 */
async function tryDateConditionalUpdate(
  ctx: ProbeContext,
  path: string,
): Promise<{ staleRejected: boolean; applied: boolean; observed: string }> {
  const before = await readPathValidationState(ctx, path);
  const beforeETag = before.eTag;
  const lastModified = before.lastModified;
  if (beforeETag === null || isWeakETag(beforeETag) || lastModified === null) {
    return { staleRejected: false, applied: false, observed: `${beforeETag === null ? "no ETag" : isWeakETag(beforeETag) ? "weak ETag" : "no Last-Modified"}` };
  }
  const modifiedAt = Date.parse(lastModified);
  if (!Number.isFinite(modifiedAt)) return { staleRejected: false, applied: false, observed: `invalid Last-Modified ${lastModified}` };
  const staleDate = new Date(modifiedAt - 86_400_000).toUTCString();
  const stale = await send(ctx, "PUT", path, {
    headers: { "If-Unmodified-Since": staleDate, "Content-Type": "text/plain; charset=utf-8" },
    body: toArrayBuffer(DATE_STALE_BODY),
  });
  if (stale.status !== 412) return { staleRejected: false, applied: false, observed: `HTTP ${stale.status}; stale If-Unmodified-Since was accepted` };
  await new Promise<void>((resolve) => compatSetTimeout(() => resolve(), WEBDAV_DATE_PRECONDITION_SETTLE_MS));
  const recheck = await readPathValidationState(ctx, path);
  if (recheck.eTag !== beforeETag || recheck.lastModified !== lastModified) {
    return { staleRejected: true, applied: false, observed: "resource changed while settling the Last-Modified second" };
  }
  const fresh = await send(ctx, "PUT", path, {
    headers: { "If-Unmodified-Since": lastModified, "Content-Type": "text/plain; charset=utf-8" },
    body: toArrayBuffer(DATE_FRESH_BODY),
  });
  const applied = isSuccess(fresh.status) && await readBodyEquals(ctx, path, DATE_FRESH_BODY);
  const after = await readPathValidationState(ctx, path);
  const lastModifiedChanged = after.lastModified !== null && after.lastModified !== lastModified;
  const etagChanged = after.eTag !== null && after.eTag !== beforeETag && !isWeakETag(after.eTag);
  let postWriteRejected = false;
  let postWrite = "not attempted";
  if (applied && lastModifiedChanged && etagChanged) {
    // 写入后资源已有更新的 Last-Modified；用写入前的旧日期再写必须 412。只按
    // 日粒度比较的服务器会接受同日旧日期，这种结论不能当作秒级版本锁。
    const lateStale = await send(ctx, "PUT", path, {
      headers: { "If-Unmodified-Since": lastModified, "Content-Type": "text/plain; charset=utf-8" },
      body: toArrayBuffer(DATE_STALE_BODY),
    });
    postWriteRejected = lateStale.status === 412;
    postWrite = `HTTP ${lateStale.status}`;
  }
  return {
    staleRejected: true,
    applied: applied && lastModifiedChanged && etagChanged && postWriteRejected,
    observed: `HTTP 412/${fresh.status}; bytes ${applied ? "updated" : "not updated"}; Last-Modified ${lastModifiedChanged ? "changed" : "unchanged"}; ETag ${etagChanged ? "changed" : "unchanged"}; post-write stale date ${postWrite}`,
  };
}

function webDavLockProbeIo(ctx: ProbeContext, path: string): WebDavLockProbeIo {
  return {
    send: (method, options) => send(ctx, method, path, options),
    readETag: async () => (await readPathValidationState(ctx, path)).eTag,
    readBodyEquals: (expected) => readBodyEquals(ctx, path, expected),
    isAbsent: () => isResourceAbsent(ctx, path),
    isSuccess,
    isWeakETag,
    encodeText: toArrayBuffer,
  };
}

async function tryLockConditionalUpdate(ctx: ProbeContext, path: string) {
  return await tryWebDavLockUpdate(webDavLockProbeIo(ctx, path));
}

async function tryLockConditionalDelete(ctx: ProbeContext, path: string) {
  return await tryWebDavLockDelete(webDavLockProbeIo(ctx, path));
}

function webDavLockMoveProbeIo(ctx: ProbeContext, from: string, to: string): WebDavLockMoveProbeIo {
  return {
    source: webDavLockProbeIo(ctx, from),
    destinationUrl: buildWebDavUrl(ctx.baseUrl, to),
    sendTarget: (method, options) => send(ctx, method, to, options),
    readTargetETag: async () => (await readPathValidationState(ctx, to)).eTag,
  };
}

async function tryLockMoveProbe(ctx: ProbeContext) {
  const from = joinWebDavPath(ctx.rootPath, `${ctx.prefix}-lock-move-src.md`);
  const to = joinWebDavPath(ctx.rootPath, `${ctx.prefix}-lock-move-dst.md`);
  ctx.created.push(from, to);
  return await tryWebDavLockMove(webDavLockMoveProbeIo(ctx, from, to));
}

async function tryConditionalDelete(
  ctx: ProbeContext,
  path: string,
  headerName: "If-Match" | "If",
  currentETag: string,
): Promise<{ staleRejected: boolean; deleted: boolean; observed: string }> {
  return await tryWebDavConditionalDelete(
    webDavLockProbeIo(ctx, path),
    headerName,
    currentETag,
  );
}

/**
 * `207 Multistatus` 里的 per-response 状态：`response/status` 或 `propstat/status`
 * 为 404／410 时，该 href 不是「存在」的证据。只看 href 会把「207 包着 404」
 * 的服务端误判成资源仍在（条件删除假阴性、移动目标假阳性、残留误报）。
 */
function entryIsAbsent(entry: WebDavMultiStatusEntry): boolean {
  return entry.status === 404 || entry.status === 410;
}

/** 只有 2xx 条目能证明资源存在；错误 propstat-only / 401/403/5xx 都不是。 */
function entryIsPresent(entry: WebDavMultiStatusEntry): boolean {
  return entry.status >= 200 && entry.status < 300;
}

function findPresentEntry(
  result: PropfindResult,
  path: string,
): WebDavMultiStatusEntry | undefined {
  return result.entries.find((entry) => entry.path === path && entryIsPresent(entry));
}

/** 只有顶层 404／410 或 207 内同 path 的 404／410 才算「不存在」证据。 */
function isAbsentFromPropfind(result: PropfindResult, path: string): boolean {
  if (result.response.status === 404 || result.response.status === 410) return true;
  if (result.response.status !== 207 || result.error !== null) return false;
  return result.entries.some((entry) => entry.path === path && entryIsAbsent(entry));
}

interface WebDavPathValidationState {
  readonly eTag: string | null;
  readonly lastModified: string | null;
}

async function readPathValidationState(
  ctx: ProbeContext,
  path: string,
): Promise<WebDavPathValidationState> {
  const read = await propfind(ctx, path, "0");
  if (read.response.status !== 207 || read.error !== null) {
    return { eTag: null, lastModified: null };
  }
  const entry = findPresentEntry(read, path)
    ?? (read.entries.length === 1 && entryIsPresent(read.entries[0]) ? read.entries[0] : undefined);
  return {
    eTag: entry?.eTag ?? null,
    lastModified: entry?.lastModified ?? null,
  };
}

async function readETag(ctx: ProbeContext, path: string): Promise<string | null> {
  return (await readPathValidationState(ctx, path)).eTag;
}

async function readBodyEquals(ctx: ProbeContext, path: string, expected: string): Promise<boolean> {
  const read = await send(ctx, "GET", path);
  return read.status === 200 && textBody(read) === expected;
}

async function isResourceAbsent(ctx: ProbeContext, path: string): Promise<boolean> {
  const read = await propfind(ctx, path, "0");
  return isAbsentFromPropfind(read, path);
}

function headerValue(
  headers: Readonly<Record<string, string>> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return undefined;
}

async function runMoveChecks(ctx: ProbeContext, state: ProbeState): Promise<void> {
  const sourcePath = joinWebDavPath(ctx.rootPath, `${ctx.prefix}-move-source.md`);
  const targetPath = joinWebDavPath(ctx.rootPath, `${ctx.prefix}-move-target.md`);
  const freshPath = joinWebDavPath(ctx.rootPath, `${ctx.prefix}-move-fresh.md`);

  const sourcePut = await send(ctx, "PUT", sourcePath, {
    headers: { "If-None-Match": "*", "Content-Type": "text/plain; charset=utf-8" },
    body: toArrayBuffer(MOVE_SOURCE_BODY),
  });
  if (!isSuccess(sourcePut.status)) {
    record(ctx, "move:setup", "create-only PUT for the MOVE source", `HTTP ${sourcePut.status}`, false);
    return;
  }
  ctx.created.push(sourcePath);

  const targetPut = await send(ctx, "PUT", targetPath, {
    headers: { "If-None-Match": "*", "Content-Type": "text/plain; charset=utf-8" },
    body: toArrayBuffer(MOVE_TARGET_BODY),
  });
  if (!isSuccess(targetPut.status)) {
    record(ctx, "move:setup", "create-only PUT for the MOVE target", `HTTP ${targetPut.status}`, false);
    return;
  }
  ctx.created.push(targetPath);

  const firstMove = await send(ctx, "MOVE", sourcePath, {
    headers: {
      Destination: buildWebDavUrl(ctx.baseUrl, targetPath),
      Overwrite: "F",
    },
  });

  // 412 是 RFC 4918 的「目标已存在」；部分服务器（坚果云）用 409 表达同一
  // 拒绝。两者都必须回读目标字节：只有目标未被改写，拒绝覆盖才算成立。
  if (firstMove.status === 412 || firstMove.status === 409) {
    const targetRead = await send(ctx, "GET", targetPath);
    const targetUnchanged = targetRead.status === 200 && textBody(targetRead) === MOVE_TARGET_BODY;
    state.moveOverwriteReject = targetUnchanged;
    record(
      ctx,
      "move:overwrite-f",
      "HTTP 412/409 and the destination bytes unchanged",
      `HTTP ${firstMove.status}; destination ${targetUnchanged ? "unchanged" : "was modified"}`,
      targetUnchanged,
    );
    if (!targetUnchanged) {
      state.moveSupported = false;
      state.serverSideMove = false;
      return;
    }
    const secondMove = await send(ctx, "MOVE", sourcePath, {
      headers: {
        Destination: buildWebDavUrl(ctx.baseUrl, freshPath),
        Overwrite: "F",
      },
    });
    state.moveSupported = isMoveSuccess(secondMove.status);
    record(
      ctx,
      "move:absent-destination",
      "201/204 when the destination is absent",
      `HTTP ${secondMove.status}`,
      state.moveSupported,
    );
    if (!state.moveSupported) return;

    ctx.created.push(freshPath);
    removeCreated(ctx, sourcePath);
    const oldRead = await propfind(ctx, sourcePath, "0");
    const newRead = await propfind(ctx, freshPath, "0");
    const oldGone = isAbsentFromPropfind(oldRead, sourcePath);
    const newThere = newRead.response.status === 207
      && newRead.error === null
      && findPresentEntry(newRead, freshPath) !== undefined;
    state.serverSideMove = oldGone && newThere;
    record(
      ctx,
      "move:source-absent",
      "PROPFIND source is absent (404 or 207 with a 404 response)",
      `HTTP ${oldRead.response.status}`,
      oldGone,
    );
    record(
      ctx,
      "move:destination-present",
      "PROPFIND destination returns 207 with a present entry",
      `HTTP ${newRead.response.status}`,
      newThere,
    );
    return;
  }

  if (isMoveSuccess(firstMove.status)) {
    state.moveSupported = true;
    state.moveOverwriteReject = false;
    state.serverSideMove = false;
    removeCreated(ctx, sourcePath);
    const targetRead = await send(ctx, "GET", targetPath);
    const overwritten = targetRead.status === 200 && textBody(targetRead) === MOVE_SOURCE_BODY;
    record(
      ctx,
      "move:overwrite-f",
      "HTTP 412 when the destination exists and Overwrite: F",
      `HTTP ${firstMove.status}; Overwrite: F was ignored${overwritten ? "; destination was overwritten" : ""}`,
      false,
    );
    return;
  }

  state.moveSupported = false;
  state.moveOverwriteReject = false;
  state.serverSideMove = false;
  record(
    ctx,
    "move:overwrite-f",
    "HTTP 412/409 when the destination exists and Overwrite: F",
    `HTTP ${firstMove.status}`,
    false,
  );
}

async function runMkcolChecks(ctx: ProbeContext, state: ProbeState): Promise<void> {
  const directoryPath = joinWebDavPath(ctx.rootPath, `${ctx.prefix}-dir`);
  const missingParentPath = joinWebDavPath(ctx.rootPath, `${ctx.prefix}-missing/child`);

  const create = await send(ctx, "MKCOL", directoryPath);
  if (create.status !== 201) {
    state.mkcolSingleLevel = false;
    record(ctx, "mkcol:create", "HTTP 201", `HTTP ${create.status}`, false);
    return;
  }
  ctx.created.push(directoryPath);
  record(ctx, "mkcol:create", "HTTP 201", "HTTP 201", true);

  const existing = await send(ctx, "MKCOL", directoryPath);
  record(ctx, "mkcol:existing", "HTTP 405 when the collection exists", `HTTP ${existing.status}`, existing.status === 405);

  const missingParent = await send(ctx, "MKCOL", missingParentPath);
  const rejected = missingParent.status === 409;
  if (missingParent.status === 201) {
    ctx.created.push(
      joinWebDavPath(ctx.rootPath, `${ctx.prefix}-missing`),
      missingParentPath,
    );
  }
  record(
    ctx,
    "mkcol:missing-parent",
    "HTTP 409 when the parent collection is missing",
    `HTTP ${missingParent.status}`,
    rejected,
  );
  state.mkcolSingleLevel = existing.status === 405 && rejected;

  const deleteDirectory = await send(ctx, "DELETE", directoryPath);
  if (isSuccess(deleteDirectory.status)) removeCreated(ctx, directoryPath);
}

async function runEncodingChecks(ctx: ProbeContext, state: ProbeState): Promise<void> {
  const names: ReadonlyArray<{ readonly label: string; readonly name: string }> = [
    { label: "space", name: "space name.md" },
    { label: "hash", name: "hash#name.md" },
    { label: "percent", name: "percent%name.md" },
    { label: "plus", name: "plus+name.md" },
    { label: "cjk", name: "中文 名.md" },
    { label: "emoji", name: "emoji-😀.md" },
  ];
  const expectedPaths: string[] = [];
  let filesOk = true;

  for (const [index, item] of names.entries()) {
    const path = joinWebDavPath(ctx.rootPath, `${ctx.prefix}-enc-${index}-${item.name}`);
    expectedPaths.push(path);
    const put = await send(ctx, "PUT", path, {
      headers: { "If-None-Match": "*", "Content-Type": "text/plain; charset=utf-8" },
      body: toArrayBuffer(`easysync-encoding-${item.label}`),
    });
    if (!isSuccess(put.status)) {
      filesOk = false;
      record(ctx, `encoding:${item.label}`, "create-only PUT with an encoded path", `HTTP ${put.status}`, false);
      continue;
    }
    ctx.created.push(path);
    const read = await propfind(ctx, path, "0");
    const entry = read.response.status === 207
      ? findPresentEntry(read, path)
        ?? (read.entries.length === 1 && entryIsPresent(read.entries[0]) ? read.entries[0] : undefined)
      : undefined;
    const matched = read.response.status === 207 && read.error === null && entry?.path === path;
    if (!matched) filesOk = false;
    record(
      ctx,
      `encoding:${item.label}`,
      "PUT and PROPFIND round-trip the same decoded name",
      `HTTP ${put.status}; PROPFIND HTTP ${read.response.status}${entry ? `; path ${entry.path}` : ""}`,
      matched,
    );
  }

  const listing = await propfind(ctx, ctx.rootPath, "1");
  const listed = new Set(
    listing.response.status === 207 && listing.error === null
      ? listing.entries.filter(entryIsPresent).map((entry) => entry.path)
      : [],
  );
  const missing = expectedPaths.filter((path) => !listed.has(path));
  if (missing.length > 0) filesOk = false;
  record(
    ctx,
    "encoding:depth1-listing",
    "every encoded name is listed back with the same decoded path",
    missing.length === 0 ? "all listed" : `missing: ${missing.join(", ")}`,
    missing.length === 0,
  );

  let moveOk = false;
  if (state.moveSupported) {
    const sourceName = "移动 源#%.md";
    const targetName = "移动 目标 #%😀+中文.md";
    const sourcePath = joinWebDavPath(ctx.rootPath, `${ctx.prefix}-enc-move-${sourceName}`);
    const targetPath = joinWebDavPath(ctx.rootPath, `${ctx.prefix}-enc-move-${targetName}`);
    const sourcePut = await send(ctx, "PUT", sourcePath, {
      headers: { "If-None-Match": "*", "Content-Type": "text/plain; charset=utf-8" },
      body: toArrayBuffer("easysync-encoding-move"),
    });
    if (!isSuccess(sourcePut.status)) {
      record(ctx, "encoding:move-destination", "create-only PUT", `HTTP ${sourcePut.status}`, false);
    } else {
      ctx.created.push(sourcePath);
      const move = await send(ctx, "MOVE", sourcePath, {
        headers: {
          Destination: buildWebDavUrl(ctx.baseUrl, targetPath),
          Overwrite: "F",
        },
      });
      const moved = isMoveSuccess(move.status);
      const targetRead = moved ? await propfind(ctx, targetPath, "0") : null;
      const targetListed = targetRead !== null
        && targetRead.response.status === 207
        && targetRead.error === null
        && findPresentEntry(targetRead, targetPath) !== undefined;
      const sourceRead = moved ? await propfind(ctx, sourcePath, "0") : null;
      const sourceGone = sourceRead !== null && isAbsentFromPropfind(sourceRead, sourcePath);
      moveOk = moved && targetListed && sourceGone;
      if (moved) {
        ctx.created.push(targetPath);
        removeCreated(ctx, sourcePath);
      }
      record(
        ctx,
        "encoding:move-destination",
        "MOVE Destination with encoded names; source gone and target present",
        `HTTP ${move.status}; target ${targetListed ? "present" : "missing"}; source ${sourceGone ? "absent" : "still present"}`,
        moveOk,
      );
    }
  } else {
    record(
      ctx,
      "encoding:move-destination",
      "MOVE Destination must be verified",
      "skipped because MOVE is not available; not counted as passed",
      false,
    );
  }

  state.pathEncodingRoundTrip = filesOk;
  state.moveDestinationEncoding = moveOk;
}

async function propfind(
  ctx: ProbeContext,
  path: string,
  depth: "0" | "1" | "infinity",
): Promise<PropfindResult> {
  const response = await send(ctx, "PROPFIND", path, {
    headers: {
      Depth: depth,
      "Content-Type": "application/xml; charset=utf-8",
      Accept: "application/xml",
    },
    body: toArrayBuffer(WEBDAV_PROPFIND_BODY),
  });
  if (response.status !== 207) return { response, entries: [], error: null };
  try {
    return {
      response,
      entries: parseWebDavMultiStatus(bodyText(response), ctx.baseUrl),
      error: null,
    };
  } catch (error) {
    return {
      response,
      entries: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function send(
  ctx: ProbeContext,
  method: string,
  path: string,
  options: SendOptions = {},
): Promise<WebDavHttpResponse> {
  const attempts = probeRequestAttempts(method);
  for (let attempt = 0; ; attempt++) {
    const response = await sendOnce(ctx, method, path, options);
    const expected = options.expectedFailureStatuses?.includes(response.status) ?? false;
    const delayMs = !expected && attempt + 1 < attempts
      ? probeRetryDelayMs(ctx, method, response, attempt)
      : null;
    if (delayMs === null) {
      if (!expected && ctx.trackTransientFailures && isWebDavTransientStatus(response.status)) {
        ctx.transientFailure = true;
      }
      return response;
    }
    await new Promise<void>((resolve) =>
      compatSetTimeout(() => resolve(), delayMs));
  }
}

async function sendOnce(
  ctx: ProbeContext,
  method: string,
  path: string,
  options: SendOptions,
): Promise<WebDavHttpResponse> {
  const headers: Record<string, string> = options.includeAuthorization === false
    ? { ...options.headers }
    : { Authorization: ctx.authorization, ...options.headers };
  try {
    return await ctx.transport({
      method,
      url: buildWebDavUrl(ctx.baseUrl, path),
      headers,
      body: options.body,
      deadlineMs: ctx.deadlineMs,
    });
  } catch {
    return emptyResponse(0);
  }
}

/**
 * Probe retry depth. Reads get one extra attempt. Mutations only get retries
 * for statuses that prove the server rejected before executing: 423 lock,
 * 429 rate limit, 503. A mutation that fails with 0/408/5xx is ambiguous
 * (the write may have landed) and is *not* retried; the final failure marks
 * the dependent capability "uncertain" instead of flipping it to `false`.
 */
function probeRequestAttempts(method: string): number {
  const upper = method.toUpperCase();
  if (upper === "PROPFIND" || upper === "GET" || upper === "HEAD") return 2;
  return 3;
}

function probeRetryDelayMs(
  ctx: ProbeContext,
  method: string,
  response: WebDavHttpResponse,
  attempt: number,
): number | null {
  const upper = method.toUpperCase();
  const read = upper === "PROPFIND" || upper === "GET" || upper === "HEAD";
  const rejectedBeforeExecuting = response.status === 423
    || response.status === 429
    || response.status === 503;
  if (!read && !rejectedBeforeExecuting) return null;
  if (!isWebDavTransientStatus(response.status)) return null;
  const maxRetries = read ? 1 : 2;
  if (attempt >= maxRetries) return null;
  return webDavRequestRetryDelayMs(
    {
      status: response.status,
      headers: response.headers,
      bodyText: bodyText(response),
    },
    attempt,
    ctx.now(),
  );
}

async function cleanupProbeResources(ctx: ProbeContext): Promise<void> {
  const unique = Array.from(new Set(ctx.created))
    .filter((path) => path.startsWith(ctx.prefixPath))
    .sort((left, right) => pathDepth(right) - pathDepth(left));
  for (const path of unique) {
    try {
      await send(ctx, "DELETE", path);
    } catch {
      // 清理是尽力而为；残留由 recordResiduals 记录，不覆盖主结果。
    }
  }
}

async function recordResiduals(ctx: ProbeContext): Promise<void> {
  const listing = await propfind(ctx, ctx.rootPath, "1");
  const leftovers = listing.response.status === 207 && listing.error === null
    ? listing.entries.filter(
      (entry) => entry.path.startsWith(ctx.prefixPath) && !entryIsAbsent(entry),
    )
    : [];
  record(
    ctx,
    "cleanup:residual",
    "no probe resources remain under the root",
    listing.response.status === 207 && listing.error === null
      ? `${leftovers.length} probe resource(s) left`
      : `PROPFIND HTTP ${listing.response.status}${listing.error === null ? "" : `; ${listing.error}`}; residual check skipped`,
    listing.response.status === 207 && listing.error === null && leftovers.length === 0,
  );
}

function record(
  ctx: ProbeContext,
  step: string,
  expected: string,
  observed: string,
  passed: boolean,
): void {
  ctx.observations.push({ step, expected, observed, passed });
}

function removeCreated(ctx: ProbeContext, path: string): void {
  const index = ctx.created.indexOf(path);
  if (index >= 0) ctx.created.splice(index, 1);
}

function pathDepth(path: string): number {
  return path.split("/").filter((segment) => segment.length > 0).length;
}

function isSuccess(status: number): boolean {
  return status >= 200 && status < 300;
}

/** 设计 §13.2：MOVE 的成功码是 201／204，200 不算。 */
function isMoveSuccess(status: number): boolean {
  return status === 201 || status === 204;
}

function toArrayBuffer(text: string): ArrayBuffer {
  const bytes = new TextEncoder().encode(text);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

function bodyText(response: WebDavHttpResponse): string {
  try {
    return decodeXmlBytes(response.body);
  } catch {
    return new TextDecoder().decode(response.body);
  }
}

function textBody(response: WebDavHttpResponse): string {
  return new TextDecoder().decode(response.body);
}

function randomSuffix(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return `${Date.now().toString(36)}-${hex}`;
}
