/**
 * 侧栏局域网胶囊（S5a/S5b）。
 *
 * 自动连接管理器是唯一上报来源：配对、连接、传输三阶段与字节进度都写进
 * 同一枚既有「连接速度」胶囊。刀 4 把运行时从装配根搬到
 * `LanRuntimeController` 后，这里直接对控制器做行为断言；另保留一项
 * 装配根公开 getter 的转发测试。
 */
import { describe, expect, it, vi } from "vitest";
import EasySyncPlugin from "../src/main";
import {
  LanRuntimeController,
  type LanRuntimeControllerPorts,
} from "../src/sync/lan-runtime-controller";
import type { LanTransferIndicator } from "../src/sync/lan-transfer-activity";

const MIB = 1024 * 1024;

function makeController(
  overrides: Partial<LanRuntimeControllerPorts> = {},
): LanRuntimeController {
  return new LanRuntimeController({
    getOneDrive: () => null,
    getWebDavConnection: () => null,
    isWebDavActive: () => false,
    isUnloaded: () => false,
    isEnabled: () => true,
    getThresholdMb: () => 8,
    getDiagnostics: () => ({}) as never,
    getPlatform: () => ({ isMobileApp: false }) as never,
    getDiag: () => ({ log: vi.fn(), warn: vi.fn() }) as never,
    getState: () => null,
    getScanner: () => null,
    getVaultName: () => "test-vault",
    readBinary: async () => new ArrayBuffer(0),
    saveSecret: async () => undefined,
    loadSignalTransports: async () => {
      throw new Error("signal transports are not used by the chip tests");
    },
    refreshTransferIndicator: () => undefined,
    ...overrides,
  });
}

function indicatorOf(controller: LanRuntimeController): LanTransferIndicator | null {
  return controller.getIndicator();
}

describe("LAN transfer chip", () => {
  it("shows the automatic session's phases and clears when it ends", () => {
    const controller = makeController();
    expect(indicatorOf(controller)).toBeNull();

    controller.setPhase("pairing");
    expect(indicatorOf(controller)).toEqual({ phase: "pairing", kbps: null });

    controller.setPhase("connected");
    expect(indicatorOf(controller)).toEqual({ phase: "connected", kbps: null });

    controller.setPhase(null);
    expect(indicatorOf(controller)).toBeNull();
  });

  it("arms the demand ticker on the first byte and settles back to connected", () => {
    const refresh = vi.fn();
    const controller = makeController({ refreshTransferIndicator: refresh });
    controller.setPhase("connected");
    refresh.mockClear();

    // First payload byte: the activity flips to `transferring` and the
    // demand ticker must be armed on that edge.
    controller.reportProgress(1 * MIB, 4 * MIB);
    expect(indicatorOf(controller)?.phase).toBe("transferring");
    expect(refresh).toHaveBeenCalledOnce();

    // More chunks in the same transfer need no extra view refresh.
    controller.reportProgress(2 * MIB, 4 * MIB);
    expect(refresh).toHaveBeenCalledOnce();

    // Payload end returns the session to `connected`; the session stays open.
    controller.reportProgress(4 * MIB, 4 * MIB);
    expect(indicatorOf(controller)).toEqual({ phase: "connected", kbps: null });
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("reports the same two-field shape the sidebar chip consumes", () => {
    const controller = makeController();
    controller.setPhase("pairing");
    // `resolveTransferChip` reads exactly `phase` and `kbps`; the indicator
    // must not grow a third field that would need new UI.
    expect(Object.keys(indicatorOf(controller) ?? {})).toEqual(["phase", "kbps"]);
  });

  it("keeps the plugin getter as a forwarding shell", () => {
    const plugin = new EasySyncPlugin();
    plugin.lanController.setPhase("pairing");
    expect(plugin.getLanTransferIndicator()).toEqual({
      phase: "pairing",
      kbps: null,
    });
    plugin.lanController.setPhase(null);
    expect(plugin.getLanTransferIndicator()).toBeNull();
  });
});
