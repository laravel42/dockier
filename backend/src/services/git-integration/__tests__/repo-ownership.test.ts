import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestEnv, TEST_TENANT_ID } from "../../../shared/__tests__/test-helpers.js";

/**
 * Every git route used to authorize on the CONNECTION's tenant alone, so a
 * caller could pass its own connection id with any `owner`/`repo` and read a
 * private repository the organization-wide token reaches but no project of
 * theirs uses. These pin the check that closed it.
 */
vi.mock("../../../shared/config.js", () => ({ env: createTestEnv() }));

const mockFrom = vi.fn();
vi.mock("../../../shared/database/client.js", () => ({
  dbClient: { from: (...args: unknown[]) => mockFrom(...args) },
}));

const { isRepoInTenant, requireRepoInTenant } = await import("../routes/shared.js");

/** A PostgREST chain that records its filters and answers one page. */
function createChain(result: { data: unknown; error: unknown }) {
  const filters: Record<string, unknown> = {};
  const chain: Record<string, unknown> = {
    select: vi.fn().mockReturnThis(),
    order: vi.fn().mockReturnThis(),
    eq: vi.fn((column: string, value: unknown) => {
      filters[column] = value;
      return chain;
    }),
    // selectAllRows pages with .range(); a second page must come back empty.
    range: vi.fn((from: number) => Promise.resolve(from === 0 ? result : { data: [], error: null })),
  };
  return { chain, filters };
}

function mockProjects(repositories: Array<string | null>) {
  const { chain, filters } = createChain({
    data: repositories.map((repository, index) => ({ id: `p${index}`, repository })),
    error: null,
  });
  mockFrom.mockReturnValue(chain);
  return filters;
}

beforeEach(() => {
  mockFrom.mockReset();
});

describe("isRepoInTenant", () => {
  it("matches a web URL on file against the owner/repo a caller names", async () => {
    mockProjects(["https://github.com/acme/webshop"]);
    await expect(isRepoInTenant(TEST_TENANT_ID, "acme/webshop")).resolves.toBe(true);
  });

  it("matches regardless of case, which the providers ignore but a stored URL keeps", async () => {
    mockProjects(["https://github.com/ACME/WebShop"]);
    await expect(isRepoInTenant(TEST_TENANT_ID, "acme/webshop")).resolves.toBe(true);
  });

  it("matches an SSH remote and a .git suffix", async () => {
    mockProjects(["git@github.com:acme/webshop.git"]);
    await expect(isRepoInTenant(TEST_TENANT_ID, "acme/webshop")).resolves.toBe(true);
  });

  it("keeps a GitLab nested group in the owner", async () => {
    mockProjects(["https://gitlab.com/acme/team/webshop"]);
    await expect(isRepoInTenant(TEST_TENANT_ID, "acme/team/webshop")).resolves.toBe(true);
    mockProjects(["https://gitlab.com/acme/team/webshop"]);
    await expect(isRepoInTenant(TEST_TENANT_ID, "acme/webshop")).resolves.toBe(false);
  });

  it("refuses a repository no project uses — the hole this closes", async () => {
    mockProjects(["https://github.com/acme/webshop"]);
    await expect(isRepoInTenant(TEST_TENANT_ID, "acme/secret-payroll")).resolves.toBe(false);
  });

  it("scopes the lookup to the caller's organization", async () => {
    const filters = mockProjects(["https://github.com/acme/webshop"]);
    await isRepoInTenant(TEST_TENANT_ID, "acme/webshop");
    expect(filters.organization_id).toBe(TEST_TENANT_ID);
  });

  it("refuses a value that names no repository, and tolerates a project row with none", async () => {
    mockProjects([null, ""]);
    await expect(isRepoInTenant(TEST_TENANT_ID, "not-a-repo")).resolves.toBe(false);
  });

  it("throws on a database failure instead of answering false", async () => {
    const { chain } = createChain({ data: null, error: { message: "connection reset" } });
    mockFrom.mockReturnValue(chain);
    await expect(isRepoInTenant(TEST_TENANT_ID, "acme/webshop")).rejects.toBeDefined();
  });
});

describe("requireRepoInTenant", () => {
  function createReply() {
    return {
      forbidden: vi.fn().mockReturnValue("forbidden"),
      badRequest: vi.fn().mockReturnValue("badRequest"),
      internalServerError: vi.fn().mockReturnValue("internalServerError"),
    };
  }

  const auth = { userId: "u1", tenantId: TEST_TENANT_ID, permissions: [], isOwner: false };

  function createRequest(payload: Record<string, unknown>, source: "query" | "body" = "query") {
    return {
      [source]: payload,
      resolvedAuth: auth,
      auth,
      log: { error: vi.fn() },
    } as never;
  }

  it("passes a repository attached to a project", async () => {
    mockProjects(["https://github.com/acme/webshop"]);
    const reply = createReply();
    await requireRepoInTenant("query")(createRequest({ owner: "acme", repo: "webshop" }), reply as never);
    expect(reply.forbidden).not.toHaveBeenCalled();
  });

  it("answers 403 for a repository the organization does not use", async () => {
    mockProjects(["https://github.com/acme/webshop"]);
    const reply = createReply();
    await requireRepoInTenant("query")(createRequest({ owner: "acme", repo: "secret-payroll" }), reply as never);
    expect(reply.forbidden).toHaveBeenCalledOnce();
  });

  it("reads the whole owner/repo key from `repo` when there is no `owner`", async () => {
    mockProjects(["https://github.com/acme/webshop"]);
    const reply = createReply();
    await requireRepoInTenant("query")(createRequest({ repo: "acme/webshop" }), reply as never);
    expect(reply.forbidden).not.toHaveBeenCalled();
  });

  it("reads the body when told to", async () => {
    mockProjects(["https://github.com/acme/webshop"]);
    const reply = createReply();
    await requireRepoInTenant("body")(createRequest({ owner: "acme", repo: "webshop" }, "body"), reply as never);
    expect(reply.forbidden).not.toHaveBeenCalled();
  });

  it("answers 500, not 403, when the database fails", async () => {
    const { chain } = createChain({ data: null, error: { message: "connection reset" } });
    mockFrom.mockReturnValue(chain);
    const reply = createReply();
    await requireRepoInTenant("query")(createRequest({ owner: "acme", repo: "webshop" }), reply as never);
    expect(reply.internalServerError).toHaveBeenCalledOnce();
    expect(reply.forbidden).not.toHaveBeenCalled();
  });
});
