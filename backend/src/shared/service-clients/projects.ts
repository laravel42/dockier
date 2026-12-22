/**
 * Projects Service Client
 *
 * Thin cross-service accessor for project configuration data.
 * Used by the deploy pipeline to fetch deploy script and platform
 * without depending directly on the projects domain module.
 */

import { dbClient } from "../database/client.js";
import { logger } from "../logger.js";
import { normalizeRootDirectory } from "../../services/deploy/domain/root-directory.js";

export interface ProjectDeployConfig {
  platform: string;
  deployScript: string;
  healthCheckEnabled: boolean;
  healthCheckUrl: string;
  /**
   * How many times this project's infrastructure has been torn down, counting
   * from 1. Only the static adapter reads it, to name a bucket S3 will accept
   * right after a teardown released the previous one — see
   * `staticSiteBucketName`. Absent or unparseable means 1.
   */
  infraGeneration: number;
  /**
   * Repo-relative subdirectory holding the application, for a monorepo.
   * Normalized here rather than at each consumer, because it is user input
   * that ends up in a filesystem path and in Dokploy's git build path; ""
   * means the repository root.
   */
  rootDirectory: string;
}

/**
 * Fetch the deploy-relevant configuration for a project.
 *
 * Returns null if the project doesn't exist or the query fails.
 * Extracts `deployScript` from the JSONB `settings` column and
 * the `platform` column.
 *
 * @example
 * ```ts
 * const config = await getProjectDeployConfig(projectId, tenantId);
 * if (config?.deployScript) { ... }
 * ```
 */
export async function getProjectDeployConfig(projectId: string, tenantId: string): Promise<ProjectDeployConfig | null> {
  // The tenant is part of the lookup, not a courtesy: a caller that forgot to validate
  // a body-supplied projectId must find nothing rather than another tenant's settings.
  if (!projectId || !tenantId) return null;
  const { data, error } = await dbClient
    .from("projects")
    .select("settings, platform")
    .eq("id", projectId)
    .eq("organization_id", tenantId)
    .maybeSingle();

  if (error) {
    logger.warn({ err: error, projectId }, "[service-clients] Failed to fetch project deploy config");
    return null;
  }
  if (!data) return null;

  let deployScript = "";
  let healthCheckEnabled = false;
  let healthCheckUrl = "";
  let infraGeneration = 1;
  let rootDirectory = "";
  if (data.settings && typeof data.settings === "object" && !Array.isArray(data.settings)) {
    const settings = data.settings as Record<string, unknown>;
    deployScript = settings.deployScript as string ?? "";
    healthCheckEnabled = settings.healthCheckEnabled === true;
    healthCheckUrl = settings.healthCheckUrl as string ?? "";
    const generation = Number(settings.infraGeneration);
    if (Number.isInteger(generation) && generation > 1) infraGeneration = generation;
    rootDirectory = normalizeRootDirectory(settings.rootDirectory as string | undefined);
  }

  return {
    platform: (data.platform as string) || "",
    deployScript,
    healthCheckEnabled,
    healthCheckUrl,
    infraGeneration,
    rootDirectory,
  };
}

export interface ProjectNotificationPrefs {
  /** Ids of the organization's channels this project does NOT notify. */
  mutedChannels: string[];
  /** Extra recipient for this project's deploy failures, or "" for none. */
  failureEmail: string;
}

/**
 * Per-project notification preferences, for the notifications fan-out.
 *
 * Returns null when the project cannot be read, which the caller must treat as
 * "no preferences" and notify normally: a database hiccup must not silence a
 * deploy failure. Same tenant-in-the-lookup rule as above.
 */
export async function getProjectNotificationPrefs(
  projectId: string,
  tenantId: string,
): Promise<ProjectNotificationPrefs | null> {
  if (!projectId || !tenantId) return null;
  const { data, error } = await dbClient
    .from("projects")
    .select("settings")
    .eq("id", projectId)
    .eq("organization_id", tenantId)
    .maybeSingle();

  if (error) {
    logger.warn({ err: error, projectId }, "[service-clients] Failed to fetch project notification prefs");
    return null;
  }
  if (!data?.settings || typeof data.settings !== "object" || Array.isArray(data.settings)) return null;

  const notifications = (data.settings as Record<string, unknown>).notifications;
  if (!notifications || typeof notifications !== "object" || Array.isArray(notifications)) return null;

  const { mutedChannels, failureEmail } = notifications as Record<string, unknown>;
  return {
    mutedChannels: Array.isArray(mutedChannels) ? mutedChannels.filter((id): id is string => typeof id === "string") : [],
    failureEmail: typeof failureEmail === "string" ? failureEmail : "",
  };
}
