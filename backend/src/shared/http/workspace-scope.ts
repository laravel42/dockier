/**
 * Active-workspace resolution.
 *
 * The frontend sends the workspace the user has selected in `X-Workspace-Id`
 * (set once in `frontend/src/services/request.ts`, next to the Authorization
 * header). A header rather than a JWT claim: the workspace can change several
 * times a session, and putting it in the token would mean re-signing on every
 * switch, two browser tabs could not sit in different workspaces, and a token
 * would stay valid naming a workspace that has been deleted.
 *
 * Only the routes that list or create projects call this — a workspace is not a
 * permission boundary (every member of the tenant sees every workspace), so
 * routes that already name a `:projectId` authorize by organization exactly as
 * before and derive the workspace from the project row.
 */
import type { FastifyRequest } from "fastify";
import { getAuth } from "../auth/auth.js";
import { assertWorkspaceInTenant, getDefaultWorkspaceId } from "../../services/projects/domain/workspaces.js";

export const WORKSPACE_HEADER = "x-workspace-id";

/**
 * The workspace this request acts in: the header when present and owned by the
 * tenant, otherwise the organization's default workspace.
 *
 * Throws 403 when the header names a workspace of another organization. The
 * fallback covers a client that predates the header and `curl`; it never
 * substitutes a different workspace for one the caller actually named.
 *
 * Returns null only for an organization with no workspace row at all, which the
 * 0098 backfill rules out for existing tenants and `createTenant` rules out for
 * new ones. Callers treat null as "do not filter", so a tenant that somehow has
 * none still sees its projects.
 */
export async function resolveWorkspaceId(request: FastifyRequest): Promise<string | null> {
  const auth = getAuth(request);
  const header = request.headers[WORKSPACE_HEADER];
  const requested = Array.isArray(header) ? header[0] : header;
  if (requested) {
    await assertWorkspaceInTenant(requested, auth.tenantId);
    return requested;
  }
  return getDefaultWorkspaceId(auth.tenantId);
}
