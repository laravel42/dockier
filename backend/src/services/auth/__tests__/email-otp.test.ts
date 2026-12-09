/**
 * Email codes, the replacement for Supabase Auth's OTP.
 *
 * What is worth pinning down here is not that a correct code works, but that an
 * incorrect one stops working: a six-digit code is only 10^6 possibilities, so the
 * expiry, the attempt ceiling and single use are the whole of its security.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createTestEnv } from "../../../shared/__tests__/test-helpers.js";

vi.mock("../../../shared/config.js", () => ({
  env: createTestEnv({ RESEND_API_KEY: "re_test", RESEND_FROM_EMAIL: "Dockier <no-reply@test>" }),
}));

/** Codes as delivered, so a test can read what the user would have received. */
const sent: Array<{ to: string; subject: string; text: string }> = [];
let sendError: { message: string } | null = null;

vi.mock("resend", () => ({
  Resend: class {
    emails = {
      send: async (payload: { to: string[]; subject: string; text: string }) => {
        if (sendError) return { error: sendError };
        sent.push({ to: payload.to[0]!, subject: payload.subject, text: payload.text });
        return { error: null };
      },
    };
  },
}));

// ─── In-memory stand-in for the email_otps table ────────────────────
// Only the five chains this module actually builds. A generic fake would be more
// code and would still not prove anything the real database does.
type Row = Record<string, unknown>;
const store = new Map<string, Row>();

interface ChainState {
  op: "select" | "upsert" | "update" | "delete";
  payload: Row | null;
  filters: Array<[string, "eq" | "lt", unknown]>;
}

function matches(row: Row, filters: ChainState["filters"]): boolean {
  return filters.every(([col, op, val]) =>
    op === "eq" ? row[col] === val : String(row[col]) < String(val),
  );
}

function run(state: ChainState): { data: unknown; error: null } {
  const hits = [...store.values()].filter((r) => matches(r, state.filters));

  switch (state.op) {
    case "upsert":
      store.set(state.payload!.email as string, { ...state.payload });
      return { data: null, error: null };
    case "update": {
      const updated = hits.map((r) => {
        const next = { ...r, ...state.payload };
        store.set(next.email as string, next);
        return next;
      });
      return { data: updated[0] ?? null, error: null };
    }
    case "delete":
      for (const r of hits) store.delete(r.email as string);
      return { data: null, error: null };
    default:
      return { data: hits[0] ?? null, error: null };
  }
}

function table() {
  const state: ChainState = { op: "select", payload: null, filters: [] };
  const chain = {
    select: () => chain,
    upsert: (payload: Row) => { state.op = "upsert"; state.payload = payload; return chain; },
    update: (payload: Row) => { state.op = "update"; state.payload = payload; return chain; },
    delete: () => { state.op = "delete"; return chain; },
    eq: (col: string, val: unknown) => { state.filters.push([col, "eq", val]); return chain; },
    lt: (col: string, val: unknown) => { state.filters.push([col, "lt", val]); return chain; },
    maybeSingle: async () => run(state),
    then: (resolve: (v: unknown) => unknown) => resolve(run(state)),
  };
  return chain;
}

vi.mock("../../../shared/database/client.js", () => ({
  dbClient: { from: () => table() },
}));

const { issueEmailCode, verifyEmailCode } = await import("../domain/email-otp.js");

const EMAIL = "person@example.com";

/** The code as the user received it. */
function lastCode(): string {
  return sent[sent.length - 1]!.subject.split(" ")[0]!;
}

beforeEach(() => {
  store.clear();
  sent.length = 0;
  sendError = null;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("issuing a code", () => {
  it("emails six digits and stores only a hash of them", async () => {
    await issueEmailCode({ email: EMAIL, purpose: "sign_in" });

    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe(EMAIL);
    expect(lastCode()).toMatch(/^[0-9]{6}$/);

    const row = store.get(EMAIL)!;
    expect(row.code_hash).not.toContain(lastCode());
    expect(String(row.code_hash)).toMatch(/^\$2[aby]\$/);
  });

  it("lowercases the address, so case cannot split one account into two", async () => {
    await issueEmailCode({ email: "Person@Example.COM", purpose: "sign_in" });
    expect(store.has(EMAIL)).toBe(true);
  });

  it("keeps the name and workspace name given at sign-up", async () => {
    await issueEmailCode({
      email: EMAIL,
      purpose: "sign_up",
      metadata: { displayName: "Ada", tenantName: "Analytical Engines" },
    });

    const verified = await verifyEmailCode({ email: EMAIL, code: lastCode() });
    expect(verified.purpose).toBe("sign_up");
    expect(verified.metadata).toEqual({ displayName: "Ada", tenantName: "Analytical Engines" });
  });

  it("invalidates the previous code when a new one is asked for", async () => {
    await issueEmailCode({ email: EMAIL, purpose: "sign_in" });
    const first = lastCode();
    await issueEmailCode({ email: EMAIL, purpose: "sign_in" });

    await expect(verifyEmailCode({ email: EMAIL, code: first })).rejects.toMatchObject({ code: "unauthorized" });
    await expect(verifyEmailCode({ email: EMAIL, code: lastCode() })).resolves.toMatchObject({ email: EMAIL });
  });

  // `service_unavailable`, not `internal`: the error handler blanks an `internal`
  // message, so the caller would get a bare 500 saying nothing actionable.
  it("reports a delivery failure instead of claiming the email was sent", async () => {
    sendError = { message: "mailbox unavailable" };
    await expect(issueEmailCode({ email: EMAIL, purpose: "sign_in" })).rejects.toMatchObject({
      code: "service_unavailable",
    });
  });

  // Otherwise a code nobody received holds the single slot for that address for
  // ten minutes, and the next attempt is judged against a row the user never saw.
  it("leaves no live code behind when delivery fails", async () => {
    sendError = { message: "mailbox unavailable" };
    await expect(issueEmailCode({ email: EMAIL, purpose: "sign_in" })).rejects.toThrow();
    expect(store.has(EMAIL)).toBe(false);
  });
});

describe("verifying a code", () => {
  it("accepts the right code once and not twice", async () => {
    await issueEmailCode({ email: EMAIL, purpose: "sign_in" });
    const code = lastCode();

    await expect(verifyEmailCode({ email: EMAIL, code })).resolves.toMatchObject({ email: EMAIL });
    await expect(verifyEmailCode({ email: EMAIL, code })).rejects.toMatchObject({ code: "unauthorized" });
  });

  it("refuses a code for an address that asked for none", async () => {
    await expect(verifyEmailCode({ email: EMAIL, code: "123456" })).rejects.toMatchObject({ code: "unauthorized" });
  });

  it("gives the same message whether the address is unknown or the code is wrong", async () => {
    const reason = async (email: string, code: string): Promise<string> => {
      try {
        await verifyEmailCode({ email, code });
        throw new Error("expected the code to be rejected");
      } catch (err) {
        return (err as Error).message;
      }
    };

    const unknown = await reason("nobody@example.com", "123456");
    await issueEmailCode({ email: EMAIL, purpose: "sign_in" });
    const wrong = await reason(EMAIL, "000000");

    expect(wrong).toBe(unknown);
  });

  it("destroys the code after five wrong tries, so the sixth cannot be right", async () => {
    await issueEmailCode({ email: EMAIL, purpose: "sign_in" });
    const code = lastCode();
    const wrong = code === "000000" ? "111111" : "000000";

    for (let i = 0; i < 5; i++) {
      await expect(verifyEmailCode({ email: EMAIL, code: wrong })).rejects.toMatchObject({ code: "unauthorized" });
    }

    expect(store.has(EMAIL)).toBe(false);
    await expect(verifyEmailCode({ email: EMAIL, code })).rejects.toMatchObject({ code: "unauthorized" });
  });

  it("counts a malformed attempt, so the wrong shape is not a free guess", async () => {
    await issueEmailCode({ email: EMAIL, purpose: "sign_in" });

    await expect(verifyEmailCode({ email: EMAIL, code: "abc" })).rejects.toMatchObject({ code: "unauthorized" });
    expect(store.get(EMAIL)!.attempts).toBe(1);
  });

  it("refuses a code past its ten minutes", async () => {
    vi.useFakeTimers();
    await issueEmailCode({ email: EMAIL, purpose: "sign_in" });
    const code = lastCode();

    vi.advanceTimersByTime(10 * 60_000 + 1);

    await expect(verifyEmailCode({ email: EMAIL, code })).rejects.toMatchObject({ code: "unauthorized" });
    // Gone, not merely rejected: an expired row left behind would keep its attempt
    // count and confuse the next code issued for the address.
    expect(store.has(EMAIL)).toBe(false);
  });

  it("accepts a code sent with surrounding whitespace, as pasted from an email", async () => {
    await issueEmailCode({ email: EMAIL, purpose: "sign_in" });
    await expect(verifyEmailCode({ email: EMAIL, code: ` ${lastCode()} ` })).resolves.toMatchObject({ email: EMAIL });
  });
});
