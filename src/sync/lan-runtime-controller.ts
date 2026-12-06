import { describeError, type HostPlatformFacts } from "../obsidian-compat";
import { sha256Hex } from "../crypto";
import { lanAccelerationThresholdBytes } from "./lan-acceleration";
import type { LanContentSource, LanSourceProvider } from "./lan-content-source";
import type { LanDiagnostics } from "./lan-diagnostics";
import type { LanServeGateDeps } from "./lan-serve-gate";
import type { LanSignalTransport } from "./lan-signaling";
import {
  LanTransferActivity,
  type LanTransferIndicator,
  type LanTransferPhase,
} from "./lan-transfer-activity";
import type { LanAutoConnectManager } from "./lan-auto-connect";
import type { DiagnosticLogger } from "./diagnostic-logger";
import type { DriveItem } from "./provider-types";
import type { BaseFileEntry } from "./types";

const KEY_LAN_PAIRING_SECRET = "easy-sync-lan-pairing-v1";

interface LanCarrierPort {
  setLanAcceleration?(config: { enabled: boolean; thresholdBytes: number } | null): void;
  setLanDiagnostics(diagnostics: LanDiagnostics | null): void;
  setLanContentSource(source: LanContentSource | null): void;
  setLanSourceProvider(provider: LanSourceProvider | null): void;
  prewarmLanSource(expectDownloads: boolean): void;
  getDriveItemMetadata(
    vaultName: string,
    itemPath: string,
  ): Promise<Pick<DriveItem, "eTag"> | null>;
  whenPathUploadSettles?(filePath: string): Promise<void> | null;
}

interface LanWebDavConnection {
  readonly provider: LanCarrierPort;
  readonly client: unknown;
}

export interface LanSignalTransportFactories {
  oneDrive: (client: LanCarrierPort, vaultName: string) => LanSignalTransport;
  webDav: (client: unknown) => LanSignalTransport;
}

export interface LanRuntimeControllerPorts {
  getOneDrive(): LanCarrierPort | null;
  getWebDavConnection(): LanWebDavConnection | null;
  isWebDavActive(): boolean;
  isUnloaded(): boolean;
  isEnabled(): boolean;
  getThresholdMb(): number;
  getDiagnostics(): LanDiagnostics;
  getPlatform(): HostPlatformFacts;
  getDiag(): DiagnosticLogger;
  getState(): { getBaseEntry(path: string): BaseFileEntry | undefined } | null;
  getScanner(): {
    shouldSyncPath(path: string): boolean;
    inspectFileStat(path: string): Promise<{ status: string }>;
  } | null;
  getVaultName(): string;
  readBinary(path: string): Promise<ArrayBuffer>;
  saveSecret(key: string, value: string): Promise<void>;
  loadSignalTransports(): Promise<LanSignalTransportFactories>;
  refreshTransferIndicator(): void;
}

export class LanRuntimeController {
  private manager: LanAutoConnectManager | null = null;
  private managerLoad: Promise<void> | null = null;
  private carrierCloud: "onedrive" | "webdav" | null = null;
  private pairingFallbackSecret: string | null = null;
  private readonly activity = new LanTransferActivity();

  constructor(private readonly ports: LanRuntimeControllerPorts) {}

  /**
   * S4: push the persisted switch/threshold into the live client.
   *
   * S2 接线（2026-11-29）：开关与阈值是全局事实，两个云端都推（未激活的一侧
   * 没有内容源，不会尝试）；内容源与连接 seam 只装活动云端——切走时清源，
   * 避免 WebDAV 下载拿到 OneDrive 的内容源（或反过来）。
   */
  applyAccelerationRuntime(): void {
    const config = {
      enabled: this.ports.isEnabled(),
      thresholdBytes: lanAccelerationThresholdBytes(
        this.ports.getThresholdMb(),
      ),
    };
    this.ports.getOneDrive()?.setLanAcceleration?.(config);
    this.activeWebDavProvider()?.setLanAcceleration?.(config);
    this.applySourceOwnership();
    this.applyAutoConnectRuntime();
  }

  /** 当前活动云端的 WebDAV provider（未激活或未连接时 null，不触发引导）。 */
  private activeWebDavProvider(): LanCarrierPort | null {
    if (!this.ports.isWebDavActive()) return null;
    return this.ports.getWebDavConnection()?.provider ?? null;
  }

  /**
   * LAN 加速当前挂在哪朵云：按活动云端返回共享安装面；未就绪返回 null。
   * OneDriveClient 与 WebDavProvider 的 LAN 面同形（S2 接线 2026-11-29）。
   */
  private carrier(): LanCarrierPort | null {
    if (this.ports.isWebDavActive()) return this.activeWebDavProvider();
    return this.ports.getOneDrive();
  }

  /** 自动连接管理器的源 seam（管理器未装载时 null＝不装，装载回调再装）。 */
  private sourceSeam(): LanSourceProvider | null {
    const manager = this.manager;
    if (manager === null) return null;
    return {
      acquire: (hint) => manager.acquire(hint),
      prewarm: () => manager.prewarm(),
      stop: () => manager.stop(),
    };
  }

  applySourceOwnership(): void {
    const webDavActive = this.ports.isWebDavActive();
    const activeCloud = webDavActive ? "webdav" : "onedrive";
    const onedrive = this.ports.getOneDrive();
    const webdav = this.ports.getWebDavConnection()?.provider ?? null;
    if (this.carrierCloud !== null && this.carrierCloud !== activeCloud) {
      // The manager caches the signaling adapter and its room. Switching the
      // active cloud must not keep writing the old cloud's control files.
      this.manager?.resetTransport?.();
      // `clearSource()` resolves the carrier again; clear both explicitly so a
      // source from the old cloud cannot be handed to the new one.
      onedrive?.setLanContentSource(null);
      webdav?.setLanContentSource(null);
    }
    this.carrierCloud = activeCloud;
    if (onedrive) {
      onedrive.setLanDiagnostics?.(this.ports.getDiagnostics());
      onedrive.setLanSourceProvider?.(
        webDavActive ? null : this.sourceSeam(),
      );
    }
    if (webdav) {
      webdav.setLanDiagnostics(this.ports.getDiagnostics());
      webdav.setLanSourceProvider(webDavActive ? this.sourceSeam() : null);
    }
  }

  /**
   * Whether this device should prewarm a LAN acquisition.
   *
   * Only mobile qualifies. This feature is receive-only and mobile is the
   * receive-only platform: a desktop that prewarms competes with its own
   * sender role (one manager, one acquisition slot), and the desktop is the
   * side that has to stay free to answer. Field evidence 2026-11-20 23:27:
   * a desktop that had downloaded a diagnostic report prewarmed, blocked its
   * watcher for 20 s, and the phone's request went unanswered until long
   * after the phone had already fallen back to a 79 KB/s cloud download.
   */
  private expectsDownloads(): boolean {
    return this.ports.getPlatform().isMobileApp;
  }

  /**
   * S5a: start or stop the automatic connection manager with the same switch.
   *
   * The manager (watcher + acquirer + WebRTC) is dynamically imported so it
   * stays out of the startup closure; `getSettingDefinitions()` never reaches
   * this method. Turning the switch off stops polling and removes any injected
   * source immediately, restoring the exact cloud download shape.
   */
  applyAutoConnectRuntime(): void {
    // `== null` covers harnesses that leave the field undefined before onload
    // builds the client; production always has an instance here — regardless
    // of which cloud is active (the transport choice happens per attempt, not
    // at manager startup).
    if (this.ports.isUnloaded() || this.ports.getOneDrive() == null) return;
    if (!this.ports.isEnabled()) {
      this.manager?.stop();
      this.manager = null;
      // Optional call: test harnesses may inject a partial client surface;
      // production always has the method.
      this.ports.getOneDrive()?.setLanSourceProvider?.(null);
      this.activeWebDavProvider()?.setLanSourceProvider?.(null);
      return;
    }
    if (this.manager !== null || this.managerLoad !== null) return;
    const load = Promise.all([
      import("./lan-auto-connect"),
      this.ports.loadSignalTransports(),
    ])
      .then(([
        { LanAutoConnectManager },
        transports,
      ]) => {
        if (this.ports.isUnloaded() || !this.ports.isEnabled()) return;
        if (this.ports.getOneDrive() === null) return;
        const manager = new LanAutoConnectManager({
          createTransport: () => {
            // S2（2026-11-29）：信令传输按活动云端选面——OneDrive 走 Graph
            // 控制面，WebDAV 走已连接 runtime 的客户端；未连接时抛错，由
            // 管理器按传输失败回退（不伪造 CAS）。
            if (this.ports.isWebDavActive()) {
              const connection = this.ports.getWebDavConnection() ?? null;
              if (!connection) {
                throw new Error("WebDAV runtime is not connected");
              }
              return transports.webDav(connection.client);
            }
            const active = this.ports.getOneDrive();
            if (active === null) throw new Error("LAN client is not ready");
            // The same OneDrive-backed control-file adapter used for signaling.
            return transports.oneDrive(
              active,
              this.ports.getVaultName(),
            );
          },
          serveGate: this.serveGateDeps(),
          injectSource: (source) => {
            const carrier = this.carrier();
            if (carrier === null) return false;
            carrier.setLanContentSource(source);
            return true;
          },
          clearSource: () => {
            this.carrier()?.setLanContentSource(null);
          },
          platform: this.ports.getPlatform(),
          log: (event, message) => {
            // Only step/route/bytes/elapsed leave this sink; no secret, IP or
            // candidate text can reach the diagnostic log.
            this.ports.getDiag().log("execute", message, {
              step: event.step,
              result: event.result,
              route: event.route,
              bytes: event.bytes,
              elapsedMs: event.elapsedMs,
            });
          },
          savePairing: (raw) => this.savePairingSecret(raw),
          // The sidebar chip is display-only; this manager is its only writer.
          reportPhase: (phase) => this.setPhase(phase),
          reportProgress: (downloaded, total) => {
            this.reportProgress(downloaded, total);
          },
        });
        this.manager = manager;
        manager.start();
        // 源 seam 与诊断 sink 装到活动云端（管理器此刻才存在；此后云端切换的
        // 重装由 applySourceOwnership 的调用点承接）。
        this.applySourceOwnership();
      })
      .catch((error: unknown) => {
        this.ports.getDiag().warn(
          "execute",
          "LAN auto connect module failed to load",
          describeError(error),
        );
      })
      .finally(() => {
        this.managerLoad = null;
      });
    this.managerLoad = load;
  }

  whenAutoConnectLoaded(): Promise<void> {
    return this.managerLoad ?? Promise.resolve();
  }

  prewarmForRun(): void {
    this.carrier()?.prewarmLanSource?.(this.expectsDownloads());
  }

  pokeWatcher(): void {
    this.manager?.pokeWatcher();
  }

  prewarm(): void {
    this.manager?.prewarm();
  }

  /** Six-check sender gate deps for the automatic LAN manager. */
  serveGateDeps(): LanServeGateDeps {
    return {
      isReady: () =>
        this.ports.getState() !== null && this.ports.getScanner() !== null,
      getBaseEntry: (path) => this.ports.getState()?.getBaseEntry(path),
      shouldSyncPath: (path) =>
        this.ports.getScanner()?.shouldSyncPath(path) === true,
      readRemoteETag: async (path) => {
        // S2（2026-11-29）：按活动云端读。OneDrive 与 WebDAV 的合同方法同名
        // （SyncProvider.getDriveItemMetadata），返回的都是该路径的远端 eTag；
        // 路径身份下 eTag 缺失／变化 → 拒绝服务，控制面路径由 shouldSyncPath 先挡。
        const carrier = this.carrier();
        if (carrier === null) return null;
        const remote = await carrier.getDriveItemMetadata(
          this.ports.getVaultName(),
          path,
        );
        return remote?.eTag ?? null;
      },
      readLocalFile: async (path) => {
        // The stat probe enforces the exclusion list and the configured max
        // file size without reading the file. The single read below is both
        // the hash proof and the payload, so the served bytes are exactly the
        // attested bytes. A missing scanner already fails `isReady`.
        const scanner = this.ports.getScanner();
        if (scanner !== null) {
          const stat = await scanner.inspectFileStat(path);
          if (stat.status !== "present") return null;
        }
        try {
          const bytes = await this.ports.readBinary(path);
          return { bytes, sha256: await sha256Hex(bytes) };
        } catch {
          return null;
        }
      },
      waitForPathUpload: (path) =>
        this.carrier()?.whenPathUploadSettles?.(path) ?? null,
    };
  }

  private async savePairingSecret(raw: string): Promise<void> {
    this.pairingFallbackSecret = raw;
    try {
      await this.ports.saveSecret(KEY_LAN_PAIRING_SECRET, raw);
    } catch {
      // Session fallback keeps the in-memory copy for this run.
    }
  }

  /** 局域网会话的唯一读数出口。会话不在时返回 null，侧栏速度胶囊随即沿用
   *  原云读数规则（不另建显示面、不新增文案）。 */
  getIndicator(): LanTransferIndicator | null {
    return this.activity.getIndicator();
  }

  /** 自动连接管理器上报会话阶段；`null` 表示会话结束。 */
  setPhase(phase: LanTransferPhase | null): void {
    this.activity.setPhase(phase);
    // Phase changes are rare; the sidebar's live ticker is demand-driven, so
    // each write also refreshes the chip immediately and arms the ticker.
    this.ports.refreshTransferIndicator();
  }

  /** 自动连接管理器上报字节进度（发送端上线字节／接收端已收字节）。 */
  reportProgress(downloaded: number, total: number): void {
    // The first byte flips the activity to `transferring`; the demand ticker
    // must be armed on that edge and stopped when the payload settles.
    if (this.activity.reportProgress(downloaded, total)) {
      this.ports.refreshTransferIndicator();
    }
  }

  unload(): void {
    this.manager?.stop();
    this.manager = null;
    this.managerLoad = null;
    const onedrive = this.ports.getOneDrive();
    onedrive?.setLanSourceProvider?.(null);
    onedrive?.setLanContentSource(null);
  }
}
