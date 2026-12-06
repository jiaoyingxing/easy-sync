import { describe, expect, it } from "vitest";
import type { Vault } from "obsidian";
import { I18n } from "../src/i18n";
import {
  cloudDeleteDestinationLine,
  localDeleteDestinationLine,
} from "../src/ui/delete-destination";

/** Mirrors the host: `getConfig` is a prototype method that reads `this.config`,
 *  so an unbound call throws instead of silently returning the option. */
class HostVault {
  constructor(private readonly config: Readonly<Record<string, string>>) {}

  getConfig(key: string): string | undefined {
    return this.config[key];
  }
}

function vaultWithTrash(option: string | undefined): Vault {
  return new HostVault(option === undefined ? {} : { trashOption: option }) as unknown as Vault;
}

describe("delete destination copy", () => {
  const zh = new I18n("zh-cn");
  const en = new I18n("en");
  const zhT = zh.t.bind(zh);
  const enT = en.t.bind(en);

  it("follows Obsidian's trash setting for local deletions", () => {
    expect(localDeleteDestinationLine(vaultWithTrash("system"), "file", zhT))
      .toBe("文件会移到系统回收站。");
    expect(localDeleteDestinationLine(vaultWithTrash("local"), "file", zhT))
      .toBe("文件会移到 Obsidian 回收站。");
    expect(localDeleteDestinationLine(vaultWithTrash("none"), "file", zhT))
      .toBe("文件会被永久删除。");
  });

  it("uses the subject the call site needs", () => {
    expect(localDeleteDestinationLine(vaultWithTrash("system"), "folder", zhT))
      .toBe("文件夹会移到系统回收站。");
    expect(localDeleteDestinationLine(vaultWithTrash("system"), "localFiles", zhT))
      .toBe("本机文件会移到系统回收站。");
    expect(localDeleteDestinationLine(vaultWithTrash("system"), "file", enT))
      .toBe("The file will be moved to the system trash.");
  });

  it("treats an unknown trash setting as the host default", () => {
    expect(localDeleteDestinationLine(vaultWithTrash(undefined), "file", zhT))
      .toBe("文件会移到系统回收站。");
  });

  it("states the cloud destination per provider", () => {
    expect(cloudDeleteDestinationLine("onedrive", "file", zhT))
      .toBe("文件会移到 OneDrive 回收站。");
    expect(cloudDeleteDestinationLine("onedrive", "folder", zhT))
      .toBe("文件夹将移入 OneDrive 回收站。");
    expect(cloudDeleteDestinationLine("webdav", "file", zhT))
      .toBe("云端文件会被永久删除。");
    expect(cloudDeleteDestinationLine("webdav", "folder", zhT))
      .toBe("文件夹将被永久删除。");
    expect(cloudDeleteDestinationLine("onedrive", "file", enT))
      .toBe("The file will be moved to the OneDrive recycle bin.");
  });
});
