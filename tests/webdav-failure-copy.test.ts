import { describe, expect, it } from "vitest";
import en from "../src/i18n/en";
import zhCN from "../src/i18n/zh-cn";

describe("WebDAV failure copy (2026-11-29)", () => {
  it("keeps connection causes short and pins the approved actions", () => {
    expect(zhCN["settings.cloudTest.failed.rateLimited"]).toBe("服务器限流");
    expect(zhCN["settings.cloudTest.failed.unknown"]).toBe("原因未知");
    expect(zhCN["settings.cloudTest.action.authRejected"])
      .toBe("请检查用户名和密码；如果用的是应用密码，确认它仍然有效。");
    expect(zhCN["settings.cloudTest.action.rateLimited"])
      .toBe("请等几分钟再试，不要连续点保存。");
    expect(zhCN["settings.cloudTest.action.unknown"])
      .toBe("请先重试；持续出现时导出诊断报告。");
    expect(en["settings.cloudTest.failed.rateLimited"])
      .toBe("The server is rate limiting requests");
    expect(en["settings.cloudTest.failed.unknown"]).toBe("Unknown reason");
  });

  it("pins the five short sync reasons and brand-neutral replacements", () => {
    expect(zhCN["syncView.failure.webdavListingIncomplete"])
      .toBe("云端目录太大，列表未完整返回");
    expect(zhCN["syncView.failure.webdavUploadLocked"])
      .toBe("云端文件被锁住，稍后重试");
    expect(zhCN["syncView.failure.webdavCapabilityInconclusive"])
      .toBe("网络不稳定，暂时无法确认云端能力");
    expect(zhCN["syncView.failure.webdavUnsafeDelete"])
      .toBe("这个云端不支持安全删除文件夹");
    expect(zhCN["syncView.failure.webdavRootMissing"])
      .toBe("云端的同步目录不存在");
    expect(zhCN["syncView.failure.rateLimited"]).toBe("云端请求过于频繁");
    expect(zhCN["syncView.failure.storageFull"]).toBe("云端存储空间不足");
    expect(en["syncView.failure.rateLimited"]).toBe("The cloud is rate limiting requests");
    expect(en["syncView.failure.storageFull"]).toBe("Cloud storage is full");
  });

  it("keeps every connection action a complete sentence", () => {
    for (const key of [
      "authRejected",
      "forbidden",
      "notFound",
      "network",
      "tls",
      "rateLimited",
      "service",
      "config",
      "unknown",
    ] as const) {
      const zh = zhCN[`settings.cloudTest.action.${key}`];
      const english = en[`settings.cloudTest.action.${key}`];
      expect(zh.length).toBeGreaterThan(0);
      expect(zh.endsWith("。")).toBe(true);
      expect(english.length).toBeGreaterThan(0);
      expect(english.endsWith(".")).toBe(true);
    }
  });
});
