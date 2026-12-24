/**
 * Regression coverage for the 2026-12 review findings in the OneDrive client:
 *
 * - restore / normal-absence 404s must not drop the resolved storage binding
 *   (rename-follow and legacy encoded vault directories);
 * - `/content` 401 is a file/object refusal, never session `AuthExpired`;
 * - streamed resume refuses a visible wrong-start 206 instead of appending it;
 * - the dormant rename occupancy probe checks canonical and legacy paths;
 * - continuation/nextLink pages cannot loop forever.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import * as obsidian from "obsidian";
import { OneDriveClient } from "../src/onedrive/client";
import { sha256Hex } from "../src/crypto";
import { APP_FOLDER_PATHS, OneDriveError, OneDriveErrorType } from "../src/onedrive/types";
import { isAuthFailure } from "../src/sync/sync-executor";

const VAULT = "中文测试仓库";
const CANONICAL_NAME = encodeURIComponent(VAULT);
const LEGACY_NAME = encodeURIComponent(CANONICAL_NAME);
const SCOPE = {
  driveId: "drive-id",
  vaultFolderId: "vault-folder-id",
  filesRootId: "files-root-id",
};
const UPLOAD_OK = {
  status: 200,
  headers: {},
  json: { id: "uploaded-id", eTag: "etag-uploaded" },
};

function notFound() {
  return {
    status: 404,
    headers: {},
    json: { error: { code: "itemNotFound", message: "missing" } },
  };
}

function bindLegacyScope(client: OneDriveClient): void {
  expect(client.restoreVaultScope(
    VAULT,
    SCOPE,
    `https://graph.microsoft.com/v1.0/me/drive/special/approot:/vaults/${LEGACY_NAME}/files:/delta?token=known`,
  )).toBe(true);
}

function uploadedPath(spy: ReturnType<typeof vi.spyOn>, callIndex: number): string {
  const call = spy.mock.calls[callIndex] as unknown as [{ url: string }];
  return String(call[0].url);
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("OneDrive client: 404s keep the resolved storage binding", () => {
  it("keeps the legacy binding after a restore 404 and uploads under the bound directory", async () => {
    const requestSpy = vi.spyOn(obsidian, "requestUrl")
      .mockResolvedValueOnce(notFound() as never)
      .mockResolvedValueOnce(UPLOAD_OK as never);
    const client = new OneDriveClient(async () => "token");
    bindLegacyScope(client);

    await expect(client.restoreDeletedRemoteItemById("deleted-note-id"))
      .rejects.toMatchObject<Partial<OneDriveError>>({
        type: OneDriveErrorType.NotFound,
        statusCode: 404,
      });
    // The caller falls back to a fresh upload; it must stay in the directory
    // the rename-follow / legacy binding resolved, not the local vault name.
    await client.uploadFile(VAULT, "probe.md", new ArrayBuffer(1));

    expect(requestSpy).toHaveBeenCalledTimes(2);
    expect(uploadedPath(requestSpy, 1))
      .toContain(`/vaults/${LEGACY_NAME}/files/probe.md:/content`);
    expect(uploadedPath(requestSpy, 1))
      .not.toContain(`/vaults/${CANONICAL_NAME}/files/`);
  });

  it("keeps the binding across a normal-absence legacy baseline read", async () => {
    const requestSpy = vi.spyOn(obsidian, "requestUrl")
      .mockResolvedValueOnce(notFound() as never)
      .mockResolvedValueOnce(UPLOAD_OK as never);
    const client = new OneDriveClient(async () => "token");
    bindLegacyScope(client);

    await expect(client.downloadBaseline(VAULT)).resolves.toBeNull();
    await client.uploadFile(VAULT, "probe.md", new ArrayBuffer(1));

    expect(uploadedPath(requestSpy, 1))
      .toContain(`/vaults/${LEGACY_NAME}/files/probe.md:/content`);
  });

  it("keeps the binding across a normal-absence CloudBootstrapV2 directory read", async () => {
    const requestSpy = vi.spyOn(obsidian, "requestUrl")
      .mockResolvedValueOnce(notFound() as never)
      .mockResolvedValueOnce(UPLOAD_OK as never);
    const client = new OneDriveClient(async () => "token");
    bindLegacyScope(client);

    await expect(client.readCloudBootstrapV2(VAULT))
      .rejects.toMatchObject<Partial<OneDriveError>>({
        type: OneDriveErrorType.NotFound,
      });
    await client.uploadFile(VAULT, "probe.md", new ArrayBuffer(1));

    expect(uploadedPath(requestSpy, 1))
      .toContain(`/vaults/${LEGACY_NAME}/files/probe.md:/content`);
  });

  it("keeps the binding across normal-absence shared protocol directory reads", async () => {
    const requestSpy = vi.spyOn(obsidian, "requestUrl").mockImplementation(
      async (request: unknown) => {
        const url = String((request as { url?: string }).url ?? request);
        if (url.includes("/files/probe.md:/content")) return UPLOAD_OK as never;
        return notFound() as never;
      },
    );
    const client = new OneDriveClient(async () => "token");
    bindLegacyScope(client);

    await client.readSharedSyncProtocolObjects(VAULT).catch(() => undefined);
    await expect(client.readSharedSyncProtocolV2(VAULT)).rejects.toMatchObject({
      type: OneDriveErrorType.NotFound,
    });
    await client.uploadFile(VAULT, "probe.md", new ArrayBuffer(1));

    const uploadIndex = requestSpy.mock.calls.findIndex(([request]) =>
      String((request as { url?: string }).url ?? "").includes(
        "/files/probe.md:/content",
      ));
    expect(uploadIndex).toBeGreaterThanOrEqual(0);
    expect(uploadedPath(requestSpy, uploadIndex))
      .toContain(`/vaults/${LEGACY_NAME}/files/probe.md:/content`);
    expect(uploadedPath(requestSpy, uploadIndex))
      .not.toContain(`/vaults/${CANONICAL_NAME}/files/`);
  });

  it("keeps the binding across normal-absence repository detection reads", async () => {
    const requestSpy = vi.spyOn(obsidian, "requestUrl").mockImplementation(
      async (request: unknown) => {
        const url = String((request as { url?: string }).url ?? request);
        if (url.includes("/files/probe.md:/content")) return UPLOAD_OK as never;
        return notFound() as never;
      },
    );
    const client = new OneDriveClient(async () => "token");
    bindLegacyScope(client);

    await expect(client.vaultNaming.observeVaultRepositories(VAULT))
      .resolves.toEqual({ kind: "listing-missing", exactProbe: "absent" });
    await client.uploadFile(VAULT, "probe.md", new ArrayBuffer(1));

    const uploadIndex = requestSpy.mock.calls.findIndex(([request]) =>
      String((request as { url?: string }).url ?? "").includes(
        "/files/probe.md:/content",
      ));
    expect(uploadIndex).toBeGreaterThanOrEqual(0);
    expect(uploadedPath(requestSpy, uploadIndex))
      .toContain(`/vaults/${LEGACY_NAME}/files/probe.md:/content`);
  });

  it("does not drop the binding on an unexpected 404 from an ID-addressed route", async () => {
    // `/me/drive/items/{id}` proves the item is absent, not that the resolved
    // storage vault name changed. Clearing the caches here would send a later
    // fallback upload to a canonical/local-name directory.
    const requestSpy = vi.spyOn(obsidian, "requestUrl")
      .mockResolvedValueOnce(notFound() as never)
      .mockResolvedValueOnce(UPLOAD_OK as never);
    const client = new OneDriveClient(async () => "token");
    bindLegacyScope(client);

    await expect(client.readCloudBootstrapV2ById("bootstrap-id"))
      .rejects.toMatchObject<Partial<OneDriveError>>({
        type: OneDriveErrorType.NotFound,
      });
    await client.uploadFile(VAULT, "probe.md", new ArrayBuffer(1));

    expect(uploadedPath(requestSpy, 1))
      .toContain(`/vaults/${LEGACY_NAME}/files/probe.md:/content`);
  });

  it("still drops the path caches on an unexpected 404 from a path-addressed vault route", async () => {
    // The fix is shape-based, not a blanket "never clear": an unexpected 404
    // on the resolved vault path still means the directory may have moved.
    const requestSpy = vi.spyOn(obsidian, "requestUrl")
      .mockResolvedValueOnce(notFound() as never)
      .mockResolvedValueOnce(UPLOAD_OK as never);
    const client = new OneDriveClient(async () => "token");
    bindLegacyScope(client);

    await expect(client.listFiles(VAULT)).rejects.toMatchObject({
      type: OneDriveErrorType.NotFound,
    });
    await client.uploadFile(VAULT, "probe.md", new ArrayBuffer(1));

    expect(uploadedPath(requestSpy, 1))
      .toContain(`/vaults/${CANONICAL_NAME}/files/probe.md:/content`);
  });
});

describe("OneDrive client: /content 401 is object-level, not session expiry", () => {
  it("maps a /content shortcut 401 to Unauthorized and never marks an auth failure", async () => {
    // P1 (round 2 P1-3): the first file learns `downloadMethod = "content"`
    // via the path /content tier. The second file's `/content` shortcut then
    // answers 401; it used to rethrow raw AuthExpired and pause automatic sync.
    const content = new Uint8Array([1, 2, 3, 4]);
    const requestSpy = vi.spyOn(obsidian, "requestUrl").mockImplementation(async (request) => {
      const url = String(request.url);
      if (url.includes("?select=")) {
        return {
          status: 200,
          headers: {},
          json: {
            "@microsoft.graph.downloadUrl": `https://cdn.example/${url.includes("id-a") ? "a" : "b"}.bin`,
          },
        } as never;
      }
      if (url.startsWith("https://cdn.example/")) {
        throw new Error("net::ERR_NETWORK_DEAD");
      }
      if (url.includes("/content") && url.includes("a.bin")) {
        return { status: 200, headers: {}, arrayBuffer: content.buffer } as never;
      }
      if (url.includes("/content")) {
        return {
          status: 401,
          headers: {},
          json: { error: { code: "unauthenticated", message: "content denied" } },
        } as never;
      }
      throw new Error(`unexpected request ${url}`);
    });
    const client = new OneDriveClient(async () => "token");

    const first = await client.downloadFile("testVault", "a.bin", undefined, "id-a", 4);
    expect(new Uint8Array(first)).toEqual(content);

    const secondRequestsBefore = requestSpy.mock.calls.length;
    const failure = await client.downloadFile("testVault", "b.bin", undefined, "id-b", 4)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(OneDriveError);
    expect(failure).toMatchObject<Partial<OneDriveError>>({
      type: OneDriveErrorType.Unauthorized,
      statusCode: 401,
    });
    // The executor's unified auth-failure check must not see AuthExpired here.
    expect(isAuthFailure(failure)).toBe(false);
    // The shortcut is terminal for this file: exactly one request, no CDN
    // walk and no AuthExpired-driven pause.
    const secondRequests = requestSpy.mock.calls.slice(secondRequestsBefore);
    expect(secondRequests).toHaveLength(1);
    expect(String(secondRequests[0][0].url)).toContain("/content");
    expect(String(secondRequests[0][0].url)).toContain("b.bin");
  });

  it("maps the shared-protocol /content fallback 401 to Unauthorized", async () => {
    const denied = {
      status: 401,
      headers: {},
      json: { error: { code: "unauthenticated", message: "content denied" } },
    };
    vi.spyOn(obsidian, "requestUrl").mockImplementation(async (request) => {
      const url = String(request.url);
      if (url === "https://download.example/protocol-v3.json") {
        throw new Error("blocked download host");
      }
      if (url.includes("/me/drive/items/protocol-id?select=")) {
        return {
          status: 200,
          headers: {},
          json: {
            id: "protocol-id",
            name: "protocol-v3.json",
            size: 16,
            eTag: "protocol-etag",
            file: {},
            "@microsoft.graph.downloadUrl": "https://download.example/protocol-v3.json",
          },
        } as never;
      }
      if (url.includes("/me/drive/items/protocol-id/content")) return denied as never;
      throw new Error(`unexpected request ${url}`);
    });
    const client = new OneDriveClient(async () => "token");

    const failure = await client.readSharedSyncProtocolV3ById("protocol-id")
      .catch((error: unknown) => error);

    expect(failure).toMatchObject<Partial<OneDriveError>>({
      type: OneDriveErrorType.Unauthorized,
      statusCode: 401,
    });
    expect(isAuthFailure(failure)).toBe(false);
  });

  it("maps a LAN control /content fallback 401 to Unauthorized", async () => {
    vi.spyOn(obsidian, "requestUrl").mockImplementation(async (request) => {
      const url = String(request.url);
      if (url === "https://download.example/pairing") {
        throw new Error("blocked download host");
      }
      if (url.includes("/.easy-sync/lan-pairing-v1.json")) {
        return {
          status: 200,
          headers: {},
          json: {
            id: "control-id",
            name: "lan-pairing-v1.json",
            size: 16,
            eTag: "control-etag",
            file: {},
            "@microsoft.graph.downloadUrl": "https://download.example/pairing",
          },
        } as never;
      }
      if (url.includes("/me/drive/items/control-id/content")) {
        return {
          status: 401,
          headers: {},
          json: { error: { code: "unauthenticated", message: "content denied" } },
        } as never;
      }
      throw new Error(`unexpected request ${url}`);
    });
    const client = new OneDriveClient(async () => "token");

    const failure = await client.readPluginControlText(
      "testVault",
      "lan-pairing-v1.json",
      1024,
      "LAN signal",
    ).catch((error: unknown) => error);

    expect(failure).toMatchObject<Partial<OneDriveError>>({
      type: OneDriveErrorType.Unauthorized,
      statusCode: 401,
    });
    expect(isAuthFailure(failure)).toBe(false);
  });

  it("maps legacy baseline and version /content 401s to Unauthorized", async () => {
    const denied = {
      status: 401,
      headers: {},
      json: { error: { code: "unauthenticated", message: "content denied" } },
    };
    const requestSpy = vi.spyOn(obsidian, "requestUrl").mockImplementation(async (request) => {
      const url = String(request.url);
      if (url === "https://download.example/baseline.json") {
        throw new Error("blocked download host");
      }
      if (url === "https://download.example/version-3") {
        throw new Error("blocked download host");
      }
      if (url.endsWith("/.easy-sync:/children")) {
        return {
          status: 200,
          headers: {},
          json: {
            value: [{
              id: "baseline-id",
              name: "baseline.json",
              file: {},
              size: 10,
              "@microsoft.graph.downloadUrl": "https://download.example/baseline.json",
            }],
          },
        } as never;
      }
      if (url.includes("/me/drive/items/baseline-id?select=")) {
        return { status: 200, headers: {}, json: { size: 10 } } as never;
      }
      if (url.includes("/me/drive/items/baseline-id/content")) return denied as never;
      if (url.includes("/me/drive/items/version-item/versions/3.0/content")) {
        return denied as never;
      }
      throw new Error(`unexpected request ${url}`);
    });
    const client = new OneDriveClient(async () => "token");

    const baselineFailure = await client.downloadBaseline("testVault")
      .catch((error: unknown) => error);
    expect(baselineFailure).toMatchObject<Partial<OneDriveError>>({
      type: OneDriveErrorType.Unauthorized,
      statusCode: 401,
    });
    expect(isAuthFailure(baselineFailure)).toBe(false);

    const versionFailure = await client.downloadDriveItemVersionContent({
      driveItemId: "version-item",
      versionId: "3.0",
      downloadUrl: "https://download.example/version-3",
      size: 10,
    }).catch((error: unknown) => error);
    expect(versionFailure).toMatchObject<Partial<OneDriveError>>({
      type: OneDriveErrorType.Unauthorized,
      statusCode: 401,
    });
    expect(isAuthFailure(versionFailure)).toBe(false);
    expect(requestSpy.mock.calls.some(([request]) =>
      String(request.url).includes("/versions/3.0/content"))).toBe(true);
  });

  it("keeps ordinary Graph 401 responses classified as AuthExpired", async () => {
    vi.spyOn(obsidian, "requestUrl").mockRejectedValueOnce({
      status: 401,
      headers: {},
      json: { error: { code: "InvalidAuthenticationToken", message: "expired" } },
    });
    const client = new OneDriveClient(async () => "token");

    const failure = await client.getDelta("testVault").catch((error: unknown) => error);
    expect(failure).toMatchObject<Partial<OneDriveError>>({
      type: OneDriveErrorType.AuthExpired,
      statusCode: 401,
    });
    expect(isAuthFailure(failure)).toBe(true);
  });
});

describe("OneDrive client: streamed resume validates Content-Range", () => {
  function installWindowFetch(
    fetchSpy: ReturnType<typeof vi.fn>,
  ): () => void {
    const original = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = { fetch: fetchSpy };
    return () => {
      if (original === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = original;
    };
  }

  function makeAdapter() {
    let file = new Uint8Array(0);
    return {
      file: () => file,
      adapter: {
        writeBinary: vi.fn(async (_path: string, data: ArrayBuffer) => {
          file = new Uint8Array(data.slice(0));
        }),
        appendBinary: vi.fn(async (_path: string, data: ArrayBuffer) => {
          const merged = new Uint8Array(file.length + data.byteLength);
          merged.set(file);
          merged.set(new Uint8Array(data), file.length);
          file = merged;
        }),
        readBinary: vi.fn(async () => file.slice().buffer),
        remove: vi.fn(async () => {
          file = new Uint8Array(0);
        }),
      },
    };
  }

  it("discards a visible wrong-start 206 and re-downloads from byte 0 (hashless)", async () => {
    // P2 O3: a hashless plan trusts size. A broken endpoint that answers a
    // Range request with `Content-Range: bytes 0-4/8` and ONLY the remaining
    // byte count used to be appended after the 3-byte prefix, yielding an
    // 8-byte corrupt file that matches the declared size. The visible start
    // now rejects that body and re-fetches the whole file.
    const content = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const expectedHash = await sha256Hex(content.buffer);
    const corruptAssembly = new Uint8Array([1, 2, 3, 1, 2, 3, 4, 5]);
    expect(corruptAssembly.byteLength).toBe(content.byteLength);
    expect(await sha256Hex(corruptAssembly.buffer)).not.toBe(expectedHash);

    let emittedFirstChunk = false;
    const fetchSpy = vi.fn((_url: string, init?: { headers?: Record<string, string> }) => {
      if (init?.headers?.Range === "bytes=3-") {
        // Visible wrong start: full file start, but only the remaining length.
        return Promise.resolve(new Response(content.subarray(0, 5), {
          status: 206,
          headers: {
            "Content-Range": "bytes 0-4/8",
            "Content-Length": "5",
          },
        }));
      }
      if (!emittedFirstChunk) {
        emittedFirstChunk = true;
        let pulls = 0;
        return Promise.resolve(new Response(new ReadableStream<Uint8Array>({
          pull(controller) {
            if (pulls === 0) {
              pulls += 1;
              controller.enqueue(content.subarray(0, 3));
            } else {
              controller.error(new Error("stalled"));
            }
          },
        }), { status: 200, headers: { "Content-Length": "8" } }));
      }
      // The full re-fetch after the wrong-start 206 was discarded (path
      // /content on the rerun, the CDN URL would satisfy the same branch).
      return Promise.resolve(new Response(content, {
        status: 200,
        headers: { "Content-Length": "8" },
      }));
    });
    const restore = installWindowFetch(fetchSpy);
    const { file, adapter } = makeAdapter();
    try {
      const client = new OneDriveClient(async () => "token");
      const result = await client.downloadFileToPath(
        "testVault",
        "recording.m4a",
        ".easy-sync/tmp/recordings/recording.m4a.part",
        adapter as never,
        "https://download.example/recording.m4a",
        undefined,
        content.byteLength,
        // deliberately no expectedSha256: size alone must not accept corruption
        undefined,
      );

      expect(result.size).toBe(content.byteLength);
      expect(result.hash).toBe(expectedHash);
      expect(Array.from(file())).toEqual(Array.from(content));
      const ranges = fetchSpy.mock.calls.map(([, init]) => init?.headers?.Range ?? null);
      expect(ranges).toEqual([null, "bytes=3-", null]);
    } finally {
      restore();
    }
  });

  it("keeps accepting a 206 whose Content-Range is hidden (status + length contract)", async () => {
    const content = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const expectedHash = await sha256Hex(content.buffer);
    let first = true;
    const fetchSpy = vi.fn((_url: string, init?: { headers?: Record<string, string> }) => {
      if (first) {
        first = false;
        let pulls = 0;
        return Promise.resolve(new Response(new ReadableStream<Uint8Array>({
          pull(controller) {
            if (pulls === 0) {
              pulls += 1;
              controller.enqueue(content.subarray(0, 3));
            } else {
              controller.error(new Error("stalled"));
            }
          },
        }), { status: 200, headers: { "Content-Length": "8" } }));
      }
      expect(init?.headers?.Range).toBe("bytes=3-");
      return Promise.resolve(new Response(content.subarray(3), {
        status: 206,
        // No Content-Range: the renderer hides it. 206 + exact remaining body
        // length remains the documented contract.
        headers: { "Content-Length": "5" },
      }));
    });
    const restore = installWindowFetch(fetchSpy);
    const { file, adapter } = makeAdapter();
    try {
      const client = new OneDriveClient(async () => "token");
      const result = await client.downloadFileToPath(
        "testVault",
        "recording.m4a",
        ".easy-sync/tmp/recordings/recording.m4a.part",
        adapter as never,
        "https://download.example/recording.m4a",
        undefined,
        content.byteLength,
        expectedHash,
      );

      expect(result).toEqual({ size: content.byteLength, hash: expectedHash });
      expect(Array.from(file())).toEqual(Array.from(content));
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    } finally {
      restore();
    }
  });
});

describe("OneDrive client: dormant rename occupancy probe", () => {
  function renameResponse(vaultName: string, cloudName: string) {
    return vi.spyOn(obsidian, "requestUrl").mockImplementation(async (request) => {
      const url = String(request.url);
      if (url.endsWith("/me/drive/items/vault-folder-id")) {
        return {
          status: 200,
          headers: {},
          json: {
            id: "vault-folder-id",
            name: cloudName,
            folder: {},
            parentReference: { driveId: "drive-id", id: "vaults-root-id" },
          },
        } as never;
      }
      if (url.endsWith("/me/drive/items/files-root-id")) {
        return {
          status: 200,
          headers: {},
          json: {
            id: "files-root-id",
            name: "files",
            folder: {},
            parentReference: { driveId: "drive-id", id: "vault-folder-id" },
          },
        } as never;
      }
      if (url === `https://graph.microsoft.com/v1.0${APP_FOLDER_PATHS.vaultDir(vaultName)}`) {
        return {
          status: 200,
          headers: {},
          json: { id: "occupying-vault-id", name: vaultName, folder: {} },
        } as never;
      }
      if (url === `https://graph.microsoft.com/v1.0${APP_FOLDER_PATHS.vaultDir(encodeURIComponent(vaultName))}`) {
        return notFound() as never;
      }
      throw new Error(`unexpected request ${url}`);
    });
  }

  it("detects an occupied canonical directory even when the legacy encoded path is free", async () => {
    // P3: the probe only asked for the double-encoded legacy path, so a
    // canonical Chinese/space directory owned by another sync line was
    // misreported as free. It must check both shapes.
    const requestSpy = renameResponse(VAULT, "旧云端名");
    const client = new OneDriveClient(async () => "token");

    await expect(client.resolveCommittedScopeAfterRename(VAULT, SCOPE)).resolves.toEqual({
      kind: "occupied",
      cloudName: "旧云端名",
      occupiedVaultFolderId: "occupying-vault-id",
    });
    const urls = requestSpy.mock.calls.map(([request]) => String(request.url));
    expect(urls).toContain(
      `https://graph.microsoft.com/v1.0${APP_FOLDER_PATHS.vaultDir(VAULT)}`,
    );
  });

  it("stays free when both canonical and legacy occupancy paths are absent", async () => {
    const requestSpy = vi.spyOn(obsidian, "requestUrl").mockImplementation(async (request) => {
      const url = String(request.url);
      if (url.endsWith("/me/drive/items/vault-folder-id")) {
        return {
          status: 200,
          headers: {},
          json: {
            id: "vault-folder-id",
            name: "旧云端名",
            folder: {},
            parentReference: { driveId: "drive-id", id: "vaults-root-id" },
          },
        } as never;
      }
      if (url.endsWith("/me/drive/items/files-root-id")) {
        return {
          status: 200,
          headers: {},
          json: {
            id: "files-root-id",
            name: "files",
            folder: {},
            parentReference: { driveId: "drive-id", id: "vault-folder-id" },
          },
        } as never;
      }
      if (url.includes("/me/drive/special/approot:/vaults/")) return notFound() as never;
      throw new Error(`unexpected request ${url}`);
    });
    const client = new OneDriveClient(async () => "token");

    await expect(client.resolveCommittedScopeAfterRename(VAULT, SCOPE)).resolves.toEqual({
      kind: "free",
      cloudName: "旧云端名",
    });
    // ASCII vault names dedupe to one canonical probe; here both encodings are
    // distinct, so both shapes were checked.
    expect(requestSpy.mock.calls.filter(([request]) =>
      String(request.url).includes("/me/drive/special/approot:/vaults/"))).toHaveLength(2);
  });
});

describe("OneDrive client: nextLink loops fail closed instead of repeating forever", () => {
  it("stops delta pagination when a nextLink repeats a requested page", async () => {
    const requestSpy = vi.spyOn(obsidian, "requestUrl").mockImplementation(async (request) => ({
      status: 200,
      headers: {},
      json: { value: [], "@odata.nextLink": String(request.url) },
    }) as never);
    const client = new OneDriveClient(async () => "token");

    await expect(client.getDelta("testVault")).rejects.toThrow("Delta pagination repeated a page");
    expect(requestSpy).toHaveBeenCalledTimes(1);
  });

  it("stops folder-by-id pagination when a nextLink repeats a requested page", async () => {
    const requestSpy = vi.spyOn(obsidian, "requestUrl").mockImplementation(async (request) => ({
      status: 200,
      headers: {},
      json: { value: [], "@odata.nextLink": String(request.url) },
    }) as never);
    const client = new OneDriveClient(async () => "token");

    await expect(client.listFolderChildrenById("folder-id"))
      .rejects.toThrow("Folder child listing pagination repeated a page");
    expect(requestSpy).toHaveBeenCalledTimes(1);
  });

  it("stops recursive listing pagination when a nextLink repeats a requested page", async () => {
    const requestSpy = vi.spyOn(obsidian, "requestUrl").mockImplementation(async (request) => ({
      status: 200,
      headers: {},
      json: { value: [], "@odata.nextLink": String(request.url) },
    }) as never);
    const client = new OneDriveClient(async () => "token");

    await expect(client.listFiles("testVault"))
      .rejects.toThrow("Folder listing pagination repeated a page");
    expect(requestSpy).toHaveBeenCalledTimes(1);
  });
});
