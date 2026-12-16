import { describe, expect, it } from "vitest";
import { I18n } from "../src/i18n";

/**
 * 加入云端仓库弹框与 Notice 定稿文案（2026-12-01 用户逐条改定）。
 *
 * 与 2026-10-03 版的差别（均为用户原话拍板）：
 * ①标题说真相而不是说现象——「云端没有叫 X 的仓库」，X 是本机库名；
 * ②正文只留一条规则「同名仓库之间才会建立同步」，界面里高亮显示，不再报数量；
 * ③选项描述各自砍掉多余分句（不再提"可复制仓库名称"、不再有"本仓库将"）；
 * ④列表顶部说明拆成两步行进（改名 → 重新同步），不再把所有机制塞进一句；
 * ⑤新增「新建仓库」逐字门槛的文案。
 *
 * 2026-12-16 用户把两个选项说明改为作用解释：加入＝接入云端已有资料并和
 * 其他设备合并；新建＝新建云端空间、只有同名仓库可以加入。列表底部同时新增
 * 「前往更名」主按钮（复用改名跟随的文案与宿主仓库管理命令）。
 *
 * 改名之后那屏（「要加入这个仓库吗？」）在 review 时被撤下：真正的"接管另一条
 * 同步线"需要换掉已提交 envelope 并退役全部锚点，是独立的高风险改动；当时那个
 * 按钮点击后什么都不做，属假出口，连同它的文案一并删除。
 *
 * 仍保留的硬约束：选项名「作为新仓库同步」全链路逐字一致；「单独」措辞禁用。
 */
const VAULT_JOIN_KEYS = [
  "vaultJoin.offerTitle",
  "vaultJoin.offerBody",
  "vaultJoin.offerJoinTitle",
  "vaultJoin.offerJoinDesc",
  "vaultJoin.offerFreshTitle",
  "vaultJoin.offerFreshDesc",
  "vaultJoin.createGateTitle",
  "vaultJoin.createGateMessage",
  "vaultJoin.listTitle",
  "vaultJoin.listGuideStepRename",
  "vaultJoin.listGuideStepSync",
  "vaultJoin.listEmpty",
  "vaultJoin.nameCopied",
  "vaultJoin.copyUnavailable",
  "vaultJoin.detectNotice",
] as const;

describe("vault join offer copy", () => {
  it("names this vault in the title and states the one rule in the body", () => {
    const zh = new I18n("zh-cn");

    expect(zh.t("vaultJoin.offerTitle", { vault: "OO-King" })).toBe(
      "云端没有叫 OO-King 的仓库",
    );
    expect(zh.t("vaultJoin.offerBody")).toBe("同名仓库之间才会建立同步。");
    // 正文不再报数量——数量是当前事实，规则才是用户要理解的东西。
    expect(zh.t("vaultJoin.offerBody")).not.toContain("{count}");
  });

  it("explains what each option does instead of restating its title", () => {
    const zh = new I18n("zh-cn");

    expect(zh.t("vaultJoin.offerJoinTitle")).toBe("加入云端仓库");
    expect(zh.t("vaultJoin.offerJoinDesc")).toBe(
      "接入云端已有资料，和其他设备合并。",
    );
    expect(zh.t("vaultJoin.offerFreshTitle")).toBe("作为新仓库同步");
    expect(zh.t("vaultJoin.offerFreshDesc")).toBe(
      "新建云端空间，只有同名仓库可以加入。",
    );
    // 「可复制仓库名称」已删：复制由列表行内图标直接表达。
    expect(zh.t("vaultJoin.offerJoinDesc")).not.toContain("复制");
  });

  it("gates the fresh choice on a typed phrase", () => {
    const zh = new I18n("zh-cn");
    const en = new I18n("en");

    expect(zh.t("vaultJoin.createGateTitle")).toBe("新建云端仓库");
    expect(zh.t("vaultJoin.createGateMessage")).toBe(
      "你正在创建新的同步，这是第一个加入的设备。",
    );
    expect(zh.t("vaultJoin.createGatePhrase")).toBe("新建仓库");
    expect(zh.t("vaultJoin.createGateInput", {
      phrase: zh.t("vaultJoin.createGatePhrase"),
    })).toBe("请输入“新建仓库”以继续");
    expect(zh.t("vaultJoin.createGateConfirm")).toBe("新建");

    expect(en.t("vaultJoin.createGatePhrase")).toBe("Create repository");
    expect(en.t("vaultJoin.createGateInput", {
      phrase: en.t("vaultJoin.createGatePhrase"),
    })).toContain("Create repository");
  });

  it("splits the join guidance into two steps and drops mechanism talk", () => {
    const zh = new I18n("zh-cn");

    expect(zh.t("vaultJoin.listTitle")).toBe("选择要加入的仓库");
    expect(zh.t("vaultJoin.listGuideStepRename")).toBe(
      "把本库改为以下任一名称。",
    );
    expect(zh.t("vaultJoin.listGuideStepSync")).toBe(
      "改名后重新同步，即可加入。",
    );
    // 以下三处机制说明已删：照抄名称不需要知道大小写规则；不重复上传是
    // 好处不是动作；复制由行内图标表达。
    for (const step of [
      zh.t("vaultJoin.listGuideStepRename"),
      zh.t("vaultJoin.listGuideStepSync"),
    ]) {
      expect(step).not.toContain("大小写");
      expect(step).not.toContain("不会重复上传");
      expect(step).not.toContain("点击名称可复制");
    }
    expect(zh.t("vaultJoin.listEmpty")).toBe(
      "未找到可加入的仓库。关闭后可选择“作为新仓库同步”。",
    );
  });

  it("names the fresh option \u201c作为新仓库同步\u201d everywhere, including quoted guidance", () => {
    const zh = new I18n("zh-cn");
    const freshTitle = zh.t("vaultJoin.offerFreshTitle");

    expect(freshTitle).toBe("作为新仓库同步");
    expect(zh.t("vaultJoin.listEmpty")).toContain(`“${freshTitle}”`);
  });

  it("drops the \u201c单独\u201d wording across every join string", () => {
    const zh = new I18n("zh-cn");
    const en = new I18n("en");

    for (const key of VAULT_JOIN_KEYS) {
      expect(zh.t(key, { count: 2, vault: "x", phrase: "y" })).not.toContain("单独");
    }
    expect(en.t("vaultJoin.offerFreshTitle")).toBe("Sync as a new repository");
    expect(en.t("vaultJoin.offerFreshDesc")).not.toContain("independent");
  });

  it("keeps the English side on the same concept and action", () => {
    const en = new I18n("en");

    expect(en.t("vaultJoin.offerTitle", { vault: "OO-King" })).toBe(
      "The cloud has no repository named OO-King",
    );
    expect(en.t("vaultJoin.offerBody")).toBe(
      "A sync is only established between repositories with the same name.",
    );
    expect(en.t("vaultJoin.offerJoinDesc")).toBe(
      "Connect to the content already in the cloud and merge with your other devices.",
    );
    expect(en.t("vaultJoin.offerFreshDesc")).toBe(
      "Create a new cloud space; only a repository with the same name can join it.",
    );
    expect(en.t("vaultJoin.listGuideStepRename")).toBe(
      "Rename this vault to any name below.",
    );
    expect(en.t("vaultJoin.listGuideStepSync")).toBe(
      "Sync again after renaming to join.",
    );
  });

  it("substitutes the vault name placeholder in both locales", () => {
    const zh = new I18n("zh-cn");
    const en = new I18n("en");

    expect(zh.t("vaultJoin.offerTitle", { vault: "笔记库" })).toContain("笔记库");
    expect(en.t("vaultJoin.offerTitle", { vault: "Notes" })).toContain("Notes");
    expect(zh.t("vaultJoin.offerTitle", { vault: "x" })).not.toContain("{vault}");
    expect(en.t("vaultJoin.offerTitle", { vault: "x" })).not.toContain("{vault}");
  });
});
