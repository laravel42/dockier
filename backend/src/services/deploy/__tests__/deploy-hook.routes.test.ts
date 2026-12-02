/**
 * Deploy Hook Route Tests
 *
 * Covers POST /projects/:projectId/deploy/hook — the self-authenticating
 * deploy hook whose only credential is its `token` query param.
 *
 * The response shape is deliberately unchanged by the hardening work: a bad
 * token still answers HTTP 200 with { success: false, ... }, never 401.
 */

import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { createTestEnv } from "../../../shared/__tests__/test-helpers.js";
import { clearRateLimitStore } from "../../../shared/http/rate-limit.js";
import { generateDeployHookToken, legacyDeployHookToken } from "../domain/deploy-hook.js";
import { createHmac } from "node:crypto";
import { encryptJson } from "../../../shared/auth/crypto.js";

// ─── Mocks ─────────────────────────────────────────────────────────

vi.mock("../../../shared/config.js", () => ({
  env: createTestEnv({
    WEBHOOK_SECRET: "test-webhook-secret-for-testing",
    // The stored webhook secret is encrypted at rest, like a git PAT.
    ENV_ENCRYPTION_KEY: "0".repeat(64),
  }),
}));

const mockFrom = vi.fn();
vi.mock("../../../shared/supabase/client.js", () => ({
  supabaseAdmin: {
    from: (...args: unknown[]) => mockFrom(...args),
    auth: { signInWithOtp: vi.fn(), verifyOtp: vi.fn() },
  },
}));

// The hook deploys only its own project (triggerDeployForProject), never every
// project sharing its repository and branch (handleGitPushEvent).
const mockTriggerDeployForProject = vi.fn();
const mockHandleGitPushEvent = vi.fn();
vi.mock("../domain/push-to-deploy.js", () => ({
  triggerDeployForProject: (...args: unknown[]) => mockTriggerDeployForProject(...args),
  handleGitPushEvent: (...args: unknown[]) => mockHandleGitPushEvent(...args),
}));

vi.mock("../domain/worker.js", () => ({
  enqueueDeployment: vi.fn(),
  registerDeployWorker: vi.fn(),
}));

// ─── Fixtures ──────────────────────────────────────────────────────

const PROJECT_ID = "c9d0e1f2-9012-4234-abcd-999999999999";
const STORED_TOKEN = generateDeployHookToken();

/** Point `supabaseAdmin.from("projects")` at a single project row. */
function stubProject(settings: Record<string, unknown> | null) {
  mockFrom.mockImplementation(() => ({
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn().mockResolvedValue({
      data: {
        id: PROJECT_ID,
        organization_id: "a1b2c3d4-1234-4abc-8def-111111111111",
        repository: "acme/my-app",
        branch: "main",
        connection_id: "b8c9d0e1-8901-4123-abcd-888888888888",
        settings,
      },
      error: null,
    }),
  }));
}

function hookUrl(token: string): string {
  return `/projects/${PROJECT_ID}/deploy/hook?token=${encodeURIComponent(token)}`;
}

// ─── App Setup ─────────────────────────────────────────────────────

let app: FastifyInstance;

beforeAll(async () => {
  const { buildApp } = await import("../../../app.js");
  app = await buildApp("deploy");
});

beforeEach(() => {
  vi.clearAllMocks();
  // Each case gets a fresh window so earlier requests don't trip the limiter.
  clearRateLimitStore();
  mockTriggerDeployForProject.mockResolvedValue(true);
});

describe("POST /projects/:projectId/deploy/hook", () => {
  it("accepts the legacy project-id prefix token", async () => {
    stubProject({ pushToDeploy: true, deployHookToken: STORED_TOKEN });

    const res = await app.inject({ method: "POST", url: hookUrl(legacyDeployHookToken(PROJECT_ID)) });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: true, message: "Deploy triggered" });
    expect(mockTriggerDeployForProject).toHaveBeenCalledWith(
      expect.objectContaining({ id: PROJECT_ID, organization_id: "a1b2c3d4-1234-4abc-8def-111111111111" }),
      { repository: "acme/my-app", branch: "main", commitSha: undefined },
      // No push payload: a bodyless call is a manual trigger, not a push.
      "hook",
    );
    expect(mockHandleGitPushEvent).not.toHaveBeenCalled();
  });

  it("accepts a newly issued random token", async () => {
    stubProject({ pushToDeploy: true, deployHookToken: STORED_TOKEN });

    const res = await app.inject({ method: "POST", url: hookUrl(STORED_TOKEN) });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: true, message: "Deploy triggered" });
  });

  it("answers 200 with success:false for a wrong token — never 401", async () => {
    stubProject({ pushToDeploy: true, deployHookToken: STORED_TOKEN });

    const res = await app.inject({ method: "POST", url: hookUrl("not-the-token") });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: false, message: "Invalid deploy token" });
    expect(mockTriggerDeployForProject).not.toHaveBeenCalled();
  });

  it("keeps the push-to-deploy-disabled message unchanged", async () => {
    stubProject({ deployHookToken: STORED_TOKEN });

    const res = await app.inject({ method: "POST", url: hookUrl(STORED_TOKEN) });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      success: false,
      message: "Push to deploy is not enabled for this project",
    });
  });

  it("rate limits the 6th request in a window with 429", async () => {
    stubProject({ pushToDeploy: true, deployHookToken: STORED_TOKEN });

    for (let i = 0; i < 5; i++) {
      const allowed = await app.inject({ method: "POST", url: hookUrl(STORED_TOKEN) });
      expect(allowed.statusCode).toBe(200);
    }

    const limited = await app.inject({ method: "POST", url: hookUrl(STORED_TOKEN) });

    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBeDefined();
  });
});

// ─── What a delivery is allowed to deploy ──────────────────────────

const PUSH_BODY = {
  ref: "refs/heads/main",
  after: "abc123",
  repository: { full_name: "acme/my-app" },
};

describe("POST /projects/:projectId/deploy/hook — delivery handling", () => {
  it("deploys a push to the project's branch and records it as a push", async () => {
    stubProject({ pushToDeploy: true, deployHookToken: STORED_TOKEN });

    const res = await app.inject({ method: "POST", url: hookUrl(STORED_TOKEN), payload: PUSH_BODY });

    expect(res.json()).toEqual({ success: true, message: "Deploy triggered" });
    expect(mockTriggerDeployForProject).toHaveBeenCalledWith(
      expect.objectContaining({ id: PROJECT_ID }),
      { repository: "acme/my-app", branch: "main", commitSha: "abc123" },
      "push",
    );
  });

  it("refuses a push to another branch", async () => {
    stubProject({ pushToDeploy: true, deployHookToken: STORED_TOKEN });

    const res = await app.inject({
      method: "POST",
      url: hookUrl(STORED_TOKEN),
      payload: { ...PUSH_BODY, ref: "refs/heads/feature/x" },
    });

    expect(res.json()).toEqual({
      success: false,
      message: "Push was to feature/x; this project deploys main",
    });
    expect(mockTriggerDeployForProject).not.toHaveBeenCalled();
  });

  it("refuses a tag push", async () => {
    stubProject({ pushToDeploy: true, deployHookToken: STORED_TOKEN });

    const res = await app.inject({
      method: "POST",
      url: hookUrl(STORED_TOKEN),
      payload: { ...PUSH_BODY, ref: "refs/tags/v1.0.0" },
    });

    expect(res.json().success).toBe(false);
    expect(res.json().message).toContain("v1.0.0");
    expect(mockTriggerDeployForProject).not.toHaveBeenCalled();
  });

  it("answers GitHub's hook-creation ping without deploying", async () => {
    stubProject({ pushToDeploy: true, deployHookToken: STORED_TOKEN });

    const res = await app.inject({
      method: "POST",
      url: hookUrl(STORED_TOKEN),
      payload: { zen: "Non-blocking is better than blocking.", hook_id: 42, hook: {} },
    });

    expect(res.json()).toEqual({ success: true, message: "Webhook is reachable" });
    expect(mockTriggerDeployForProject).not.toHaveBeenCalled();
  });

  it("accepts GitHub's default form content type", async () => {
    stubProject({ pushToDeploy: true, deployHookToken: STORED_TOKEN });

    const res = await app.inject({
      method: "POST",
      url: hookUrl(STORED_TOKEN),
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: `payload=${encodeURIComponent(JSON.stringify(PUSH_BODY))}`,
    });

    // Fastify parses JSON and text only, so this used to be a 415 the user
    // could only see as a failed delivery in GitHub.
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: true, message: "Deploy triggered" });
  });
});

// ─── Signature authentication (auto-registered hooks) ──────────────

describe("POST /projects/:projectId/deploy/hook — provider signature", () => {
  /** What `encryptStoredDeployHook` writes, built here so the test owns the secret. */
  function hookSettings(secret: string) {
    return {
      pushToDeploy: true,
      deployHook: { provider: "github", hookId: "1", secretEnc: encryptJson(secret) },
    };
  }

  it("accepts a GitHub-signed delivery with NO token in the URL", async () => {
    const secret = "s".repeat(64);
    stubProject(hookSettings(secret));
    const body = JSON.stringify(PUSH_BODY);

    const res = await app.inject({
      method: "POST",
      url: `/projects/${PROJECT_ID}/deploy/hook`,
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
      },
      payload: body,
    });

    expect(res.json()).toEqual({ success: true, message: "Deploy triggered" });
  });

  it("rejects a wrong signature", async () => {
    stubProject(hookSettings("s".repeat(64)));
    const body = JSON.stringify(PUSH_BODY);

    const res = await app.inject({
      method: "POST",
      url: `/projects/${PROJECT_ID}/deploy/hook`,
      headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${"0".repeat(64)}` },
      payload: body,
    });

    expect(res.json()).toEqual({ success: false, message: "Invalid deploy token" });
    expect(mockTriggerDeployForProject).not.toHaveBeenCalled();
  });

  it("accepts GitLab's plain token header", async () => {
    const secret = "g".repeat(64);
    stubProject({
      pushToDeploy: true,
      deployHook: { provider: "gitlab", hookId: "7", secretEnc: encryptJson(secret) },
    });

    const res = await app.inject({
      method: "POST",
      url: `/projects/${PROJECT_ID}/deploy/hook`,
      headers: { "x-gitlab-token": secret },
      payload: { ref: "refs/heads/main", after: "x", project: { path_with_namespace: "acme/my-app" } },
    });

    expect(res.json()).toEqual({ success: true, message: "Deploy triggered" });
  });

  it("still refuses a call with neither a token nor a signature", async () => {
    stubProject(hookSettings("s".repeat(64)));

    const res = await app.inject({ method: "POST", url: `/projects/${PROJECT_ID}/deploy/hook` });

    expect(res.json()).toEqual({ success: false, message: "Invalid deploy token" });
  });
});
