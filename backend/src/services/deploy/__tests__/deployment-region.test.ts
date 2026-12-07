import { describe, expect, it } from "vitest";
import { resolveDeploymentRegion } from "../domain/deployment-region.js";

/**
 * The ordering is the whole point: two sources record a region and each is
 * absent on the path the other covers.
 */
describe("resolveDeploymentRegion", () => {
  it("prefers the deployment's own region, which is the exact per-deploy record", () => {
    expect(resolveDeploymentRegion("eu-west-1", "us-east-1")).toBe("eu-west-1");
  });

  it("falls back to the project's server region — the only record on the Dokploy path", () => {
    // Dokploy writes no `infra`, so the deployment carries nothing.
    expect(resolveDeploymentRegion("", "eu-central-1")).toBe("eu-central-1");
    expect(resolveDeploymentRegion(null, "eu-central-1")).toBe("eu-central-1");
    expect(resolveDeploymentRegion(undefined, "eu-central-1")).toBe("eu-central-1");
  });

  it("reports nothing rather than a default when no source recorded one", () => {
    // A server provisioned before migration 0096 has a null region, and
    // guessing "us-east-1" would name a region the deploy may never have used.
    expect(resolveDeploymentRegion("", null)).toBe("");
    expect(resolveDeploymentRegion(undefined, undefined)).toBe("");
    expect(resolveDeploymentRegion(null, "")).toBe("");
  });
});
