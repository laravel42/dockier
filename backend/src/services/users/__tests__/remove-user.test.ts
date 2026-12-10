/**
 * removeUser must take a person out of ONE organization. Memberships cascade from
 * the user row, so deleting the account is only safe when none is left.
 *
 * The account used to live in Supabase's `auth.users` as well, and these tests
 * watched that second delete. There is one row now, so what they watch is the
 * delete against `users`.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { TEST_TENANT_ID, TEST_USER_ID, TEST_ROLE_ID, createTestEnv } from "../../../shared/__tests__/test-helpers.js";

vi.mock("../../../shared/config.js", () => ({ env: createTestEnv() }));
const mockFrom = vi.fn();
vi.mock("../../../shared/database/client.js", () => ({
  dbClient: { from: (...args: unknown[]) => mockFrom(...args) },
}));
const { removeUser } = await import("../domain/users.js");

const TARGET = "22222222-2222-4222-8222-222222222222";
const actor = {
  userId: TEST_USER_ID, email: "a@test.com", tenantId: TEST_TENANT_ID, roleId: TEST_ROLE_ID,
  systemKey: "admin", permissions: [], isOwner: true, hierarchyLevel: 0,
};

/** A thenable query chain: every builder method returns itself; awaiting it or maybeSingle() yields `result`. */
function chain(result: { data: unknown; error: null }, calls: string[] = []) {
  const c: Record<string, unknown> = {};
  for (const m of ["select", "eq", "order", "delete", "update", "limit"]) {
    c[m] = vi.fn((...args: unknown[]) => { calls.push(`${m}:${JSON.stringify(args)}`); return c; });
  }
  c.maybeSingle = vi.fn(async () => result);
  c.then = (resolve: (v: unknown) => void) => resolve(result);
  return c;
}

function setup(remaining: Array<{ organization_id: string; status: string }>) {
  const usersCalls: string[] = [];
  let membershipCall = 0;
  mockFrom.mockImplementation((table: string) => {
    if (table === "organization_memberships") {
      membershipCall += 1;
      // 1: target lookup, 2: delete, 3: remaining memberships
      if (membershipCall === 1) return chain({ data: { is_owner: false, roles: { system_key: "member" } }, error: null });
      if (membershipCall === 2) return chain({ data: null, error: null });
      return chain({ data: remaining, error: null });
    }
    if (table === "users") return chain({ data: null, error: null }, usersCalls);
    return chain({ data: null, error: null });
  });
  return usersCalls;
}

beforeEach(() => vi.clearAllMocks());

describe("removeUser", () => {
  it("keeps the account of someone who is still a member elsewhere", async () => {
    const usersCalls = setup([{ organization_id: "other-org", status: "active" }]);
    await removeUser({ userId: TARGET, tenantId: TEST_TENANT_ID, actorUserId: TEST_USER_ID, resolvedAuth: actor });
    expect(usersCalls.some((c) => c.startsWith("delete"))).toBe(false);
    // Nothing is written to `users` at all now. It used to be updated to move
    // `organization_id` onto the remaining membership; that column is gone, so a
    // person who is still a member elsewhere needs no bookkeeping.
    expect(usersCalls).toHaveLength(0);
  });

  it("keeps the account when the only other membership is not active", async () => {
    const usersCalls = setup([{ organization_id: "other-org", status: "invited" }]);
    await removeUser({ userId: TARGET, tenantId: TEST_TENANT_ID, actorUserId: TEST_USER_ID, resolvedAuth: actor });
    expect(usersCalls.some((c) => c.startsWith("delete"))).toBe(false);
  });

  it("deletes the account once no membership is left", async () => {
    const usersCalls = setup([]);
    await removeUser({ userId: TARGET, tenantId: TEST_TENANT_ID, actorUserId: TEST_USER_ID, resolvedAuth: actor });
    expect(usersCalls.some((c) => c.startsWith("delete"))).toBe(true);
    expect(usersCalls.join(" ")).toContain(TARGET);
  });
  it("404s when there is no membership row, without touching users", async () => {
    // There is no longer a second way to belong: `createUser` always writes a
    // membership, so no membership means not a member. This used to fall back to
    // `users.organization_id` and delete the account.
    const usersCalls: string[] = [];
    mockFrom.mockImplementation((table: string) => {
      if (table === "users") return chain({ data: { id: TARGET }, error: null }, usersCalls);
      return chain({ data: null, error: null });
    });
    await expect(
      removeUser({ userId: TARGET, tenantId: TEST_TENANT_ID, actorUserId: TEST_USER_ID, resolvedAuth: actor }),
    ).rejects.toThrow("not a member");
    expect(usersCalls).toHaveLength(0);
  });
  it("still 404s for a user of another organization", async () => {
    mockFrom.mockImplementation(() => chain({ data: null, error: null }));
    await expect(
      removeUser({ userId: TARGET, tenantId: TEST_TENANT_ID, actorUserId: TEST_USER_ID, resolvedAuth: actor }),
    ).rejects.toThrow("not a member");
  });
});
