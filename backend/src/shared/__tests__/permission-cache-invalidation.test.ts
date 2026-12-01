import { describe, expect, it, vi, beforeEach } from "vitest";
import { MemoryCache } from "../cache/memory-cache.js";

/**
 * An authorization decision is cached per user for 30 s. Writes that REDUCE
 * authority have to drop that entry, because the permissions they remove are the
 * ones needed to undo the write: a demoted admin could restore their own Admin role
 * inside the TTL window, and the restoration is a database write that outlives it.
 */

describe("MemoryCache.deleteMatching", () => {
  it("drops only the keys the predicate selects", () => {
    const cache = new MemoryCache<number>({ maxSize: 10 });
    cache.set("alice:org-a", 1, 60_000);
    cache.set("bob:org-a", 2, 60_000);
    cache.set("alice:org-b", 3, 60_000);

    const removed = cache.deleteMatching((key) => key.endsWith(":org-a"));

    expect(removed).toBe(2);
    expect(cache.get("alice:org-a")).toBeUndefined();
    expect(cache.get("bob:org-a")).toBeUndefined();
    expect(cache.get("alice:org-b")).toBe(3);
    cache.destroy();
  });
});

const supabaseState: {
  membership: { is_owner: boolean; role_id: string | null; roles: { system_key: string | null } | null } | null;
  role: Record<string, unknown> | null;
  updates: Array<Record<string, unknown>>;
} = { membership: null, role: null, updates: [] };

vi.mock("../supabase/client.js", () => {
  const makeChain = (table: string) => {
    const chain: Record<string, unknown> = {};
    for (const m of ["select", "eq", "in", "order", "limit"]) chain[m] = () => chain;
    chain.maybeSingle = async () =>
      table === "organization_memberships"
        ? { data: supabaseState.membership, error: null }
        : { data: supabaseState.role, error: null };
    chain.single = chain.maybeSingle;
    chain.update = (values: Record<string, unknown>) => {
      supabaseState.updates.push({ table, ...values });
      return chain;
    };
    chain.insert = async (values: Record<string, unknown>) => {
      supabaseState.updates.push({ table, ...values });
      return { error: null };
    };
    chain.then = undefined;
    return chain;
  };
  return { supabaseAdmin: { from: (table: string) => makeChain(table) } };
});

const invalidatePermissionCache = vi.fn();
vi.mock("../permissions/authorization.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../permissions/authorization.js")>();
  return {
    ...actual,
    canManageRole: () => true,
    loadRolePermissions: async () => [],
    invalidatePermissionCache,
  };
});

const { updateUserRole } = await import("../../services/users/domain/role-assignments.js");

const actor = {
  userId: "actor-1",
  email: "actor@example.com",
  tenantId: "org-a",
  roleId: "role-admin",
  systemKey: "admin",
  permissions: [],
  isOwner: false,
  hierarchyLevel: 0,
} as never;

describe("updateUserRole", () => {
  beforeEach(() => {
    invalidatePermissionCache.mockReset();
    supabaseState.updates = [];
    supabaseState.membership = { is_owner: false, role_id: "role-member", roles: { system_key: "member" } };
    supabaseState.role = {
      id: "role-member",
      organization_id: "org-a",
      system_key: "member",
      is_system: true,
      deleted_at: null,
    };
  });

  it("invalidates the target's cached decision so a downgrade takes effect at once", async () => {
    await updateUserRole("victim-1", "org-a", "role-member", actor);

    expect(supabaseState.updates.some((u) => u.table === "organization_memberships" && u.role_id === "role-member")).toBe(true);
    expect(invalidatePermissionCache).toHaveBeenCalledWith("victim-1", "org-a");
  });

  it("refuses a self-targeted role change, which would be judged by the actor's own cached authority", async () => {
    await expect(updateUserRole("actor-1", "org-a", "role-member", actor)).rejects.toThrow(/your own role/i);
    expect(supabaseState.updates).toHaveLength(0);
  });
});
