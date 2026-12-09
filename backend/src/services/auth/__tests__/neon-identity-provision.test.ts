/**
 * Turning a verified Neon Auth identity into a session in this product.
 *
 * The case worth pinning is the account LINK. On a first sign-in the Neon subject
 * is unknown, so the only way to reach an account that already exists is to match
 * its email — and if an unverified address were enough, anyone could register that
 * email at Neon and take over the Dockier account behind it. Creating a new
 * account from an unverified address is fine; it is the link that has to be
 * earned.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { TEST_USER_ID, TEST_TENANT_ID, createTestEnv } from "../../../shared/__tests__/test-helpers.js";

vi.mock("../../../shared/config.js", () => ({ env: createTestEnv({ ENV_ENCRYPTION_KEY: "a".repeat(64) }) }));

// ─── In-memory stand-in for the users table ────────────────────────
interface Row {
  id: string;
  email: string;
  name: string;
  auth_subject: string | null;
}
let users: Row[] = [];
/** Payloads handed to `insert`, so a test can assert what was written. */
const inserted: Array<Record<string, unknown>> = [];

interface State {
  op: "select" | "insert" | "update";
  payload: Record<string, unknown> | null;
  eq: Array<[string, unknown]>;
  isNull: string[];
}

function run(s: State): { data: unknown; error: { code?: string; message: string } | null } {
  const match = (r: Row) =>
    s.eq.every(([c, v]) => (r as unknown as Record<string, unknown>)[c] === v) &&
    s.isNull.every((c) => (r as unknown as Record<string, unknown>)[c] === null);

  if (s.op === "insert") {
    const payload = s.payload as unknown as Row;
    inserted.push({ ...payload });
    if (users.some((r) => r.email === payload.email)) {
      return { data: null, error: { code: "23505", message: "duplicate key value violates unique constraint" } };
    }
    users.push({ ...payload, auth_subject: payload.auth_subject ?? null });
    return { data: null, error: null };
  }

  const hits = users.filter(match);

  if (s.op === "update") {
    const updated = hits.map((r) => Object.assign(r, s.payload));
    return { data: updated[0] ?? null, error: null };
  }
  return { data: hits[0] ?? null, error: null };
}

function table(name: string) {
  const s: State = { op: "select", payload: null, eq: [], isNull: [] };
  const chain = {
    select: () => chain,
    insert: (payload: Record<string, unknown>) => { s.op = "insert"; s.payload = payload; return chain; },
    update: (payload: Record<string, unknown>) => { s.op = "update"; s.payload = payload; return chain; },
    upsert: () => chain,
    delete: () => chain,
    eq: (c: string, v: unknown) => { s.eq.push([c, v]); return chain; },
    is: (c: string, v: unknown) => { if (v === null) s.isNull.push(c); return chain; },
    order: () => chain,
    maybeSingle: async () => (name === "users" ? run(s) : { data: null, error: null }),
    single: async () => (name === "users" ? run(s) : { data: null, error: null }),
    then: (resolve: (v: unknown) => unknown) =>
      resolve(name === "users" ? run(s) : { data: null, error: null }),
  };
  return chain;
}

vi.mock("../../../shared/database/client.js", () => ({
  dbClient: { from: (name: string) => table(name) },
}));

// The tenant side is exercised by its own tests; here it only has to be reached.
const listMemberships = vi.fn();
vi.mock("../domain/membership.js", () => ({
  listMembershipsForUser: (...a: unknown[]) => listMemberships(...a),
}));
vi.mock("../../roles/seed.js", () => ({ seedDefaultRoles: vi.fn(async () => ({ adminRoleId: "role-1" })) }));

const twoFactorEnabled = vi.fn(async (_userId: string) => false);
vi.mock("../domain/two-factor.js", () => ({
  isTwoFactorEnabled: (userId: string) => twoFactorEnabled(userId),
  verifySecondFactor: vi.fn(async () => true),
}));

const { provisionFromNeonIdentity } = await import("../domain/registration.js");

const SUBJECT = "546f2c17-e774-465d-8d66-2184ee1e96ee";
const EMAIL = "person@example.com";

function identity(over: Partial<{ subject: string; email: string; emailVerified: boolean; name: string }> = {}) {
  return { subject: SUBJECT, email: EMAIL, emailVerified: true, name: "Ada", ...over };
}

beforeEach(() => {
  users = [];
  inserted.length = 0;
  vi.clearAllMocks();
  twoFactorEnabled.mockResolvedValue(false);
  listMemberships.mockResolvedValue([
    { id: "m1", tenantId: TEST_TENANT_ID, tenantName: "T", tenantSlug: "t", roleName: "Admin", isOwner: true },
  ]);
});

describe("an account that does not exist yet", () => {
  it("is created and keeps an id of ours, not Neon's", async () => {
    const res = await provisionFromNeonIdentity({ identity: identity() });

    expect("session" in res).toBe(true);
    expect(inserted).toHaveLength(1);
    expect(inserted[0]!.auth_subject).toBe(SUBJECT);
    expect(inserted[0]!.email).toBe(EMAIL);
    // The Neon subject must not become our primary key: four tables reference it.
    expect(inserted[0]!.id).not.toBe(SUBJECT);
  });

  it("is created even from an unverified address, because there is nothing to take over", async () => {
    const res = await provisionFromNeonIdentity({ identity: identity({ emailVerified: false }) });
    expect("session" in res).toBe(true);
    expect(users).toHaveLength(1);
  });

  it("falls back to the local part of the address when Neon sends no name", async () => {
    await provisionFromNeonIdentity({ identity: identity({ name: undefined }) });
    expect(inserted[0]!.name).toBe("person");
  });
});

describe("an account that already exists", () => {
  it("is found by subject on a later sign-in, without inserting again", async () => {
    users.push({ id: TEST_USER_ID, email: EMAIL, name: "Ada", auth_subject: SUBJECT });

    const res = await provisionFromNeonIdentity({ identity: identity() });

    expect("session" in res).toBe(true);
    expect(inserted).toHaveLength(0);
  });

  it("is linked by email when Neon has verified the address", async () => {
    users.push({ id: TEST_USER_ID, email: EMAIL, name: "Ada", auth_subject: null });

    const res = await provisionFromNeonIdentity({ identity: identity({ emailVerified: true }) });

    expect("session" in res).toBe(true);
    expect(users[0]!.auth_subject).toBe(SUBJECT);
    expect(inserted).toHaveLength(0);
  });

  // The whole point of the verified-email requirement.
  it("is NOT linked from an unverified address, and nothing is written", async () => {
    users.push({ id: TEST_USER_ID, email: EMAIL, name: "Ada", auth_subject: null });

    await expect(
      provisionFromNeonIdentity({ identity: identity({ emailVerified: false }) }),
    ).rejects.toMatchObject({ code: "forbidden" });

    expect(users[0]!.auth_subject).toBeNull();
    expect(inserted).toHaveLength(0);
  });

  it("refuses a second Neon identity for the same email", async () => {
    users.push({ id: TEST_USER_ID, email: EMAIL, name: "Ada", auth_subject: "a-different-subject" });

    await expect(
      provisionFromNeonIdentity({ identity: identity({ emailVerified: true }) }),
    ).rejects.toMatchObject({ code: "forbidden" });

    expect(users[0]!.auth_subject).toBe("a-different-subject");
  });
});

describe("the second factor", () => {
  // Neon Auth has no MFA, so this gate is the only place 2FA is enforced.
  it("still gates our session and issues no token", async () => {
    users.push({ id: TEST_USER_ID, email: EMAIL, name: "Ada", auth_subject: SUBJECT });
    twoFactorEnabled.mockResolvedValue(true);

    const res = await provisionFromNeonIdentity({ identity: identity() });

    expect(res).toMatchObject({ twoFactorRequired: true });
    expect("session" in res).toBe(false);
  });
});
