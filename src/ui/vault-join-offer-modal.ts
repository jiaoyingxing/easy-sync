/**
 * VaultJoinOfferModal — the first-sync decision of the EasySync repository
 * join offer (carrier 20261003-2128 R1): the cloud holds sync repositories and
 * none of their names matches this vault. The concrete names live one step
 * deeper, in VaultJoinRepositoryListModal, which the caller opens on "join".
 * Closing means "not now": nothing syncs this round and the choice stays
 * available at the next first-sync trigger.
 *
 * 2026-12-01 文案改定（用户逐条拍板）：标题改说真相——「云端没有叫 X 的
 * 仓库」，X 是本机库名；正文从"报数量并复述两个选项"改成一条规则「同名仓库
 * 之间才会建立同步」。原文案用系统口吻描述现象（"检测到云端已有同步仓库"），
 * 用户读不出"已有的那个不是你的"，这是本次现场走错路的起点。
 *
 * Shell and option rows are the same house pattern as the migration offer.
 */
import { type App } from "obsidian";
import { EasySyncModal } from "./easy-sync-modal";

type VaultJoinOfferResult =
  | { action: "join" }
  | { action: "fresh-sync" }
  | { action: "dismiss" };

interface VaultJoinOfferViews {
  title: string;
  /** 标题里的占位符参数（本机库名）；标题已由调用方渲染，这里只留给测试与
   *  调试观察"标题指的是哪个库"。 */
  titleParams?: Readonly<Record<string, string>>;
  body: string;
  join: { title: string; description: string };
  fresh: { title: string; description: string };
}

export class VaultJoinOfferModal extends EasySyncModal<VaultJoinOfferResult> {
  constructor(
    app: App,
    private views: VaultJoinOfferViews,
  ) {
    super(app);
  }

  awaitAction(): Promise<VaultJoinOfferResult> {
    return this.awaitResult();
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("easy-sync-auth-method-modal");
    this.setTitle(this.views.title);

    // 正文是无类纯段落，字号/颜色直接继承宿主（实测 15px、正常字色）。
    // 与 ConfirmModal 的正文写法一致（那里 2026-10-24 真机实测后同样去掉了
    // `setting-item-description`：那个类是宿主的"次要说明"语义，渲染成 12px
    // 灰字，在弹框里读起来像细则）。这里不要再加字号规则——继承已经是对的值。
    // 高亮用独立 span：这句话是整页成立的前提，不是普通补充说明。
    const rule = contentEl.createEl("p");
    rule.createSpan({
      text: this.views.body,
      cls: "easy-sync-vault-join-rule-mark",
    });
    const joinButton = this.buildOptionButton(this.views.join);
    joinButton.addEventListener("click", () => {
      this.settle({ action: "join" });
    });
    contentEl.appendChild(joinButton);
    const freshButton = this.buildOptionButton(this.views.fresh);
    freshButton.addEventListener("click", () => {
      this.settle({ action: "fresh-sync" });
    });
    contentEl.appendChild(freshButton);
  }

  override onClose(): void {
    this.takePendingResolve()?.({ action: "dismiss" });
  }
}
