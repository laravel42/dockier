/**
 * `ensureS3Bucket` and S3's one transient CreateBucket failure.
 *
 * A bucket name is global and is not reusable the instant it is deleted: for a
 * few minutes S3 answers `OperationAborted` — "A conflicting conditional
 * operation is currently in progress against this resource. Please try again."
 * Only `BucketAlreadyOwnedByYou` and `BucketAlreadyExists` were tolerated, so a
 * teardown followed by a redeploy failed the whole pipeline on a condition AWS
 * itself describes as retryable, and the user read an error that sounds like a
 * bug in the deploy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

class HeadBucketCommand {
  constructor(public input: unknown) {}
}
class CreateBucketCommand {
  constructor(public input: unknown) {}
}

const send = vi.fn();
vi.mock("../aws-sdk.js", () => ({
  getS3: () => Promise.resolve({
    S3Client: class {
      send = send;
    },
    HeadBucketCommand,
    CreateBucketCommand,
  }),
  getSts: () => Promise.resolve({}),
}));

const sleep = vi.fn(() => Promise.resolve());
vi.mock("../../shared/utils/time.js", () => ({ sleep: () => sleep() }));

const { ensureS3Bucket } = await import("../aws.js");

const creds = { accessKeyId: "AKIA", secretAccessKey: "secret" };

/** What HeadBucket throws for a bucket that does not exist. */
function notFound() {
  return Object.assign(new Error("NotFound"), { name: "NotFound", $metadata: { httpStatusCode: 404 } });
}

/** What CreateBucket throws while S3 is still settling the name. */
function operationAborted() {
  return Object.assign(
    new Error("A conflicting conditional operation is currently in progress against this resource. Please try again."),
    { name: "OperationAborted", $metadata: { httpStatusCode: 409 } },
  );
}

beforeEach(() => {
  send.mockReset();
  sleep.mockClear();
});

afterEach(() => vi.clearAllMocks());

describe("ensureS3Bucket", () => {
  it("returns without creating anything when the bucket is already there", async () => {
    send.mockResolvedValueOnce({});

    await ensureS3Bucket("eu-west-1", creds, "dockier-1-site-static");

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toBeInstanceOf(HeadBucketCommand);
  });

  it("retries a name S3 has not released yet, and succeeds once it has", async () => {
    send
      .mockRejectedValueOnce(notFound())          // HeadBucket
      .mockRejectedValueOnce(operationAborted())  // CreateBucket, still settling
      .mockRejectedValueOnce(operationAborted())
      .mockResolvedValueOnce({});                 // CreateBucket, accepted

    await ensureS3Bucket("eu-west-1", creds, "dockier-1-site-static");

    expect(send).toHaveBeenCalledTimes(4);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("explains the wait when the name never frees up", async () => {
    send.mockRejectedValueOnce(notFound()).mockRejectedValue(operationAborted());

    await expect(ensureS3Bucket("eu-west-1", creds, "dockier-1-site-static")).rejects.toThrow(
      /still settling.*deleted.*deploy again/is,
    );
    // Bounded: the four delays and no more.
    expect(sleep).toHaveBeenCalledTimes(4);
  });

  it("treats a bucket this account already owns as success", async () => {
    send
      .mockRejectedValueOnce(notFound())
      .mockRejectedValueOnce(Object.assign(new Error("owned"), { name: "BucketAlreadyOwnedByYou" }));

    await expect(ensureS3Bucket("eu-west-1", creds, "dockier-1-site-static")).resolves.toBeUndefined();
    expect(sleep).not.toHaveBeenCalled();
  });

  it("does not retry a failure that is not transient", async () => {
    send
      .mockRejectedValueOnce(notFound())
      .mockRejectedValueOnce(Object.assign(new Error("denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } }));

    await expect(ensureS3Bucket("eu-west-1", creds, "dockier-1-site-static")).rejects.toThrow("denied");
    expect(sleep).not.toHaveBeenCalled();
  });
});
