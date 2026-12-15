/**
 * en / zh-cn placeholder parity gate.
 *
 * t() interpolates `{name}` tokens via split/join: a token the caller does
 * not supply stays in the rendered string verbatim, so a literal `{name}`
 * reaching the UI means either the locale templates drifted apart or a value
 * gained a token its call site never passes.
 *
 * This gate enforces, mechanically, for every locale key:
 *  1. the key exists in both locales;
 *  2. the placeholder token sets of en and zh-cn are identical;
 *  3. every braces group is a simple `{name}` token (t() can only replace
 *     `{name}` — anything else, e.g. `{ name }`, would leak literally);
 *  4. keys rendered with no substitution params (error.present.file.* and
 *     error.present.internal, see src/i18n/error-presentation.ts, which
 *     calls t(key) without params) carry no placeholder tokens at all.
 *
 * Scope: file-level en↔zh consistency only. It does not prove every token
 * is supplied by its call site (call-site coverage is a separate check).
 */
import { describe, expect, it } from "vitest";
import en from "../src/i18n/en";
import zhCN from "../src/i18n/zh-cn";

const TOKEN_SOURCE = /\{([^{}\n]+)\}/g;

/** Extract the `{name}` token names from a template, sorted and de-duplicated. */
function tokens(value: string): string[] {
  const found = new Set<string>();
  TOKEN_SOURCE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN_SOURCE.exec(value)) !== null) {
    found.add(m[1]);
  }
  return [...found].sort();
}

/**
 * Report every brace group in a value that is not a valid `{name}` token
 * (t() can never replace it, so it would render literally).
 */
function invalidBraceGroups(value: string): string[] {
  const bad: string[] = [];
  TOKEN_SOURCE.lastIndex = 0;
  let m: RegExpExecArray | null;
  const seen = new Set<string>();
  while ((m = TOKEN_SOURCE.exec(value)) !== null) {
    if (!/^\w+$/.test(m[1])) {
      const raw = m[0];
      if (!seen.has(raw)) {
        seen.add(raw);
        bad.push(raw);
      }
    }
  }
  // Stray unbalanced braces that never formed a group.
  const stripped = value.replace(TOKEN_SOURCE, "");
  const open = (stripped.match(/\{/g) ?? []).length;
  const close = (stripped.match(/\}/g) ?? []).length;
  if (open + close > 0) bad.push(`unbalanced braces (${open} open / ${close} close)`);
  return bad;
}

describe("i18n placeholder parity", () => {
  it("every locale key exists in both en and zh-cn", () => {
    const enKeys = new Set(Object.keys(en));
    const zhKeys = new Set(Object.keys(zhCN));
    const missingInZh = [...enKeys].filter((k) => !zhKeys.has(k)).sort();
    const missingInEn = [...zhKeys].filter((k) => !enKeys.has(k)).sort();
    expect({ missingInZh, missingInEn }).toEqual({ missingInZh: [], missingInEn: [] });
  });

  it("en and zh-cn placeholder token sets match for every key", () => {
    const mismatches: string[] = [];
    for (const key of Object.keys(en)) {
      const enTok = tokens(en[key as keyof typeof en]);
      const zhTok = tokens(zhCN[key as keyof typeof zhCN]);
      if (enTok.join("|") !== zhTok.join("|")) {
        mismatches.push(`${key}: en=[${enTok.join(", ")}] zh-cn=[${zhTok.join(", ")}]`);
      }
    }
    expect(mismatches).toEqual([]);
  });

  it("token extraction spot checks (guards the gate itself)", () => {
    // If the interpolation syntax ever changes, these lock what extraction
    // must see and keep the gate from passing vacuously.
    expect(tokens(en["status.conflicts"])).toEqual(["count"]);
    expect(tokens(zhCN["status.conflicts"])).toEqual(["count"]);
    expect(tokens(en["error.present.plugin.identityChangedInDirectory"])).toEqual(["pluginId"]);
    expect(tokens(zhCN["error.present.plugin.identityChangedInDirectory"])).toEqual(["pluginId"]);
    expect(tokens(zhCN["notice.sync.mixedPending"]).sort()).toEqual(["count", "remoteDeletes"]);
    expect(tokens(zhCN["syncView.recovery.detail.blockedPath"]).sort()).toEqual(["path", "reason", "remaining"]);
  });

  it("no value contains placeholder groups t() can never replace", () => {
    const bad: string[] = [];
    const locales: Array<[string, object]> = [
      ["en", en],
      ["zh-cn", zhCN],
    ];
    for (const [locale, table] of locales) {
      for (const [key, value] of Object.entries(table)) {
        for (const problem of invalidBraceGroups(value)) {
          bad.push(`${locale}.${key}: ${problem}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it("locks every plugin-presence key to exactly the pluginId placeholder", () => {
    // C11-3(账本 §七):error.present.plugin.* 的插值必须恰为 {pluginId}——
    // 多余/缺失占位会让 t() 渲染出坏文案而 parity 门无感。
    // identityAmbiguous 例外：它同时要点名插件 ID 和重复声明它的目录，
    // 呈现层为该键单独解析两个值（tests/error-presentation.test.ts 有正例）。
    const twoFactKeys = new Set(["error.present.plugin.identityAmbiguous"]);
    const keys = Object.keys(zhCN).filter((k) => k.startsWith("error.present.plugin."));
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) {
      const expected = twoFactKeys.has(key)
        ? ["directories", "pluginId"]
        : ["pluginId"];
      expect(tokens(zhCN[key as keyof typeof zhCN])).toEqual(expected);
      expect(tokens(en[key as keyof typeof en])).toEqual(expected);
    }
  });

  it("keys rendered without substitution params carry no tokens", () => {
    const noParamKeys = Object.keys(zhCN).filter(
      (k) => k.startsWith("error.present.file.") || k === "error.present.internal",
    );
    const offenders = noParamKeys.filter((k) => tokens(zhCN[k as keyof typeof zhCN]).length > 0);
    expect({ offenders }).toEqual({ offenders: [] });
  });

  it("locks the 2026-09-20 occupied-feedback copy (user-approved wording)", () => {
    expect(zhCN["status.occupied"]).toBe("其他操作进行中");
    expect(zhCN["status.occupiedReset"]).toBe("重置进行中");
    expect(zhCN["status.occupiedPathSettings"]).toBe("同步设置处理中");
    expect(zhCN["status.occupiedPluginCheck"]).toBe("插件核对进行中");
    expect(zhCN["status.occupiedLogout"]).toBe("退出登录中");
    expect(zhCN["result.lockBusyWithHolder"]).toBe("“{holder}”正在进行中，请稍候。");
    expect(zhCN["opHolder.sync"]).toBe("同步");
    expect(zhCN["opHolder.reset"]).toBe("重置");
    expect(zhCN["opHolder.pathSettings"]).toBe("同步范围设置");
    expect(zhCN["opHolder.pluginCheck"]).toBe("插件核对");
    expect(zhCN["opHolder.logout"]).toBe("退出登录");
    expect(zhCN["opHolder.other"]).toBe("其他操作");
    expect(en["status.occupied"]).toBe("Another operation in progress");
    expect(en["status.occupiedLogout"]).toBe("Logging out");
    expect(en["result.lockBusyWithHolder"]).toBe(
      "“{holder}” is in progress. Please wait.",
    );
    expect(en["opHolder.logout"]).toBe("Log out");
    expect(en["opHolder.other"]).toBe("Another operation");
  });

  it("locks the 2026-10-01 RS migration copy (user-annotated wording)", () => {
    expect(zhCN["syncPlan.rsAdoptionSummary"]).toBe(
      "旧仓库已并入 EasySync 的云端目录。与云端一致的文件按现状登记、不再上传；下方差异经你确认后执行，不可撤回（OneDrive 回收站除外）。",
    );
    expect(zhCN["rsMigration.offerTitle"]).toBe("检测到 Remotely Save 云端仓库");
    expect(zhCN["rsMigration.offerBody"]).toBe(
      "“{vault}”之前用 Remotely Save 同步。可以接管，不用重新上传。",
    );
    expect(zhCN["rsMigration.offerMigrateTitle"]).toBe("迁移");
    expect(zhCN["rsMigration.offerMigrateDesc"]).toBe(
      "把旧仓库整体移入 EasySync 的云端目录。确认执行后不可撤回。",
    );
    expect(zhCN["rsMigration.offerFreshTitle"]).toBe("直接同步");
    expect(zhCN["rsMigration.offerFreshDesc"]).toBe(
      "忽略旧仓库，从当前本机内容开始同步。",
    );
    expect(zhCN["rsMigration.detectNotice"]).toBe(
      "检测到 Remotely Save 的云端仓库，首次同步时可接管迁移，无需重新上传。",
    );
    expect(zhCN["rsMigration.completedNotice"]).toBe(
      "迁移完成：旧仓库已并入 EasySync 云端目录。请在所有设备上停用 Remotely Save。",
    );
    expect(zhCN["rsMigration.failureBodyDestination"]).toBe(
      "EasySync 的云端目录里已有内容，无法自动搬入。你的内容没有任何改动。",
    );
    expect(zhCN["rsMigration.failureFreshSync"]).toBe("改为直接同步");
    expect(zhCN["rsMigration.guideOk"]).toBe("知道了");
    expect(en["rsMigration.offerFreshTitle"]).toBe("Direct sync");
    expect(en["rsMigration.failureFreshSync"]).toBe(
      "Switch to a direct sync instead",
    );
    expect(en["rsMigration.guideOk"]).toBe("Got it");
  });

  it("locks the 2026-11-17 destination pre-check copy", () => {
    expect(zhCN["rsMigration.unavailableTitle"]).toBe("无法自动迁移旧仓库");
    expect(en["rsMigration.unavailableTitle"]).toBe(
      "Automatic migration is unavailable",
    );
    expect(zhCN["rsMigration.guideBodyDestination"]).toBe(
      "EasySync 的云端目录里已有内容。\n手动移动时如果遇到同名文件，请先核对再决定保留哪一个，不要直接覆盖。\n1. 打开 onedrive.live.com，进入“应用”文件夹中的“remotely-save”。\n2. 进入与你笔记本同名的文件夹，全选内容。\n3. 移动到 OneDrive 里的以下位置：\n应用 → EasySync → vaults → 与你笔记本同名的文件夹 → files\n4. 回到 EasySync，点“立即同步”，确认迁移计划即可。",
    );
    expect(en["rsMigration.guideBodyDestination"]).toBe(
      "EasySync’s cloud folder already has content.\nIf you see files with the same name while moving, compare them first and decide which to keep — do not overwrite blindly.\n1. Open onedrive.live.com and go to the “Apps” folder, then “remotely-save”.\n2. Open the folder named after your vault and select everything.\n3. Move it to this location in OneDrive:\nApps → EasySync → vaults → the matching folder → files\n4. Back in EasySync, click “Sync now” and confirm the migration plan.",
    );
  });
});
