import { describe, expect, it, vi } from "vitest";
import { createTestEnv } from "../../../../shared/__tests__/test-helpers.js";
import type { PipelineInput } from "../pipeline/shared.js";
import type { RepoConfig } from "../../../../lib/repo-analyzer/types.js";
import type { ProviderCredential } from "../../../../lib/provider-credentials.js";

vi.mock("../../../../shared/config.js", () => ({ env: createTestEnv() }));

const { PipelineContext } = await import("../pipeline/context.js");
const { buildAdapterContext } = await import("../pipeline/shared.js");

/**
 * A monorepo's root directory travels from `projects.settings` through the
 * pipeline context to the adapter, and every hop is a plain object copy where an
 * optional field can be dropped without a type error — which is exactly what
 * happened to `rootDirectory` in `buildAdapterContext` while it was being
 * written. These two hops are what the static adapter and the analyze stage
 * depend on.
 */
describe("root directory reaches the code that builds", () => {
  const event = { deploymentId: "dep-1", tenantId: "t1", repo: "https://github.com/acme/site", branch: "main" } as PipelineInput;

  it("derives the app directory from the clone root", () => {
    const ctx = new PipelineContext(event, { info: async () => {} } as never, (async () => ({ code: 0, output: "" })) as never);
    ctx.repoDir = "/tmp/clone";

    expect(ctx.appDir).toBe("/tmp/clone");

    ctx.rootDirectory = "apps/web";
    expect(ctx.appDir).toBe("/tmp/clone/apps/web");
    // The clone root itself must not move: cleanup and log paths use it.
    expect(ctx.repoDir).toBe("/tmp/clone");
  });

  it("hands the adapter the subdirectory alongside the clone root", () => {
    const adapterCtx = buildAdapterContext({
      deploymentId: "dep-1",
      repoName: "site",
      shortId: "dep-1",
      region: "us-east-1",
      repoDir: "/tmp/clone",
      workDir: "/tmp",
      commitHash: "abc",
      credential: {} as ProviderCredential,
      event,
      deployStrategy: "static",
      repoConfig: {} as RepoConfig,
      actualImage: "",
      runCmd: (async () => ({ code: 0, output: "" })) as never,
      stackName: "stack",
      rootDirectory: "apps/web",
    });

    expect(adapterCtx.rootDirectory).toBe("apps/web");
    expect(adapterCtx.repoDir).toBe("/tmp/clone");
  });
});
