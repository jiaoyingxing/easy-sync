import { describe, expect, it } from "vitest";
import en from "../src/i18n/en";
import zhCN from "../src/i18n/zh-cn";

const OCCUPIED_KEYS = [
  "reason.folder.rename-target-occupied",
  "reason.folder.renameTargetOccupied.localFolder",
  "reason.folder.renameTargetOccupied.localFile",
  "reason.folder.renameTargetOccupied.remoteFolder",
  "reason.folder.renameTargetOccupied.remoteFile",
] as const;

describe("文件夹目标占用提示：移动或改名而不是只说改名", () => {
  it("中文明确包含移动或改名，不把跨目录移动说成单纯改名", () => {
    for (const key of OCCUPIED_KEYS) {
      expect(zhCN[key]).toContain("移动或改名");
      expect(zhCN[key]).not.toContain("这次改名");
    }
  });

  it("英文与中文指向同一动作，不把跨目录移动说成 rename", () => {
    for (const key of OCCUPIED_KEYS) {
      expect(en[key].toLowerCase()).toContain("move or rename");
      expect(en[key]).not.toContain("This rename cannot continue");
      expect(en[key]).not.toContain("This folder rename cannot continue");
    }
  });
});
