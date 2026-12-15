/**
 * Which region the native pipeline provisions in.
 *
 * This pipeline serves static sites (object storage behind a CDN), and it used
 * to ignore the region sent with the deployment entirely — so the wizard's
 * region grid changed nothing and every site landed in whatever region the
 * provider's credentials carried. Behind a CDN the region is still the origin
 * bucket's home: it bounds every cache-miss fetch, decides where the objects
 * physically live, and is where the stack is created.
 */
import { describe, it, expect, vi } from "vitest";
import { createTestEnv } from "../../../../shared/__tests__/test-helpers.js";

vi.mock("../../../../shared/config.js", () => ({ env: createTestEnv() }));

const getProviderCredentialsSafe = vi.fn();
vi.mock("../../../../lib/provider-credentials.js", () => ({
  getProviderCredentialsSafe: (...a: unknown[]) => getProviderCredentialsSafe(...a),
}));

const { stageProviderCredentials } = await import("../pipeline/stages.js");

const credential = { kind: "aws", accessKeyId: "AKIA", secretAccessKey: "secret" };

/** Minimal context: the stage only reads `event` and writes provider/region/credential. */
function ctxFor(event: Record<string, unknown>) {
  return { event: { providerId: "prov-1", tofuScript: "", ...event } } as never as {
    event: Record<string, unknown>;
    provider: string;
    region: string;
    credential: unknown;
  };
}

describe("stageProviderCredentials — region", () => {
  it("prefers the region chosen for this deploy over the provider's", async () => {
    getProviderCredentialsSafe.mockResolvedValue({ provider: "aws", region: "us-east-1", credential });
    const ctx = ctxFor({ region: "eu-west-1" });

    await stageProviderCredentials(ctx as never);

    expect(ctx.region).toBe("eu-west-1");
  });

  it("falls back to the provider's region when the deploy names none", async () => {
    getProviderCredentialsSafe.mockResolvedValue({ provider: "aws", region: "eu-central-1", credential });
    const ctx = ctxFor({});

    await stageProviderCredentials(ctx as never);

    expect(ctx.region).toBe("eu-central-1");
  });

  it("falls back to a region the provider actually has", async () => {
    // "us-east-1" is not a valid GCS location, so the old single default sent a
    // GCP deploy into the Pulumi program with an AWS region.
    getProviderCredentialsSafe.mockResolvedValue({
      provider: "gcp",
      region: "",
      credential: { kind: "gcp", serviceAccountKey: "{}" },
    });
    const ctx = ctxFor({});

    await stageProviderCredentials(ctx as never);

    expect(ctx.region).toBe("us-central1");
  });

  it("lets a supplied Pulumi program win, since its region is baked into the text", async () => {
    getProviderCredentialsSafe.mockResolvedValue({
      provider: "gcp",
      region: "us-central1",
      credential: { kind: "gcp", serviceAccountKey: "{}" },
    });
    const ctx = ctxFor({ region: "europe-west1", tofuScript: 'new gcp.storage.Bucket("site", { region: "asia-northeast1" });' });

    await stageProviderCredentials(ctx as never);

    expect(ctx.region).toBe("asia-northeast1");
  });
});
