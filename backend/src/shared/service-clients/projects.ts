/**
 * Projects Service Client
 *
 * Thin cross-service accessor for project configuration data.
 * Used by the deploy pipeline to fetch deploy script and platform
 * without depending directly on the projects domain module.
 */

import { dbClient } from "../database/client.js";
import { logger } from "../logger.js";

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
  if (data.settings && typeof data.settings === "object" && !Array.isArray(data.settings)) {
    const settings = data.settings as Record<string, unknown>;
    deployScript = settings.deployScript as string ?? "";
    healthCheckEnabled = settings.healthCheckEnabled === true;
    healthCheckUrl = settings.healthCheckUrl as string ?? "";
    const generation = Number(settings.infraGeneration);
    if (Number.isInteger(generation) && generation > 1) infraGeneration = generation;
  }

  return {
    platform: (data.platform as string) || "",
    deployScript,
    healthCheckEnabled,
    healthCheckUrl,
    infraGeneration,
  };
}
