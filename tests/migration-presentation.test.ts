import { describe, expect, it } from "vitest";
import { I18n } from "../src/i18n";

const migrationKeys = [
  "syncPlan.migrationSummary",
  "syncPlan.confirmMigration",
  "syncPlan.migrationConfirmTitle",
  "syncPlan.migrationConfirmMessage",
  "syncPlan.migrationConfirm",
] as const;

describe("migration presentation", () => {
  it("keeps the existing-cloud join summary a short gate without upgrade terms", () => {
    const zh = new I18n("zh-cn");
    const en = new I18n("en");

    // 2026-11-09 用户拍板：加入场景只保留短句（点按钮才会同步），不再解释
    // 加入流程或本机登记；这句也不得出现协议版本词。2026-12-02 起首建也
    // 复用同一句，两类激活审阅不再各写一句。
    expect(zh.t("syncPlan.cloudJoinSummary")).toBe(
      "点击上方「确认执行」后，才会按计划同步。",
    );
    expect(en.t("syncPlan.cloudJoinSummary")).toBe(
      "EasySync will sync according to the plan only after you click “Confirm and execute” above.",
    );
    expect(zh.t("syncPlan.cloudJoinSummary")).not.toMatch(/\bV2\b|V1/i);
    expect(en.t("syncPlan.cloudJoinSummary")).not.toMatch(/\bV2\b|V1/i);
  });

  it("asks for a per-device upgrade decision without claiming all devices are known", () => {
    const zh = new I18n("zh-cn");
    const en = new I18n("en");

    expect(migrationKeys.map((key) => zh.t(key))).toEqual([
      "这台设备将升级到新版同步方式。确认后按下方计划同步。",
      "继续升级并同步",
      "改用新版同步方式？",
      "确认后会按计划同步文件。其他设备若仍使用旧版 EasySync，之后同步可能出现冲突，请先更新。",
      "继续",
    ]);
    expect(migrationKeys.map((key) => en.t(key))).toEqual([
      "This device will switch to the new sync method. After you confirm, EasySync will sync according to the plan below.",
      "Continue upgrade & sync",
      "Switch to the new sync method?",
      "After confirmation, EasySync will sync files according to the plan. If other devices still use an older version of EasySync, syncing from them later may cause conflicts; update them first.",
      "Continue",
    ]);
  });

  it("keeps internal state-generation names out of ordinary blocking results", () => {
    const zh = new I18n("zh-cn");
    const en = new I18n("en");
    const keys = [
      "result.legacyStateDisabled",
      "result.v2RecoveryBlocked",
      "result.v2StateLoadBlocked",
      "result.v2ProtocolBlocked",
    ] as const;

    for (const text of keys.map((key) => zh.t(key))) {
      expect(text).not.toMatch(/\bV2\b|ledger|manifest|scope|generation/i);
    }
    for (const text of keys.map((key) => en.t(key))) {
      expect(text).not.toMatch(/\bV2\b|ledger|manifest|scope|generation/i);
    }
  });
});
