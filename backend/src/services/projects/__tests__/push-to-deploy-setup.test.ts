/**
 * Enabling and disabling push-to-deploy.
 *
 * The toggle used to write `settings.pushToDeploy` and nothing else, leaving
 * the user to paste a hook URL into their provider while the setting claimed
 * deployments were triggered automatically.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createTestEnv } from "../../../shared/__tests__/test-helpers.js";

vi.mock("../../../shared/config.js", () => ({
  env: createTestEnv({
    ENV_ENCRYPTION_KEY: "0".repeat(64),
    API_PUBLIC_URL: "https://api.dockier.test",
  }),
}));

let deploymentRows: Array<{ id: string }> = [];
vi.mock("../../../shared/supabase/client.js", () => ({
  supabaseAdmin: {
    from: () => {
      const chain: Record<string, unknown> = {};
      for (const method of ["select", "eq", "neq"]) chain[method] = () => chain;
      chain.limit = async () => ({ data: deploymentRows, error: null });
      return chain;
    },
  },
}));

const PROJECT = {
  id: "b2c3d4e5-2345-4bcd-9abc-222222222222",
  repository: "https://github.com/acme/my-app",
  branch: "main",
  connectionId: "conn-1",
  settings: {} as Record<string, unknown>,
};

const updates: Array<Record<string, unknown>> = [];
vi.mock("../domain/projects.js", () => ({
  getProject: async () => PROJECT,
  updateProject: async (params: { settings?: Record<string, unknown> }) => {
    updates.push(params.settings ?? {});
    // Mirror the real merge so a second call sees the first one's writes.
    PROJECT.settings = { ...PROJECT.settings, ...params.settings };
    return PROJECT;
  },
}));

const registerPushWebhook = vi.fn();
const unregisterPushWebhook = vi.fn();
vi.mock("../../git-integration/domain/push-webhooks.js", () => ({
  registerPushWebhook: (...args: unknown[]) => registerPushWebhook(...args),
  unregisterPushWebhook: (...args: unknown[]) => unregisterPushWebhook(...args),
}));

const { enablePushToDeploy, disablePushToDeploy, getPushToDeployStatus } = await import(
  "../domain/push-to-deploy-setup.js"
);
const { readStoredDeployHook } = await import("../../deploy/domain/deploy-hook.js");

const TENANT = "a1b2c3d4-1234-4abc-8def-111111111111";

beforeEach(() => {
  vi.clearAllMocks();
  updates.length = 0;
  PROJECT.settings = {};
  deploymentRows = [{ id: "dep-1" }];
  registerPushWebhook.mockResolvedValue({ status: "registered", provider: "github", hookId: "77" });
  unregisterPushWebhook.mockResolvedValue({ removed: true });
});

describe("enablePushToDeploy", () => {
  it("registers a token-less hook URL and stores the secret encrypted", async () => {
    const result = await enablePushToDeploy({ projectId: PROJECT.id, tenantId: TENANT });

    // Nothing secret in the URL handed to the provider: it authenticates by signature.
    expect(registerPushWebhook).toHaveBeenCalledWith(
      expect.objectContaining({
        url: `https://api.dockier.test/projects/${PROJECT.id}/deploy/hook`,
        repository: PROJECT.repository,
      }),
    );
    const sentSecret = registerPushWebhook.mock.calls[0][0].secret as string;
    expect(sentSecret).toHaveLength(64);

    const stored = readStoredDeployHook(PROJECT.settings);
    expect(stored).toEqual({ provider: "github", hookId: "77", secret: sentSecret });
    // Encrypted at rest, not the raw secret.
    expect(JSON.stringify(PROJECT.settings)).not.toContain(sentSecret);

    expect(result.registration).toEqual({ status: "registered", provider: "github" });
    expect(result.hookUrl).toBe(`https://api.dockier.test/projects/${PROJECT.id}/deploy/hook`);
    expect(PROJECT.settings.pushToDeploy).toBe(true);
  });

  it("falls back to the token URL when the provider refuses, and still turns on", async () => {
    registerPushWebhook.mockResolvedValue({ status: "failed", reason: "403 Resource not accessible" });

    const result = await enablePushToDeploy({ projectId: PROJECT.id, tenantId: TENANT });

    expect(result.pushToDeploy).toBe(true);
    expect(result.registration).toEqual({ status: "failed", reason: "403 Resource not accessible" });
    expect(result.hookUrl).toContain("?token=");
    expect(readStoredDeployHook(PROJECT.settings)).toBeNull();
  });

  it("keeps the existing token unless asked to rotate", async () => {
    await enablePushToDeploy({ projectId: PROJECT.id, tenantId: TENANT });
    const first = PROJECT.settings.deployHookToken;

    await enablePushToDeploy({ projectId: PROJECT.id, tenantId: TENANT });
    expect(PROJECT.settings.deployHookToken).toBe(first);

    await enablePushToDeploy({ projectId: PROJECT.id, tenantId: TENANT, rotate: true });
    expect(PROJECT.settings.deployHookToken).not.toBe(first);
  });

  it("removes the previous hook first, so a repo never ends up with two", async () => {
    await enablePushToDeploy({ projectId: PROJECT.id, tenantId: TENANT });
    expect(unregisterPushWebhook).not.toHaveBeenCalled();

    await enablePushToDeploy({ projectId: PROJECT.id, tenantId: TENANT });
    expect(unregisterPushWebhook).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "github", hookId: "77" }),
    );
  });

  it("reports that a push cannot deploy yet when the project has never deployed", async () => {
    deploymentRows = [];
    const result = await enablePushToDeploy({ projectId: PROJECT.id, tenantId: TENANT });
    expect(result.canDeploy).toBe(false);
  });
});

describe("disablePushToDeploy", () => {
  it("deletes the provider hook and clears the stored one", async () => {
    await enablePushToDeploy({ projectId: PROJECT.id, tenantId: TENANT });

    const result = await disablePushToDeploy({ projectId: PROJECT.id, tenantId: TENANT });

    expect(unregisterPushWebhook).toHaveBeenCalledWith(expect.objectContaining({ hookId: "77" }));
    expect(result).toEqual({ pushToDeploy: false, removedWebhook: true, reason: undefined });
    expect(PROJECT.settings.pushToDeploy).toBe(false);
    expect(readStoredDeployHook(PROJECT.settings)).toBeNull();
  });

  it("still turns off, and says why, when the hook could not be deleted", async () => {
    await enablePushToDeploy({ projectId: PROJECT.id, tenantId: TENANT });
    unregisterPushWebhook.mockResolvedValue({ removed: false, reason: "404 Not Found" });

    const result = await disablePushToDeploy({ projectId: PROJECT.id, tenantId: TENANT });

    expect(result).toEqual({ pushToDeploy: false, removedWebhook: false, reason: "404 Not Found" });
    expect(PROJECT.settings.pushToDeploy).toBe(false);
    // Cleared anyway: a stored hook we failed to delete would make the next
    // enable report that failure instead of its own result.
    expect(readStoredDeployHook(PROJECT.settings)).toBeNull();
  });
});

describe("getPushToDeployStatus", () => {
  it("reports the manual URL with its token when no hook is registered", async () => {
    PROJECT.settings = { pushToDeploy: true, deployHookToken: "t".repeat(64) };
    const status = await getPushToDeployStatus(PROJECT.id, TENANT);
    expect(status.registration).toEqual({ status: "manual" });
    expect(status.hookUrl).toBe(
      `https://api.dockier.test/projects/${PROJECT.id}/deploy/hook?token=${"t".repeat(64)}`,
    );
  });
});
