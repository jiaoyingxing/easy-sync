import { afterEach, describe, expect, it, vi } from "vitest";
import { OneDriveClient } from "../src/onedrive/client";

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]).buffer;

function metadataResponse(url: string) {
  return {
    status: 200,
    headers: { "Content-Type": "application/json" },
    json: {
      value: [{ large: { width: 800, height: 800, url } }],
    },
    text: "",
    arrayBuffer: new ArrayBuffer(0),
  } as never;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("OneDriveClient.getDriveItemThumbnail", () => {
  it("reads the thumbnail URL and returns image bytes, never the original file", async () => {
    const obsidian = await import("obsidian");
    const requestSpy = vi.spyOn(obsidian, "requestUrl").mockImplementation(
      async (request) => {
        if (request.url.includes("/thumbnails?")) {
          return metadataResponse("https://cdn.example/thumb.jpg");
        }
        if (request.url === "https://cdn.example/thumb.jpg") {
          return {
            status: 200,
            headers: { "Content-Type": "image/jpeg" },
            json: null,
            text: "",
            arrayBuffer: JPEG,
          } as never;
        }
        throw new Error(`unexpected URL: ${request.url}`);
      },
    );
    const client = new OneDriveClient(async () => "token");

    const result = await client.getDriveItemThumbnail("item/1");

    expect(result?.contentType).toBe("image/jpeg");
    expect(new Uint8Array(result!.bytes)).toEqual(new Uint8Array(JPEG));
    expect(requestSpy.mock.calls[0][0].url).toContain(
      "/me/drive/items/item%2F1/thumbnails?$select=large",
    );
    expect(requestSpy).toHaveBeenCalledTimes(2);
  });

  it("treats an empty thumbnail list as no preview", async () => {
    const obsidian = await import("obsidian");
    const requestSpy = vi.spyOn(obsidian, "requestUrl").mockResolvedValue({
      status: 200,
      headers: { "Content-Type": "application/json" },
      json: { value: [] },
      text: "",
      arrayBuffer: new ArrayBuffer(0),
    } as never);
    const client = new OneDriveClient(async () => "token");

    await expect(client.getDriveItemThumbnail("zip-id")).resolves.toBeNull();
    expect(requestSpy).toHaveBeenCalledTimes(1);
  });

  it("rejects a non-image problem document (audio has no usable thumbnail)", async () => {
    const obsidian = await import("obsidian");
    vi.spyOn(obsidian, "requestUrl").mockImplementation(async (request) => {
      if (request.url.includes("/thumbnails?")) {
        return metadataResponse("https://cdn.example/thumb");
      }
      return {
        status: 200,
        headers: { "Content-Type": "application/problem+json" },
        json: null,
        text: "",
        arrayBuffer: new Uint8Array([1, 2, 3]).buffer,
      } as never;
    });
    const client = new OneDriveClient(async () => "token");

    await expect(client.getDriveItemThumbnail("audio-id")).resolves.toBeNull();
  });

  it("answers null for a missing item instead of failing the detail modal", async () => {
    const obsidian = await import("obsidian");
    vi.spyOn(obsidian, "requestUrl").mockResolvedValue({
      status: 404,
      headers: { "Content-Type": "application/json" },
      json: { error: { code: "itemNotFound", message: "missing" } },
      text: "",
      arrayBuffer: new ArrayBuffer(0),
    } as never);
    const client = new OneDriveClient(async () => "token");

    await expect(client.getDriveItemThumbnail("gone-id")).resolves.toBeNull();
  });
});
