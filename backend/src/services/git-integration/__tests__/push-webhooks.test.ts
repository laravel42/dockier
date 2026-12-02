/**
 * Provider-side webhook registration.
 *
 * Never throws: the toggle must still turn on, with the manual URL, when the
 * provider refuses — a token without admin rights on the repository is the
 * common case and is not an error the user can do anything about mid-request.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createTestEnv } from "../../../shared/__tests__/test-helpers.js";

vi.mock("../../../shared/config.js", () => ({ env: createTestEnv() }));

let credentials: { provider: string; token: string; endpoint: string } | null = null;
vi.mock("../../../shared/service-clients/git-connections.js", () => ({
  getGitConnectionCredentials: async () => credentials,
}));

const githubCreate = vi.fn();
const githubDelete = vi.fn();
vi.mock("../domain/providers/github-client.js", () => ({
  createPushWebhook: (...args: unknown[]) => githubCreate(...args),
  deletePushWebhook: (...args: unknown[]) => githubDelete(...args),
}));

const gitlabCreate = vi.fn();
const gitlabDelete = vi.fn();
vi.mock("../domain/providers/gitlab-client.js", () => ({
  createPushWebhook: (...args: unknown[]) => gitlabCreate(...args),
  deletePushWebhook: (...args: unknown[]) => gitlabDelete(...args),
}));

const { registerPushWebhook, unregisterPushWebhook } = await import("../domain/push-webhooks.js");

const BASE = {
  connectionId: "conn-1",
  tenantId: "a1b2c3d4-1234-4abc-8def-111111111111",
  repository: "https://github.com/acme/my-app",
  url: "https://api.dockier.test/projects/p1/deploy/hook",
  secret: "s".repeat(64),
};

beforeEach(() => {
  vi.clearAllMocks();
  credentials = { provider: "github", token: "ghp_x", endpoint: "" };
  githubCreate.mockResolvedValue({ hookId: "77" });
  gitlabCreate.mockResolvedValue({ hookId: "88" });
});

describe("registerPushWebhook", () => {
  it("creates the hook on GitHub with owner/repo parsed from the repository URL", async () => {
    const result = await registerPushWebhook(BASE);

    expect(githubCreate).toHaveBeenCalledWith(
      { provider: "github", personal_token: "ghp_x", endpoint: null },
      { owner: "acme", repo: "my-app", url: BASE.url, secret: BASE.secret },
    );
    expect(result).toEqual({ status: "registered", provider: "github", hookId: "77" });
  });

  it("routes a self-hosted GitLab connection to the GitLab client", async () => {
    credentials = { provider: "gitlab_self_hosted", token: "glpat", endpoint: "https://git.acme.test" };
    const result = await registerPushWebhook({ ...BASE, repository: "https://git.acme.test/group/sub/my-app" });

    expect(gitlabCreate).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: "https://git.acme.test" }),
      expect.objectContaining({ owner: "group/sub", repo: "my-app" }),
    );
    expect(result).toEqual({ status: "registered", provider: "gitlab_self_hosted", hookId: "88" });
  });

  it("reports Bitbucket as unsupported — it signs no delivery", async () => {
    credentials = { provider: "bitbucket", token: "x", endpoint: "" };
    const result = await registerPushWebhook(BASE);
    expect(result).toEqual({ status: "unsupported", reason: "bitbucket cannot sign webhook deliveries" });
    expect(githubCreate).not.toHaveBeenCalled();
  });

  it("turns a provider refusal into a result, not a throw", async () => {
    githubCreate.mockRejectedValue(new Error("GitHub API error 403: Resource not accessible"));
    const result = await registerPushWebhook(BASE);
    expect(result).toEqual({ status: "failed", reason: "GitHub API error 403: Resource not accessible" });
  });

  it("refuses up front without a connection, a token or a parseable repository", async () => {
    await expect(registerPushWebhook({ ...BASE, connectionId: "" })).resolves.toMatchObject({
      status: "unsupported",
    });

    credentials = null;
    await expect(registerPushWebhook(BASE)).resolves.toMatchObject({ status: "unsupported" });

    credentials = { provider: "github", token: "ghp_x", endpoint: "" };
    await expect(registerPushWebhook({ ...BASE, repository: "my-app" })).resolves.toMatchObject({
      status: "unsupported",
    });
  });
});

describe("unregisterPushWebhook", () => {
  it("deletes through the provider that created it", async () => {
    const result = await unregisterPushWebhook({
      connectionId: BASE.connectionId,
      tenantId: BASE.tenantId,
      repository: BASE.repository,
      provider: "github",
      hookId: "77",
    });

    expect(githubDelete).toHaveBeenCalledWith(expect.anything(), {
      owner: "acme",
      repo: "my-app",
      hookId: "77",
    });
    expect(result).toEqual({ removed: true });
  });

  it("reports a failed delete instead of throwing", async () => {
    githubDelete.mockRejectedValue(new Error("GitHub API error 404"));
    const result = await unregisterPushWebhook({
      connectionId: BASE.connectionId,
      tenantId: BASE.tenantId,
      repository: BASE.repository,
      provider: "github",
      hookId: "77",
    });
    expect(result).toEqual({ removed: false, reason: "GitHub API error 404" });
  });
});
