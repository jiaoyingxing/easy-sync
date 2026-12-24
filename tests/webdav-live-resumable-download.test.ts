import { createHash } from "node:crypto";
import {
  appendFile,
  mkdtemp,
  readFile,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DataAdapter } from "obsidian";
import { describe, expect, it } from "vitest";
import { RemoteError } from "../src/remote/errors";
import { WebDavClient } from "../src/providers/webdav/webdav-client";
import {
  DESKTOP_RESUMABLE_DOWNLOAD_CHUNK_BYTES,
  WebDavProvider,
} from "../src/providers/webdav/webdav-provider";
import {
  webdavCapabilities,
  type WebDavTransport,
} from "../src/providers/webdav/webdav-probe";
import { buildWebDavScopeFields } from "../src/providers/webdav/webdav-scope";
import {
  createLiveWebDavTransport,
  liveBasePath,
  liveRaw,
  readLiveWebDavConfig,
  uniqueLiveFolder,
} from "./helpers/live-webdav";

/**
 * W6 C4：真实 OpenList 上的断线续传 live 用例（provider 方法级，不接执行器）。
 *
 * 默认跳过；设置以下环境变量后运行：
 *   EASYSYNC_WEBDAV_LIVE=1
 *   EASYSYNC_WEBDAV_ENDPOINT=https://…/dav/…
 *   EASYSYNC_WEBDAV_USER=...
 *   EASYSYNC_WEBDAV_PASSWORD=...
 *   EASYSYNC_WEBDAV_LIVE_RESUME_MIB=20（可选，默认 20；下限 9）
 *
 * 步骤：
 * 1. 在 endpoint 下建唯一子文件夹，PUT 一个确定字节文件（`i % 251`），
 *    记录源 SHA-256。
 * 2. 第一次调用 `downloadFileResumableToPath`：包装 transport，让首个 GET
 *    （8 MiB 块）正常返回，之后的 GET 全部回 `status 0`。GET 在客户端内
 *    至多两次尝试，这里持续失败，provider 重试耗尽后抛错；断言 `.part`
 *    停在 8 MiB、侧车存在。
 * 3. 第二次调用：普通 transport，同一 `.part`／侧车。断言首个 Range 从
 *    8 MiB 起、带 If-Range、响应 206，最终大小／SHA-256 与源一致，侧车
 *    删除而 `.part` 保留（provider 成功后交给执行器提交）。
 * 4. 输出一行 LIVE_RESUME_RESULT 读数；`finally` 删除远端文件／文件夹与
 *    本地临时目录。空文件夹 403/404 时记录保留，不静默留数据。
 *
 * 凭据只从环境变量读取，不写入仓库或日志；测试只操作自己的唯一子文件夹。
 */
const liveConfig = readLiveWebDavConfig();
const resumeMiB = Math.max(
  9,
  Number(process.env.EASYSYNC_WEBDAV_LIVE_RESUME_MIB ?? "20") || 20,
);

/** 最小学数学的本地 `.part` 载体：只实现 provider 用到的文件操作。 */
function createFsDataAdapter(): DataAdapter {
  return {
    async stat(path: string) {
      try {
        const info = await stat(path);
        return {
          type: info.isDirectory() ? ("folder" as const) : ("file" as const),
          ctime: info.ctimeMs,
          mtime: info.mtimeMs,
          size: info.size,
        };
      } catch {
        return null;
      }
    },
    async read(path: string): Promise<string> {
      return await readFile(path, "utf8");
    },
    async write(path: string, data: string): Promise<void> {
      await writeFile(path, data, "utf8");
    },
    async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
      await writeFile(path, Buffer.from(data));
    },
    async readBinary(path: string): Promise<ArrayBuffer> {
      const buffer = await readFile(path);
      return buffer.buffer.slice(
        buffer.byteOffset,
        buffer.byteOffset + buffer.byteLength,
      ) as ArrayBuffer;
    },
    async appendBinary(path: string, data: ArrayBuffer): Promise<void> {
      await appendFile(path, Buffer.from(data));
    },
    async remove(path: string): Promise<void> {
      await unlink(path);
    },
  } as unknown as DataAdapter;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** 头名大小写不敏感读取；客户端发的是 `Range`／`If-Range`。 */
function headerOf(
  headers: Readonly<Record<string, string>> | undefined,
  name: string,
): string | null {
  if (!headers) return null;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return null;
}

/** 一行错误摘要：类型／状态优先，避免把整段 XML 错误体灌进读数。 */
function summarizeError(error: unknown): string {
  if (error instanceof RemoteError) {
    return `RemoteError(type=${error.type},status=${error.statusCode})`;
  }
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

describe.skipIf(liveConfig === null)("live WebDAV resumable download (OpenList)", () => {
  it("resumes from the completed 8 MiB chunk after a broken first attempt", async () => {
    const config = liveConfig;
    if (config === null) throw new Error("live WebDAV env is incomplete");

    const base = liveBasePath(config.endpoint);
    const folderPath = `${base}/${uniqueLiveFolder("w6resume")}`;
    const folderUrl = `${new URL(config.endpoint).origin}${folderPath}`;
    const fileName = `resume-${resumeMiB}m.bin`;
    const remotePath = `${folderPath}/${fileName}`;
    const total = resumeMiB * 1024 * 1024;
    const chunk = DESKTOP_RESUMABLE_DOWNLOAD_CHUNK_BYTES;
    const source = new Uint8Array(total);
    for (let index = 0; index < total; index += 1) source[index] = index % 251;
    const sourceHash = createHash("sha256").update(source).digest("hex");
    const localDir = await mkdtemp(join(tmpdir(), "easysync-w6-c4-"));
    const localPath = join(localDir, `${fileName}.part`);
    const sidecarPath = `${localPath}.resume.json`;
    const adapter = createFsDataAdapter();
    const cleanup: Record<string, unknown> = {};
    let folderCreated = false;

    try {
      const mkcol = await liveRaw(config, "MKCOL", folderPath);
      expect([201, 405]).toContain(mkcol.status);
      folderCreated = true;

      const put = await liveRaw(
        config,
        "PUT",
        remotePath,
        source,
        { "Content-Type": "application/octet-stream" },
        300_000,
      );
      expect([200, 201, 204]).toContain(put.status);

      // driveId 与生产一致：`buildWebDavScopeFields` 的 endpointId（origin）。
      const scope = await buildWebDavScopeFields({
        endpoint: folderUrl,
        username: config.username,
      });
      const makePair = (transport: WebDavTransport) => {
        const client = new WebDavClient({
          endpoint: folderUrl,
          credentials: {
            username: config.username,
            password: config.password,
          },
          transport,
          platform: "desktop",
          capabilities: webdavCapabilities("desktop"),
        });
        const provider = new WebDavProvider({
          client,
          driveId: scope.endpointId,
        });
        return { client, provider };
      };

      const liveTransport = createLiveWebDavTransport();

      // 第一次调用：首个块正常，之后所有 GET 返回 status 0。客户端的
      // `webDavRequestAttempts("GET")` 是 2，所以每个后续块都会重试一次再
      // 抛出；这里对所有后续 GET 持续失败，provider 必然把错误交给调用方。
      let firstCallGets = 0;
      const failingTransport: WebDavTransport = async (request) => {
        if (request.method === "GET") {
          firstCallGets += 1;
          if (firstCallGets > 1) {
            return { status: 0, headers: {}, body: new ArrayBuffer(0) };
          }
        }
        return await liveTransport(request);
      };
      const first = makePair(failingTransport);
      const firstStarted = Date.now();
      let firstError: unknown = null;
      try {
        await first.provider.downloadFileResumableToPath(
          "live",
          fileName,
          localPath,
          adapter,
          undefined,
          undefined,
          total,
          sourceHash,
        );
      } catch (error) {
        firstError = error;
      }
      const firstElapsedMs = Date.now() - firstStarted;

      expect(firstError).toBeInstanceOf(RemoteError);
      expect((firstError as RemoteError).statusCode).toBe(0);
      const partAfterFirst = await stat(localPath);
      expect(partAfterFirst.size).toBe(chunk);
      expect(partAfterFirst.size).toBeLessThan(total);
      expect(
        createHash("sha256").update(await readFile(localPath)).digest("hex"),
      ).toBe(
        createHash("sha256").update(source.subarray(0, chunk)).digest("hex"),
      );
      expect(await fileExists(sidecarPath)).toBe(true);
      const sidecar = JSON.parse(await readFile(sidecarPath, "utf8")) as {
        eTag: string;
        remoteSize: number;
        received: number;
      };
      expect(sidecar.remoteSize).toBe(total);
      expect(sidecar.received).toBe(chunk);
      expect(sidecar.eTag.trim().length).toBeGreaterThan(0);

      // 第二次调用：普通 transport，只记录 GET 的 Range／If-Range 与响应码。
      const secondGets: Array<{
        range: string | null;
        ifRange: string | null;
        status: number;
      }> = [];
      const recordingTransport: WebDavTransport = async (request) => {
        const response = await liveTransport(request);
        if (request.method === "GET") {
          secondGets.push({
            range: headerOf(request.headers, "range"),
            ifRange: headerOf(request.headers, "if-range"),
            status: response.status,
          });
        }
        return response;
      };
      const second = makePair(recordingTransport);
      const progress: Array<[number, number]> = [];
      const secondStarted = Date.now();
      const result = await second.provider.downloadFileResumableToPath(
        "live",
        fileName,
        localPath,
        adapter,
        undefined,
        undefined,
        total,
        sourceHash,
        (downloaded, totalBytes) => progress.push([downloaded, totalBytes]),
      );
      const secondElapsedMs = Date.now() - secondStarted;

      expect(secondGets.length).toBeGreaterThan(0);
      // provider 发闭区间：received + 8 MiB - 1（末块截到 total - 1）。
      const expectedFirstRange = `bytes=${chunk}-${Math.min(total, chunk * 2) - 1}`;
      expect(secondGets[0].range).toBe(expectedFirstRange);
      expect(secondGets[0].ifRange).toBe(sidecar.eTag);
      expect(secondGets.every((entry) => entry.status === 206)).toBe(true);
      expect(result.size).toBe(total);
      expect(result.hash).toBe(sourceHash);
      expect(progress[0]).toEqual([chunk, total]);
      expect(progress.at(-1)).toEqual([total, total]);
      // provider 成功后保留 `.part` 与侧车，交给执行器真正落位后清理。
      expect((await stat(localPath)).size).toBe(total);
      expect(
        createHash("sha256").update(await readFile(localPath)).digest("hex"),
      ).toBe(sourceHash);
      expect(await fileExists(sidecarPath)).toBe(true);
      await second.provider.resumableDownload.cleanupResumeSidecar?.(localPath, adapter);
      expect(await fileExists(sidecarPath)).toBe(false);

      const hashMatched = result.hash === sourceHash;
      console.log(`LIVE_RESUME_RESULT ${JSON.stringify({
        remoteBytes: total,
        chunkBytes: chunk,
        chunkMiB: resumeMiB,
        firstAttemptError: summarizeError(firstError),
        firstAttemptGets: firstCallGets,
        partBytesAfterFirst: partAfterFirst.size,
        sidecarAfterFirst: {
          remoteSize: sidecar.remoteSize,
          received: sidecar.received,
        },
        secondFirstRange: secondGets[0]?.range ?? null,
        secondFirstIfRange: secondGets[0]?.ifRange ?? null,
        secondGets: secondGets.length,
        secondGetStatuses: secondGets.map((entry) => entry.status),
        progressFirst: progress[0] ?? null,
        progressLast: progress.at(-1) ?? null,
        elapsedMs: { firstAttempt: firstElapsedMs, secondAttempt: secondElapsedMs },
        hashMatched,
        sizeMatched: result.size === total,
      })}`);
    } finally {
      try {
        const fileDelete = await liveRaw(config, "DELETE", remotePath);
        cleanup.fileDelete = fileDelete.status;
        if (![204, 404].includes(fileDelete.status)) {
          console.log(
            `LIVE_RESUME_DELETE_FILE_FAILED status=${fileDelete.status} body=${fileDelete.body.slice(0, 160)}`,
          );
        }
        const folderDelete = folderCreated
          ? await liveRaw(config, "DELETE", folderPath)
          : null;
        cleanup.folderDelete = folderDelete?.status ?? "skipped";
        if (folderDelete !== null && folderDelete.status === 403) {
          // 空集合 DELETE 被拒绝时文件已删净，记录保留状态；不静默留数据。
          console.log(
            `LIVE_RESUME_FOLDER_RETAINED ${folderPath} status=${folderDelete.status}`,
          );
        } else if (
          folderDelete !== null
          && folderDelete.status !== 204
          && folderDelete.status !== 404
        ) {
          console.log(
            `LIVE_RESUME_DELETE_FOLDER_FAILED status=${folderDelete.status} body=${folderDelete.body.slice(0, 160)}`,
          );
        }
      } finally {
        await rm(localDir, { recursive: true, force: true });
        console.log(`LIVE_RESUME_CLEANUP ${JSON.stringify(cleanup)}`);
      }
    }
  }, 1_800_000);
});
