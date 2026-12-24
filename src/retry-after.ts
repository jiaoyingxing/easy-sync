/**
 * HTTP `Retry-After` header parsing core（中性、纯函数、零 I/O）。
 *
 * 各调用方接受的秒数语法与日期支持并不相同，这里把它们显式参数化，避免把
 * 某个端的宽松语法静默带给另一个端：
 * - `seconds: "digits"`：去空白后只接受无符号十进制整数（WebDAV／S3）；
 * - `seconds: "parse-int"`：保留历史 `parseInt` 语法，例如 "1.5" → 1（OneDrive
 *   client 与 range-download）；
 * - `seconds: "number"`：保留 OAuth 账号验证的 `Number()` 语法，例如科学计数法、
 *   小数与空白串（auth-module）。
 * - `httpDate: false`：忽略 HTTP-date（OneDrive 请求重试只消费 delta-seconds，
 *   日期继续落入其既有指数退避）；`true` 时用 `Date.parse` 接受 HTTP-date。
 *
 * 本模块只解析出「秒数」或「绝对时刻」，不做单位换算、取整、上限截断或时钟
 * 差值；`at` 含义是 HTTP-date 的绝对毫秒时刻。响应头大小写查找、`now` 来源与
 * 过去日期归零等调用方语义都留在各自入口，因此换用本核不改变重试等待时间。
 */

type RetryAfterSecondsMode = "digits" | "parse-int" | "number";

interface RetryAfterParseOptions {
  readonly seconds: RetryAfterSecondsMode;
  readonly httpDate: boolean;
}

type ParsedRetryAfter =
  | { readonly kind: "seconds"; readonly seconds: number }
  | { readonly kind: "at"; readonly atMs: number };

/**
 * Parse one `Retry-After` value. Unusable values return null; a numeric value
 * that fails a mode's grammar may still be attempted as an HTTP-date when
 * `httpDate` is enabled, matching the callers' original fall-through order.
 */
export function parseRetryAfterValue(
  value: string | null | undefined,
  options: RetryAfterParseOptions,
): ParsedRetryAfter | null {
  if (value === null || value === undefined || value === "") return null;
  let dateValue = value;
  if (options.seconds === "digits") {
    const trimmed = value.trim();
    if (trimmed.length === 0) return null;
    dateValue = trimmed;
    if (/^\d+$/.test(trimmed)) {
      return { kind: "seconds", seconds: Number.parseInt(trimmed, 10) };
    }
  } else if (options.seconds === "parse-int") {
    if (value.trim().length === 0) return null;
    const seconds = Number.parseInt(value, 10);
    if (!Number.isNaN(seconds)) return { kind: "seconds", seconds };
  } else {
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return { kind: "seconds", seconds };
    }
  }
  if (!options.httpDate) return null;
  const atMs = Date.parse(dateValue);
  return Number.isFinite(atMs) ? { kind: "at", atMs } : null;
}
