/**
 * Which region to report for a deployment.
 *
 * Two sources record one, and neither covers every deploy:
 *
 *  - `deployments.infra.region` is per-deployment and exact, but only the
 *    native pipeline writes `infra`, so it is absent for every Dokploy deploy —
 *    which is the active path.
 *  - `dokploy_servers.region` (migration 0096) is the region the project's VM
 *    actually runs in, and is the only record of the wizard's per-deploy choice
 *    on the Dokploy path. It is one row per project, overwritten on
 *    re-provision, so it describes the CURRENT server rather than a given
 *    deployment.
 *
 * Hence the order: the deployment's own value wins when it has one, and the
 * project's server only fills the gap.
 *
 * shortcut: on the Dokploy path every deployment of a project reports the
 * current server's region, so a deploy from before a region change reads as if
 * it ran in the new one. Upgrade by recording the chosen region on the
 * deployment row when there is a reason to trust deploy history that far back.
 *
 * Pure on purpose: no Supabase import, so the rules are testable without
 * initialising config (see AGENTS.md on backend unit tests).
 */
export function resolveDeploymentRegion(
  deploymentRegion: string | null | undefined,
  projectServerRegion: string | null | undefined,
): string {
  return deploymentRegion || projectServerRegion || "";
}
