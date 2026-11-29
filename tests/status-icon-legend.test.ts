/**
 * 「显示」页「图标含义」说明组。
 *
 * 2026-11-29 用户拍板：在「状态图标」开关下面加一组图标含义说明，复用「我的
 * 其他插件」那一组的样式（`mod-list` 紧凑行），但
 *  - 图标**不带背景块**（那组是 34px 圆角底 ＋ 强调色，这里是裸图标）；
 *  - 图标**颜色按实际状态**（绿／灰／橙／红，与右下角真实着色同源）；
 *  - 每行**只有一行文字**，无标题＋详情两层。
 *
 * 用户逐字圈定了七行文案与顺序，并在同轮删掉两处「/」后的补充内容。现行七行
 * （全部为名词性状态词，与「连接中／同步中」同一语感）：
 *   已同步 / 连接中 / 同步中 / 需要处理（冲突、待删等）/
 *   本机改动未同步 / 未登录 / 无网络连接
 * 两处是 2026-11-29 用户实看后改定的（依据见逐字断言用例的注释）：
 *  · 「需要处理」括号内只留两类＋「等」——原句在手机 15px 下换行；
 *  · 「已就绪」→「已同步」、「有本机改动待同步」→「本机改动未同步」。
 *
 * 门守三件事：
 * 1. 七行齐全、顺序固定、文案逐字；
 * 2. 图标与着色组来自现役状态表（`RIBBON_STATUS_ICONS` / `StatusBarStatusGroup`），
 *    不另抄一份——抄一份就会在状态改动时漂移；
 * 3. 挂在「显示」页上，是带标题的 `mod-list` 分组（与「我的其他插件」同节奏）。
 */
import { describe, expect, it } from "vitest";
import { I18n } from "../src/i18n";
import { RIBBON_STATUS_ICONS } from "../src/ui/ribbon-status";
import { STATUS_ICON_LEGEND_ROWS } from "../src/ui/status-icon-legend";
import { buildSettingDefinitions } from "../src/ui/settings-tab";
import { readSourceFile } from "./helpers/source-scope";

const zh = new I18n("zh-cn");
const en = new I18n("en");

describe("图标含义说明：数据表", () => {
  it("keeps the seven user-confirmed rows in the exact order", () => {
    expect(STATUS_ICON_LEGEND_ROWS.map((row) => row.key)).toEqual([
      "ready",
      "connecting",
      "syncing",
      "attention",
      "pendingChanges",
      "loggedOut",
      "offline",
    ]);
  });

  it("pins the seven labels verbatim (zh + en)", () => {
    // 2026-11-29 用户定稿：七行全是「名词性状态词」，与「连接中／同步中」同一语感。
    // 两处特别改过：
    //  · 「已就绪」→「已同步」：右下角绿云现实中几乎总是显示「上次同步 hh:mm:ss」，
    //    「已就绪」只在从未同步过时出现，拿罕见分支当代表会误导；「已同步」也是
    //    侧栏现役原词（`syncView.status.synced`）。
    //  · 「有本机改动待同步」→「本机改动未同步」：原句是「有…待…」的动词句，
    //    混在名词性状态词里风格不齐（用户点名）；改后是「未同步」状态。
    const zhLabels = STATUS_ICON_LEGEND_ROWS.map((row) =>
      zh.t(`settings.statusIconLegend.row.${row.key}`),
    );
    expect(zhLabels).toEqual([
      "已同步",
      "连接中",
      "同步中",
      "需要处理（冲突、待删等）",
      "本机改动未同步",
      "未登录",
      "无网络连接",
    ]);
    const enLabels = STATUS_ICON_LEGEND_ROWS.map((row) =>
      en.t(`settings.statusIconLegend.row.${row.key}`),
    );
    expect(enLabels).toEqual([
      "Synced",
      "Connecting",
      "Syncing",
      "Needs attention (conflicts, etc.)",
      "Local changes not synced",
      "Not logged in",
      "No network connection",
    ]);
  });

  it("keeps the longest label inside the phone line without wrapping", () => {
    // 2026-11-29 用户手机实测：原句「需要处理（冲突、待删、计划待审、已暂停）」
    // 在手机 15px 字号下要 300px，而图例文字可用宽只有约 255px，于是「已暂停）」
    // 被挤到第二行。现句实测 180px，留 75px 余量。
    //
    // 这条守的是「换行」这件事本身，不是某个具体字数——所以按最宽的一行设上限，
    // 用「字符宽度预算」近似：中文全角按 15px、ASCII 按 7.5px 估，上限取 255px。
    // 真实像素由真宿主复测覆盖，这里是回归护栏。
    const widest = STATUS_ICON_LEGEND_ROWS
      .map((row) => zh.t(`settings.statusIconLegend.row.${row.key}`))
      .reduce((max, label) => {
        const approx = Array.from(label).reduce(
          (sum, ch) => sum + (/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch) ? 15 : 7.5),
          0,
        );
        return Math.max(max, approx);
      }, 0);
    expect(widest).toBeLessThanOrEqual(255);
  });

  it("takes every icon and colour group from the live status registry", () => {
    // 不允许另抄一份图标表：图例的图标必须是状态栏真在用的那几枚。
    expect(STATUS_ICON_LEGEND_ROWS.map((row) => row.iconId)).toEqual([
      RIBBON_STATUS_ICONS.ready,          // 绿云
      RIBBON_STATUS_ICONS.ready,          // 灰云（连接中，不落 is-*）
      RIBBON_STATUS_ICONS.syncing,        // 旋转箭头
      RIBBON_STATUS_ICONS.attention,      // 云带叹号
      RIBBON_STATUS_ICONS.pendingChanges, // 时钟
      RIBBON_STATUS_ICONS.loggedOut,      // 云带斜杠
      RIBBON_STATUS_ICONS.offline,        // WiFi 斜杠
    ]);
    // 着色组同样读现役 `.is-*` 名；连接中不落组＝中性灰，与真实状态栏一致。
    expect(STATUS_ICON_LEGEND_ROWS.map((row) => row.group)).toEqual([
      "ready",
      null,
      "syncing",
      "attention",
      "pendingChanges",
      "loggedOut",
      "offline",
    ]);
  });

  it("never lists the success icon (it never appears in the status bar)", () => {
    // `cloud-check` 只作 Ribbon 的 5 秒成功反馈；列进图例＝让用户找看不到的图标。
    expect(
      STATUS_ICON_LEGEND_ROWS.some(
        (row) => row.iconId === RIBBON_STATUS_ICONS.success,
      ),
    ).toBe(false);
  });
});

describe("图标含义说明：挂载位置", () => {
  it("lives on the display page as a headed mod-list group", () => {
    const t = zh.t.bind(zh);
    const defs = buildSettingDefinitions(t, {
      manifest: { version: "1.7.3" },
      i18n: zh,
      syncMaxFileSizeMb: 500,
      syncInterval: 3,
      autoSyncChangeDelaySeconds: 5,
      autoSyncOnStartup: true,
      notificationPopups: "all",
      statusIcon: true,
      syncDirection: "two-way",
      autoSyncPaused: false,
      isAutoSyncMasterEnabled: () => true,
      excludedFolders: [],
      automaticHandlingPolicy: {
        autoDeleteLocalFiles: false,
        mergeNonOverlappingText: false,
      },
      acknowledgedRules: [],
      isSettingRuleAcknowledged: () => true,
      getIgnoredLocalOnlyCount: () => 0,
      auth: {
        authState: { isLoggedIn: false, displayName: undefined, accountName: "" },
        isInitializing: false,
        isPending: false,
        deviceAttempt: null,
      },
      getUpdatePromptState: () => null,
    } as never);
    const displayPage = defs.find(
      (def) => (def as { name?: string }).name === t("settings.group.display"),
    ) as {
      items?: Array<{
        type?: string;
        heading?: string;
        cls?: string;
        items?: unknown[];
      }>;
    };
    const legend = displayPage.items?.find(
      (item) => item.heading === t("settings.statusIconLegend.heading"),
    );
    expect(legend).toBeDefined();
    expect(legend?.type).toBe("group");
    // 复用「我的其他插件」那组的紧凑行节奏。
    expect(legend?.cls).toContain("mod-list");
    expect(legend?.items).toHaveLength(STATUS_ICON_LEGEND_ROWS.length);
    // 挂在「状态图标」开关行之后（用户点名：下面加一组）。
    const names = displayPage.items?.map(
      (item) => (item as { heading?: string }).heading,
    );
    const legendIndex = names?.indexOf(t("settings.statusIconLegend.heading"));
    expect(legendIndex).toBeGreaterThan(-1);
    expect(legendIndex).toBe((names?.length ?? 0) - 1);
  });

  it("draws a bare icon plus one text line (no background badge, no chevron)", () => {
    // 结构守卫：这三条是用户点名要的，别在后续改动里退回「我的其他插件」的三件套。
    const source = readSourceFile("src/ui/settings-page-rows.ts");
    const start = source.indexOf("export function renderStatusIconLegendRow");
    const body = source.slice(start, source.indexOf("\n}\n", start));
    expect(body).toContain("easy-sync-status-legend-icon");
    expect(body).toContain("easy-sync-status-legend-text");
    expect(body).not.toContain("easy-sync-settings-support-pick-icon");
    expect(body).not.toContain("chevron");
    expect(body).not.toContain("setIcon(chevron");
  });
});
