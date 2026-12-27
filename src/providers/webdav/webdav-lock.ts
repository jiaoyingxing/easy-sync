import { compatSetTimeout } from "../../obsidian-compat";
import type { WebDavHttpResponse } from "./webdav-probe";

export { normalizeWebDavETag } from "../../sync/webdav-etag";

/** WebDAV 独占写锁的请求参数；只做文件级 Depth: 0 锁，不碰共享锁或集合锁。 */
export const WEBDAV_LOCK_TIMEOUT_SECONDS = 600;
export const WEBDAV_LOCK_INFO_BODY = `<?xml version="1.0" encoding="utf-8"?>
<d:lockinfo xmlns:d="DAV:"><d:lockscope><d:exclusive/></d:lockscope><d:locktype><d:write/></d:locktype></d:lockinfo>`;

const LOCK_WITHOUT_TOKEN_BODY = "easysync-webdav-probe-lock-without-token";
const LOCK_WITH_TOKEN_BODY = "easysync-webdav-probe-lock-with-token";
const STALE_ETAG = '"easysync-stale-probe"';
const CONDITIONAL_UPDATED_BODY = "easysync-webdav-probe-v2";
const LOCK_MOVE_SOURCE_BODY = "easysync-webdav-probe-lock-move";
const DATE_STALE_BODY = "easysync-webdav-probe-date-stale";
const DATE_FRESH_BODY = "easysync-webdav-probe-date-fresh";
const ETAG_TRACK_FIRST_BODY = "easysync-webdav-probe-etag-track-a";
const ETAG_TRACK_SECOND_BODY = "easysync-webdav-probe-etag-track-b-longer";

/**
 * If-Unmodified-Since 只有 HTTP-date 的秒级精度。使用旧 Last-Modified 当条件
 * 之前先等过它所在的那一秒，重新读到的 ETag/Last-Modified 仍与期望一致，之后
 * 任何新写入的时间戳才会严格晚于条件值。客户端写入与探针共用同一常数。
 */
export const WEBDAV_DATE_PRECONDITION_SETTLE_MS = 1_100;

/** 成功的 LOCK 响应必须给出 `Lock-Token`（RFC 4918 §10.5）；返回去掉尖括号的令牌本体。 */
export function webDavLockTokenFromResponse(response: WebDavHttpResponse): string | null {
  const raw = headerValue(response.headers, "lock-token");
  if (raw === undefined) return null;
  let token = raw.trim();
  if (token.startsWith("<") && token.endsWith(">")) token = token.slice(1, -1).trim();
  return token.length > 0 && !token.includes("<") && !token.includes(">") ? token : null;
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

function lockRequest(): {
  headers: Record<string, string>;
  body: string;
} {
  return {
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      Depth: "0",
      Timeout: `Second-${WEBDAV_LOCK_TIMEOUT_SECONDS}`,
    },
    body: WEBDAV_LOCK_INFO_BODY,
  };
}

/** 一次 Depth 0 校验读：ETag 与 Last-Modified 由同一次 PROPFIND 取回。 */
export interface WebDavValidationState {
  readonly eTag: string | null;
  readonly lastModified: string | null;
}

/** 探针侧的小接口：本模块只编排 LOCK/UNLOCK 协议，不直接依赖传输或 PROPFIND。 */
export interface WebDavLockProbeIo {
  send(
    method: string,
    options?: {
      headers?: Record<string, string>;
      body?: ArrayBuffer;
      expectedFailureStatuses?: readonly number[];
    },
  ): Promise<WebDavHttpResponse>;
  readETag(): Promise<string | null>;
  readValidationState(): Promise<WebDavValidationState>;
  readBodyEquals(expected: string): Promise<boolean>;
  isAbsent(): Promise<boolean>;
  isSuccess(status: number): boolean;
  isWeakETag(etag: string): boolean;
  encodeText(text: string): ArrayBuffer;
}

interface LockAttempt {
  readonly token: string;
}

async function acquireProbeLock(
  io: WebDavLockProbeIo,
): Promise<LockAttempt | { readonly applied: false; readonly observed: string }> {
  const beforeETag = await io.readETag();
  if (beforeETag === null || io.isWeakETag(beforeETag)) {
    return { applied: false, observed: "no strong ETag for the LOCK probe" };
  }
  const request = lockRequest();
  const lock = await io.send("LOCK", {
    headers: request.headers,
    body: io.encodeText(request.body),
    expectedFailureStatuses: [423],
  });
  if (!io.isSuccess(lock.status)) {
    return { applied: false, observed: `HTTP ${lock.status} for LOCK` };
  }
  const token = webDavLockTokenFromResponse(lock);
  if (token === null) {
    return { applied: false, observed: `HTTP ${lock.status} LOCK without Lock-Token` };
  }
  return { token };
}

/**
 * LOCK 实测：无令牌写必须 423 且内容未变，带令牌写成功、回读、解锁；
 * 假锁被拒。锁令牌只用于本次探针的 .tmp 文件，不跨文件复用。
 */
export async function tryWebDavLockUpdate(
  io: WebDavLockProbeIo,
): Promise<{ applied: boolean; observed: string }> {
  const before = await io.readETag();
  if (before === null || io.isWeakETag(before)) {
    return { applied: false, observed: "no strong ETag for the LOCK probe" };
  }
  const acquired = await acquireProbeLock(io);
  if ("applied" in acquired) return acquired;
  const token = acquired.token;
  let applied = false;
  let observed = "";
  try {
    const without = await io.send("PUT", {
      headers: { "Content-Type": "text/plain; charset=utf-8" },
      body: io.encodeText(LOCK_WITHOUT_TOKEN_BODY),
      expectedFailureStatuses: [423],
    });
    if (without.status !== 423) {
      observed = `HTTP ${without.status} for write without lock token; expected 423`;
    } else {
      const afterRejected = await io.readETag();
      if (afterRejected !== before) {
        observed = "write without lock token was rejected but ETag changed";
      } else {
        const withToken = await io.send("PUT", {
          headers: { "If": `(<${token}>)`, "Content-Type": "text/plain; charset=utf-8" },
          body: io.encodeText(LOCK_WITH_TOKEN_BODY),
        });
        const bytesMatch = io.isSuccess(withToken.status)
          && await io.readBodyEquals(LOCK_WITH_TOKEN_BODY);
        const after = await io.readETag();
        const eTagChanged = after !== null && after !== before && !io.isWeakETag(after);
        applied = bytesMatch && eTagChanged;
        observed = `HTTP 423 without token / ${withToken.status} with token; bytes ${bytesMatch ? "updated" : "not updated"}; ETag ${eTagChanged ? "changed" : "unchanged"}`;
      }
    }
  } finally {
    const unlock = await io.send("UNLOCK", { headers: { "Lock-Token": `<${token}>` } });
    if (!io.isSuccess(unlock.status)) {
      applied = false;
      observed = `${observed}${observed.length > 0 ? "; " : ""}UNLOCK HTTP ${unlock.status}`;
    }
  }
  return { applied, observed };
}

/**
 * LOCK 删除实测：无令牌 DELETE 必须 423 且资源/ETag 未变；带令牌 DELETE 后
 * 资源确实消失。删除成功后锁随资源消失，UNLOCK 可能返回 409，不据此翻案。
 */
export async function tryWebDavLockDelete(
  io: WebDavLockProbeIo,
): Promise<{ applied: boolean; observed: string }> {
  const before = await io.readETag();
  if (before === null || io.isWeakETag(before)) {
    return { applied: false, observed: "no strong ETag for the LOCK delete probe" };
  }
  const acquired = await acquireProbeLock(io);
  if ("applied" in acquired) return acquired;
  const token = acquired.token;
  let applied = false;
  let observed = "";
  try {
    const without = await io.send("DELETE", { expectedFailureStatuses: [423] });
    if (without.status !== 423) {
      observed = `HTTP ${without.status} for DELETE without lock token; expected 423`;
    } else {
      const afterRejected = await io.readETag();
      if (afterRejected !== before) {
        observed = "DELETE without lock token was rejected but ETag changed";
      } else {
        const withToken = await io.send("DELETE", {
          headers: { "If": `(<${token}>)` },
        });
        const absent = io.isSuccess(withToken.status) && await io.isAbsent();
        applied = absent;
        observed = `HTTP 423 without token / ${withToken.status} with token; ${absent ? "absent" : "still present"}`;
      }
    }
  } finally {
    const unlock = await io.send("UNLOCK", { headers: { "Lock-Token": `<${token}>` } });
    if (!applied && !io.isSuccess(unlock.status)) {
      observed = `${observed}${observed.length > 0 ? "; " : ""}UNLOCK HTTP ${unlock.status}`;
    }
  }
  return { applied, observed };
}

/** 条件更新实测（If-Match 或 RFC 4918 If）：stale 必须 412，current 必须改字节。 */
export async function tryWebDavConditionalUpdate(
  io: WebDavLockProbeIo,
  headerName: "If-Match" | "If",
  currentETag: string,
): Promise<{ staleRejected: boolean; applied: boolean; observed: string }> {
  const staleValue = headerName === "If" ? `([${STALE_ETAG}])` : STALE_ETAG;
  const stale = await io.send("PUT", {
    headers: { [headerName]: staleValue, "Content-Type": "text/plain; charset=utf-8" },
    body: io.encodeText(CONDITIONAL_UPDATED_BODY),
  });
  if (stale.status !== 412) {
    return { staleRejected: false, applied: false, observed: `HTTP ${stale.status}; stale ${headerName} was accepted` };
  }
  const currentValue = headerName === "If" ? `([${currentETag}])` : currentETag;
  const fresh = await io.send("PUT", {
    headers: { [headerName]: currentValue, "Content-Type": "text/plain; charset=utf-8" },
    body: io.encodeText(CONDITIONAL_UPDATED_BODY),
  });
  const applied = io.isSuccess(fresh.status) && await io.readBodyEquals(CONDITIONAL_UPDATED_BODY);
  return { staleRejected: true, applied, observed: `HTTP 412/${fresh.status}; bytes ${applied ? "updated" : "not updated"}` };
}

/**
 * If-Unmodified-Since 实测。只有强 ETag 与可解析的 Last-Modified 才试：过期
 * 日期须 412；等该 Last-Modified 所在秒过去、复读同一版本后用旧日期写入新
 * 正文，要求 Last-Modified 与 ETag 随内容变化；写入成功后再用写入前的旧日期
 * 写一次并须 412。只按同一天内比较的服务器会接受这次旧日期写入，不能被授予
 * 按秒的日期条件。
 */
export async function tryWebDavDateConditionalUpdate(
  io: WebDavLockProbeIo,
): Promise<{ staleRejected: boolean; applied: boolean; observed: string }> {
  const before = await io.readValidationState();
  const beforeETag = before.eTag;
  const lastModified = before.lastModified;
  if (beforeETag === null || io.isWeakETag(beforeETag) || lastModified === null) {
    return { staleRejected: false, applied: false, observed: `${beforeETag === null ? "no ETag" : io.isWeakETag(beforeETag) ? "weak ETag" : "no Last-Modified"}` };
  }
  const modifiedAt = Date.parse(lastModified);
  if (!Number.isFinite(modifiedAt)) return { staleRejected: false, applied: false, observed: `invalid Last-Modified ${lastModified}` };
  const staleDate = new Date(modifiedAt - 86_400_000).toUTCString();
  const stale = await io.send("PUT", {
    headers: { "If-Unmodified-Since": staleDate, "Content-Type": "text/plain; charset=utf-8" },
    body: io.encodeText(DATE_STALE_BODY),
  });
  if (stale.status !== 412) return { staleRejected: false, applied: false, observed: `HTTP ${stale.status}; stale If-Unmodified-Since was accepted` };
  await new Promise<void>((resolve) => compatSetTimeout(() => resolve(), WEBDAV_DATE_PRECONDITION_SETTLE_MS));
  const recheck = await io.readValidationState();
  if (recheck.eTag !== beforeETag || recheck.lastModified !== lastModified) {
    return { staleRejected: true, applied: false, observed: "resource changed while settling the Last-Modified second" };
  }
  const fresh = await io.send("PUT", {
    headers: { "If-Unmodified-Since": lastModified, "Content-Type": "text/plain; charset=utf-8" },
    body: io.encodeText(DATE_FRESH_BODY),
  });
  const applied = io.isSuccess(fresh.status) && await io.readBodyEquals(DATE_FRESH_BODY);
  const after = await io.readValidationState();
  const lastModifiedChanged = after.lastModified !== null && after.lastModified !== lastModified;
  const etagChanged = after.eTag !== null && after.eTag !== beforeETag && !io.isWeakETag(after.eTag);
  let postWriteRejected = false;
  let postWrite = "not attempted";
  if (applied && lastModifiedChanged && etagChanged) {
    // 写入后资源已有更新的 Last-Modified；用写入前的旧日期再写必须 412。只按
    // 日粒度比较的服务器会接受同日旧日期，这种结论不能当作秒级版本锁。
    const lateStale = await io.send("PUT", {
      headers: { "If-Unmodified-Since": lastModified, "Content-Type": "text/plain; charset=utf-8" },
      body: io.encodeText(DATE_STALE_BODY),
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

/**
 * 直接证明「内容变了，强 ETag 是否跟着变」。在一个探针自有的对象上无条件
 * 改写一次：字节确实换成了新内容而 ETag 没变＝常量 ETag，陈旧 `If-Match`
 * 会一直匹配新版本；字节没能换成新内容＝无法证明。两种结果都不能授予任何
 * 以 ETag 当版本号的条件能力（条件删除与锁内复核都算）。
 */
export async function tryWebDavEtagTracksContent(
  io: WebDavLockProbeIo,
): Promise<{ tracks: boolean; writeLanded: boolean; observed: string }> {
  const created = await io.send("PUT", {
    headers: { "If-None-Match": "*", "Content-Type": "text/plain; charset=utf-8" },
    body: io.encodeText(ETAG_TRACK_FIRST_BODY),
  });
  if (!io.isSuccess(created.status)) {
    return {
      tracks: false,
      writeLanded: false,
      observed: `HTTP ${created.status} for the ETag-change probe create`,
    };
  }
  const before = await io.readETag();
  const rewritten = await io.send("PUT", {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
    body: io.encodeText(ETAG_TRACK_SECOND_BODY),
  });
  if (!io.isSuccess(rewritten.status)) {
    return {
      tracks: false,
      writeLanded: false,
      observed: `HTTP ${rewritten.status} for the unconditional rewrite`,
    };
  }
  if (!(await io.readBodyEquals(ETAG_TRACK_SECOND_BODY))) {
    return {
      tracks: false,
      writeLanded: false,
      observed: "the unconditional rewrite did not land, so ETag tracking is unproven",
    };
  }
  if (before === null) {
    return {
      tracks: false,
      writeLanded: true,
      observed: "no ETag after the create",
    };
  }
  const after = await io.readETag();
  const tracks = after !== null && after !== before && !io.isWeakETag(after);
  return {
    tracks,
    writeLanded: true,
    observed: tracks ? `ETag changed to ${after}` : `ETag stayed ${after ?? before}`,
  };
}

/** 条件删除实测（If-Match 或 RFC 4918 If）：stale 必须 412，current 必须删除并确认不存在。 */
export async function tryWebDavConditionalDelete(
  io: WebDavLockProbeIo,
  headerName: "If-Match" | "If",
  currentETag: string,
): Promise<{ staleRejected: boolean; deleted: boolean; observed: string }> {
  const staleValue = headerName === "If" ? `([${STALE_ETAG}])` : STALE_ETAG;
  const stale = await io.send("DELETE", { headers: { [headerName]: staleValue } });
  if (stale.status !== 412) {
    return { staleRejected: false, deleted: false, observed: `HTTP ${stale.status}; stale ${headerName} was accepted` };
  }
  const currentValue = headerName === "If" ? `([${currentETag}])` : currentETag;
  const current = await io.send("DELETE", { headers: { [headerName]: currentValue } });
  const deleted = current.status === 204 || current.status === 200;
  if (!deleted) {
    return { staleRejected: true, deleted: false, observed: `HTTP 412/${current.status}; still present` };
  }
  const absent = await io.isAbsent();
  return { staleRejected: true, deleted: absent, observed: `HTTP 412/${current.status}; ${absent ? "absent" : "still present"}` };
}

/** MOVE 探针额外需要目标路径的 URL 与读/解锁入口；源路径由 source io 绑定。 */
export interface WebDavLockMoveProbeIo {
  readonly source: WebDavLockProbeIo;
  readonly destinationUrl: string;
  sendTarget(
    method: string,
    options?: { headers?: Record<string, string>; expectedFailureStatuses?: readonly number[] },
  ): Promise<WebDavHttpResponse>;
  readTargetETag(): Promise<string | null>;
}

/**
 * LOCK 移动实测：无令牌 MOVE 必须 423 且源/目标未变；带令牌 MOVE 后源不存在、
 * 目标出现；随后解锁（标准锁随资源移动到目标，源地址解锁作为兼容回退）。
 */
export async function tryWebDavLockMove(
  io: WebDavLockMoveProbeIo,
): Promise<{ applied: boolean; observed: string }> {
  const source = io.source;
  const created = await source.send("PUT", {
    headers: { "If-None-Match": "*", "Content-Type": "text/plain; charset=utf-8" },
    body: source.encodeText(LOCK_MOVE_SOURCE_BODY),
  });
  if (!source.isSuccess(created.status)) {
    return { applied: false, observed: `HTTP ${created.status} for LOCK-MOVE source PUT` };
  }
  const before = await source.readETag();
  if (before === null || source.isWeakETag(before)) {
    return { applied: false, observed: "no strong ETag for the LOCK-MOVE probe" };
  }
  const acquired = await acquireProbeLock(source);
  if ("applied" in acquired) return acquired;
  const token = acquired.token;
  let applied = false;
  let observed = "";
  try {
    const without = await source.send("MOVE", {
      headers: { Destination: io.destinationUrl, Overwrite: "F" },
      expectedFailureStatuses: [423],
    });
    if (without.status !== 423) {
      observed = `HTTP ${without.status} for MOVE without lock token; expected 423`;
    } else {
      const afterRejected = await source.readETag();
      const targetAfterRejected = await io.readTargetETag();
      if (afterRejected !== before) observed = "MOVE without lock token was rejected but source ETag changed";
      else if (targetAfterRejected !== null) observed = "MOVE without lock token was rejected but target exists";
      else {
        const withToken = await source.send("MOVE", {
          headers: { Destination: io.destinationUrl, Overwrite: "F", "If": `(<${token}>)` },
        });
        const sourceAbsent = await source.isAbsent();
        const targetETag = await io.readTargetETag();
        applied = source.isSuccess(withToken.status) && sourceAbsent && targetETag !== null;
        observed = `HTTP 423 without token / ${withToken.status} with token; source ${sourceAbsent ? "absent" : "still present"}; target ${targetETag !== null ? "present" : "missing"}`;
      }
    }
  } finally {
    if (applied) {
      const targetUnlock = await io.sendTarget("UNLOCK", { headers: { "Lock-Token": `<${token}>` } });
      if (!source.isSuccess(targetUnlock.status)) {
        const sourceUnlock = await source.send("UNLOCK", { headers: { "Lock-Token": `<${token}>` } });
        if (!source.isSuccess(sourceUnlock.status)) {
          applied = false;
          observed = `${observed}; UNLOCK HTTP ${targetUnlock.status}/${sourceUnlock.status}`;
        }
      }
    } else {
      const sourceUnlock = await source.send("UNLOCK", { headers: { "Lock-Token": `<${token}>` } });
      if (!source.isSuccess(sourceUnlock.status)) {
        // Server ignoring the lock on MOVE may have moved the resource; release
        // our probe lock at the destination too instead of leaving it behind.
        const targetUnlock = await io.sendTarget("UNLOCK", { headers: { "Lock-Token": `<${token}>` } });
        if (!source.isSuccess(targetUnlock.status)) {
          observed = `${observed}${observed.length > 0 ? "; " : ""}UNLOCK HTTP ${sourceUnlock.status}/${targetUnlock.status}`;
        }
      }
    }
  }
  return { applied, observed };
}
