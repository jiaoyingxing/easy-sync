import { describe, expect, it } from "vitest";
import {
  AWS_SIGV4_ALGORITHM,
  credentialScope,
} from "../src/providers/s3/sigv4";
import {
  DEFAULT_S3_REQUEST_DEADLINE_MS,
  EMPTY_RESPONSE_BODY,
} from "../src/providers/s3/s3-transport";
import {
  MAX_KEY_SEGMENT_BYTES,
  MAX_S3_KEY_BYTES,
} from "../src/providers/s3/s3-key";
import {
  parseS3ErrorBody,
} from "../src/providers/s3/s3-errors";
import {
  parseS3EnumCheckpoint,
} from "../src/providers/s3/s3-enum-checkpoint";
import {
  S3_CREDENTIAL_BINDING_PREFIX,
  S3_SCOPE_SCHEMA_VERSION,
} from "../src/providers/s3/s3-scope";
import {
  encodeCopySource,
  resolveS3Address,
  validateMultipartPartSizes,
} from "../src/providers/s3/s3-client";

describe("S3 S1 导出面", () => {
  it("常量与纯函数的取值契约", () => {
    expect(AWS_SIGV4_ALGORITHM).toBe("AWS4-HMAC-SHA256");
    expect(DEFAULT_S3_REQUEST_DEADLINE_MS).toBeGreaterThan(0);
    expect(EMPTY_RESPONSE_BODY.byteLength).toBe(0);
    expect(MAX_S3_KEY_BYTES).toBe(1024);
    expect(MAX_KEY_SEGMENT_BYTES).toBe(255);
    expect(S3_SCOPE_SCHEMA_VERSION).toBe(1);
    expect(S3_CREDENTIAL_BINDING_PREFIX).toBe("easysync/scope/v1|s3|");
    expect(credentialScope("20150830T123600Z", "us-east-1", "s3")).toBe(
      "20150830/us-east-1/s3/aws4_request",
    );
    expect(encodeCopySource("bucket", "dir/a b.md")).toBe("/bucket/dir/a%20b.md");
    expect(parseS3ErrorBody("<Error><Code>NoSuchKey</Code><Message>missing</Message></Error>")).toEqual({
      code: "NoSuchKey",
      message: "missing",
    });
    expect(parseS3EnumCheckpoint(null, { scopeId: "s", prefix: "" })).toBeNull();
    expect(() =>
      validateMultipartPartSizes([
        { partNumber: 1, eTag: '"a"', size: 1 },
        { partNumber: 2, eTag: '"b"' },
      ]),
    ).toThrow();
  });

  it("寻址 API 解析 virtual-hosted 风格地址", () => {
    expect(
      resolveS3Address("https://s3.amazonaws.com", "bucket", "k", "virtual").host,
    ).toBe("bucket.s3.amazonaws.com");
  });
});
