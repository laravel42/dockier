import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionLike } from "../../providers/provider-client.js";
import { applyIssueFix, planIssueFix, type FixIssuePlan } from "../fix-issue-ai.js";

/**
 * The AI issue-fix pipeline, end to end with no network: every dependency is an
 * HTTP call (the git provider through `guardedFetch`, OpenAI through
 * `fetchWithTimeout`), so a stubbed `fetch` exercises the real code.
 *
 * This is the one place in the product where a model's output is written into
 * someone else's repository, so what is pinned here is the guard rails rather
 * than the happy path alone: which files can reach a prompt, which paths can be
 * committed, and that a failed pull request does not leave a branch behind.
 *
 * What these tests CANNOT tell you is whether the GitHub and GitLab endpoints
 * are the right ones — they are compared against this file's own stubs. That is
 * exactly how `application.aiFixDeployment` went unnoticed for months (see
 * AGENTS.md), so the API shapes still need one live run to be trusted.
 */

const OPENAI_URL = "https://api.openai.com/v1/chat/completions";

const FILE_PATH = "src/app.ts";
const FILE_CONTENT = ['const a = 1;', 'const token = "hardcoded";', "export default a;"].join("\n");
const FIXED_LINE = "const token = process.env.TOKEN;";
const FIXED_CONTENT = ["const a = 1;", FIXED_LINE, "export default a;"].join("\n");

/** The tree the provider reports: two secret files beside one source file. */
const TREE = [".env", "auth.json", FILE_PATH, "node_modules/left-pad/index.js", "pnpm-lock.yaml"];

const github: ConnectionLike = {
  provider: "github",
  personal_token: "ghp_token",
  endpoint: null,
} as ConnectionLike;

const gitlab: ConnectionLike = {
  provider: "gitlab",
  personal_token: "glpat_token",
  endpoint: null,
} as ConnectionLike;

type Call = { method: string; url: string; body: unknown };

let calls: Call[];
/** Queued OpenAI replies, consumed in order. */
let aiReplies: unknown[];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Every URL requested, for "this must never be fetched" assertions. */
const urls = () => calls.map((c) => c.url);
const bodyOf = (call: Call) => call.body as Record<string, unknown>;
const openAiPrompts = () =>
  calls
    .filter((c) => c.url === OPENAI_URL)
    .map((c) => {
      const messages = bodyOf(c).messages as Array<{ content: string }>;
      return messages.map((m) => m.content).join("\n");
    });

function stubFetch() {
  globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ method, url, body });

    if (url === OPENAI_URL) {
      const reply = aiReplies.shift();
      if (reply === undefined) throw new Error(`unexpected OpenAI call: ${openAiPrompts().length}`);
      return json({ choices: [{ message: { content: JSON.stringify(reply) }, finish_reason: "stop" }] });
    }

    // ── GitHub ──
    if (url.includes("/git/trees/") && method === "GET") {
      return json({ tree: TREE.map((path) => ({ path, sha: `sha-${path}`, type: "blob" })) });
    }
    if (url.includes(`/contents/${FILE_PATH}`)) {
      return new Response(FILE_CONTENT, { status: 200 });
    }
    if (url.includes("/contents/")) return json({ message: "Not Found" }, 404);
    if (url.includes("/git/ref/heads/")) return json({ object: { sha: "base-sha" } });
    if (url.includes("/git/commits/base-sha")) return json({ tree: { sha: "base-tree-sha" } });
    if (url.includes("/git/blobs") && method === "POST") return json({ sha: "blob-sha" });
    if (url.includes("/git/trees") && method === "POST") return json({ sha: "new-tree-sha" });
    if (url.includes("/git/commits") && method === "POST") return json({ sha: "new-commit-sha" });
    if (url.includes("/git/refs") && method === "POST") return json({});
    if (url.includes("/git/refs/heads/") && method === "DELETE") return json({});
    if (url.endsWith("/pulls") && method === "POST") {
      return json({ html_url: "https://github.com/acme/app/pull/7", number: 7 });
    }

    // ── GitLab ──
    if (url.includes("/repository/commits") && method === "POST") return json({ id: "commit-sha" });
    if (url.includes("/merge_requests") && method === "POST") {
      return json({ web_url: "https://gitlab.com/acme/app/-/merge_requests/3", iid: 3 });
    }
    if (url.includes("/repository/branches/") && method === "DELETE") return json({});

    throw new Error(`unstubbed request: ${method} ${url}`);
  }) as unknown as typeof fetch;
}

const ISSUE = {
  owner: "acme",
  repo: "app",
  baseBranch: "main",
  issueNumber: 42,
  issueTitle: "Token is hardcoded",
  issueBody: "The token is checked into the repository.",
};

/** The reply shape of step 2 (generate fixes), editing line 2 of the source file. */
const FIX_REPLY = {
  edits: [{ path: FILE_PATH, startLine: 2, endLine: 2, newCode: FIXED_LINE }],
  summary: "Read the token from the environment",
  prDescription: "## What\nRead the token from the environment.",
};

const realFetch = globalThis.fetch;

beforeEach(() => {
  calls = [];
  aiReplies = [];
  stubFetch();
});

afterEach(() => {
  // Assigned, not spied: vi.restoreAllMocks() would leave the stub in place.
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

describe("planIssueFix", () => {
  it("keeps secret files out of the prompt, and reads nothing the tree does not have", async () => {
    // The model asks for .env anyway — the usual outcome when an issue is about
    // a leaked credential. It was filtered out of the tree, so it is not fetched.
    aiReplies = [{ files: [".env", FILE_PATH], reasoning: "token handling" }, FIX_REPLY];

    const plan = await planIssueFix(github, { ...ISSUE, issueBody: "A credential is committed." }, "sk-test", "gpt-test");

    expect(openAiPrompts().join("\n")).not.toContain(".env");
    expect(openAiPrompts().join("\n")).not.toContain("auth.json");
    expect(urls().filter((u) => u.includes(".env"))).toEqual([]);
    expect(urls().filter((u) => u.includes("auth.json"))).toEqual([]);
    // The one real file still produced a fix.
    expect(plan.files.map((f) => f.path)).toEqual([FILE_PATH]);
  });

  it("drops an edit for a file it never read, so a path the model invents cannot be committed", async () => {
    aiReplies = [
      { files: [FILE_PATH], reasoning: "" },
      {
        ...FIX_REPLY,
        edits: [
          ...FIX_REPLY.edits,
          { path: "../../etc/passwd", startLine: 1, endLine: 1, newCode: "root::0:0" },
          { path: "config/secrets.ts", startLine: 1, endLine: 1, newCode: "export const key = 1;" },
        ],
      },
    ];

    const plan = await planIssueFix(github, ISSUE, "sk-test", "gpt-test");

    expect(plan.files.map((f) => f.path)).toEqual([FILE_PATH]);
  });

  it("pairs every planned file with the content it replaces, and applies the edit by line range", async () => {
    aiReplies = [{ files: [FILE_PATH], reasoning: "" }, FIX_REPLY];

    const plan = await planIssueFix(github, ISSUE, "sk-test", "gpt-test");

    expect(plan.files).toEqual([{ path: FILE_PATH, before: FILE_CONTENT, after: FIXED_CONTENT }]);
    expect(plan.summary).toBe(FIX_REPLY.summary);
    expect(plan.baseBranch).toBe("main");
    expect(plan.branchName).toMatch(/^fix\/42-token-is-hardcoded-/);
  });

  it("writes nothing: the plan is a preview, so no branch, commit or PR call is made", async () => {
    aiReplies = [{ files: [FILE_PATH], reasoning: "" }, FIX_REPLY];

    await planIssueFix(github, ISSUE, "sk-test", "gpt-test");

    expect(calls.filter((c) => c.method !== "GET" && c.url !== OPENAI_URL)).toEqual([]);
  });

  it("skips the file-identification call when the issue names a file in the tree", async () => {
    // Only the fix call is queued: a second OpenAI request would throw.
    aiReplies = [FIX_REPLY];

    const plan = await planIssueFix(
      github,
      { ...ISSUE, issueBody: `The token lives in ${FILE_PATH} and is committed.` },
      "sk-test",
      "gpt-test",
    );

    expect(openAiPrompts()).toHaveLength(1);
    expect(plan.files.map((f) => f.path)).toEqual([FILE_PATH]);
  });

  it("fails loudly when none of the identified files could be read", async () => {
    aiReplies = [{ files: ["docs/missing.md"], reasoning: "" }];

    await expect(planIssueFix(github, ISSUE, "sk-test", "gpt-test")).rejects.toThrow(
      /Could not read any of the identified files/,
    );
  });
});

describe("applyIssueFix", () => {
  const plan: FixIssuePlan = {
    summary: FIX_REPLY.summary,
    prDescription: FIX_REPLY.prDescription,
    branchName: "fix/42-token-is-hardcoded-abc12",
    baseBranch: "main",
    issueNumber: 42,
    issueTitle: ISSUE.issueTitle,
    files: [{ path: FILE_PATH, before: FILE_CONTENT, after: FIXED_CONTENT }],
  };

  it("commits one GitHub tree off the base branch and opens the PR from it", async () => {
    const result = await applyIssueFix(github, "acme", "app", plan);

    expect(result).toMatchObject({ prUrl: "https://github.com/acme/app/pull/7", prNumber: 7, filesChanged: 1 });

    // The write order matters: a ref created before the commit exists would
    // point at the base branch and show an empty PR.
    expect(calls.map((c) => `${c.method} ${c.url.replace("https://api.github.com/repos/acme/app", "")}`)).toEqual([
      "GET /git/ref/heads/main",
      "GET /git/commits/base-sha",
      "POST /git/blobs",
      "POST /git/trees",
      "POST /git/commits",
      "POST /git/refs",
      "POST /pulls",
    ]);

    const tree = bodyOf(calls[3]);
    expect(tree.base_tree).toBe("base-tree-sha");
    expect(tree.tree).toEqual([{ path: FILE_PATH, mode: "100644", type: "blob", sha: "blob-sha" }]);
    expect(bodyOf(calls[4]).parents).toEqual(["base-sha"]);
    expect(bodyOf(calls[4]).tree).toBe("new-tree-sha");

    const pr = bodyOf(calls[6]);
    expect(pr).toMatchObject({ head: plan.branchName, base: "main", draft: false });
    expect(pr.body).toContain("Closes #42");
  });

  it("never calls the model: applying is a second, explicit action and must not re-bill it", async () => {
    await applyIssueFix(github, "acme", "app", plan);
    expect(openAiPrompts()).toEqual([]);
  });

  it("commits GitLab in one call with start_branch, so a failed commit leaves no branch", async () => {
    await applyIssueFix(gitlab, "acme", "app", plan);

    const commit = calls.find((c) => c.url.includes("/repository/commits"))!;
    expect(bodyOf(commit)).toMatchObject({
      branch: plan.branchName,
      start_branch: "main",
      // `before` is non-empty, so the file exists: updating it, not creating it.
      actions: [{ action: "update", file_path: FILE_PATH, content: FIXED_CONTENT }],
    });
  });

  it("creates a file the plan says did not exist", async () => {
    const newFilePlan: FixIssuePlan = {
      ...plan,
      files: [{ path: "src/env.ts", before: "", after: "export const token = process.env.TOKEN;" }],
    };

    await applyIssueFix(gitlab, "acme", "app", newFilePlan);

    const commit = calls.find((c) => c.url.includes("/repository/commits"))!;
    expect((bodyOf(commit).actions as Array<{ action: string }>)[0].action).toBe("create");
  });

  it("deletes the branch when the pull request fails, so a retry is not blocked by it", async () => {
    // Same stub, but the PR call fails.
    const stubbed = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/pulls")) {
        calls.push({ method: "POST", url, body: undefined });
        return json({ message: "No commits between main and fix branch" }, 422);
      }
      return stubbed(input, init);
    }) as unknown as typeof fetch;

    await expect(applyIssueFix(github, "acme", "app", plan)).rejects.toThrow(/No commits between/);

    expect(calls.map((c) => `${c.method} ${c.url}`)).toContain(
      `DELETE https://api.github.com/repos/acme/app/git/refs/heads/fix/42-token-is-hardcoded-abc12`,
    );
  });

  it("refuses an unsupported provider before writing anything", async () => {
    const bitbucket = { provider: "bitbucket", personal_token: "t", endpoint: null } as ConnectionLike;

    await expect(applyIssueFix(bitbucket, "acme", "app", plan)).rejects.toThrow(
      /not supported for provider: bitbucket/,
    );
    expect(calls).toEqual([]);
  });
});
