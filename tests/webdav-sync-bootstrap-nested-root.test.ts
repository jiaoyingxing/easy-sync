/**
 * 回归：endpoint 自带集合路径（`/dav/quark`）＋ 用户根前缀（`vault`）时，
 * 同步引导必须正常完成。
 *
 * 真实场景（2026-11-28 手机 + OpenList 网关 + 夸克）：地址填到
 * `https://host/dav/quark`，根路径填 `easysync-mobile-test`。连接测试走
 * `WebDavClient`（路径由 `resolveRootPath` 拼好），能通过；首同步却只在
 * scope 字段构造处失败：引导把「带路径的 endpoint」和「已经拼好的完整
 * rootPath」一起交给 `resolveWebDavScopeEndpoint`，后者按安全规则要求两者
 * 相等。根集合明明就是 `rootPath`，endpoint 只需要给 origin——保存前预检与
 * 活动云端身份都这么做，三处必须同源。
 */
import { describe, expect, it } from "vitest";
import {
  buildWebDavScopeFields,
  buildWebDavScopeId,
  parseWebDavScopeMarker,
} from "../src/providers/webdav/webdav-scope";
import { bootstrapWebDavSync } from "../src/providers/webdav/webdav-sync-bootstrap";
import {
  installWebDavProbeFixture,
  WEBDAV_TEST_ENDPOINT,
  WEBDAV_TEST_PASSWORD,
  WEBDAV_TEST_USERNAME,
} from "./helpers/webdav-probe-fixture";

const ROOT_PATH = "/dav/quark/vault";
const fixture = installWebDavProbeFixture({ rootPath: ROOT_PATH });
const endpoint = `${WEBDAV_TEST_ENDPOINT}/dav/quark`;
const origin = new URL(endpoint).origin;
const credentials = {
  username: WEBDAV_TEST_USERNAME,
  password: WEBDAV_TEST_PASSWORD,
};
const MARKER_PATH = `${ROOT_PATH}/.easy-sync/scope.json`;

describe("WebDAV 启动引导：endpoint 带路径＋根前缀", () => {
  it("按 origin＋完整根路径构造 scope，标记落在用户根下", async () => {
    const result = await bootstrapWebDavSync({
      endpoint,
      rootPath: ROOT_PATH,
      credentials,
      transport: fixture.transport,
      vaultName: "Nested Root Vault",
      localStatePresent: false,
      now: () => new Date("2026-11-19T12:00:00.000Z"),
    });

    const expectedFields = await buildWebDavScopeFields({
      endpoint: origin,
      rootPath: ROOT_PATH,
      username: credentials.username,
    });

    expect(result.scopeFields).toEqual(expectedFields);
    expect(result.scopeId).toBe(await buildWebDavScopeId(expectedFields));
    expect(result.scopeMarker.action).toBe("initialize");
    expect(result.scopeMarker.markerPath).toBe(MARKER_PATH);
    expect(result.scope).toMatchObject({
      driveId: origin,
      endpointId: origin,
      rootPath: ROOT_PATH,
    });
    // 标记确实写在用户根下，而不是 endpoint 路径或更外层。
    const marker = parseWebDavScopeMarker(
      fixture.fake.readText(MARKER_PATH) ?? "",
    );
    expect(marker?.scopeId).toBe(result.scopeId);
  });
});
