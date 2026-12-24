import { afterEach, describe, expect, it, vi } from "vitest";
import * as obsidian from "obsidian";
import { OneDriveClient } from "../src/onedrive/client";
import { OneDriveErrorType } from "../src/onedrive/types";

describe("OneDrive shared vault-name registry", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("reads the registry with its eTag and content", async () => {
    const requestSpy = vi.spyOn(obsidian, "requestUrl")
      .mockResolvedValueOnce({
        status: 200,
        headers: {},
        json: {
          id: "registry-id",
          eTag: "registry-etag-1",
          file: {},
          size: 24,
          "@microsoft.graph.downloadUrl": "https://download.example/vault-names.json",
        },
      })
      .mockResolvedValueOnce({
        status: 200,
        headers: {},
        text: '{"version":1,"vaults":{}}',
      });
    const client = new OneDriveClient(async () => "token");

    await expect(client.vaultNaming.readVaultNameRegistry()).resolves.toEqual({
      id: "registry-id",
      eTag: "registry-etag-1",
      content: '{"version":1,"vaults":{}}',
    });
    expect(requestSpy).toHaveBeenCalledWith(expect.objectContaining({
      method: "GET",
      url: expect.stringContaining(
        "/vaults/.easy-sync/vault-names-v1.json",
      ),
    }));
    expect(requestSpy).toHaveBeenCalledTimes(2);
  });

  it("downloads registry content through its pre-authorized URL, not Graph /content", async () => {
    const requestSpy = vi.spyOn(obsidian, "requestUrl")
      .mockResolvedValueOnce({
        status: 200,
        headers: {},
        json: {
          id: "registry-id",
          eTag: "registry-etag-1",
          file: {},
          size: 24,
          "@microsoft.graph.downloadUrl": "https://download.example/vault-names.json",
        },
      })
      .mockImplementation(async (request) => {
        if ((request as { url?: string }).url?.includes("/content")) {
          return {
            status: 401,
            headers: {},
            text: '{"error":{"code":"unauthenticated","message":"Unauthenticated"}}',
          };
        }
        return {
          status: 200,
          headers: {},
          text: '{"version":1,"vaults":{}}',
        };
      });
    const client = new OneDriveClient(async () => "token");

    await expect(client.vaultNaming.readVaultNameRegistry()).resolves.toEqual({
      id: "registry-id",
      eTag: "registry-etag-1",
      content: '{"version":1,"vaults":{}}',
    });
    expect(requestSpy).toHaveBeenNthCalledWith(2, expect.objectContaining({
      method: "GET",
      url: "https://download.example/vault-names.json",
    }));
    expect(requestSpy).not.toHaveBeenCalledWith(expect.objectContaining({
      url: expect.stringContaining("/content"),
    }));
  });

  it("refreshes registry metadata by ID when the first response lacks a download URL", async () => {
    const requestSpy = vi.spyOn(obsidian, "requestUrl")
      .mockResolvedValueOnce({
        status: 200,
        headers: {},
        json: {
          id: "registry-id",
          eTag: "registry-etag-1",
          file: {},
          size: 24,
        },
      })
      .mockResolvedValueOnce({
        status: 200,
        headers: {},
        json: {
          id: "registry-id",
          eTag: "registry-etag-1",
          file: {},
          size: 24,
          "@microsoft.graph.downloadUrl": "https://download.example/vault-names.json",
        },
      })
      .mockResolvedValueOnce({
        status: 200,
        headers: {},
        text: '{"version":1,"vaults":{}}',
      });
    const client = new OneDriveClient(async () => "token");

    await expect(client.vaultNaming.readVaultNameRegistry()).resolves.toEqual({
      id: "registry-id",
      eTag: "registry-etag-1",
      content: '{"version":1,"vaults":{}}',
    });
    expect(requestSpy).toHaveBeenNthCalledWith(2, expect.objectContaining({
      method: "GET",
      url: expect.stringContaining(
        "/me/drive/items/registry-id?select=id,name,size,eTag,file,@microsoft.graph.downloadUrl",
      ),
    }));
    expect(requestSpy).toHaveBeenNthCalledWith(3, expect.objectContaining({
      method: "GET",
      url: "https://download.example/vault-names.json",
    }));
  });

  it("retries once with a fresh metadata URL and otherwise reports a retryable network-class failure", async () => {
    const requestSpy = vi.spyOn(obsidian, "requestUrl")
      .mockResolvedValueOnce({
        status: 200,
        headers: {},
        json: {
          id: "registry-id",
          eTag: "registry-etag-1",
          file: {},
          size: 24,
          "@microsoft.graph.downloadUrl": "https://download.example/vault-names.json",
        },
      })
      .mockRejectedValueOnce(new Error("download URL rejected"))
      .mockResolvedValueOnce({
        status: 200,
        headers: {},
        json: {
          id: "registry-id",
          eTag: "registry-etag-2",
          file: {},
          size: 24,
          "@microsoft.graph.downloadUrl": "https://download.example/vault-names-2.json",
        },
      })
      .mockRejectedValueOnce(new Error("fresh download URL rejected"));
    const client = new OneDriveClient(async () => "token");

    await expect(client.vaultNaming.readVaultNameRegistry()).rejects.toMatchObject({
      type: OneDriveErrorType.NetworkError,
    });
    expect(requestSpy).toHaveBeenNthCalledWith(3, expect.objectContaining({
      method: "GET",
      url: expect.stringContaining("/me/drive/items/registry-id?"),
    }));
    expect(requestSpy).toHaveBeenNthCalledWith(4, expect.objectContaining({
      method: "GET",
      url: "https://download.example/vault-names-2.json",
    }));
    expect(requestSpy).not.toHaveBeenCalledWith(expect.objectContaining({
      url: expect.stringContaining("/content"),
    }));
  });

  it("accepts content through the refreshed pre-authorized URL", async () => {
    vi.spyOn(obsidian, "requestUrl")
      .mockResolvedValueOnce({
        status: 200,
        headers: {},
        json: {
          id: "registry-id",
          eTag: "registry-etag-1",
          file: {},
          size: 24,
          "@microsoft.graph.downloadUrl": "https://download.example/expired.json",
        },
      })
      .mockRejectedValueOnce(new Error("expired"))
      .mockResolvedValueOnce({
        status: 200,
        headers: {},
        json: {
          id: "registry-id",
          eTag: "registry-etag-2",
          file: {},
          size: 24,
          "@microsoft.graph.downloadUrl": "https://download.example/fresh.json",
        },
      })
      .mockResolvedValueOnce({
        status: 200,
        headers: {},
        text: '{"version":1,"vaults":{}}',
      });
    const client = new OneDriveClient(async () => "token");

    await expect(client.vaultNaming.readVaultNameRegistry()).resolves.toEqual({
      id: "registry-id",
      eTag: "registry-etag-2",
      content: '{"version":1,"vaults":{}}',
    });
  });

  it("classifies a missing-URL /content 401 as file-level Unauthorized", async () => {
    const requestSpy = vi.spyOn(obsidian, "requestUrl")
      .mockResolvedValueOnce({
        status: 200,
        headers: {},
        json: { id: "registry-id", eTag: "registry-etag-1", file: {}, size: 24 },
      })
      .mockResolvedValueOnce({
        status: 200,
        headers: {},
        json: { id: "registry-id", eTag: "registry-etag-1", file: {}, size: 24 },
      })
      .mockResolvedValueOnce({
        status: 401,
        headers: {},
        text: '{"error":{"code":"unauthenticated","message":"Unauthenticated"}}',
      });
    const client = new OneDriveClient(async () => "token");

    await expect(client.vaultNaming.readVaultNameRegistry()).rejects.toMatchObject({
      type: OneDriveErrorType.Unauthorized,
    });
    expect(requestSpy).toHaveBeenCalledWith(expect.objectContaining({
      method: "GET",
      url: expect.stringContaining("/me/drive/items/registry-id/content"),
    }));
  });

  it("returns null for a missing registry without conflating other failures", async () => {
    vi.spyOn(obsidian, "requestUrl").mockResolvedValueOnce({
      status: 404,
      headers: {},
      json: { error: { code: "itemNotFound", message: "missing" } },
    });
    const client = new OneDriveClient(async () => "token");
    await expect(client.vaultNaming.readVaultNameRegistry()).resolves.toBeNull();
  });

  it("creates parent folders then writes the registry with conflictBehavior=fail", async () => {
    const requestSpy = vi.spyOn(obsidian, "requestUrl")
      .mockResolvedValueOnce({
        status: 201,
        headers: {},
        json: { id: "vaults-id", name: "vaults", folder: {} },
      })
      .mockResolvedValueOnce({
        status: 201,
        headers: {},
        json: { id: "names-dir-id", name: ".easy-sync", folder: {} },
      })
      .mockResolvedValueOnce({
        status: 201,
        headers: {},
        json: { id: "registry-id", eTag: "registry-etag-1" },
      });
    const client = new OneDriveClient(async () => "token");

    await expect(client.vaultNaming.createVaultNameRegistry('{"version":1,"vaults":{}}'))
      .resolves.toEqual({ id: "registry-id", eTag: "registry-etag-1" });
    const createCall = requestSpy.mock.calls[2]?.[0];
    expect(createCall).toMatchObject({
      method: "PUT",
      url: expect.stringContaining(
        "/vaults/.easy-sync/vault-names-v1.json:/content?@microsoft.graph.conflictBehavior=fail",
      ),
    });
    expect(createCall?.body).toBe('{"version":1,"vaults":{}}');
  });

  it("updates the registry by item id with If-Match", async () => {
    const requestSpy = vi.spyOn(obsidian, "requestUrl").mockResolvedValueOnce({
      status: 200,
      headers: {},
      json: { id: "registry-id", eTag: "registry-etag-2" },
    });
    const client = new OneDriveClient(async () => "token");

    await expect(
      client.vaultNaming.updateVaultNameRegistry("registry-id", "registry-etag-1", "{}"),
    ).resolves.toEqual({ id: "registry-id", eTag: "registry-etag-2" });
    expect(requestSpy).toHaveBeenCalledWith(expect.objectContaining({
      method: "PUT",
      url: expect.stringContaining("/me/drive/items/registry-id/content"),
      headers: expect.objectContaining({ "If-Match": "registry-etag-1" }),
    }));
  });

  it("lists only vault folders and filters the registry control folder", async () => {
    const requestSpy = vi.spyOn(obsidian, "requestUrl").mockResolvedValueOnce({
      status: 200,
      headers: {},
      json: {
        value: [
          { id: "vault-a", name: "Alpha", folder: {} },
          { id: "names-dir", name: ".easy-sync", folder: {} },
          { id: "loose-file", name: "notes.md", file: {} },
        ],
      },
    });
    const client = new OneDriveClient(async () => "token");

    const folders = await client.vaultNaming.listVaultDirectories();

    expect(folders.map((folder) => folder.name)).toEqual(["Alpha"]);
    expect(requestSpy).toHaveBeenCalledWith(expect.objectContaining({
      method: "GET",
      url: expect.stringContaining("/vaults:/children?$select=id,name,folder,eTag,parentReference&$top=200"),
    }));
  });

  it("probes canonical and legacy-encoded same-name repositories without hiding unknown failures", async () => {
    const encoded = encodeURIComponent("我的库");
    const legacyEncoded = encodeURIComponent(encoded);
    const canonicalPath = `/vaults/${encoded}/.easy-sync:/children`;
    const legacyPath = `/vaults/${legacyEncoded}/.easy-sync:/children`;
    const canonicalMetaPath = `/vaults/${encoded}?$select=id,name`;
    const legacyMetaPath = `/vaults/${legacyEncoded}?$select=id,name`;
    const live = {
      status: 200,
      headers: {},
      json: { value: [{ id: "slot", name: "protocol-v3.json" }] },
    };
    const canonicalMeta = {
      status: 200,
      headers: {},
      json: { id: "canonical-vault", name: "我的库", folder: {} },
    };
    const legacyMeta = {
      status: 200,
      headers: {},
      json: { id: "legacy-vault", name: encoded, folder: {} },
    };
    const noSlot = {
      status: 200,
      headers: {},
      json: { value: [{ id: "ordinary", name: "readme.md" }] },
    };
    const notFound = {
      status: 404,
      headers: {},
      json: { error: { code: "itemNotFound", message: "missing" } },
    };
    const serverError = {
      status: 500,
      headers: {},
      json: { error: { code: "generalException", message: "failed" } },
    };
    const requests: string[] = [];
    const respond = (
      input: { url: string },
      canonical: typeof live,
      legacy: typeof live,
    ) => {
      requests.push(input.url);
      if (input.url.includes(legacyPath)) return legacy;
      if (input.url.includes(canonicalPath)) return canonical;
      if (input.url.includes(legacyMetaPath)) return legacyMeta;
      if (input.url.includes(canonicalMetaPath)) return canonicalMeta;
      throw new Error(`unexpected request: ${input.url}`);
    };
    let canonical = live;
    let legacy = live;
    vi.spyOn(obsidian, "requestUrl").mockImplementation(async (input) =>
      respond(input as { url: string }, canonical, legacy));
    const client = new OneDriveClient(async () => "token");

    await expect(client.vaultNaming.probeLiveRepositoryForVaultName("我的库"))
      .resolves.toBe("live");
    expect(requests).toHaveLength(2);
    expect(requests[0]).toContain(canonicalPath);
    expect(requests[1]).toContain(canonicalMetaPath);

    requests.length = 0;
    canonical = notFound;
    legacy = live;
    await expect(client.vaultNaming.probeLiveRepositoryForVaultName("我的库"))
      .resolves.toBe("live");
    expect(requests).toHaveLength(3);
    expect(requests[0]).toContain(canonicalPath);
    expect(requests[1]).toContain(legacyPath);
    expect(requests[2]).toContain(legacyMetaPath);

    requests.length = 0;
    canonical = noSlot;
    legacy = notFound;
    await expect(client.vaultNaming.probeLiveRepositoryForVaultName("我的库"))
      .resolves.toBe("absent");
    expect(requests).toHaveLength(2);

    requests.length = 0;
    canonical = serverError;
    legacy = notFound;
    await expect(client.vaultNaming.probeLiveRepositoryForVaultName("我的库"))
      .resolves.toBe("unknown");
    expect(requests.some((url) => url.includes(canonicalPath))).toBe(true);
    expect(requests.some((url) => url.includes(legacyPath))).toBe(true);
  });

  it("does not treat a case-variant directory as the exact same-name live repository", async () => {
    const requests: string[] = [];
    vi.spyOn(obsidian, "requestUrl").mockImplementation(async (input) => {
      const url = (input as { url: string }).url;
      requests.push(url);
      if (url.includes("/vaults/Notes/.easy-sync:/children")) {
        return {
          status: 200,
          headers: {},
          json: { value: [{ id: "slot", name: "protocol-v3.json" }] },
        };
      }
      if (url.includes("/vaults/Notes?$select=id,name")) {
        return {
          status: 200,
          headers: {},
          json: { id: "lower-id", name: "notes", folder: {} },
        };
      }
      throw new Error(`unexpected request: ${url}`);
    });
    const client = new OneDriveClient(async () => "token");

    await expect(client.vaultNaming.probeLiveRepositoryForVaultName("Notes"))
      .resolves.toBe("absent");
    expect(requests.some((url) => url.includes("?$select=id,name"))).toBe(true);
  });
});
