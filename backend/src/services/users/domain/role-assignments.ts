/**
 * Role Assignment Helpers
 *
 * Internal helpers for validating and managing role assignments
 * within the users service. Extracted from users.ts for clarity
 * and independent testability.
 */

import { dbClient } from "../../../shared/database/client.js";
import { throwOnError, type PostgrestError } from "../../../shared/database/query.js";
import { canManageRole, invalidatePermissionCache, loadRolePermissions, type ResolvedAuth } from "../../../shared/permissions/authorization.js";
import { UsersError } from "./users.js";

/**
 * Validate that a role exists in the tenant, is not soft-deleted, and that the
 * actor has sufficient hierarchy level to assign it. Returns the role row on success.
 */
export async function validateRoleAssignment(roleId: string, tenantId: string, actor: ResolvedAuth) {
  const { data: role, error } = await dbClient
    .from("roles")
    .select("id,system_key")
    .eq("id", roleId)
    .eq("organization_id", tenantId)
    .maybeSingle();
  if (error) throw new UsersError("Failed to look up role", "internal");
  if (!role) throw new UsersError("Role not found", "bad_request");
  if (!canManageRole(actor, { systemKey: role.system_key, permissions: await loadRolePermissions(role.id) })) {
    throw new UsersError("Cannot assign a role at or above your own level", "forbidden");
  }
  return role;
}

/**
 * Create the membership that records belonging to a tenant.
 *
 * `roleId` may be null: `organization_memberships.role_id` is nullable, so a member
 * with no role yet is a first-class row. It has to be, because it is now the ONLY
 * record of belonging — a user created without a role used to get no membership at
 * all and hang off `users.organization_id` instead.
 */
export async function assignRoleToUser(
  userId: string,
  tenantId: string,
  roleId: string | null,
  resolvedAuth: ResolvedAuth,
) {
  if (roleId) await validateRoleAssignment(roleId, tenantId, resolvedAuth);

  const { error: membershipError } = await dbClient.from("organization_memberships").insert({
    organization_id: tenantId,
    user_id: userId,
    role_id: roleId,
    is_owner: false,
    status: "active",
  });
  if (membershipError) {
    if (membershipError.code === "23505") throw new UsersError("User is already a member of this organization", "bad_request");
    throw new UsersError("Failed to create membership", "internal");
  }
}

export async function updateUserRole(
  userId: string,
  tenantId: string,
  roleId: string,
  resolvedAuth: ResolvedAuth,
) {
  // Check for existing membership
  const { data: targetMembership, error: membershipLookupError } = await dbClient
    .from("organization_memberships")
    .select("is_owner,role_id,roles!left(system_key)")
    .eq("organization_id", tenantId)
    .eq("user_id", userId)
    .eq("status", "active")
    .maybeSingle() as { data: { is_owner: boolean; role_id: string | null; roles: { system_key: string | null } | null } | null; error: PostgrestError | null };
  throwOnError(membershipLookupError, UsersError, { internalMsg: "Failed to look up membership" });

  // No membership in THIS tenant means the person does not belong to it, so a role
  // update must not invent one: that would pull an outsider in without consent, and
  // they could then be removed — which used to delete their whole account. The
  // roleless case this once had to special-case no longer exists, because
  // `createUser` always writes a membership.
  if (!targetMembership) {
    throw new UsersError("User not found", "not_found");
  }

  if (targetMembership.is_owner) {
    throw new UsersError("Cannot change the role of the organization owner", "forbidden");
  }
  // Never let the actor's own authority be the thing it edits. canManageRole is
  // evaluated against a cached decision, so a self-targeted change would be judged
  // by the authority the actor is in the middle of replacing — which is how a
  // demoted admin restored their own role. removeUser already refuses self-removal
  // for the same reason; an owner changing their own role is covered above.
  if (userId === resolvedAuth.userId) {
    throw new UsersError("Cannot change your own role", "forbidden");
  }

  // Prevent changing role of users at or above actor's level
  const targetCurrentSystemKey = targetMembership?.roles?.system_key ?? null;
  const targetCurrentPermissions = await loadRolePermissions(targetMembership.role_id);
  if (!canManageRole(resolvedAuth, { systemKey: targetCurrentSystemKey, permissions: targetCurrentPermissions })) {
    throw new UsersError("Cannot change the role of a user at or above your own level", "forbidden");
  }

  // Validate target role
  await validateRoleAssignment(roleId, tenantId, resolvedAuth);

  const { error: updateError } = await dbClient
    .from("organization_memberships")
    .update({ role_id: roleId })
    .eq("organization_id", tenantId)
    .eq("user_id", userId);
  if (updateError) throw new UsersError("Failed to update role assignment", "internal");
  // A downgrade must take effect on the target's next request, not after the 30 s
  // TTL: the permissions this write removes include the ones needed to undo it.
  // removeUser already does this; the role change did not.
  invalidatePermissionCache(userId, tenantId);
}
