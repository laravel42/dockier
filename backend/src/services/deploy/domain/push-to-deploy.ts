/**
 * Push-to-Deploy
 *
 * Handles incoming Git push events (GitHub/GitLab/Bitbucket webhooks).
 * Matches the push to projects that have pushToDeploy enabled, finds their
 * most recent successful deployment config, and enqueues a new deploy.
 */

import { supabaseAdmin } from "../../../shared/supabase/client.js";
import { selectAllRows } from "../../../shared/supabase/query.js";
import { logger } from "../../../shared/logger.js";
import { parseRepositoryRef } from "../../git-integration/domain/repo-ref.js";
import type { GitPushEvent } from "./push-delivery.js";
import { createAndEnqueueDeployment } from "./deployments.js";
import { toDeployStrategy } from "../types.js";

export type { GitPushEvent } from "./push-delivery.js";


/**
 * `owner/repo`, lowercased, from any of the forms a repository is written in:
 * the webhook's `owner/repo`, a provider web URL, a URL with `.git`, or an SSH
 * remote. Null when the string names no repository.
 *
 * Lowercased because GitHub and GitLab treat the path case-insensitively while
 * a stored URL keeps whatever case it was created with.
 */
function repoRefKey(repository: string | null | undefined): string | null {
  if (!repository) return null;
  const ref = parseRepositoryRef(repository);
  return ref ? `${ref.owner}/${ref.repo}`.toLowerCase() : null;
}

/**
 * Process an incoming git push event.
 *
 * 1. Find projects matching the repo + branch that have pushToDeploy enabled
 * 2. For each project, find the most recent successful deployment
 * 3. Re-deploy using the same provider/strategy/connection configuration
 *
 * Returns the number of deployments triggered.
 */
export async function handleGitPushEvent(event: GitPushEvent): Promise<{ triggered: number }> {
  const { repository, branch } = event;

  const pushedRef = repoRefKey(repository);
  if (!pushedRef) {
    logger.debug({ repository }, "[push-to-deploy] Could not read owner/repo from the push event — ignoring");
    return { triggered: 0 };
  }

  // Narrowed on branch only, then matched on a normalized owner/repo in Node.
  // A webhook names the repository as `owner/repo`, while `projects.repository`
  // holds whatever the project was created with — the provider's web URL for
  // every project created from the repo picker, since the form submits
  // `repo.url`. The `.eq("repository", …)` this replaces compared the two as
  // raw strings, so it never matched and the endpoint answered
  // `{ success: true, triggered: 0 }` for every push.
  //
  // Trade-off: this reads the projects on that branch across tenants instead of
  // one indexed lookup. It runs once per push event and the set is small; an
  // owner/repo column (written on create, backfilled) is the upgrade if the
  // projects table ever makes this read expensive.
  const { data: projects, error: projectsError } = await selectAllRows(() =>
    supabaseAdmin
      .from("projects")
      .select("id, organization_id, repository, branch, connection_id, settings")
      .eq("branch", branch)
      .order("id", { ascending: true }),
  );

  if (projectsError) {
    logger.error({ err: projectsError, repository, branch }, "[push-to-deploy] Failed to query projects");
    return { triggered: 0 };
  }

  if (projects.length === 0) {
    logger.debug({ repository, branch }, "[push-to-deploy] No matching projects found");
    return { triggered: 0 };
  }

  // Filter to projects on the same repository with pushToDeploy enabled.
  const eligibleProjects = projects.filter((p) => {
    if (!p.organization_id) return false;
    if (repoRefKey(p.repository) !== pushedRef) return false;
    const settings = p.settings as Record<string, unknown> | null;
    return settings?.pushToDeploy === true;
  });

  if (eligibleProjects.length === 0) {
    logger.debug({ repository, branch }, "[push-to-deploy] No projects with pushToDeploy enabled");
    return { triggered: 0 };
  }

  let triggered = 0;

  for (const project of eligibleProjects) {
    try {
      if (await triggerDeployForProject(project, event, "push")) triggered++;
    } catch (err) {
      logger.error(
        { err, projectId: project.id, repository, branch },
        "[push-to-deploy] Failed to trigger deploy for project",
      );
    }
  }

  logger.info({ repository, branch, triggered, total: eligibleProjects.length }, "[push-to-deploy] Processed push event");
  return { triggered };
}

/**
 * Trigger a new deployment for a project by re-using its most recent
 * successful deployment configuration.
 */
export async function triggerDeployForProject(
  project: { id: string; organization_id: string | null; connection_id: string; repository: string; branch: string },
  event: GitPushEvent,
  /** "hook" when the call carried no push payload (a curl or CI job). */
  trigger: "push" | "hook" = "push",
): Promise<boolean> {
  if (!project.organization_id) {
    logger.warn({ projectId: project.id }, "[push-to-deploy] Project has no organization — skipping");
    return false;
  }

  const tenantId = project.organization_id;

  // Find the most recent non-destroyed deployment for this project
  // to re-use its provider, strategy, and connection config
  const { data: lastDeploy, error: deployError } = await supabaseAdmin
    .from("deployments")
    .select("provider_id, git_connection_id, deploy_strategy")
    .eq("project_id", project.id)
    .eq("organization_id", tenantId)
    .not("status", "eq", "destroyed")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (deployError) {
    throw new Error(`Failed to find last deployment: ${deployError.message}`);
  }

  if (!lastDeploy) {
    logger.warn({ projectId: project.id }, "[push-to-deploy] No previous deployment found — skipping");
    return false;
  }

  await createAndEnqueueDeployment({
    tenantId,
    providerId: lastDeploy.provider_id,
    gitConnectionId: lastDeploy.git_connection_id || project.connection_id,
    projectId: project.id,
    repo: project.repository,
    branch: project.branch,
    // Carries the target forward: once a project has deployed statically, later
    // pushes stay on the static path instead of silently reverting to a VPS.
    deployStrategy: toDeployStrategy(lastDeploy.deploy_strategy),
    correlationId: `push-to-deploy:${event.commitSha ?? "unknown"}`,
    trigger,
  });

  logger.info(
    { projectId: project.id, repo: project.repository, branch: project.branch },
    "[push-to-deploy] Deploy enqueued",
  );
  return true;
}
