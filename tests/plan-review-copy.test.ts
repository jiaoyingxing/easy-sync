import { describe, expect, it } from "vitest";
import { I18n } from "../src/i18n";

/** Finalized copy (issue #18 round, 2026-09-15): the first-sync and
 *  regenerated-plan review messages tell the user to keep the vault quiet
 *  until the plan is confirmed, because any change regenerates the plan. */
describe("plan review quiet-period guidance", () => {
  it("first-publish message asks the user to avoid file changes before confirming", () => {
    const zh = new I18n("zh-cn");
    const en = new I18n("en");

    expect(zh.t("syncPlan.readyMessage")).toBe(
      "同步计划已生成，请在侧边栏查看详情并确认执行。确认前请尽量避免改动文件；期间如有改动，计划会重新生成，需要重新确认。",
    );
    expect(en.t("syncPlan.readyMessage")).toBe(
      "Your sync plan is ready. Review the details in the sidebar before proceeding. Please avoid changing files until you confirm; any change regenerates the plan and requires a new review.",
    );
  });

  it("regenerated-plan message explains why the plan keeps coming back", () => {
    const zh = new I18n("zh-cn");
    const en = new I18n("en");

    expect(zh.t("syncPlan.reviewUpdatedMessage")).toBe(
      "同步范围或文件发生变化，计划已重新生成。请在侧边栏查看最新内容。确认完成前请尽量避免继续改动文件，否则计划会再次变化。",
    );
    expect(en.t("syncPlan.reviewUpdatedMessage")).toBe(
      "Your sync scope or files have changed, so the plan was regenerated. Review the updated details in the sidebar. Please avoid further file changes until you confirm, or the plan will change again.",
    );
  });
});

/** Finalized copy (2026-09-29, DECISIONS; reopens the 2026-09-17 sentence via
 *  its own registered reopener "special plans with conflicts cause the same
 *  confusion"): the summary slot now separates a flow line (what confirming
 *  does) from a decision note (when the plan's decision rows become
 *  actionable). Activation reviews defer conflicts and pending cloud-deletion
 *  confirmations to after the run; ordinary plans can decide them inline —
 *  each sentence must match the timing its rows really have. The cloud-join
 *  flow line was re-pinned shorter on 2026-11-09: it names the fixed top
 *  button and states the gate, without internal setup wording. */
describe("plan confirm boundary sentence and cloud join summary", () => {
  it("boundary sentence is pinned verbatim in both locales", () => {
    const zh = new I18n("zh-cn");
    const en = new I18n("en");

    expect(zh.t("syncPlan.confirmBoundarySummary")).toBe(
      "本次只执行上传、下载等常规操作；冲突和云端已删除的文件现在就能逐条决定，也可以等本轮结束后再处理。",
    );
    expect(en.t("syncPlan.confirmBoundarySummary")).toBe(
      "This sync only performs routine operations such as uploads and downloads; you can decide conflicts and files already deleted from the cloud one by one right now, or wait until this sync finishes.",
    );
  });

  it("activation flow lines and the deferred decision note are pinned verbatim", () => {
    const zh = new I18n("zh-cn");
    const en = new I18n("en");

    expect(zh.t("syncPlan.migrationSummary")).toBe(
      "这台设备将升级到新版同步方式。确认后按下方计划同步。",
    );
    expect(en.t("syncPlan.migrationSummary")).toBe(
      "This device will switch to the new sync method. After you confirm, EasySync will sync according to the plan below.",
    );
    expect(zh.t("syncPlan.cloudJoinSummary")).toBe(
      "点击上方“确认执行”后，才会按计划同步。",
    );
    expect(en.t("syncPlan.cloudJoinSummary")).toBe(
      "EasySync will sync according to the plan only after you click “Confirm and execute” above.",
    );
    expect(zh.t("syncPlan.cloudJoinSummary")).not.toContain("同步状态");
    // 2026-11-09 用户拍板：短句直接引用顶部按钮名；按钮改名时必须同步改这句。
    expect(zh.t("syncPlan.cloudJoinSummary")).toContain(
      zh.t("syncPlan.confirmExecute"),
    );
    expect(en.t("syncPlan.cloudJoinSummary")).toContain(
      en.t("syncPlan.confirmExecute"),
    );
    expect(zh.t("syncPlan.cloudJoinSummary")).not.toContain("登记");
    // 2026-12-02 用户拍板：首建与加入已有同步共用这句确认闸门话术；
    // 不再单独维护首建句（范围调整由「调整范围」按钮承接）。
    expect(zh.t("syncPlan.adjustScope")).toBe("调整范围");
    expect(en.t("syncPlan.adjustScope")).toBe("Adjust scope");
    expect(zh.t("syncView.cloudRepoMissing.title")).toBe("未找到云端仓库");
    expect(en.t("syncView.cloudRepoMissing.title")).toBe(
      "Cloud repository not found",
    );
    expect(zh.t("syncView.cloudRepoMissing.description")).toBe(
      "无法识别原来的云端仓库，可能已被删除，或暂时无法访问。",
    );
    expect(en.t("syncView.cloudRepoMissing.description")).toBe(
      "EasySync cannot recognize the original cloud repository. It may have been deleted, or it may be temporarily unavailable.",
    );
    expect(zh.t("syncView.cloudRepoMissing.retry")).toBe("再次尝试连接");
    expect(en.t("syncView.cloudRepoMissing.retry")).toBe(
      "Try connecting again",
    );
    expect(zh.t("syncView.cloudRepoMissing.create")).toBe("新建云端仓库");
    expect(en.t("syncView.cloudRepoMissing.create")).toBe(
      "Create a cloud repository",
    );
    expect(zh.t("syncPlan.remoteScopeNewRepositoryMessage")).toBe(
      "新仓库与原仓库相互独立，即使日后找回原仓库，两边的记录也不会自动合并。",
    );
    expect(en.t("syncPlan.remoteScopeNewRepositoryMessage")).toBe(
      "The new repository and the original repository are independent. Even if the original repository is restored later, the records on both sides will not be merged automatically.",
    );
    expect(zh.t("result.v2RemoteRepositoryMissing")).toBe(
      "未找到云端仓库，同步已暂停。请再次尝试连接，或新建云端仓库。",
    );
    expect(en.t("result.v2RemoteRepositoryMissing")).toBe(
      "The cloud repository was not found, so sync is paused. Try connecting again, or create a new cloud repository.",
    );
    expect(zh.t("syncPlan.activationDecisionSummary")).toBe(
      "冲突和云端已删除的文件不会自动处理，同步完成后由你逐条决定。",
    );
    expect(en.t("syncPlan.activationDecisionSummary")).toBe(
      "Conflicts and files already deleted from the cloud are not handled automatically; you decide them one by one after the sync finishes.",
    );
  });

  it("activation and ordinary decision notes state different timings", () => {
    const zh = new I18n("zh-cn");
    const en = new I18n("en");

    // Activation reviews render decision rows read-only, so their note may not
    // claim inline decidability; the ordinary note must keep claiming it.
    expect(zh.t("syncPlan.activationDecisionSummary")).not.toContain(
      "现在就能",
    );
    expect(zh.t("syncPlan.confirmBoundarySummary")).toContain("现在就能");
    expect(zh.t("syncPlan.confirmBoundarySummary")).not.toContain("不碰");
    expect(en.t("syncPlan.confirmBoundarySummary")).not.toContain(
      "left untouched",
    );
  });
});
