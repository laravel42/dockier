import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createTestEnv } from "../../../../shared/__tests__/test-helpers.js";

vi.mock("../../../../shared/config.js", () => ({ env: createTestEnv({ ENV_ENCRYPTION_KEY: "b".repeat(64) }) }));
const sendEmail = vi.fn(async () => true);
vi.mock("../email-dispatch.js", () => ({ sendEmailNotification: (...a: unknown[]) => sendEmail(...(a as [])) }));

let channelRows: Array<Record<string, unknown>> = [];
/** What `projects.settings` holds for the project an event names, or null for "no such project". */
let projectSettings: Record<string, unknown> | null = null;
const inserted: Array<Record<string, unknown>> = [];
function chain(table: string, result: () => unknown) {
  const c: Record<string, unknown> = {};
  for (const m of ["select", "eq", "neq", "order", "limit"]) c[m] = vi.fn(() => c);
  c.insert = vi.fn((row: Record<string, unknown>) => { inserted.push(row); return Promise.resolve({ error: null }); });
  c.maybeSingle = vi.fn(async () =>
    table === "projects"
      ? { data: projectSettings ? { settings: projectSettings } : null, error: null }
      : { data: { id: "in-app", enabled: false }, error: null },
  );
  c.then = (resolve: (v: unknown) => void) => resolve({ data: result(), error: null });
  return c;
}
vi.mock("../../../../shared/database/client.js", () => ({
  dbClient: { from: vi.fn((table: string) => chain(table, () => channelRows)) },
}));

const { createChannel, listChannels, sendNotification } = await import("../notifications.js");
const { encryptJson } = await import("../../../../shared/auth/crypto.js");

beforeEach(() => {
  vi.clearAllMocks();
  channelRows = [];
  projectSettings = null;
  inserted.length = 0;
});
afterEach(() => vi.unstubAllGlobals());

describe("createChannel", () => {
  it.each([
    ["slack", { webhookUrl: "http://hooks.slack.com/services/x" }],
    ["slack", { webhookUrl: "https://evil.example/services/x" }],
    ["webhook", { url: "http://169.254.169.254/latest" }],
    ["webhook", { url: "https://user:pw@example.com/hook" }],
    ["email", { email: "not-an-email" }],
  ] as const)("refuses %s %j", async (type, config) => {
    await expect(createChannel({ tenantId: "t", type, config: { ...config } })).rejects.toMatchObject({ code: "bad_request" });
  });

  it("stores the config encrypted and returns it masked", async () => {
    const out = await createChannel({ tenantId: "t", type: "slack", config: { webhookUrl: "https://hooks.slack.com/services/T/B/secret" } });
    expect(out.config.webhookUrl).toBe("https://hooks.slack.com/•••");
    expect(String(inserted[0]!.config)).not.toContain("secret");
  });
});

describe("listChannels", () => {
  it("masks webhook URLs, and reads an unencrypted config as empty", async () => {
    channelRows = [
      { id: "1", type: "slack", config: encryptJson({ webhookUrl: "https://hooks.slack.com/services/T/B/secret" }), enabled: true, created_at: "x" },
      { id: "2", type: "webhook", config: encryptJson({ url: "https://ci.example.com/hook?token=abc" }), enabled: true, created_at: "x" },
      { id: "3", type: "email", config: encryptJson({ email: "ops@example.com" }), enabled: true, created_at: "x" },
      // The in-app channel created before encryption stored a plain "{}".
      { id: "4", type: "in_app", config: "{}", enabled: true, created_at: "x" },
    ];
    const channels = await listChannels("t");
    expect(channels.map((c) => c.config)).toEqual([
      { webhookUrl: "https://hooks.slack.com/•••" },
      { url: "https://ci.example.com/•••" },
      { email: "ops@example.com" },
      {},
    ]);
  });
});

describe("sendNotification", () => {
  it("does not post to an internal address and counts only 2xx deliveries", async () => {
    const fetchMock = vi.fn(async () => new Response("", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    channelRows = [
      { id: "a", type: "webhook", config: encryptJson({ url: "https://10.0.0.5/hook" }), enabled: true },
      { id: "b", type: "webhook", config: encryptJson({ url: "https://8.8.8.8/hook" }), enabled: true },
      { id: "c", type: "email", config: encryptJson({ email: "ops@example.com" }), enabled: true },
    ];
    const { sent } = await sendNotification({ tenantId: "t", title: "Scan completed", message: "m" });
    expect(fetchMock).toHaveBeenCalledTimes(1); // only the public address, which then fails with 500
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toContain("8.8.8.8");
    expect(sent).toBe(1); // the email
    expect(sendEmail).toHaveBeenCalledWith({ to: "ops@example.com", title: "Scan completed", message: "m" });
  });
});

/**
 * Per-project preferences over an organization-wide fan-out.
 *
 * Channels belong to the organization and every enabled one is notified, so the
 * project can only subtract: `projects.settings.notifications.mutedChannels`
 * holds exceptions. Stored the other way round — an inclusion list — a channel
 * added to the organization would notify nothing until every project had been
 * edited, and a project nobody has touched would go silent.
 */
describe("sendNotification, per project", () => {
  const deploy = (projectId: string, failed = false) => ({
    kind: "deploy" as const,
    repo: "acme/site",
    branch: "main",
    projectId,
    ...(failed ? { failureCategory: "build" } : {}),
  });

  function twoWebhooks() {
    channelRows = [
      { id: "aaaa", type: "webhook", config: encryptJson({ url: "https://1.1.1.1/hook" }), enabled: true },
      { id: "bbbb", type: "webhook", config: encryptJson({ url: "https://8.8.8.8/hook" }), enabled: true },
    ];
    const fetchMock = vi.fn(async () => new Response("", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("skips the channels the project muted and keeps the rest", async () => {
    const fetchMock = twoWebhooks();
    projectSettings = { notifications: { mutedChannels: ["aaaa"] } };

    const { sent } = await sendNotification({
      tenantId: "t",
      title: "Deployment succeeded",
      message: "m",
      metadata: deploy("p1"),
    });

    expect(sent).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toContain("8.8.8.8");
  });

  it("notifies everything for a project with no preferences, and for one that cannot be read", async () => {
    const fetchMock = twoWebhooks();
    // projectSettings stays null: the project row is missing or the query failed.
    await sendNotification({ tenantId: "t", title: "t", message: "m", metadata: deploy("p1") });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    projectSettings = { notifications: {} };
    await sendNotification({ tenantId: "t", title: "t", message: "m", metadata: deploy("p1") });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("ignores the preferences of a project the event does not name", async () => {
    const fetchMock = twoWebhooks();
    projectSettings = { notifications: { mutedChannels: ["aaaa", "bbbb"] } };

    // No projectId: a tenant-wide event, which must reach every channel.
    await sendNotification({ tenantId: "t", title: "t", message: "m" });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("mails the project's own address when its deploy fails, and only then", async () => {
    twoWebhooks();
    projectSettings = { notifications: { failureEmail: "owner@acme.test" } };

    await sendNotification({ tenantId: "t", title: "Deployment succeeded", message: "m", metadata: deploy("p1") });
    expect(sendEmail).not.toHaveBeenCalled();

    await sendNotification({ tenantId: "t", title: "Build failed", message: "why", metadata: deploy("p1", true) });
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect((sendEmail.mock.calls[0] as unknown[])[0]).toMatchObject({ to: "owner@acme.test", title: "Build failed" });
  });

  it("does not let a failing extra recipient break the dispatch", async () => {
    const fetchMock = twoWebhooks();
    projectSettings = { notifications: { failureEmail: "owner@acme.test" } };
    sendEmail.mockRejectedValueOnce(new Error("Resend is down"));

    const { sent } = await sendNotification({
      tenantId: "t",
      title: "Build failed",
      message: "why",
      metadata: deploy("p1", true),
    });

    expect(sent).toBe(2); // both webhooks still delivered
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
