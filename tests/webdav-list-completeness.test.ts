import { describe, expect, it } from "vitest";
import { RemoteErrorType } from "../src/remote/errors";
import {
  WEBDAV_LIST_RESPONSE_HARD_CAP,
  WebDavClient,
  WebDavUnsafeDeleteError,
} from "../src/providers/webdav/webdav-client";
import { WebDavProvider } from "../src/providers/webdav/webdav-provider";
import {
  WebDavProtocolError,
  type WebDavTransport,
} from "../src/providers/webdav/webdav-probe";
import { installWebDavProbeFixture, WEBDAV_TEST_ENDPOINT, WEBDAV_TEST_PASSWORD, WEBDAV_TEST_USERNAME } from "./helpers/webdav-probe-fixture";

const fixture = installWebDavProbeFixture({ rootPath: "/vault" });
const endpoint = `${WEBDAV_TEST_ENDPOINT}/vault`;
const credentials = { username: WEBDAV_TEST_USERNAME, password: WEBDAV_TEST_PASSWORD };

function makeClient(): WebDavClient {
  return new WebDavClient({
    endpoint,
    credentials,
    transport: fixture.transport,
  });
}

function errorResponse(
  href: string,
  shape: "status" | "error-only-propstat" | "missing-status",
): string {
  switch (shape) {
    case "status":
      return `<d:response><d:href>${href}</d:href><d:status>HTTP/1.1 403 Forbidden</d:status></d:response>`;
    case "error-only-propstat":
      return [
        `<d:response><d:href>${href}</d:href><d:propstat>`,
        `<d:prop><d:displayname>hidden</d:displayname></d:prop>`,
        `<d:status>HTTP/1.1 403 Forbidden</d:status>`,
        `</d:propstat></d:response>`,
      ].join("");
    case "missing-status":
      return `<d:response><d:href>${href}</d:href></d:response>`;
  }
}

/** 只给指定集合的 207 追加一个错误条目；正常成功的响应保持原样。 */
function breakListing(
  targetPath: string,
  injectedResponse: string,
): WebDavTransport {
  const base = fixture.transport;
  return async (request) => {
    const response = await base(request);
    if (
      request.method !== "PROPFIND"
      || new URL(request.url).pathname !== targetPath
      || response.status !== 207
    ) {
      return response;
    }
    const xml = new TextDecoder().decode(response.body);
    const patched = xml.replace(
      "</d:multistatus>",
      `${injectedResponse}</d:multistatus>`,
    );
    return {
      ...response,
      body: new TextEncoder().encode(patched).buffer as ArrayBuffer,
    };
  };
}

function seedFiles(prefix: string, count: number): void {
  for (let index = 0; index < count; index += 1) {
    fixture.fake.seedFile(
      `/vault/${prefix}-${String(index).padStart(4, "0")}.md`,
      `content-${index}`,
    );
  }
}

describe("WebDAV list completeness", () => {
  it("returns an array-compatible result with explicit completeness metadata", async () => {
    seedFiles("note", 10);
    const listing = await makeClient().list("");

    expect(Array.isArray(listing)).toBe(true);
    expect(listing).toHaveLength(10);
    expect(listing.map((entry) => entry.relativePath)).toContain("note-0000.md");
    expect(listing.complete).toBe(true);
    expect(listing.entryLimit).toBe(WEBDAV_LIST_RESPONSE_HARD_CAP);
    expect(listing.responseEntryCount).toBe(11);
  });

  it("keeps a 749-response single page complete", async () => {
    seedFiles("under", 748);
    const listing = await makeClient().list("");
    expect(listing.responseEntryCount).toBe(749);
    expect(listing.complete).toBe(true);
  });

  it("treats 749 children plus the collection itself as complete", async () => {
    seedFiles("edge", 749);
    const listing = await makeClient().list("");
    expect(listing).toHaveLength(749);
    expect(listing.responseEntryCount).toBe(750);
    expect(listing.complete).toBe(true);
  });

  it("treats 750 and 751 children as complete without Link", async () => {
    seedFiles("over", 750);
    const at750 = await makeClient().list("");
    expect(at750).toHaveLength(750);
    expect(at750.responseEntryCount).toBe(751);
    expect(at750.complete).toBe(true);

    seedFiles("over", 751);
    const at751 = await makeClient().list("");
    expect(at751).toHaveLength(751);
    expect(at751.responseEntryCount).toBe(752);
    expect(at751.complete).toBe(true);
  });

  it("refuses to delete a non-empty collection without deleting children", async () => {
    seedFiles("full", 749);
    const client = makeClient();

    await expect(
      client.deleteEmptyCollection("", { confirmed: true }),
    ).rejects.toBeInstanceOf(WebDavUnsafeDeleteError);

    const deletes = fixture.fake.requests.filter(
      (request) => request.method === "DELETE" && request.decodedPath === "/vault",
    );
    expect(deletes).toHaveLength(0);
  });
});

describe("WebDAV Depth-1 207 per-entry errors (fail-closed)", () => {
  it("403 子项使列表整轮失败，不丢弃该子项后返回完整列表", async () => {
    fixture.fake.seedCollection("/vault/broken");
    fixture.fake.seedFile("/vault/broken/ok.md", "ok");
    const client = new WebDavClient({
      endpoint,
      credentials,
      transport: breakListing(
        "/vault/broken",
        errorResponse("/vault/broken/secret.md", "status"),
      ),
    });

    await expect(client.list("broken")).rejects.toMatchObject({
      name: "RemoteError",
      type: RemoteErrorType.Conflict,
      statusCode: 409,
      graphCode: "webdav-listing-entry-error",
    });
  });

  it("只有错误 propstat 的子项使列表整轮失败", async () => {
    fixture.fake.seedCollection("/vault/broken");
    fixture.fake.seedFile("/vault/broken/ok.md", "ok");
    const client = new WebDavClient({
      endpoint,
      credentials,
      transport: breakListing(
        "/vault/broken",
        errorResponse("/vault/broken/hidden.md", "error-only-propstat"),
      ),
    });

    await expect(client.list("broken")).rejects.toMatchObject({
      name: "RemoteError",
      type: RemoteErrorType.Conflict,
      statusCode: 409,
      graphCode: "webdav-listing-entry-error",
    });
  });

  it("缺状态的子项抛协议错误，不把它当成正常文件", async () => {
    fixture.fake.seedCollection("/vault/broken");
    fixture.fake.seedFile("/vault/broken/ok.md", "ok");
    const client = new WebDavClient({
      endpoint,
      credentials,
      transport: breakListing(
        "/vault/broken",
        errorResponse("/vault/broken/ghost.md", "missing-status"),
      ),
    });

    await expect(client.list("broken")).rejects.toBeInstanceOf(WebDavProtocolError);
  });

  it("集合自身条目是 404 的 207 也不被当作空目录", async () => {
    fixture.fake.setProfiles(["strict", "propfind-404-body"]);
    const client = new WebDavClient({
      endpoint,
      credentials,
      transport: fixture.transport,
    });

    await expect(client.list("gone")).rejects.toMatchObject({
      name: "RemoteError",
      type: RemoteErrorType.NotFound,
      statusCode: 404,
      graphCode: "http-404",
    });
  });

  const brokenShapes = [
    {
      label: "403 子项",
      href: "/vault/broken/secret.md",
      shape: "status",
      expectedName: "RemoteError",
      expectedCode: "webdav-listing-entry-error",
    },
    {
      label: "error-only propstat",
      href: "/vault/broken/hidden.md",
      shape: "error-only-propstat",
      expectedName: "RemoteError",
      expectedCode: "webdav-listing-entry-error",
    },
    {
      label: "缺状态",
      href: "/vault/broken/ghost.md",
      shape: "missing-status",
      expectedName: "WebDavProtocolError",
      expectedCode: null,
    },
  ] as const;

  it.each(brokenShapes)(
    "provider fullScan / scanWebDavFolders 不把含 $label 的 207 当完整列表",
    async ({ href, shape, expectedName, expectedCode }) => {
      fixture.fake.seedCollection("/vault/broken");
      fixture.fake.seedFile("/vault/broken/ok.md", "ok");
      const client = new WebDavClient({
        endpoint,
        credentials,
        transport: breakListing("/vault/broken", errorResponse(href, shape)),
      });
      await client.initialize();
      const provider = new WebDavProvider({ client });
      const expected = {
        name: expectedName,
        ...(expectedCode === null ? {} : { graphCode: expectedCode }),
      };

      await expect(provider.fullScan("vault")).rejects.toMatchObject(expected);
      // 408/409 之类的错误不能被 scanWebDavFolders 当成「目录已删除」吞掉。
      await expect(provider.scanWebDavFolders("vault", ["broken"]))
        .rejects.toMatchObject(expected);
    },
  );
});
