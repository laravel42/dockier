/**
 * Shared AWS utilities for the deploy and domains services.
 *
 * Provides common AWS operations (STS identity lookup, credential types)
 * so that each service doesn't need its own copy.
 */

import { getS3, getSts } from "./aws-sdk.js";
import { sleep } from "../shared/utils/time.js";

/** Standard AWS credential pair used across services. */
export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
}

function isS3BucketMissingError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const awsErr = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return (
    awsErr.name === "NotFound" ||
    awsErr.name === "NoSuchBucket" ||
    awsErr.$metadata?.httpStatusCode === 404
  );
}

function isS3BucketAlreadyOwnedError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const awsErr = err as { name?: string };
  return (
    awsErr.name === "BucketAlreadyOwnedByYou" ||
    awsErr.name === "BucketAlreadyExists"
  );
}

/**
 * S3 is still settling another bucket-level operation on this name.
 *
 * Raised as `OperationAborted` (409) — "A conflicting conditional operation is
 * currently in progress against this resource. Please try again." — when the
 * name was deleted moments ago and is being recreated, or when two creates race.
 * It is the one CreateBucket failure that is genuinely transient, and AWS says
 * so in the message, so it is retried rather than failing the deploy.
 */
function isS3OperationAbortedError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const awsErr = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return awsErr.name === "OperationAborted" || awsErr.$metadata?.httpStatusCode === 409;
}

/** 5s, 10s, 20s, 40s — ~75s total, which covers the usual settle window. */
const CREATE_BUCKET_RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 40_000];

/**
 * Ensure an S3 bucket exists in the target account/region before upload.
 * Creates the bucket when HeadBucket returns NotFound.
 */
export async function ensureS3Bucket(
  region: string,
  credentials: AwsCredentials,
  bucketName: string,
): Promise<void> {
  const { S3Client, HeadBucketCommand, CreateBucketCommand } = await getS3();
  const s3 = new S3Client({ region, credentials });

  try {
    await s3.send(new HeadBucketCommand({ Bucket: bucketName }));
    return;
  } catch (err: unknown) {
    if (!isS3BucketMissingError(err)) {
      throw err;
    }
  }

  const createParams: import("@aws-sdk/client-s3").CreateBucketCommandInput = {
    Bucket: bucketName,
  };
  if (region !== "us-east-1") {
    createParams.CreateBucketConfiguration = {
      LocationConstraint: region as import("@aws-sdk/client-s3").BucketLocationConstraint,
    };
  }

  for (let attempt = 0; ; attempt++) {
    try {
      await s3.send(new CreateBucketCommand(createParams));
      return;
    } catch (err: unknown) {
      if (isS3BucketAlreadyOwnedError(err)) return;
      const transient = isS3OperationAbortedError(err);
      if (!transient || attempt >= CREATE_BUCKET_RETRY_DELAYS_MS.length) {
        // Out of attempts on a conflict that is genuinely transient: say what is
        // actually happening. AWS's own wording ("a conflicting conditional
        // operation is currently in progress") reads like a bug in the deploy,
        // and the deploy log is the only window the user has into it.
        if (transient) {
          throw new Error(
            `S3 will not create the bucket "${bucketName}" yet: another operation on that name is ` +
            "still settling, which is what happens for a few minutes after a bucket with the same " +
            "name is deleted. Wait a few minutes and deploy again.",
            { cause: err },
          );
        }
        throw err;
      }
      await sleep(CREATE_BUCKET_RETRY_DELAYS_MS[attempt]);
    }
  }
}

/**
 * Get the AWS account ID for the given credentials via STS GetCallerIdentity.
 * Returns an empty string if the account cannot be determined.
 */
export async function getAwsAccountId(
  region: string,
  credentials: AwsCredentials,
): Promise<string> {
  const { STSClient, GetCallerIdentityCommand } = await getSts();
  const sts = new STSClient({ region, credentials });
  const identity = await sts.send(new GetCallerIdentityCommand({}));
  return identity.Account || "";
}
