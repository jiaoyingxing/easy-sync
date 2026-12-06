/**
 * 切换同步方式前的确认（F3-c / A8）。
 *
 * 形状照「开启单向同步」的门槛弹框：一段说明＋一个手输项，手输与提示里的
 * 短语逐字一致之前「切换」不可用（门槛不降）。
 *
 * 只在**真正要切过去**时弹：`provider` 已经是目标云端时（改参数、重复保存）
 * 不弹；本机还没同步过（第一次选云端）时不弹——那不是「切换」，见调用方
 * `openWebDavConfig`。是否弹由调用方判，本弹框只负责确认。
 *
 * 文案是用户 2026-11-23 拍板后重做的一句话（展示稿 ⑦）：把「切换后第一次
 * 同步是全量比对、可能大量上传或下载」这个后果说清，不写机制说明。
 * 2026-12-01：切向 WebDAV 时正文前面多一句「还在测试阶段」——用户指出，
 * 真要拦人的时候更该说的是它是测试功能，而不是只报后果。
 *
 * 2026-12-01：门槛本体收敛到共享 `TypedGateModal`，本类只剩文案装配与
 * 「切向 WebDAV 才多说一句」这条方向判断。
 */
import { type App } from "obsidian";
import type { I18nFn } from "./confirm-modal";
import { TypedGateModal, typedGateViews } from "./typed-gate-modal";

export class CloudSwitchGateModal extends TypedGateModal {
  constructor(app: App, t: I18nFn, options: { readonly toWebDav: boolean }) {
    super(app, typedGateViews(t, {
      title: "cloudSwitch.gate.title",
      // 测试阶段的提醒放最前：用户要判断的是「现在该不该用它」，不是「会传多少」。
      ...(options.toWebDav
        ? { leadingWarning: "cloudSwitch.gate.webdavWarning" }
        : {}),
      message: "cloudSwitch.gate.message",
      input: "cloudSwitch.gate.inputLabel",
      // 手输短语就是标题本身：用户要打出来的词与他在做什么同名，不需要再记
      // 一个额外口令（与「开启单向同步」同一套门槛形态）。
      phrase: "cloudSwitch.gate.title",
      confirm: "cloudSwitch.gate.confirm",
      cancel: "confirm.cancel",
    }));
  }
}
