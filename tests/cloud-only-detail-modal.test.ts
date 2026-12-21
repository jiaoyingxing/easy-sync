/**
 * 详情卡的「修改时间」（原「云端时间」）由调用方格式化后传入：卡片只负责
 * 显示，不再自己 `toLocaleString()`。这里钉住两条契约——有真实远端条目时
 * 原样显示调用方的标签；云端已没有的记录不显示这一行，避免把「最后核对
 * 时间」冒充修改时间。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { I18n } from "../src/i18n";
import { CloudOnlyDetailModal } from "../src/ui/cloud-only-detail-modal";

interface RowCall {
  icon: string;
  label: string;
  value: string;
}

function collectRows(modal: CloudOnlyDetailModal): RowCall[] {
  const rows: RowCall[] = [];
  const target = modal as unknown as {
    addRow: (
      parent: unknown,
      icon: string,
      label: string,
      value: string,
    ) => void;
  };
  target.addRow = (_parent, icon, label, value) => {
    rows.push({ icon, label, value });
  };
  return rows;
}

const baseFacts = {
  path: "附件/report.pdf",
  size: 4 * 1024 * 1024,
  providerLabel: "OneDrive",
};

const t = (key: string) => key;

describe("cloud-only detail card", () => {
  it("labels the time row 修改时间", () => {
    const i18n = new I18n("zh-cn");
    expect(i18n.t("cloudOnly.detail.remoteTime")).toBe("修改时间");
  });

  it("shows the caller-provided cloud time verbatim", () => {
    const modal = new CloudOnlyDetailModal(
      {} as never,
      { ...baseFacts, remoteTimeLabel: "2026-12-01 12:34" },
      t,
    );
    const rows = collectRows(modal);
    modal.open();

    expect(rows).toContainEqual({
      icon: "clock",
      label: "cloudOnly.detail.remoteTime",
      value: "2026-12-01 12:34",
    });
    modal.close();
  });

  it("omits the cloud time row when no live remote entry exists", () => {
    const modal = new CloudOnlyDetailModal({} as never, { ...baseFacts }, t);
    const rows = collectRows(modal);
    modal.open();

    expect(rows.some((row) => row.icon === "clock")).toBe(false);
    modal.close();
  });

  it("adds the scope-excluded hint in the existing muted hint slot", () => {
    const modal = new CloudOnlyDetailModal(
      {} as never,
      { ...baseFacts, scopeExclusion: "folder" },
      t,
    );
    const created: string[] = [];
    const content = modal.contentEl as unknown as {
      createDiv: (cls?: string) => {
        setText: (value: string) => void;
      };
    };
    const original = content.createDiv.bind(content);
    content.createDiv = (cls?: string) => {
      const el = original(cls);
      const setText = el.setText.bind(el);
      el.setText = (value: string) => {
        created.push(value);
        setText(value);
      };
      return el;
    };

    modal.open();

    expect(created).toContain("cloudOnly.detail.scopeExcludedHint");
    modal.close();
  });

  it("uses the size-specific hint when the ceiling excludes the path", () => {
    const modal = new CloudOnlyDetailModal(
      {} as never,
      { ...baseFacts, scopeExclusion: "size" },
      t,
    );
    const created: string[] = [];
    const content = modal.contentEl as unknown as {
      createDiv: (cls?: string) => {
        setText: (value: string) => void;
      };
    };
    const original = content.createDiv.bind(content);
    content.createDiv = (cls?: string) => {
      const el = original(cls);
      const setText = el.setText.bind(el);
      el.setText = (value: string) => {
        created.push(value);
        setText(value);
      };
      return el;
    };

    modal.open();

    expect(created).toContain("cloudOnly.detail.sizeExcludedHint");
    expect(created).not.toContain("cloudOnly.detail.scopeExcludedHint");
    modal.close();
  });

  it("keeps the normal card free of the scope-excluded hint", () => {
    const modal = new CloudOnlyDetailModal({} as never, { ...baseFacts }, t);
    const created: string[] = [];
    const content = modal.contentEl as unknown as {
      createDiv: (cls?: string) => {
        setText: (value: string) => void;
      };
    };
    const original = content.createDiv.bind(content);
    content.createDiv = (cls?: string) => {
      const el = original(cls);
      const setText = el.setText.bind(el);
      el.setText = (value: string) => {
        created.push(value);
        setText(value);
      };
      return el;
    };

    modal.open();

    expect(created).not.toContain("cloudOnly.detail.scopeExcludedHint");
    modal.close();
  });

  it("marks the missing card as a prompt modal for the Android 1.15.0 destructive fallback", () => {
    const modal = new CloudOnlyDetailModal(
      {} as never,
      { ...baseFacts, missing: true },
      t,
    );
    modal.open();

    expect(modal.modalEl.classList.contains("easy-sync-prompt-modal")).toBe(true);
    modal.close();

    const styles = readFileSync("styles.css", "utf8");
    expect(styles).toMatch(
      /body\.easy-sync-android \.modal\.easy-sync-prompt-modal button\.mod-destructive:not\(\.mod-cta\)\s*\{[^}]*background-color:/s,
    );
  });
});
