import type { SyncProgressState } from "../sync/sync-progress";
import {
  resolveSyncActivityPresentation,
  translateSyncActivity,
  trimSyncActivityLabel,
  type SyncStatusTranslator,
} from "./sync-status-presentation";

export type RibbonStatus =
  | "loggedOut"
  | "cancelling"
  | "syncing"
  | "attention"
  | "offline"
  | "pendingChanges"
  | "success"
  | "ready";

/**
 * The statuses the ribbon itself can take. "offline" is deliberately absent:
 * the offline presentation belongs to the desktop status bar and the sidebar
 * status line (2026-08-29 拍板), which each pass their own label key. Keeping
 * it out of this type means the ribbon label lookup can never ask for the
 * `ribbon.offline` key, which is not part of the locale files.
 *
 * "pendingChanges" is absent for the same reason (2026-11-29): the pending
 * presentation lives on the status bar and the sidebar status line. The ribbon
 * stays the neutral entry — its icon is the plugin's identity, its tooltip is
 * already "sync now", and coloring it would only repeat the bar's reminder.
 */
export type RibbonOwnStatus = Exclude<
  RibbonStatus,
  "offline" | "pendingChanges"
>;

/**
 * 状态栏与侧栏状态行真实会用到的着色组（即 `.is-*` 的类名位），也是设置页
 * 「图标含义」说明组的数据源。
 *
 * 与 `RibbonStatus` 的差别就是载体差别：ribbon 不承接 offline 与
 * pendingChanges（见上），所以它自己的状态类型里没有这两个。这里保留状态栏
 * 与侧栏能绘制的全部七个——三处读同一份，避免各自再列一遍而漂移。
 *
 * `success` 不在其中：它只作 Ribbon 的 5 秒成功反馈，状态栏从不使用
 * （2026-11-29 出图例时核对源码确认），列进图例会让用户去找一个永远看不到的图标。
 *
 * `cancelling` 自 2026-09-29 起独立成组：三载体一致性门
 * （`tests/status-bar.test.ts`）要求它们对同一 token 达成一致，而把它并进
 * `syncing` 会让状态栏在取消排空窗口里继续旋转，同时侧栏与 ribbon 已经切到
 * 取消形态。
 */
export type StatusBarStatusGroup = Exclude<RibbonStatus, "success">;

interface RibbonStatusInput {
  loggedIn: boolean;
  cancelling: boolean;
  syncing: boolean;
  needsAttention: boolean;
  recentSuccess: boolean;
}

export const RIBBON_STATUS_ICONS: Record<RibbonStatus, string> = {
  loggedOut: "cloud-off",
  cancelling: "cloud-alert",
  syncing: "refresh-cw",
  attention: "cloud-alert",
  offline: "wifi-off",
  // 2026-11-29「待同步」：纯时钟（不是闹钟——那有催促感），橙＝需要你介入。
  pendingChanges: "clock",
  success: "cloud-check",
  ready: "cloud",
};

export function resolveRibbonStatus(input: RibbonStatusInput): RibbonOwnStatus {
  if (!input.loggedIn) return "loggedOut";
  if (input.cancelling) return "cancelling";
  if (input.syncing) return "syncing";
  if (input.needsAttention) return "attention";
  if (input.recentSuccess) return "success";
  return "ready";
}

export function resolveRibbonStatusLabel(
  status: RibbonOwnStatus,
  progress: Readonly<SyncProgressState>,
  t: SyncStatusTranslator,
): string {
  if (status !== "syncing") return t(`ribbon.${status}`);
  const activity = resolveSyncActivityPresentation(progress);
  const phase = trimSyncActivityLabel(translateSyncActivity(activity, t));
  return t("ribbon.syncingPhase", { phase });
}
