/**
 * Shared utilities for git-integration sub-route modules.
 */

import type { FastifyReply, FastifyRequest } from "fastify";
import { dbClient } from "../../../shared/database/client.js";
import { selectAllRows } from "../../../shared/database/query.js";
import { markGuard } from "../../../shared/http/api-security.js";
import { getAuth } from "../../../shared/auth/auth.js";
import { getConnectionForTenant } from "../domain/connections.js";
import { repoRefKey } from "../domain/repo-ref.js";
import { type RepoStats } from "../domain/providers/git-provider.js";

/**
 * Get connection for tenant, letting domain errors propagate to the global handler.
 */
export async function requireConnection(connectionId: string, tenantId: string) {
  return await getConnectionForTenant(connectionId, tenantId);
}

/**
 * Is this repository attached to a project in the organization?
 *
 * Checking the CONNECTION's tenant is not enough on its own, which is what every
 * route here used to do: a connection carries one organization-wide token, so a
 * caller who passed its own connection id with someone else's `owner`/`repo`
 * read any private repository that token reaches — including repositories never
 * attached to a project.
 *
 * Matched on a normalized key in Node rather than in SQL: `projects.repository`
 * holds the provider web URL for every project created from the repo picker,
 * while a caller names `owner/repo`, so an `.eq()` on the column never matches
 * (the same mismatch push-to-deploy had). Reads one page of the organization's
 * repositories; an `owner/repo` column is the upgrade if that ever gets
 * expensive, exactly as for push-to-deploy.
 */
export async function isRepoInTenant(tenantId: string, repository: string): Promise<boolean> {
  const wanted = repoRefKey(repository);
  if (!wanted) return false;

  const { data, error } = await selectAllRows(() =>
    dbClient
      .from("projects")
      .select("id, repository")
      .eq("organization_id", tenantId)
      .order("id", { ascending: true }),
  );
  // Never swallowed into a false: a database failure must not read as "not yours".
  if (error) throw error;

  return data.some((project) => repoRefKey(project.repository) === wanted);
}

/** Where a route carries the repository the caller is asking about. */
type RepoRefSource = "query" | "body";

function repoRefFrom(source: unknown): string | null {
  if (!source || typeof source !== "object") return null;
  const { owner, repo } = source as { owner?: unknown; repo?: unknown };
  if (typeof repo !== "string" || !repo) return null;
  // `owner` absent means `repo` already carries the whole `owner/repo` key —
  // the shape the badge and favicon routes use.
  return typeof owner === "string" && owner ? `${owner}/${repo}` : repo;
}

/**
 * PreHandler asserting that the repository named in the request belongs to a
 * project in the caller's organization. Place AFTER `requirePermission`, which
 * is what puts `request.auth` there.
 *
 * A preHandler rather than a line in each handler so the check sits next to the
 * permission it completes, where a reviewer looks, and cannot be left out of a
 * new branch halfway down a handler.
 */
export function requireRepoInTenant(source: RepoRefSource) {
  return markGuard(async (request: FastifyRequest, reply: FastifyReply) => {
    const repository = repoRefFrom(request[source]);
    if (!repository) return reply.badRequest("Missing repository in request");

    const auth = getAuth(request);
    let allowed: boolean;
    try {
      allowed = await isRepoInTenant(auth.tenantId, repository);
    } catch (err) {
      request.log.error({ err, repository }, "Repository ownership check failed");
      return reply.internalServerError("Failed to verify repository access");
    }

    if (!allowed) {
      return reply.forbidden("This repository is not attached to a project in your organization");
    }
  }, { scheme: "bearerAuth", requires: ["a repository attached to a project in the caller's organization"] });
}

export function isPlaceholderStats(stats: RepoStats): boolean {
  return (
    stats.stars === 0
    && stats.forks === 0
    && stats.openIssues === 0
    && stats.totalCommits === 0
    && stats.contributors === 0
    && !stats.lastCommitHash
  );
}

export function needsContributorProfileRefresh(stats: RepoStats, provider: string): boolean {
  if (provider !== "gitlab" && provider !== "gitlab_self_hosted") return false;
  if (!stats.topContributors?.length) return false;
  return stats.topContributors.every((contributor) => !contributor.profileUrl);
}
