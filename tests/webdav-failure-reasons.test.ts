import { describe, expect, it } from "vitest";
import { webDavFailureReasonKey } from "../src/i18n/error-presentation";

describe("WebDAV failure reason mapping", () => {
  it("maps the evidence-backed codes to short reasons", () => {
    expect(webDavFailureReasonKey("webdav-listing-incomplete"))
      .toBe("syncView.failure.webdavListingIncomplete");
    expect(webDavFailureReasonKey("webdav-upload-locked"))
      .toBe("syncView.failure.webdavUploadLocked");
    expect(webDavFailureReasonKey("webdav-capability-inconclusive"))
      .toBe("syncView.failure.webdavCapabilityInconclusive");
    expect(webDavFailureReasonKey("webdav-unsafe-delete"))
      .toBe("syncView.failure.webdavUnsafeDelete");
    expect(webDavFailureReasonKey("webdav-root-missing"))
      .toBe("syncView.failure.webdavRootMissing");
    expect(webDavFailureReasonKey("capability-missing"))
      .toBe("syncView.failure.webdavCapabilityMissing");
    expect(webDavFailureReasonKey("webdav-payload-too-large"))
      .toBe("syncView.failure.webdavPayloadTooLarge");
  });

  it("leaves unproven codes on the generic or conflict path", () => {
    expect(webDavFailureReasonKey("webdav-pagination-invalid")).toBeNull();
    expect(webDavFailureReasonKey("webdav-precondition-failed")).toBeNull();
    expect(webDavFailureReasonKey("webdav-target-exists")).toBeNull();
    expect(webDavFailureReasonKey("webdav-move-conflict")).toBeNull();
    expect(webDavFailureReasonKey("webdav-delete-readback")).toBeNull();
    expect(webDavFailureReasonKey("webdav-invalid-move-name")).toBeNull();
  });

  it("ignores missing and unknown codes", () => {
    expect(webDavFailureReasonKey(null)).toBeNull();
    expect(webDavFailureReasonKey(undefined)).toBeNull();
    expect(webDavFailureReasonKey("")).toBeNull();
    expect(webDavFailureReasonKey("not-a-webdav-code")).toBeNull();
  });

  it("does not return prototype-chain members as locale keys", () => {
    for (const code of ["toString", "constructor", "hasOwnProperty", "__proto__"]) {
      expect(webDavFailureReasonKey(code)).toBeNull();
    }
  });
});
