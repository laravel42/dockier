/**
 * Workspaces divide a tenant's projects: the project list filters on the active
 * workspace, a workspace id from another organization is refused rather than
 * silently replaced by the default one, and a workspace that still holds
 * projects cannot be deleted (its projects own cloud infrastructure that is only
 * released through teardown).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createTestEnv, TEST_TENANT_ID } from "../../../shared/__tests__/test-helpers.js";

vi.mock("../../../shared/config.js", () => ({ env: createTestEnv() }));
const mockFrom = vi.fn();
vi.mock("../../../shared/supabase/client.js", () => ({
  supabaseAdmin: { from: (...a: unknown[]) => mockFrom(...a) },
}));

const WS_MINE = "11111111-1111-4111-8111-111111111111";
const WS_THEIRS = "22222222-2222-4222-8222-222222222222";
const OTHER_TENANT = "33333333-3333-4333-8333-333333333333";

/** Records the `.eq()` filters each table saw, so a test can assert on them. */
function recorder(responses: Record<string, (filters: Record<string, unknown>) => unknown>) {
  const seen: Record<string, Record<string, unknown>> = {};
  mockFrom.mockImplementation((table: string) => {
    const filters: Record<string, unknown> = {};
    seen[table] = filters;
    const result = () => responses[table]?.(filters) ?? { data: [], error: null, count: 0 };
    const chain: Record<string, unknown> = {
      select: () => chain,
      insert: () => chain,
      update: () => chain,
      delete: () => chain,
      eq: (col: string, value: unknown) => { filters[col] = value; return chain; },
      neq: () => chain,
      or: () => chain,
      order: () => chain,
      limit: () => chain,
      in: () => chain,
      range: async () => result(),
      single: async () => result(),
      maybeSingle: async () => result(),
      then: (resolve: (v: unknown) => unknown) => Promise.resolve(result()).then(resolve),
    };
    return chain;
  });
  return seen;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.resetModules();
});

describe("project list", () => {
  it("filters on the active workspace", async () => {
    const seen = recorder({
      projects: () => ({ data: [], error: null, count: 0 }),
      deployments: () => ({ data: [], error: null }),
      scans: () => ({ data: [], error: null }),
    });
    const { listProjects } = await import("../domain/projects.js");
    await listProjects(TEST_TENANT_ID, { workspaceId: WS_MINE });
    expect(seen.projects).toMatchObject({ organization_id: TEST_TENANT_ID, workspace_id: WS_MINE });
  });

  it("does not filter when the tenant has no workspace", async () => {
    const seen = recorder({
      projects: () => ({ data: [], error: null, count: 0 }),
      deployments: () => ({ data: [], error: null }),
      scans: () => ({ data: [], error: null }),
    });
    const { listProjects } = await import("../domain/projects.js");
    await listProjects(TEST_TENANT_ID, { workspaceId: null });
    expect(seen.projects).toMatchObject({ organization_id: TEST_TENANT_ID });
    expect(seen.projects.workspace_id).toBeUndefined();
  });
});

describe("assertWorkspaceInTenant", () => {
  it("accepts the tenant's own workspace", async () => {
    recorder({ workspaces: () => ({ data: { organization_id: TEST_TENANT_ID }, error: null }) });
    const { assertWorkspaceInTenant } = await import("../domain/workspaces.js");
    await expect(assertWorkspaceInTenant(WS_MINE, TEST_TENANT_ID)).resolves.toBeUndefined();
  });

  it("refuses a workspace of another organization", async () => {
    recorder({ workspaces: () => ({ data: { organization_id: OTHER_TENANT }, error: null }) });
    const { assertWorkspaceInTenant } = await import("../domain/workspaces.js");
    await expect(assertWorkspaceInTenant(WS_THEIRS, TEST_TENANT_ID)).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("deleteWorkspace", () => {
  it("refuses while the workspace still holds projects", async () => {
    recorder({
      workspaces: () => ({ data: { id: WS_MINE, is_default: false }, error: null }),
      projects: () => ({ data: null, error: null, count: 2 }),
    });
    const { deleteWorkspace } = await import("../domain/workspaces.js");
    await expect(deleteWorkspace({ tenantId: TEST_TENANT_ID, workspaceId: WS_MINE }))
      .rejects.toMatchObject({ code: "conflict" });
  });

  it("refuses to delete the default workspace", async () => {
    recorder({ workspaces: () => ({ data: { id: WS_MINE, is_default: true }, error: null }) });
    const { deleteWorkspace } = await import("../domain/workspaces.js");
    await expect(deleteWorkspace({ tenantId: TEST_TENANT_ID, workspaceId: WS_MINE }))
      .rejects.toMatchObject({ code: "bad_request" });
  });
});
