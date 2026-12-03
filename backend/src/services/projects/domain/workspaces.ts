/**
 * Workspaces — the layer between an organization (the tenant) and its projects.
 *
 * A workspace divides a tenant's projects; it is NOT a permission boundary. Every
 * member of the organization sees every workspace, so there is no membership table
 * and the permission cache is untouched. See migration 0098 for the schema rationale
 * (`workspace_id` lives on `projects` only — everything else inherits it through
 * `project_id`).
 */
import { supabaseAdmin } from "../../../shared/supabase/client.js";
import { createDomainErrorClass } from "../../../shared/supabase/errors.js";
import { throwOnError, unwrapQuery, unwrapList } from "../../../shared/supabase/query.js";
import { nowIso } from "../../../shared/utils/time.js";
import { MemoryCache } from "../../../shared/cache/memory-cache.js";
import type { TableRow } from "../../../shared/supabase/types.js";

export const WorkspacesError = createDomainErrorClass<"not_found" | "forbidden" | "bad_request" | "conflict" | "internal">("WorkspacesError");
export type WorkspacesError = InstanceType<typeof WorkspacesError>;

type WorkspaceRow = TableRow<"workspaces">;

export interface WorkspaceResponse {
  id: string;
  name: string;
  slug: string;
  isDefault: boolean;
  createdAt: string;
}

function rowToWorkspace(row: Pick<WorkspaceRow, "id" | "name" | "slug" | "is_default" | "created_at">): WorkspaceResponse {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    isDefault: row.is_default,
    createdAt: row.created_at,
  };
}

const COLUMNS = "id,name,slug,is_default,created_at";

/**
 * `workspaceId -> organizationId` and `organizationId -> defaultWorkspaceId`.
 *
 * Every request that lists or creates a project resolves a workspace, and
 * workspaces change about as often as organizations do. Without this the feature
 * would add a database round-trip to those requests for a value that is
 * effectively static. Writes invalidate their own keys; a 5 min TTL bounds how
 * long a stale entry can survive a write made by another backend instance.
 */
const workspaceCache = new MemoryCache<string>({ maxSize: 5_000 });
const CACHE_TTL_MS = 5 * 60_000;

function orgKey(tenantId: string): string {
  return `org:${tenantId}`;
}

function wsKey(workspaceId: string): string {
  return `ws:${workspaceId}`;
}

/** Drop the cached entries for one organization. Call after any workspace write. */
export function invalidateWorkspaceCache(tenantId: string, workspaceId?: string): void {
  workspaceCache.delete(orgKey(tenantId));
  if (workspaceId) workspaceCache.delete(wsKey(workspaceId));
}

/** Slug a workspace name the way `slugifyTenant` does for organizations. */
function slugify(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50);
}

export async function listWorkspaces(tenantId: string): Promise<WorkspaceResponse[]> {
  const { data, error } = await supabaseAdmin
    .from("workspaces")
    .select(COLUMNS)
    .eq("organization_id", tenantId)
    .order("created_at", { ascending: true });
  const rows = unwrapList(data, error, WorkspacesError, { internalMsg: "Failed to list workspaces" });
  return rows.map(rowToWorkspace);
}

export async function createWorkspace(params: {
  tenantId: string;
  userId: string;
  name: string;
}): Promise<WorkspaceResponse> {
  const { tenantId, userId } = params;
  const name = params.name.trim();
  if (!name) throw new WorkspacesError("Workspace name is required", "bad_request");
  const slug = slugify(name);
  if (!slug) throw new WorkspacesError("Workspace name must contain a letter or a number", "bad_request");

  const { data, error } = await supabaseAdmin
    .from("workspaces")
    .insert({ organization_id: tenantId, name, slug, created_by: userId })
    .select(COLUMNS)
    .single();
  const row = unwrapQuery(data, error, WorkspacesError, {
    internalMsg: "Failed to create workspace",
    duplicateMsg: "A workspace with this name already exists",
  });
  invalidateWorkspaceCache(tenantId);
  return rowToWorkspace(row);
}

export async function renameWorkspace(params: {
  tenantId: string;
  workspaceId: string;
  name: string;
}): Promise<WorkspaceResponse> {
  const { tenantId, workspaceId } = params;
  const name = params.name.trim();
  if (!name) throw new WorkspacesError("Workspace name is required", "bad_request");
  const slug = slugify(name);
  if (!slug) throw new WorkspacesError("Workspace name must contain a letter or a number", "bad_request");

  const { data, error } = await supabaseAdmin
    .from("workspaces")
    .update({ name, slug, updated_at: nowIso() })
    .eq("id", workspaceId)
    .eq("organization_id", tenantId)
    .select(COLUMNS)
    .single();
  const row = unwrapQuery(data, error, WorkspacesError, {
    notFoundMsg: "Workspace not found",
    internalMsg: "Failed to update workspace",
    duplicateMsg: "A workspace with this name already exists",
  });
  invalidateWorkspaceCache(tenantId, workspaceId);
  return rowToWorkspace(row);
}

/**
 * Delete a workspace. Refused while it still holds projects, and refused for the
 * default workspace.
 *
 * Not a cascade: a project owns cloud infrastructure that is only released through
 * teardown, so dropping project rows here would leave VMs, buckets and CloudFront
 * distributions billing with nothing left in the product naming them. The column's
 * ON DELETE RESTRICT makes the database agree, but the check runs first so the user
 * gets a sentence instead of a foreign-key error.
 */
export async function deleteWorkspace(params: { tenantId: string; workspaceId: string }): Promise<void> {
  const { tenantId, workspaceId } = params;
  const { data: existing, error: findError } = await supabaseAdmin
    .from("workspaces")
    .select("id,is_default")
    .eq("id", workspaceId)
    .eq("organization_id", tenantId)
    .maybeSingle();
  throwOnError(findError, WorkspacesError, { internalMsg: "Failed to delete workspace" });
  if (!existing) throw new WorkspacesError("Workspace not found", "not_found");
  if (existing.is_default) {
    throw new WorkspacesError("The default workspace cannot be deleted", "bad_request");
  }

  const { count, error: countError } = await supabaseAdmin
    .from("projects")
    .select("id", { count: "exact", head: true })
    .eq("organization_id", tenantId)
    .eq("workspace_id", workspaceId);
  throwOnError(countError, WorkspacesError, { internalMsg: "Failed to delete workspace" });
  if ((count ?? 0) > 0) {
    throw new WorkspacesError(
      `This workspace still holds ${count} project${count === 1 ? "" : "s"}. Move or delete them first.`,
      "conflict",
    );
  }

  const { error } = await supabaseAdmin
    .from("workspaces")
    .delete()
    .eq("id", workspaceId)
    .eq("organization_id", tenantId);
  throwOnError(error, WorkspacesError, { internalMsg: "Failed to delete workspace" });
  invalidateWorkspaceCache(tenantId, workspaceId);
}

/**
 * Create the organization's default workspace. Called when a tenant is created, so
 * every organization has somewhere to put a project from its first request.
 */
export async function createDefaultWorkspace(tenantId: string, userId: string): Promise<string> {
  const { data, error } = await supabaseAdmin
    .from("workspaces")
    .insert({ organization_id: tenantId, name: "Default", slug: "default", is_default: true, created_by: userId })
    .select("id")
    .single();
  const row = unwrapQuery(data, error, WorkspacesError, { internalMsg: "Failed to create default workspace" });
  invalidateWorkspaceCache(tenantId);
  return row.id;
}

/** The organization's default workspace id, or null when it has none. */
export async function getDefaultWorkspaceId(tenantId: string): Promise<string | null> {
  const cached = workspaceCache.get(orgKey(tenantId));
  if (cached) return cached;
  const { data, error } = await supabaseAdmin
    .from("workspaces")
    .select("id")
    .eq("organization_id", tenantId)
    .eq("is_default", true)
    .maybeSingle();
  throwOnError(error, WorkspacesError, { internalMsg: "Failed to resolve default workspace" });
  if (!data) return null;
  workspaceCache.set(orgKey(tenantId), data.id, CACHE_TTL_MS);
  return data.id;
}

/**
 * Assert a workspace id belongs to the tenant.
 *
 * Fails closed: an id from another organization is a 403, never a silent fallback
 * to the default workspace, or the caller would read data they did not ask for
 * and believe it was the workspace they named.
 */
export async function assertWorkspaceInTenant(workspaceId: string, tenantId: string): Promise<void> {
  const cached = workspaceCache.get(wsKey(workspaceId));
  if (cached) {
    if (cached !== tenantId) throw new WorkspacesError("Workspace not found", "forbidden");
    return;
  }
  const { data, error } = await supabaseAdmin
    .from("workspaces")
    .select("organization_id")
    .eq("id", workspaceId)
    .maybeSingle();
  throwOnError(error, WorkspacesError, { internalMsg: "Failed to verify workspace" });
  if (!data) throw new WorkspacesError("Workspace not found", "not_found");
  workspaceCache.set(wsKey(workspaceId), data.organization_id, CACHE_TTL_MS);
  if (data.organization_id !== tenantId) throw new WorkspacesError("Workspace not found", "forbidden");
}
