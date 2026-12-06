import { describe, expect, it, vi } from "vitest";
import { OneDriveClient } from "../src/onedrive/client";
import type { RequestUrlResponse } from "obsidian";

describe("OneDriveClient LAN upload wait", () => {
  it("reports an in-flight path and clears it when the upload settles", async () => {
    const client = new OneDriveClient(async () => "token");
    let finish!: (response: RequestUrlResponse) => void;
    const response = new Promise<RequestUrlResponse>((resolve) => {
      finish = resolve;
    });
    vi.spyOn(client as any, "request").mockReturnValue(response as never);

    const upload = client.uploadFile(
      "vault",
      "folder/video.mp4",
      new ArrayBuffer(4),
    );
    const waiting = client.whenPathUploadSettles("folder/video.mp4");
    expect(waiting).not.toBeNull();
    expect(client.whenPathUploadSettles("folder/other.mp4")).toBeNull();

    finish({ json: { id: "item-1" } } as RequestUrlResponse);
    await upload;
    await waiting;

    expect(client.whenPathUploadSettles("folder/video.mp4")).toBeNull();
  });
});
