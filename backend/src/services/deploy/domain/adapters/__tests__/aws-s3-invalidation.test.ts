import { describe, expect, it, vi, beforeEach } from "vitest";
import type { AdapterContext, ProvisionResult } from "../types.js";

// Both pull in the Supabase client and read config at module load.
vi.mock("../../../../../lib/provider-credentials.js", () => ({
  toAwsCredentials: vi.fn(() => ({ accessKeyId: "AKIA", secretAccessKey: "secret" })),
}));

const send = vi.fn();
vi.mock("../../../../../lib/aws-sdk.js", () => ({
  getS3: async () => ({}),
  getCfn: async () => ({}),
  getCloudFront: async () => ({
    CloudFrontClient: class {
      send = send;
    },
    CreateInvalidationCommand: class {
      constructor(public input: unknown) {}
    },
  }),
}));

const { AwsS3Adapter } = await import("../aws-s3.js");

/**
 * Purging CloudFront after an upload.
 *
 * The distribution serves what its edges cached until each TTL expires, so
 * without this a finished deploy stayed invisible for up to a day. What is
 * pinned here is the part that is ours rather than the SDK's: one `/*` batch per
 * deploy, and — the load-bearing half — that a refused invalidation leaves the
 * deploy successful. Every tenant IAM policy issued before this feature lacks
 * `cloudfront:CreateInvalidation`, so the AccessDenied branch is what the first
 * deploy after it ships will actually take.
 */
describe("AwsS3Adapter.runPostDeploy", () => {
  const logs: string[] = [];

  const ctx = {
    deploymentId: "dep-42",
    credential: {},
    appendLog: async (line: string) => {
      logs.push(line);
    },
  } as unknown as AdapterContext;

  const provision = (outputs: Record<string, string>): ProvisionResult => ({
    appUrl: "https://d111.cloudfront.net",
    outputs,
  });

  beforeEach(() => {
    logs.length = 0;
    send.mockReset();
    send.mockResolvedValue({});
  });

  it("invalidates the whole distribution once", async () => {
    await new AwsS3Adapter().runPostDeploy(ctx, provision({ DistributionId: "E1234567890ABC" }));

    expect(send).toHaveBeenCalledTimes(1);
    const { input } = send.mock.calls[0][0] as {
      input: { DistributionId: string; InvalidationBatch: { CallerReference: string } };
    };
    expect(input).toMatchObject({
      DistributionId: "E1234567890ABC",
      InvalidationBatch: { Paths: { Quantity: 1, Items: ["/*"] } },
    });
    expect(logs.join("\n")).toContain("invalidated");
    // Carries the deployment for traceability, plus a nonce: CloudFront answers a
    // repeated CallerReference with the first invalidation and purges nothing, so
    // a retried job must not reuse the bare id.
    expect(input.InvalidationBatch.CallerReference).toMatch(/^dep-42-\d+$/);
  });

  it("does not reuse a caller reference across runs of the same deployment", async () => {
    const adapter = new AwsS3Adapter();
    await adapter.runPostDeploy(ctx, provision({ DistributionId: "E1234567890ABC" }));
    await new Promise((r) => setTimeout(r, 2));
    await adapter.runPostDeploy(ctx, provision({ DistributionId: "E1234567890ABC" }));

    const references = send.mock.calls.map(
      (c) => (c[0] as { input: { InvalidationBatch: { CallerReference: string } } }).input.InvalidationBatch.CallerReference,
    );
    expect(new Set(references).size).toBe(2);
  });

  it("keeps a successful deploy successful when the purge is refused, and names the permission", async () => {
    send.mockRejectedValue(new Error("AccessDenied: User is not authorized to perform cloudfront:CreateInvalidation"));

    await expect(
      new AwsS3Adapter().runPostDeploy(ctx, provision({ DistributionId: "E1234567890ABC" })),
    ).resolves.toBeUndefined();

    expect(logs.join("\n")).toContain("cloudfront:CreateInvalidation");
  });

  it("reports any other failure without failing the deploy", async () => {
    send.mockRejectedValue(new Error("Throttling: Rate exceeded"));

    await expect(
      new AwsS3Adapter().runPostDeploy(ctx, provision({ DistributionId: "E1234567890ABC" })),
    ).resolves.toBeUndefined();

    expect(logs.join("\n")).toContain("Rate exceeded");
  });

  it("does nothing when the stack outputs name no distribution", async () => {
    await new AwsS3Adapter().runPostDeploy(ctx, provision({}));

    expect(send).not.toHaveBeenCalled();
    expect(logs).toEqual([]);
  });
});
