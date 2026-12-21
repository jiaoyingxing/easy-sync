/**
 * 本机文件／文件夹改写的宿主落点（从 `sync-executor` 整簇搬出）。
 *
 * 这里的每条路径都会让宿主发出 vault 事件；发起它的同步步骤已经把对应
 * 检查点提交了，所以事件必须先按「插件自身操作」登记（2026-12 用户反馈：
 * 每次下载完成都点亮「待同步」）。写入形状本身仍由执行器裁决，本模块只
 * 负责把一次改名落成，并回答它是否真的落地。
 */
import { TFile, TFolder } from "obsidian";
import {
  getConfigDir,
  type HostPlatformFacts,
} from "../obsidian-compat";
import type { LocalScanner } from "./local-scanner";

export interface LocalRenameDeps {
  vault: LocalScanner["vault"];
  platform: HostPlatformFacts;
  inspectLocalFolder(path: string): Promise<{ status: string }>;
  ensureParentDirs(path: string): Promise<void>;
  noteSelfLocalOperation(path: string | readonly string[]): void;
}

/** 仅本机文件夹改名；调用方负责同步范围内的身份与读回判定。 */
export async function renameLocalFolder(
  deps: LocalRenameDeps,
  sourcePath: string,
  targetPath: string,
): Promise<void> {
  const configDir = getConfigDir(deps.vault);
  const touchesConfig = [sourcePath, targetPath].some(
    (path) => path === configDir || path.startsWith(`${configDir}/`),
  );
  await deps.ensureParentDirs(targetPath);
  deps.noteSelfLocalOperation([sourcePath, targetPath]);
  if (touchesConfig) {
    const adapter = deps.vault.adapter as typeof deps.vault.adapter & {
      rename?: (from: string, to: string) => Promise<void>;
    };
    if (typeof adapter.rename !== "function") {
      throw new Error(`Local adapter cannot move a config folder safely: ${sourcePath}`);
    }
    await adapter.rename(sourcePath, targetPath);
  } else {
    const vault = deps.vault as LocalScanner["vault"] & {
      getAbstractFileByPath?: (path: string) => unknown;
      rename?: (file: TFolder, target: string) => Promise<void>;
    };
    const source = vault.getAbstractFileByPath?.(sourcePath);
    if (!(source instanceof TFolder) || typeof vault.rename !== "function") {
      throw new Error(`Local folder identity changed before move: ${sourcePath}`);
    }
    await vault.rename(source, targetPath);
  }
  const [sourceAfter, targetAfter] = await Promise.all([
    deps.inspectLocalFolder(sourcePath),
    deps.inspectLocalFolder(targetPath),
  ]);
  if (sourceAfter.status !== "missing" || targetAfter.status !== "present") {
    throw new Error(`Local folder move read-back failed: ${sourcePath} -> ${targetPath}`);
  }
}

/** 仅本机文件改名；大小写别名由宿主自行解析。 */
export async function renameLocalFile(
  deps: LocalRenameDeps,
  sourcePath: string,
  targetPath: string,
): Promise<void> {
  const configDir = getConfigDir(deps.vault);
  const touchesConfig = [sourcePath, targetPath].some(
    (path) => path === configDir || path.startsWith(`${configDir}/`),
  );
  await deps.ensureParentDirs(targetPath);
  // The host reports the event once, under whichever spelling it resolves.
  deps.noteSelfLocalOperation([sourcePath, targetPath]);
  if (touchesConfig) {
    const adapter = deps.vault.adapter as typeof deps.vault.adapter & {
      rename?: (from: string, to: string) => Promise<void>;
    };
    if (typeof adapter.rename !== "function") {
      throw new Error(`Local adapter cannot move a config file safely: ${sourcePath}`);
    }
    await adapter.rename(sourcePath, targetPath);
    return;
  }
  const vault = deps.vault as LocalScanner["vault"] & {
    getAbstractFileByPath?: (path: string) => unknown;
    rename?: (file: TFile, target: string) => Promise<void>;
  };
  const source = vault.getAbstractFileByPath?.(sourcePath);
  if (!(source instanceof TFile) || typeof vault.rename !== "function") {
    throw new Error(`Local file identity changed before move: ${sourcePath}`);
  }
  await vault.rename(source, targetPath);
}

/** 仅本机新建文件夹（宿主可能不认索引外路径，退到 adapter）。 */
export async function createLocalFolder(
  deps: LocalRenameDeps,
  path: string,
): Promise<void> {
  const configDir = getConfigDir(deps.vault);
  const useAdapter = path === configDir || path.startsWith(`${configDir}/`);
  const vault = deps.vault as LocalScanner["vault"] & {
    createFolder?: (folderPath: string) => Promise<void>;
  };
  deps.noteSelfLocalOperation(path);
  if (!useAdapter && typeof vault.createFolder === "function") {
    await vault.createFolder(path);
    return;
  }
  await vault.adapter.mkdir(path);
}

/** 仅本机文件擦除：有宿主回收站就交它，否则直接移除。 */
export async function deleteLocalPath(
  deps: LocalRenameDeps,
  path: string,
  fileManager: { trashFile(file: TFile): Promise<unknown> } | undefined,
  onTrashUnavailable: (error: Error) => void,
): Promise<void> {
  const tfile = deps.vault.getFileByPath(path);
  if (tfile) {
    if (fileManager) {
      // A failed trash operation must remain a failure. Falling back to a
      // permanent delete would silently defeat the user's recovery path.
      // Obsidian 1.15.1+ resolves false when the system trash is unavailable;
      // that is a real failure when the file is still here.
      deps.noteSelfLocalOperation(path);
      const trashed: unknown = await fileManager.trashFile(tfile);
      if (trashed === false && deps.vault.getFileByPath(path)) {
        onTrashUnavailable(
          new Error(`Local file cannot be moved to trash safely: ${path}`),
        );
      }
    } else {
      deps.noteSelfLocalOperation(path);
      await deps.vault.adapter.remove(path);
    }
    return;
  }
  deps.noteSelfLocalOperation(path);
  await deps.vault.adapter.remove(path);
}

/**
 * 逐级补齐目标文件的父目录。
 *
 * Only directories this call actually creates are registered as plugin self
 * operations. Pre-registering every ancestor (including existing folders) left
 * claims that swallowed a real user folder edit within the TTL even though no
 * mkdir event was ever coming for that directory.
 */
export async function ensureParentDirs(
  deps: LocalRenameDeps,
  filePath: string,
): Promise<void> {
  const dir = filePath.substring(0, filePath.lastIndexOf("/"));
  if (!dir) return;
  const segments = dir.split("/");
  for (let i = 1; i <= segments.length; i++) {
    const partial = segments.slice(0, i).join("/");
    let existed = false;
    let existenceKnown = false;
    const adapter = deps.vault.adapter as typeof deps.vault.adapter & {
      exists?: (path: string) => Promise<boolean>;
    };
    if (typeof adapter.exists === "function") {
      try {
        existed = await adapter.exists(partial);
        existenceKnown = true;
      } catch {
        // Unknown existence: keep the conservative pre-registration below.
        existenceKnown = false;
      }
    }
    if (!existenceKnown || !existed) deps.noteSelfLocalOperation(partial);
    try {
      await adapter.mkdir(partial);
    } catch {
      // Directory might already exist — continue to next segment
    }
  }
}
