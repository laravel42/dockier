/**
 * Repository matching for the signed git-push webhook.
 *
 * A webhook names the repository `owner/repo` (`full_name` /
 * `path_with_namespace`), while `projects.repository` holds the provider's web
 * URL for every project created from the repo picker — the create form submits
 * `repo.url`. `handleGitPushEvent` compared those two as raw strings, so no
 * project ever matched and `POST /deploy/webhook/git-push` answered
 * `{ success: true, triggered: 0 }` for every push, with no error.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createTestEnv } from "../../../shared/__tests__/test-helpers.js";

vi.mock("../../../shared/config.js", () => ({ env: createTestEnv() }));

type Row = Record<string, unknown>;
const projectRows: Row[] = [];
let lastDeploy: Row | null = null;

// `eq` is APPLIED, not just accepted: a mock that ignores the filters passes
// the raw-string comparison this test exists to catch.
vi.mock("../../../shared/supabase/client.js", () => ({
  supabaseAdmin: {
    from: (table: string) => {
      const filters: Array<[string, unknown]> = [];
      const chain: Record<string, unknown> = {};
      for (const method of ["select", "neq", "not", "order", "limit"]) {
        chain[method] = () => chain;
      }
      chain.eq = (column: string, value: unknown) => {
        filters.push([column, value]);
        return chain;
      };
      const matching = () =>
        projectRows.filter((row) => filters.every(([column, value]) => row[column] === value));
      // selectAllRows pages until it gets an empty page.
      chain.range = async (from: number) => ({
        data: from === 0 && table === "projects" ? matching() : [],
        error: null,
      });
      chain.maybeSingle = async () => ({ data: lastDeploy, error: null });
      return chain;
    },
  },
}));

const enqueued: Row[] = [];
vi.mock("../domain/deployments.js", () => ({
  createAndEnqueueDeployment: async (params: Row) => {
    enqueued.push(params);
    return { id: "dep-1" };
  },
}));

const { handleGitPushEvent } = await import("../domain/push-to-deploy.js");

const TENANT = "a1b2c3d4-1234-4abc-8def-111111111111";

function project(repository: string, over: Row = {}): Row {
  return {
    id: "b2c3d4e5-2345-4bcd-9abc-222222222222",
    organization_id: TENANT,
    repository,
    branch: "main",
    connection_id: "conn-1",
    settings: { pushToDeploy: true },
    ...over,
  };
}

const PUSH = { repository: "acme/my-app", branch: "main", commitSha: "abc123" };

beforeEach(() => {
  projectRows.length = 0;
  enqueued.length = 0;
  lastDeploy = { provider_id: "prov-1", git_connection_id: "conn-1", deploy_strategy: "managed" };
});

describe("handleGitPushEvent — repository matching", () => {
  it("matches a project stored as the provider's web URL", async () => {
    projectRows.push(project("https://github.com/acme/my-app"));
    await expect(handleGitPushEvent(PUSH)).resolves.toEqual({ triggered: 1 });
    expect(enqueued).toHaveLength(1);
  });

  it("matches the bare owner/repo, a .git URL, an SSH remote and a different case", async () => {
    for (const repository of [
      "acme/my-app",
      "https://github.com/acme/my-app.git",
      "git@github.com:acme/my-app.git",
      "https://github.com/Acme/My-App",
    ]) {
      projectRows.length = 0;
      enqueued.length = 0;
      projectRows.push(project(repository));
      await expect(handleGitPushEvent(PUSH), repository).resolves.toEqual({ triggered: 1 });
    }
  });

  it("matches a GitLab nested group, which keeps its full path as the owner", async () => {
    projectRows.push(project("https://gitlab.com/group/sub/my-app"));
    await expect(
      handleGitPushEvent({ repository: "group/sub/my-app", branch: "main" }),
    ).resolves.toEqual({ triggered: 1 });
  });

  it("ignores another repository that shares the branch", async () => {
    projectRows.push(project("https://github.com/acme/other-app"));
    await expect(handleGitPushEvent(PUSH)).resolves.toEqual({ triggered: 0 });
    expect(enqueued).toHaveLength(0);
  });

  it("ignores a same-repo project with push-to-deploy off, and one without a tenant", async () => {
    projectRows.push(
      project("https://github.com/acme/my-app", { settings: { pushToDeploy: false } }),
      project("https://github.com/acme/my-app", { organization_id: null }),
    );
    await expect(handleGitPushEvent(PUSH)).resolves.toEqual({ triggered: 0 });
  });

  it("ignores a push whose repository names no repo", async () => {
    projectRows.push(project("https://github.com/acme/my-app"));
    await expect(handleGitPushEvent({ repository: "my-app", branch: "main" })).resolves.toEqual({ triggered: 0 });
  });

  it("skips a matching project that has never deployed", async () => {
    lastDeploy = null;
    projectRows.push(project("https://github.com/acme/my-app"));
    await expect(handleGitPushEvent(PUSH)).resolves.toEqual({ triggered: 0 });
    expect(enqueued).toHaveLength(0);
  });
});
