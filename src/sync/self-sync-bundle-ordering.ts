/**
 * EasySync 自同步三件套（manifest.json／main.js／styles.css）的冲突排序。
 *
 * 插件被自己同步时，三件套会因两端各持一版构建产物而出现冲突。用户无法
 * 判断哪份新，所以这里在本轮规划前先按可复核的证据排序：官方 manifest 的
 * 版本优先；版本相同再看 main.js 里烧进去的构建戳。证据缺失、来自别家插件
 * 或两版混搭时一律返回 null，把普通冲突行留给用户，绝不按修改时间猜。
 *
 * 远端胜出会覆盖本机构筑物，所以覆盖前必须先把本机版复制进
 * `<pluginDir>/archive/<戳>/…`；留档失败就保留冲突。只有三件套真的带有
 * 冲突时才读盘，普通轮次没有额外 I/O。
 *
 * 本模块无状态，只持有构造注入的协作者；写暂存文件的平台重试仍留在执行器，
 * 由注入的 `writeTempFile` 回调执行，保证与其它落盘路径同一条写盘链。
 */

import type { Vault } from "obsidian";
import { sha256Hex } from "../crypto";
import {
  parseEasySyncBuildStamp,
  readBakedBuildStamp,
  type EasySyncBuildStampV1,
} from "../build-version";
import {
  describeError,
  getEasySyncPaths,
  normalizeVaultPathKey,
} from "../obsidian-compat";
import { compareCommunityPluginVersions } from "./community-plugin-bundle";
import type { DiagnosticLogger } from "./diagnostic-logger";
import {
  planSelfSyncBundleResolutionV2,
  type SelfSyncBundleResolutionV2,
} from "./file-decision-planner-v2";
import {
  localArchiveFilePathV1,
  writeLocalArchiveCopyV1,
} from "./local-archive";
import type { SyncProviderV2 } from "./sync-provider";
import {
  SyncActionType,
  type LocalFileEntry,
  type SyncPlanItem,
} from "./types";

/** Upper bound for reading one self-sync bundle file to order a conflict by
 *  manifest version / build stamp. The real bundle is ~2.3 MB; a corrupted
 *  remote entry above this never becomes an ordering authority. */
const SELF_SYNC_ORDERING_MAX_BYTES = 16 * 1024 * 1024;

/** 排序只用到的宿主事实：插件目录与库适配器。 */
interface SelfSyncBundleOrderingHost {
  readonly ownPluginDir: string;
  readonly vault: Pick<Vault, "configDir" | "adapter">;
}

/** 排序只需从云端读文件这一项能力。 */
type SelfSyncBundleOrderingProvider = Pick<SyncProviderV2, "downloadFile">;

/**
 * 三件套冲突的证据排序器。
 *
 * 每轮规划完成后调用一次 `resolveEasySyncBundleConflict`；它按证据给出
 * 胜方与要改写的三件套路径，或在证据不足时返回 null。实例不保存任何
 * 轮次状态，同一个实例可跨轮复用。
 */
export class SelfSyncBundleOrdering {
  constructor(
    private readonly scanner: SelfSyncBundleOrderingHost,
    /** 活的云端能力读取口：执行器切换云端时会整实例替换 provider。 */
    private readonly currentProvider: () => SelfSyncBundleOrderingProvider,
    private readonly vaultName: string,
    /** 写一个暂存文件；Android 零字节重试等平台细节由注入方负责。 */
    private readonly writeTempFile: (
      targetPath: string,
      tempPath: string,
      content: ArrayBuffer,
    ) => Promise<void>,
    private readonly diag?: DiagnosticLogger,
  ) {}

  /** 执行器的 provider 会随云端切换整实例替换，所以每次使用时读取。 */
  private get provider(): SelfSyncBundleOrderingProvider {
    return this.currentProvider();
  }

  /**
   * Order an EasySync self-sync bundle conflict before the plan is reviewed.
   *
   * Official manifest version wins first; when both sides report the same
   * version, the build stamp baked into main.js orders two rebuilds. Any
   * missing/foreign/mixed evidence returns null, which keeps the ordinary
   * conflict rows for the user (never guess from mtime). Runs only when the
   * bundle actually has conflicts, so ordinary rounds pay no I/O.
   */
  async resolveEasySyncBundleConflict(
    items: ReadonlyArray<SyncPlanItem>,
  ): Promise<SelfSyncBundleResolutionV2 | null> {
    const pluginDir = (
      this.scanner.ownPluginDir
      || getEasySyncPaths(this.scanner.vault).pluginDir
    ).replace(/\/+$/, "");
    const bundlePaths = [
      `${pluginDir}/main.js`,
      `${pluginDir}/manifest.json`,
      `${pluginDir}/styles.css`,
    ];
    const pathKey = normalizeVaultPathKey;
    const bundleKeys = new Set(bundlePaths.map(pathKey));
    const bundleItems = items.filter((item) =>
      bundleKeys.has(pathKey(item.path)));
    const conflicts = bundleItems.filter((item) =>
      item.type === SyncActionType.Conflict);
    if (conflicts.length === 0) return null;

    const manifestPath = `${pluginDir}/manifest.json`;
    const mainPath = `${pluginDir}/main.js`;
    const manifestItem = bundleItems.find(
      (item) => pathKey(item.path) === pathKey(manifestPath),
    );
    const mainItem = bundleItems.find(
      (item) => pathKey(item.path) === pathKey(mainPath),
    );

    const localManifestText = await this.readSelfSyncOrderingLocalText(
      manifestPath,
      manifestItem?.local,
    );
    if (localManifestText === null) return null;
    const localManifestVersion =
      this.parseSelfSyncManifestVersion(localManifestText);
    if (localManifestVersion === null) return null;

    let remoteManifestVersion: string | null = null;
    if (manifestItem) {
      if (!manifestItem.remote) return null;
      const remoteManifestText =
        await this.readSelfSyncOrderingRemoteText(manifestItem);
      if (remoteManifestText === null) return null;
      remoteManifestVersion =
        this.parseSelfSyncManifestVersion(remoteManifestText);
      if (remoteManifestVersion === null) return null;
    }

    const versionComparison = remoteManifestVersion === null
      ? null
      : compareCommunityPluginVersions(
        localManifestVersion,
        remoteManifestVersion,
      );
    let localMainText: string | undefined;
    let remoteMainText: string | undefined;
    let localStamp: EasySyncBuildStampV1 | null = null;
    let remoteStamp: EasySyncBuildStampV1 | null = null;
    // Equal or unparseable versions need the build stamp; a missing manifest
    // item means both sides kept the same version and still needs it.
    if ((versionComparison === null || versionComparison === 0) && mainItem) {
      if (!mainItem.local || !mainItem.remote) return null;
      const localText = await this.readSelfSyncOrderingLocalText(
        mainPath,
        mainItem.local,
      );
      if (localText === null) return null;
      const remoteText =
        await this.readSelfSyncOrderingRemoteText(mainItem);
      if (remoteText === null) return null;
      localMainText = localText;
      remoteMainText = remoteText;
      localStamp = parseEasySyncBuildStamp(localText);
      remoteStamp = parseEasySyncBuildStamp(remoteText);
    }

    const resolution = planSelfSyncBundleResolutionV2({
      items,
      bundlePaths,
      localManifestVersion,
      remoteManifestVersion,
      localMainText,
      remoteMainText,
    });
    if (resolution === null) return null;

    // A remote win overwrites the local bundle; keep that build first, just
    // like the existing per-file "keep cloud" path. Archive failure keeps the
    // conflict instead of overwriting without a recoverable copy.
    if (
      resolution.direction === "remote"
      && !await this.archiveSelfSyncConflictLocals(conflicts)
    ) {
      return null;
    }

    this.diag?.log(
      "plan",
      "EasySync self-sync conflict ordered automatically",
      {
        direction: resolution.direction,
        localManifestVersion,
        remoteManifestVersion,
        localStamp: localStamp?.raw ?? null,
        remoteStamp: remoteStamp?.raw ?? null,
        runningStamp: readBakedBuildStamp()?.raw ?? null,
        paths: resolution.paths,
      },
    );
    return resolution;
  }

  private parseSelfSyncManifestVersion(text: string): string | null {
    try {
      const parsed = JSON.parse(text) as { version?: unknown };
      return typeof parsed.version === "string" && parsed.version.trim()
        ? parsed.version.trim()
        : null;
    } catch {
      return null;
    }
  }

  /** Read one local bundle file and prove it is still the reviewed bytes. */
  private async readSelfSyncOrderingLocalText(
    path: string,
    expected: LocalFileEntry | undefined,
  ): Promise<string | null> {
    try {
      const stat = await this.scanner.vault.adapter.stat(path);
      if (!stat || stat.size > SELF_SYNC_ORDERING_MAX_BYTES) return null;
      const bytes = await this.scanner.vault.adapter.readBinary(path);
      if (bytes.byteLength > SELF_SYNC_ORDERING_MAX_BYTES) return null;
      if (expected && (
        bytes.byteLength !== expected.size
        || await sha256Hex(bytes) !== expected.hash
      )) return null;
      return new TextDecoder().decode(bytes);
    } catch {
      return null;
    }
  }

  /** Download one remote bundle file and prove it matches the plan item. */
  private async readSelfSyncOrderingRemoteText(
    item: Readonly<SyncPlanItem>,
  ): Promise<string | null> {
    const remote = item.remote;
    if (!remote || remote.size > SELF_SYNC_ORDERING_MAX_BYTES) return null;
    try {
      const bytes = await this.provider.downloadFile(
        this.vaultName,
        item.path,
        remote.downloadUrl,
        remote.driveId,
        remote.size,
      );
      if (bytes.byteLength !== remote.size) return null;
      if (
        remote.sha256Hash
        && await sha256Hex(bytes) !== remote.sha256Hash.toLowerCase()
      ) return null;
      return new TextDecoder().decode(bytes);
    } catch (error) {
      this.diag?.warn(
        "plan",
        `EasySync self-sync ordering could not read ${item.path}`,
        describeError(error),
      );
      return null;
    }
  }

  /** Copy the local side of every conflict into the plugin's local archive. */
  private async archiveSelfSyncConflictLocals(
    conflicts: ReadonlyArray<SyncPlanItem>,
  ): Promise<boolean> {
    const ownDir = (
      this.scanner.ownPluginDir
      || getEasySyncPaths(this.scanner.vault).pluginDir
    ).replace(/\/+$/, "");
    const tmpDir = `${ownDir}/tmp`;
    const archivedAt = Date.now();
    for (const item of conflicts) {
      if (!item.local) return false;
      try {
        // A pending review can regenerate the same plan before execution;
        // the same local version must not accumulate copy after copy. Only
        // skip when the existing archive really holds the reviewed bytes;
        // another build produced in the same minute must get its own copy.
        const archivePath = localArchiveFilePathV1({
          pluginDir: ownDir,
          path: item.path,
          archivedAt,
        });
        if (await this.scanner.vault.adapter.exists(archivePath)) {
          try {
            const existing = await this.scanner.vault.adapter.readBinary(
              archivePath,
            );
            if (
              existing.byteLength === item.local.size
              && await sha256Hex(existing) === item.local.hash.toLowerCase()
            ) {
              continue;
            }
          } catch (error) {
            this.diag?.warn(
              "plan",
              `EasySync self-sync archive could not be re-read: ${archivePath}`,
              describeError(error),
            );
            return false;
          }
        }
        const archived = await writeLocalArchiveCopyV1({
          adapter: this.scanner.vault.adapter,
          path: item.path,
          pluginDir: ownDir,
          tmpDir,
          expected: { size: item.local.size, hash: item.local.hash },
          archivedAt,
          writeTempFile: (tempPath, content) =>
            this.writeTempFile(
              item.path,
              tempPath,
              content,
            ),
          isCurrent: () => true,
        });
        if (archived === null) return false;
      } catch (error) {
        this.diag?.warn(
          "plan",
          `EasySync self-sync local build not archived; conflict stays for ${item.path}`,
          describeError(error),
        );
        return false;
      }
    }
    return true;
  }
}
