import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestEnv } from "../../../../../shared/__tests__/test-helpers.js";
import type { ConnectionLike } from "../../providers/provider-client.js";

/**
 * The AI pull-request review, offline: the provider and OpenAI are both reached
 * through `fetch`, so a stub exercises the real pipeline.
 *
 * The stakes here are different from the issue fix — nothing is committed — but
 * the output lands publicly on someone else's pull request, in the user's name.
 * So what is pinned is which code can reach the prompt, what a malformed model
 * reply can put in a public comment, and that generating posts nothing.
 *
 * As in the fix-issue tests, the endpoints are compared against this file's own
 * stubs: that the GitHub and GitLab routes are right still needs a live run.
 */

// `model || env.OPENAI_MODEL` reads the validated config, which throws unless
// initialised — the same reason the sibling domain tests mock it.
vi.mock("../../../../../shared/config.js", () => ({ env: createTestEnv() }));

const { generatePRReview, postPRReview } = await import("../review-pr-ai.js");

const OPENAI_URL = "https://api.openai.com/v1/chat/completions";
const PR_FILES_URL = "https://api.github.com/repos/acme/app/pulls/7/files?per_page=50";
const MR_DIFFS_URL = "https://gitlab.com/api/v4/projects/acme%2Fapp/merge_requests/7/diffs?per_page=50";
const COMMENTS_URL = "https://api.github.com/repos/acme/app/issues/7/comments";

const github = { provider: "github", personal_token: "ghp_token", endpoint: null } as ConnectionLike;
const gitlab = { provider: "gitlab", personal_token: "glpat_token", endpoint: null } as ConnectionLike;

const INPUT = {
  owner: "acme",
  repo: "app",
  prNumber: 7,
  prTitle: "Add login",
  prBody: "Adds the login form.",
};

const SOURCE_PATCH = "@@ -1,2 +1,3 @@\n const a = 1;\n+const b = 2;";

/** What the provider reports as changed: one source file, one secret, one binary. */
let githubFiles: Array<Record<string, unknown>>;
let gitlabDiffs: Array<Record<string, unknown>>;

const REVIEW_REPLY = {
  summary: "Looks good overall, one issue.",
  approved: false,
  comments: [
    { path: "src/login.ts", line: 12, body: "This can throw on an empty body.", severity: "critical" },
  ],
};

type Call = { method: string; url: string; body: unknown };
let calls: Call[];
let aiReplies: unknown[];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const urls = () => calls.map((c) => c.url);
const bodyOf = (call: Call) => call.body as Record<string, unknown>;
const prompts = () =>
  calls
    .filter((c) => c.url === OPENAI_URL)
    .map((c) => (bodyOf(c).messages as Array<{ content: string }>).map((m) => m.content).join("\n"));

const realFetch = globalThis.fetch;

beforeEach(() => {
  calls = [];
  aiReplies = [];
  githubFiles = [
    { filename: "src/login.ts", status: "modified", patch: SOURCE_PATCH, additions: 1, deletions: 0 },
    { filename: ".env", status: "modified", patch: "@@ -1 +1 @@\n-TOKEN=old\n+TOKEN=s3cret", additions: 1, deletions: 1 },
    { filename: "logo.png", status: "modified", additions: 0, deletions: 0 }, // binary: no patch
  ];
  gitlabDiffs = [
    { new_path: "src/login.ts", diff: SOURCE_PATCH },
    { new_path: "auth.json", diff: "@@ -1 +1 @@\n-{}\n+{\"token\":\"s3cret\"}" },
  ];

  globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ method, url, body: init?.body ? JSON.parse(init.body as string) : undefined });

    if (url === OPENAI_URL) {
      const reply = aiReplies.shift();
      if (reply === undefined) throw new Error("unexpected OpenAI call");
      return json({ choices: [{ message: { content: JSON.stringify(reply) }, finish_reason: "stop" }] });
    }
    if (url === PR_FILES_URL) return json(githubFiles);
    if (url === MR_DIFFS_URL) return json(gitlabDiffs);
    if (url === COMMENTS_URL) return json({ html_url: "https://github.com/acme/app/pull/7#issuecomment-1" });

    throw new Error(`unstubbed request: ${method} ${url}`);
  }) as unknown as typeof fetch;
});

afterEach(() => {
  // Assigned, not spied: vi.restoreAllMocks() would leave the stub in place.
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

describe("generatePRReview", () => {
  it("never sends a secret file's diff to the model, even when the PR changed it", async () => {
    aiReplies = [REVIEW_REPLY];

    await generatePRReview(github, INPUT, "sk-test", "gpt-test");

    const prompt = prompts()[0];
    expect(prompt).toContain("src/login.ts");
    expect(prompt).not.toContain(".env");
    expect(prompt).not.toContain("s3cret");
  });

  it("skips binary files, which have no patch to review", async () => {
    aiReplies = [REVIEW_REPLY];
    await generatePRReview(github, INPUT, "sk-test", "gpt-test");
    expect(prompts()[0]).not.toContain("logo.png");
  });

  it("refuses a PR whose only changes are secret files, without calling the model", async () => {
    githubFiles = [githubFiles[1]]; // just .env

    await expect(generatePRReview(github, INPUT, "sk-test", "gpt-test")).rejects.toThrow(
      /No reviewable files/,
    );
    expect(prompts()).toEqual([]);
  });

  it("writes nothing: generating is a preview, so no comment is posted", async () => {
    aiReplies = [REVIEW_REPLY];

    const review = await generatePRReview(github, INPUT, "sk-test", "gpt-test");

    expect(review).toEqual(REVIEW_REPLY);
    expect(urls()).not.toContain(COMMENTS_URL);
    expect(calls.filter((c) => c.method !== "GET" && c.url !== OPENAI_URL)).toEqual([]);
  });

  it("sanitizes a malformed model reply instead of carrying it into a public comment", async () => {
    aiReplies = [
      {
        summary: "Mixed bag.",
        approved: false,
        comments: [
          { path: "src/login.ts", line: -4, body: "Negative line.", severity: "catastrophic" },
          { path: "src/login.ts", line: "not a number", body: "Unparseable line.", severity: "praise" },
          { line: 3, body: "No path at all." },
          { path: "src/login.ts", line: 9 }, // no body
        ],
      },
    ];

    const review = await generatePRReview(github, INPUT, "sk-test", "gpt-test");

    expect(review.comments).toEqual([
      // An unknown severity becomes a suggestion, and a nonsense line becomes 0,
      // because both are rendered straight into the posted markdown.
      { path: "src/login.ts", line: 0, body: "Negative line.", severity: "suggestion" },
      { path: "src/login.ts", line: 0, body: "Unparseable line.", severity: "praise" },
    ]);
  });

  it("rejects a reply missing the verdict rather than defaulting it", async () => {
    // `approved` decides the header the PR author reads; a missing one must not
    // silently become false (or true).
    aiReplies = [{ summary: "No verdict.", comments: [] }];

    await expect(generatePRReview(github, INPUT, "sk-test", "gpt-test")).rejects.toThrow(
      /failed to produce a valid review/,
    );
  });

  it("reviews a GitLab merge request, filtering its secret diffs too", async () => {
    aiReplies = [REVIEW_REPLY];

    await generatePRReview(gitlab, INPUT, "sk-test", "gpt-test");

    expect(urls()).toContain(MR_DIFFS_URL);
    expect(prompts()[0]).toContain("src/login.ts");
    expect(prompts()[0]).not.toContain("auth.json");
  });

  it("refuses a provider it cannot read a diff from", async () => {
    const bitbucket = { provider: "bitbucket", personal_token: "t", endpoint: null } as ConnectionLike;

    await expect(generatePRReview(bitbucket, INPUT, "sk-test", "gpt-test")).rejects.toThrow(
      /not supported for provider: bitbucket/,
    );
    expect(calls).toEqual([]);
  });
});

describe("postPRReview", () => {
  it("posts exactly the comments it was given, which may be a subset the user approved", async () => {
    const approvedSubset = [
      { path: "src/login.ts", line: 12, body: "This can throw on an empty body.", severity: "critical" as const },
    ];

    const result = await postPRReview(github, "acme", "app", 7, "One issue.", approvedSubset, false);

    expect(result.reviewUrl).toBe("https://github.com/acme/app/pull/7#issuecomment-1");
    const posted = bodyOf(calls[0]).body as string;
    expect(posted).toContain("Changes Requested");
    expect(posted).toContain("**CRITICAL** — `src/login.ts:12`");
    expect(posted).toContain("This can throw on an empty body.");
    expect(posted).toContain("generated by Dockier AI");
    // Nothing the user dropped is posted.
    expect(posted).not.toContain("Negative line.");
  });

  it("says Approved when the review approves, since that header is the verdict readers see", async () => {
    await postPRReview(github, "acme", "app", 7, "Looks good.", [], true);
    expect(bodyOf(calls[0]).body as string).toContain("Approved");
  });

  it("surfaces a failed post instead of swallowing it", async () => {
    const stubbed = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === COMMENTS_URL) {
        calls.push({ method: "POST", url, body: undefined });
        return json({ message: "Issues are disabled for this repository" }, 410);
      }
      return stubbed(input, init);
    }) as unknown as typeof fetch;

    await expect(postPRReview(github, "acme", "app", 7, "One issue.", [], false)).rejects.toThrow(
      /Issues are disabled/,
    );
  });

  it("cannot post to GitLab — generating a review for an MR works, posting it does not", async () => {
    // Asymmetry in the product, not an oversight in the test: generatePRReview
    // reads GitLab diffs but there is no GitLab posting path.
    await expect(postPRReview(gitlab, "acme", "app", 7, "One issue.", [], false)).rejects.toThrow(
      /not supported for provider: gitlab/,
    );
    expect(calls).toEqual([]);
  });
});
