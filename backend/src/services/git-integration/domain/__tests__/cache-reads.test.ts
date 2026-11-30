import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestEnv, TEST_TENANT_ID } from "../../../../shared/__tests__/test-helpers.js";

/**
 * The cache reads used to be nine hand-written Supabase chains inside the route
 * handlers. Two things about them are load-bearing and invisible at the call
 * site, so they are pinned here:
 *
 * - every read filters on `organization_id`. The tables are keyed by
 *   (organization_id, repo, branch) and nothing else keeps one organization
 *   from being served another's analysis.
 * - `stats_cache` and `stack_cache` are age-limited, because neither is keyed
 *   by commit. `analysis_cache` is NOT, because it is.
 */

vi.mock("../../../../shared/config.js", () => ({ env: createTestEnv() }));

const mockFrom = vi.fn();
vi.mock("../../../../shared/supabase/client.js", () => ({
  supabaseAdmin: { from: (...args: unknown[]) => mockFrom(...args) },
}));

const {
  readAnalysisCache,
  readAnalysisCacheForRepos,
  readRepoCache,
  readRepoCacheForRepos,
  readSensitiveCache,
  repoBranchKey,
} = await import("../cache.js");

const NOW = new Date("2026-11-30T12:00:00.000Z");
const HOUR_MS = 60 * 60_000;

type Chain = Record<string, unknown>;

/** A Supabase query chain that resolves to `result`, recording every filter. */
function createChain(result: { data: unknown; error: unknown }): Chain {
  const chain: Chain = {};
  for (const method of ["select", "eq", "gt", "in"]) {
    chain[method] = vi.fn().mockReturnValue(chain);
  }
  chain.maybeSingle = vi.fn().mockResolvedValue(result);
  // A query without .maybeSingle() is awaited directly.
  chain.then = (resolve: (value: unknown) => void) => resolve(result);
  return chain;
}

function use(result: { data: unknown; error: unknown }): Chain {
  const chain = createChain(result);
  mockFrom.mockReturnValue(chain);
  return chain;
}

/** One recorded chain method, for assertions. */
function called(chain: Chain, method: string): ReturnType<typeof vi.fn> {
  return chain[method] as ReturnType<typeof vi.fn>;
}

/** Every `.eq(column, value)` recorded on a chain. */
function filters(chain: Chain): Array<[string, unknown]> {
  return called(chain, "eq").mock.calls as Array<[string, unknown]>;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  mockFrom.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("readRepoCache", () => {
  it("scopes the read to the tenant, repo and branch, and returns the raw result", async () => {
    const chain = use({ data: { result: { components: [] } }, error: null });

    const result = await readRepoCache("stack_cache", TEST_TENANT_ID, "acme/app", "main");

    expect(mockFrom).toHaveBeenCalledWith("stack_cache");
    expect(filters(chain)).toEqual([
      ["organization_id", TEST_TENANT_ID],
      ["repo", "acme/app"],
      ["branch", "main"],
    ]);
    // Raw, not parsed: each caller parses into its own shape.
    expect(result).toEqual({ components: [] });
  });

  it("refuses rows older than the table's TTL — 24h for stack, 1h for stats", async () => {
    const stack = use({ data: null, error: null });
    await readRepoCache("stack_cache", TEST_TENANT_ID, "acme/app", "main");
    expect(called(stack, "gt")).toHaveBeenCalledWith(
      "created_at",
      new Date(NOW.getTime() - 24 * HOUR_MS).toISOString(),
    );

    const stats = use({ data: null, error: null });
    await readRepoCache("stats_cache", TEST_TENANT_ID, "acme/app", "main");
    expect(called(stats, "gt")).toHaveBeenCalledWith(
      "created_at",
      new Date(NOW.getTime() - HOUR_MS).toISOString(),
    );
  });

  it("returns null for a miss rather than an empty row", async () => {
    use({ data: null, error: null });
    await expect(readRepoCache("stack_cache", TEST_TENANT_ID, "acme/app", "main")).resolves.toBeNull();
  });

  it("treats a failed read as a miss, so a cache outage cannot fail the request", async () => {
    use({ data: null, error: { message: "timeout" } });
    await expect(readRepoCache("stack_cache", TEST_TENANT_ID, "acme/app", "main")).resolves.toBeNull();
  });
});

describe("readAnalysisCache", () => {
  it("returns the result with the commit it describes, and applies no age limit", async () => {
    const chain = use({ data: { result: { techStack: [] }, commit_sha: "abc123" }, error: null });

    const cached = await readAnalysisCache(TEST_TENANT_ID, "acme/app", "main");

    expect(cached).toEqual({ result: { techStack: [] }, commitSha: "abc123" });
    expect(filters(chain)).toEqual([
      ["organization_id", TEST_TENANT_ID],
      ["repo", "acme/app"],
      ["branch", "main"],
    ]);
    // Staleness here is the commit, not the clock: isAnalysisStale decides.
    expect(called(chain, "gt")).not.toHaveBeenCalled();
  });

  it("is a miss when the row exists but holds no result", async () => {
    use({ data: { result: null, commit_sha: "abc123" }, error: null });
    await expect(readAnalysisCache(TEST_TENANT_ID, "acme/app", "main")).resolves.toBeNull();
  });
});

describe("batch reads", () => {
  it("keys rows by repo AND branch, so one branch's analysis never answers for another", async () => {
    use({
      data: [
        { repo: "acme/app", branch: "main", result: { techStack: ["a"] } },
        { repo: "acme/app", branch: "next", result: { techStack: ["b"] } },
      ],
      error: null,
    });

    const rows = await readAnalysisCacheForRepos(TEST_TENANT_ID, ["acme/app"]);

    expect([...rows.keys()]).toEqual([repoBranchKey("acme/app", "main"), repoBranchKey("acme/app", "next")]);
    expect(rows.get("acme/app@next")).toEqual({ techStack: ["b"] });
  });

  it("asks for the requested repos within the tenant, and ages out stack rows", async () => {
    const chain = use({ data: [], error: null });

    await readRepoCacheForRepos("stack_cache", TEST_TENANT_ID, ["acme/app", "acme/api"]);

    expect(filters(chain)).toEqual([["organization_id", TEST_TENANT_ID]]);
    expect(called(chain, "in")).toHaveBeenCalledWith("repo", ["acme/app", "acme/api"]);
    expect(called(chain, "gt")).toHaveBeenCalledWith(
      "created_at",
      new Date(NOW.getTime() - 24 * HOUR_MS).toISOString(),
    );
  });

  it("returns an empty map when the read fails", async () => {
    use({ data: null, error: { message: "timeout" } });
    await expect(readAnalysisCacheForRepos(TEST_TENANT_ID, ["acme/app"])).resolves.toEqual(new Map());
  });
});

describe("readSensitiveCache", () => {
  it("is keyed by project, which the caller has already checked", async () => {
    const chain = use({ data: { result: { tables: [] } }, error: null });

    const result = await readSensitiveCache("11111111-1111-4111-8111-111111111111");

    expect(mockFrom).toHaveBeenCalledWith("sensitive_cache");
    expect(filters(chain)).toEqual([["project_id", "11111111-1111-4111-8111-111111111111"]]);
    expect(result).toEqual({ tables: [] });
  });
});
