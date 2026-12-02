/**
 * What a git provider actually delivered to a deploy hook.
 *
 * Kept in its own module with no imports so it is testable without
 * initialising config (the route it serves pulls in the Supabase client).
 *
 * The deploy hook used to ignore the body entirely, so every delivery deployed
 * the project's configured branch: a push to `feature/x`, a tag push, and
 * GitHub's `ping` on hook creation all triggered a production deploy. The
 * classification below is what lets the route refuse those, while keeping the
 * bodyless `curl -X POST` call working as a manual trigger.
 */

/** Full repo identifier plus the branch a push landed on. */
export interface GitPushEvent {
  /** Full repo identifier (e.g., "owner/repo") */
  repository: string;
  /** Branch that was pushed to (e.g., "main") */
  branch: string;
  /** Commit SHA of the head after push */
  commitSha?: string;
  /** Git provider: github, gitlab, bitbucket */
  provider?: string;
}

export type PushDelivery =
  /** No body, or a body that carries no provider payload: a manual trigger. */
  | { kind: "manual" }
  /** A branch push. */
  | { kind: "push"; event: GitPushEvent }
  /** GitHub's hook-creation ping. Must answer 200 or the hook shows as failing. */
  | { kind: "ping" }
  /** A provider delivery that is not a branch push: a tag, or another event. */
  | { kind: "ignored"; reason: string };

/**
 * Normalize push event payloads from GitHub, GitLab, and Bitbucket
 * into a common GitPushEvent shape.
 */
export function parseGitPushEvent(body: Record<string, unknown>): GitPushEvent | null {
  // GitHub: { ref: "refs/heads/main", repository: { full_name }, after }
  if (body.ref && typeof body.ref === "string" && body.repository) {
    const repo = body.repository as Record<string, unknown>;
    const fullName = (repo.full_name as string) ?? "";
    const ref = body.ref as string;

    // Only process branch pushes, not tag pushes
    if (!ref.startsWith("refs/heads/")) return null;

    const branch = ref.replace("refs/heads/", "");
    return {
      repository: fullName,
      branch,
      commitSha: (body.after as string) ?? undefined,
      provider: "github",
    };
  }

  // GitLab: { ref: "refs/heads/main", project: { path_with_namespace }, after }
  if (body.ref && typeof body.ref === "string" && body.project) {
    const project = body.project as Record<string, unknown>;
    const fullName = (project.path_with_namespace as string) ?? "";
    const ref = body.ref as string;

    if (!ref.startsWith("refs/heads/")) return null;

    const branch = ref.replace("refs/heads/", "");
    return {
      repository: fullName,
      branch,
      commitSha: (body.after as string) ?? undefined,
      provider: "gitlab",
    };
  }

  // Bitbucket: { push: { changes: [{ new: { type: "branch", name } }] }, repository: { full_name } }
  if (body.push && body.repository) {
    const push = body.push as { changes?: Array<{ new?: { type?: string; name?: string; target?: { hash?: string } }}> };
    const repo = body.repository as Record<string, unknown>;
    const fullName = (repo.full_name as string) ?? "";

    const branchChange = push.changes?.find((c) => c.new?.type === "branch");
    if (!branchChange?.new?.name) return null;

    return {
      repository: fullName,
      branch: branchChange.new.name,
      commitSha: branchChange.new.target?.hash,
      provider: "bitbucket",
    };
  }

  return null;
}

/** True when the body looks like a provider delivery, whatever event it carries. */
function looksLikeProviderDelivery(body: Record<string, unknown>): boolean {
  return Boolean(body.ref || body.push || body.repository || body.project || body.object_kind);
}

/**
 * Classify a deploy hook request body.
 *
 * An unrecognised body from a provider is `ignored`, never `manual`: falling
 * through to a manual trigger is what made a tag push deploy the main branch.
 */
export function classifyPushDelivery(body: unknown): PushDelivery {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { kind: "manual" };
  const payload = body as Record<string, unknown>;
  if (Object.keys(payload).length === 0) return { kind: "manual" };

  // GitHub pings on hook creation: { zen, hook_id, hook: {...} }
  if (payload.zen && payload.hook_id) return { kind: "ping" };

  const event = parseGitPushEvent(payload);
  if (event) return { kind: "push", event };

  if (looksLikeProviderDelivery(payload)) {
    const ref = typeof payload.ref === "string" ? payload.ref : "";
    if (ref.startsWith("refs/tags/")) {
      return { kind: "ignored", reason: `Tag push (${ref.replace("refs/tags/", "")}) — only branch pushes deploy` };
    }
    return { kind: "ignored", reason: "Delivery is not a branch push" };
  }

  return { kind: "manual" };
}
