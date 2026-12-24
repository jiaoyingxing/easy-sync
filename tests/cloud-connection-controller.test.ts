import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createCloudConnectionController,
  type CloudDraft,
} from "../src/cloud/cloud-connection-controller";
import {
  CloudSecretStorageUnavailableError,
} from "../src/cloud/cloud-secrets";
import type { WebDavCloudConnectionV1 } from "../src/cloud/cloud-settings";
import { testWebDavConnection } from "../src/cloud/cloud-connection-test";
import type { WebDavCapabilityProfile } from "../src/providers/webdav/webdav-probe";

vi.mock("../src/cloud/cloud-connection-test", () => ({
  testWebDavConnection: vi.fn(),
}));

const draft: CloudDraft = {
  url: "https://dav.example.com/Notes",
  username: "alice",
  rootPrefix: "/Notes",
  password: "new-secret",
};

const previous: WebDavCloudConnectionV1 = {
  coordinates: {
    url: "https://old.example.com",
    username: "old",
    rootPrefix: "",
  },
  credentialRevision: 1,
  lastTest: null,
};

function makeController(
  initial: WebDavCloudConnectionV1 | null = null,
  existingPassword: string | null = "saved-secret",
) {
  let connection = initial;
  let password: string | null = existingPassword;
  const order: string[] = [];
  const writeConnection = vi.fn(async (next: WebDavCloudConnectionV1 | null) => {
    order.push(next === null ? "clear-connection" : "write-connection");
    connection = next;
  });
  const writePassword = vi.fn(async (next: string) => {
    order.push("write-password");
    password = next;
  });
  const controller = createCloudConnectionController({
    readConnection: () => connection,
    writeConnection,
    readPassword: async () => password,
    writePassword,
    transport: {} as never,
    now: () => 1_700_000_000_000,
  });
  return {
    controller,
    order,
    writeConnection,
    writePassword,
    connection: () => connection,
  };
}

beforeEach(() => {
  vi.mocked(testWebDavConnection).mockReset();
});

describe("createCloudConnectionController", () => {
  it("exposes only the submit action", () => {
    const { controller } = makeController();
    expect(Object.keys(controller)).toEqual(["submit"]);
  });

  it("validates, writes coordinates then the rotated password, tests, and records the result", async () => {
    const { controller, order, connection } = makeController(previous);
    vi.mocked(testWebDavConnection).mockResolvedValue({ ok: true });

    const result = await controller.submit(draft);

    expect(result.ok).toBe(true);
    expect(order).toEqual(["write-connection", "write-password", "write-connection"]);
    expect(connection()?.coordinates).toEqual({
      url: "https://dav.example.com/Notes",
      username: "alice",
      rootPrefix: "Notes",
    });
    expect(connection()?.credentialRevision).toBe(2);
    expect(connection()?.lastTest).toMatchObject({ ok: true });
  });

  it("重新测试/保存连接会清掉运行期学到的 413 上传上界，只保留探针画像", async () => {
    const profile = {
      version: 1,
      identity: "test-identity",
      pluginVersion: "1.0.0",
      platform: "desktop",
      probedAt: "2026-12-24T00:00:00.000Z",
      verifiedAt: "2026-12-24T00:00:00.000Z",
      stale: false,
      staleReason: null,
      capabilities: {} as never,
      protocolFacts: {} as never,
      security: {} as never,
      learnedSinglePutLimitBytes: 4,
    } as WebDavCapabilityProfile;
    const profileWrites: WebDavCapabilityProfile[] = [];
    let connection: WebDavCloudConnectionV1 | null = null;
    let password: string | null = "saved-secret";
    const controller = createCloudConnectionController({
      readConnection: () => connection,
      writeConnection: async (next) => { connection = next; },
      readPassword: async () => password,
      writePassword: async (next) => { password = next; },
      transport: {} as never,
      now: () => 1_700_000_000_000,
      readCapabilityProfile: async () => null,
      writeCapabilityProfile: async (next) => { profileWrites.push(next); },
    });
    vi.mocked(testWebDavConnection).mockResolvedValue({ ok: true, profile });

    const result = await controller.submit(draft);

    expect(result.ok).toBe(true);
    expect(profileWrites).toHaveLength(1);
    expect(profileWrites[0].identity).toBe("test-identity");
    expect(profileWrites[0].learnedSinglePutLimitBytes).toBeUndefined();
    expect(connection?.lastTest).toMatchObject({ ok: true });
  });

  it("requires a password before writing any coordinates", async () => {
    const { controller, writeConnection, writePassword } = makeController(null, null);

    const result = await controller.submit({ ...draft, password: "" });

    expect(result).toEqual({ ok: false, reason: "passwordRequired" });
    expect(writeConnection).not.toHaveBeenCalled();
    expect(writePassword).not.toHaveBeenCalled();
  });

  it("reports a coordinate save failure before writing credentials or testing", async () => {
    const { controller, writeConnection, writePassword } = makeController();
    writeConnection.mockRejectedValueOnce(new Error("disk full"));

    const result = await controller.submit(draft);

    expect(result).toEqual({ ok: false, reason: "saveFailed" });
    expect(writePassword).not.toHaveBeenCalled();
    expect(testWebDavConnection).not.toHaveBeenCalled();
  });

  it("rolls coordinates back when credential storage is unavailable", async () => {
    const { controller, connection, writePassword } = makeController(previous);
    writePassword.mockRejectedValueOnce(new CloudSecretStorageUnavailableError());

    const result = await controller.submit(draft);

    expect(result).toEqual({ ok: false, reason: "secretUnavailable" });
    expect(connection()).toEqual(previous);
    expect(testWebDavConnection).not.toHaveBeenCalled();
  });

  it("persists a failed test result instead of pretending the save did not happen", async () => {
    const { controller, connection } = makeController(previous);
    vi.mocked(testWebDavConnection).mockResolvedValue({
      ok: false,
      failureKind: "authRejected",
    });

    const result = await controller.submit(draft);

    expect(result).toEqual({ ok: false, reason: "testFailed" });
    expect(connection()?.lastTest).toMatchObject({
      ok: false,
      failureKind: "authRejected",
    });
  });
});
