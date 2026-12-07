import { parseInfra, type DeploymentRow, type DeploymentStatus, type ProviderRow } from "../types.js";

export function rowToProvider(row: Pick<ProviderRow, "id" | "provider" | "label" | "region" | "created_at">) {
  return {
    id: row.id,
    provider: row.provider,
    label: row.label,
    region: row.region ?? "",
    createdAt: row.created_at,
  };
}

export function rowToDeployment(row: DeploymentRow) {
  return {
    id: row.id,
    providerId: row.provider_id ?? "",
    gitConnectionId: row.git_connection_id ?? "",
    projectId: row.project_id ?? "",
    projectName: "",
    repo: row.repo,
    branch: row.branch,
    status: row.status as DeploymentStatus,
    logs: row.logs ?? "",
    appUrl: row.app_url ?? "",
    commitHash: row.commit_hash ?? "",
    dockerImage: row.docker_image ?? "",
    deployStrategy: row.deploy_strategy ?? "managed",
    // Only the native pipeline writes `infra`, so this is "" for a Dokploy
    // deploy. Callers that know the project fill it from dokploy_servers.region
    // through resolveDeploymentRegion — see listDeployments.
    region: parseInfra(row.infra)?.region ?? "",
    triggeredBy: row.triggered_by ?? "manual",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
