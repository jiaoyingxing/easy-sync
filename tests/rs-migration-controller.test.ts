/**
 * RS 迁移控制器（刀 4 外移）：登录后一次性提示的资格门与首同步采用入口的
 * 早退分支。直接对控制器与假端口断言，不经过装配根私有成员。
 */
import { describe, expect, it, vi } from "vitest";
import {
  RsMigrationController,
  type RsMigrationControllerPorts,
} from "../src/sync/rs-migration-controller";

function makePorts(
  overrides: Partial<RsMigrationControllerPorts> = {},
): RsMigrationControllerPorts {
  return {
    getOneDrive: () => null,
    getState: () => null,
    getMarker: () => null,
    setMarker: vi.fn(),
    persistMarker: vi.fn().mockResolvedValue(undefined),
    hasCompletedSyncState: () => false,
    getCloudInquiryDeps: () => null,
    getVaultName: () => "测试库",
    getDiag: () => ({ log: vi.fn(), warn: vi.fn() } as never),
    isEntryCancellationAborted: () => false,
    endEntryCancellation: vi.fn(),
    isDriveUnavailableError: () => false,
    logDriveUnavailable: vi.fn(),
    showNotice: vi.fn(),
    showOfferModal: vi.fn().mockResolvedValue({ action: "dismiss" }),
    showFailureModal: vi.fn().mockResolvedValue({ action: "dismiss" }),
    ...overrides,
  };
}

describe("RsMigrationController login notice", () => {
  it("shows the detect notice when a paired repository is found", async () => {
    const detect = vi.fn().mockResolvedValue({ vaultDirId: "rs-dir" });
    const showNotice = vi.fn();
    const controller = new RsMigrationController(makePorts({
      getOneDrive: () => ({ detectRemotelySaveRepository: detect } as never),
      getState: () => ({ planReviewActive: false }),
      showNotice,
    }));

    await expect(controller.offerNoticeAfterFreshLogin()).resolves.toBe(true);

    expect(detect).toHaveBeenCalledWith("测试库");
    expect(showNotice).toHaveBeenCalledWith("detect");
  });

  it("stays silent when the adoption marker already exists", async () => {
    const detect = vi.fn();
    const showNotice = vi.fn();
    const controller = new RsMigrationController(makePorts({
      getOneDrive: () => ({ detectRemotelySaveRepository: detect } as never),
      getState: () => ({ planReviewActive: false }),
      getMarker: () => ({
        vaultName: "测试库",
        sourceVaultDirId: "rs-dir",
        strategy: "moved",
        completedAt: 1,
      }),
      showNotice,
    }));

    await expect(controller.offerNoticeAfterFreshLogin()).resolves.toBe(false);

    expect(detect).not.toHaveBeenCalled();
    expect(showNotice).not.toHaveBeenCalled();
  });
});

describe("RsMigrationController adoption entry", () => {
  it("reports migrated without another cloud round when the marker exists", async () => {
    const controller = new RsMigrationController(makePorts({
      getMarker: () => ({
        vaultName: "测试库",
        sourceVaultDirId: "rs-dir",
        strategy: "copied",
        completedAt: 1,
      }),
    }));

    await expect(controller.maybeRunOffer()).resolves.toBe("migrated");
  });

  it("falls through to a plain first sync when the inquiry gate declines", async () => {
    const controller = new RsMigrationController(makePorts());

    await expect(controller.maybeRunOffer()).resolves.toBe("fresh");
  });
});
