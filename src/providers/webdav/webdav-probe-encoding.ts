/**
 * WebDAV 探针的编码往返检查（从 `webdav-probe.ts` 抽出的同主题段落，控制
 * 单文件规模）。所有请求/记录/读取能力由探针以回调传入，本模块只负责编排
 * 中文、空白、`#`、`%`、`+`、emoji 名称的 PUT→PROPFIND 往返与 MOVE Destination。
 */
import type {
  ProbeContext,
  ProbeState,
  PropfindResult,
  WebDavHttpResponse,
} from "./webdav-probe";

interface ProbeEncodingDeps {
  readonly rootPath: string;
  readonly prefix: string;
  readonly baseUrl: string;
  readonly created: string[];
  readonly send: (
    ctx: ProbeContext,
    method: string,
    path: string,
    options?: {
      readonly headers?: Readonly<Record<string, string>>;
      readonly body?: ArrayBuffer;
    },
  ) => Promise<WebDavHttpResponse>;
  readonly record: (
    ctx: ProbeContext,
    step: string,
    expected: string,
    observed: string,
    passed: boolean,
  ) => void;
  readonly propfind: (
    ctx: ProbeContext,
    path: string,
    depth: "0" | "1",
  ) => Promise<PropfindResult>;
  readonly findPresentEntry: (
    result: PropfindResult,
    path: string,
  ) => PropfindResult["entries"][number] | undefined;
  readonly isAbsentFromPropfind: (result: PropfindResult, path: string) => boolean;
  readonly removeCreated: (ctx: ProbeContext, path: string) => void;
  readonly buildWebDavUrl: (endpoint: string, path: string) => string;
  readonly joinWebDavPath: (root: string, relative: string) => string;
  readonly toArrayBuffer: (text: string) => ArrayBuffer;
  readonly isSuccess: (status: number) => boolean;
  readonly isMoveSuccess: (status: number) => boolean;
}

function entryIsPresent(entry: PropfindResult["entries"][number]): boolean {
  return entry.status >= 200 && entry.status < 300;
}

export async function runWebDavProbeEncodingChecks(
  deps: ProbeEncodingDeps,
  ctx: ProbeContext,
  state: ProbeState,
): Promise<void> {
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
    const path = deps.joinWebDavPath(
      deps.rootPath,
      `${deps.prefix}-enc-${index}-${item.name}`,
    );
    expectedPaths.push(path);
    const put = await deps.send(ctx, "PUT", path, {
      headers: { "If-None-Match": "*", "Content-Type": "text/plain; charset=utf-8" },
      body: deps.toArrayBuffer(`easysync-encoding-${item.label}`),
    });
    if (!deps.isSuccess(put.status)) {
      filesOk = false;
      deps.record(ctx, `encoding:${item.label}`, "create-only PUT with an encoded path", `HTTP ${put.status}`, false);
      continue;
    }
    deps.created.push(path);
    const read = await deps.propfind(ctx, path, "0");
    const entry = read.response.status === 207
      ? deps.findPresentEntry(read, path)
        ?? (read.entries.length === 1 && entryIsPresent(read.entries[0]) ? read.entries[0] : undefined)
      : undefined;
    const matched = read.response.status === 207 && read.error === null && entry?.path === path;
    if (!matched) filesOk = false;
    deps.record(
      ctx,
      `encoding:${item.label}`,
      "PUT and PROPFIND round-trip the same decoded name",
      `HTTP ${put.status}; PROPFIND HTTP ${read.response.status}${entry ? `; path ${entry.path}` : ""}`,
      matched,
    );
  }

  const listing = await deps.propfind(ctx, deps.rootPath, "1");
  const listed = new Set(
    listing.response.status === 207 && listing.error === null
      ? listing.entries.filter(entryIsPresent).map((entry) => entry.path)
      : [],
  );
  const missing = expectedPaths.filter((path) => !listed.has(path));
  if (missing.length > 0) filesOk = false;
  deps.record(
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
    const sourcePath = deps.joinWebDavPath(
      deps.rootPath,
      `${deps.prefix}-enc-move-${sourceName}`,
    );
    const targetPath = deps.joinWebDavPath(
      deps.rootPath,
      `${deps.prefix}-enc-move-${targetName}`,
    );
    const sourcePut = await deps.send(ctx, "PUT", sourcePath, {
      headers: { "If-None-Match": "*", "Content-Type": "text/plain; charset=utf-8" },
      body: deps.toArrayBuffer("easysync-encoding-move"),
    });
    if (!deps.isSuccess(sourcePut.status)) {
      deps.record(ctx, "encoding:move-destination", "create-only PUT", `HTTP ${sourcePut.status}`, false);
    } else {
      deps.created.push(sourcePath);
      const move = await deps.send(ctx, "MOVE", sourcePath, {
        headers: {
          Destination: deps.buildWebDavUrl(deps.baseUrl, targetPath),
          Overwrite: "F",
        },
      });
      const moved = deps.isMoveSuccess(move.status);
      const targetRead = moved ? await deps.propfind(ctx, targetPath, "0") : null;
      const targetListed = targetRead !== null
        && targetRead.response.status === 207
        && targetRead.error === null
        && deps.findPresentEntry(targetRead, targetPath) !== undefined;
      const sourceRead = moved ? await deps.propfind(ctx, sourcePath, "0") : null;
      const sourceGone = sourceRead !== null
        && deps.isAbsentFromPropfind(sourceRead, sourcePath);
      moveOk = moved && targetListed && sourceGone;
      if (moved) {
        deps.created.push(targetPath);
        deps.removeCreated(ctx, sourcePath);
      }
      deps.record(
        ctx,
        "encoding:move-destination",
        "MOVE Destination with encoded names; source gone and target present",
        `HTTP ${move.status}; target ${targetListed ? "present" : "missing"}; source ${sourceGone ? "absent" : "still present"}`,
        moveOk,
      );
    }
  } else {
    deps.record(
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
