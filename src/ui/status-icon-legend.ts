/**
 * 设置页「显示」页「图标含义」说明组的数据源（2026-11-29 用户拍板）。
 *
 * 用户要求：在「状态图标」开关下面加一组图标含义说明，让用户一眼知道右下角
 * 那枚图标在说什么；复用「我的其他插件」那组的样式，但**图标不带背景块**、
 * **颜色按实际状态**、每行**只有一行文字**。
 *
 * 两条硬约束：
 *
 * 1. **图标与着色组必须来自现役状态表**（`RIBBON_STATUS_ICONS` 与
 *    `StatusBarStatusGroup`）。另抄一份图标表看起来更省事，但状态一改就会
 *    漂移，图例开始教用户认一枚已经不用的图标。
 * 2. **顺序固定**，且 `success` 不进来。`cloud-check` 只作 Ribbon 的 5 秒
 *    成功反馈，状态栏从不使用（出图例时核对 `doUpdateStatusBar` 全部分支
 *    确认），列进来等于让用户去找一个永远看不到的图标。
 *
 * 文案键＝`settings.statusIconLegend.row.<key>`。
 */
import { RIBBON_STATUS_ICONS } from "./ribbon-status";
import type { StatusBarStatusGroup } from "./ribbon-status";

export interface StatusIconLegendRow {
  /** 行身份，同时是 i18n 键后缀。与 status 分开是因为「已就绪」和「连接中」
   *  共用同一个 `ready` 图标与状态，只有着色不同。 */
  key: "ready" | "connecting" | "syncing" | "attention" | "pendingChanges"
    | "loggedOut" | "offline";
  /** 着色组：null＝不落 `.is-*` 类，即中性灰（真实状态栏的连接中就是这样）。 */
  group: StatusBarStatusGroup | null;
  /** 图标 id，直接取现役状态表。 */
  iconId: string;
}

/**
 * 七行的固定顺序（用户 2026-11-29 逐字圈定）：已就绪 / 连接中 / 同步中 /
 * 需要处理 / 有本机改动待同步 / 未登录 / 无网络连接。
 *
 * 前两行共用 `ready` 的云朵图标，靠颜色区分（绿 vs 中性灰）——这是真实状态栏
 * 的行为，不是图例的简化：连接中确实不落任何 `.is-*` 类。
 */
export const STATUS_ICON_LEGEND_ROWS: readonly StatusIconLegendRow[] = [
  { key: "ready", group: "ready", iconId: RIBBON_STATUS_ICONS.ready },
  { key: "connecting", group: null, iconId: RIBBON_STATUS_ICONS.ready },
  { key: "syncing", group: "syncing", iconId: RIBBON_STATUS_ICONS.syncing },
  {
    key: "attention",
    group: "attention",
    iconId: RIBBON_STATUS_ICONS.attention,
  },
  {
    key: "pendingChanges",
    group: "pendingChanges",
    iconId: RIBBON_STATUS_ICONS.pendingChanges,
  },
  {
    key: "loggedOut",
    group: "loggedOut",
    iconId: RIBBON_STATUS_ICONS.loggedOut,
  },
  { key: "offline", group: "offline", iconId: RIBBON_STATUS_ICONS.offline },
];
