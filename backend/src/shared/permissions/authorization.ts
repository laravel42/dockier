/**
 * Authorization Middleware & Helpers
 *
 * Provides permission-based access control that resolves permissions
 * from the user's role at request time (not from JWT claims).
 */

import fp from "fastify-plugin";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { dbClient } from "../database/client.js";
import { getAuth } from "../auth/auth.js";
import { markGuard } from "../http/api-security.js";
import { ALL_PERMISSIONS, type PermissionKey } from "./constants.js";
import { getHierarchyLevel } from "./role-templates.js";
import { MemoryCache } from "../cache/memory-cache.js";
import { DomainError } from "../database/errors.js";

export interface ResolvedAuth {
  userId: string;
  email: string;
  tenantId: string;
  roleId: string;
  systemKey: string | null;
  permissions: PermissionKey[];
  isOwner: boolean;
  hierarchyLevel: number;
}

declare module "fastify" {
  interface FastifyRequest {
    resolvedAuth?: ResolvedAuth;
  }

  interface FastifyInstance {
    requirePermission: (...permissions: PermissionKey[]) => (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    requireOwner: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

/**
 * In-memory cache for permission resolution.
 * Key: `${userId}:${tenantId}`, TTL: 30s so role changes propagate quickly.
 */
const permissionCache = new MemoryCache<ResolvedAuth>({ maxSize: 5_000, sweepIntervalMs: 60_000 });
const CACHE_TTL_MS = 30_000;

/**
 * In-flight resolution map (singleflight pattern).
 *
 * When multiple concurrent requests miss the cache for the same user+tenant,
 * they all await the same Promise instead of each firing independent DB queries.
 * This prevents thundering herd on cache expiry under burst traffic.
 *
 * Entries are removed as soon as the Promise settles (success or failure),
 * so subsequent requests after resolution will hit the warm cache.
 */
const inflight = new Map<string, Promise<ResolvedAuth | null>>();

/**
 * Per-tenant generation counter, bumped by every invalidation.
 *
 * Deleting a cache key is not enough on its own: a resolution that started before
 * the revoking write is still in flight and would cache its pre-write answer for a
 * further 30 s. The resolver captures the generation before it reads the database
 * and refuses to cache a result whose generation has moved on.
 */
const cacheGeneration = new Map<string, number>();

function generationOf(tenantId: string): number {
  return cacheGeneration.get(tenantId) ?? 0;
}

function bumpGeneration(tenantId: string): void {
  cacheGeneration.set(tenantId, generationOf(tenantId) + 1);
}

export function invalidatePermissionCache(userId: string, tenantId: string): void {
  permissionCache.delete(`${userId}:${tenantId}`);
  bumpGeneration(tenantId);
}

/**
 * Drop every cached decision for one organization.
 *
 * Needed for writes that reduce authority without naming a user: editing a role's
 * permissions or deleting a role revokes authority for every member holding it,
 * and the cache is keyed per user, so there is no single key to delete. Until this
 * existed, a stripped permission stayed usable for the rest of the 30 s TTL — long
 * enough for the holder to undo the change that removed it.
 *
 * Scoped to the tenant on purpose: clear() would also evict unrelated
 * organizations and turn a role edit into a platform-wide cache stampede.
 */
export function invalidateTenantPermissionCache(tenantId: string): void {
  const suffix = `:${tenantId}`;
  permissionCache.deleteMatching((key) => key.endsWith(suffix));
  bumpGeneration(tenantId);
}

export function clearPermissionCache(): void {
  permissionCache.clear();
  inflight.clear();
  cacheGeneration.clear();
}

export function destroyPermissionCache(): void {
  permissionCache.destroy();
  inflight.clear();
}

/**
 * Resolve the full auth context for a user in a tenant.
 *
 * Uses a three-tier resolution strategy:
 * 1. Return from cache if available (hot path, ~0ms)
 * 2. Join an in-flight resolution if one is already running for this key (singleflight)
 * 3. Start a new resolution with a 5s timeout and populate both the inflight map and cache
 *
 * The singleflight pattern prevents thundering herd: when the cache expires
 * and 50 concurrent requests arrive for the same user, only ONE DB round-trip
 * fires — all others await the same Promise.
 */
async function resolvePermissions(userId: string, tenantId: string, email: string): Promise<ResolvedAuth | null> {
  const cacheKey = `${userId}:${tenantId}`;

  // 1. Cache hit — fast path
  const cached = permissionCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  // 2. Singleflight — join existing in-flight resolution
  const existing = inflight.get(cacheKey);
  if (existing) {
    return existing;
  }

  // 3. Start new resolution with a timeout that is properly cleaned up.
  // Capture the tenant's cache generation first: if an authority-reducing write
  // lands while this read is in flight, the result below must not be cached.
  const startedAtGeneration = generationOf(tenantId);

  /**
   * Generous on purpose, and it has to be.
   *
   * This resolution is two sequential steps (membership, then role and its
   * permissions in parallel), and each one is a PostgREST request that PostgREST
   * itself turns into several statements against Postgres — a transaction, a
   * `SET LOCAL role`, the query, a commit. When PostgREST and the database are in
   * the same region those round trips are about a millisecond each. When they are
   * not, they are not: measured from a development machine with the backend and
   * PostgREST local and Neon in Frankfurt, one PostgREST request takes ~800 ms, so
   * a resolution takes ~1.6 s and three of them in a row exceeded the 5 s this
   * used to allow. The old 5 s was fine with Supabase only because its PostgREST
   * sat next to its database: there was ONE transatlantic hop, not five.
   *
   * The timeout exists to stop a request hanging forever, not to enforce a
   * latency budget, so it is set where only a genuinely stuck query trips it.
   * Nothing waits on it often: the result is cached per user and tenant for
   * {@link CACHE_TTL_MS}, and concurrent callers share one in-flight resolution.
   */
  const RESOLVE_TIMEOUT_MS = 20_000;

  // There is deliberately no `catch` turning a failure into `null` here.
  //
  // There used to be, and it was the other half of the bug described on
  // `throwIfUnavailable`: `null` is the answer "not a member of this tenant", which
  // `requirePermission` reports as 403. So a timeout, a dropped connection or an
  // unreachable PostgREST all told the user they had been removed from their own
  // organization. Letting the rejection through makes it the 503 it is, and
  // concurrent callers joined to this same promise get the same honest answer.
  const promise = (async (): Promise<ResolvedAuth | null> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        resolvePermissionsFromDb(userId, tenantId, email),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new DomainError(
                  "The permission check timed out. Try again in a moment.",
                  "service_unavailable",
                  undefined,
                  { operation: "resolvePermissions:timeout" },
                ),
              ),
            RESOLVE_TIMEOUT_MS,
          );
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  })();

  inflight.set(cacheKey, promise);

  try {
    const result = await promise;
    if (result && generationOf(tenantId) === startedAtGeneration) {
      permissionCache.set(cacheKey, result, CACHE_TTL_MS);
    }
    return result;
  } finally {
    inflight.delete(cacheKey);
  }
}

/**
 * Perform the actual DB queries for permission resolution.
 * Separated from resolvePermissions to keep the timeout wrapper clean.
 *
 * ─── Required Database Indexes ─────────────────────────────────────
 *
 * These queries run on EVERY authenticated request (before cache hit).
 * Without proper indexes, they degrade to sequential scans under load.
 *
 * organization_memberships (migration 0004):
 *   - idx_org_memberships_org_user ON (organization_id, user_id)
 *     Used by Query 1 — membership lookup by org + user.
 *
 * roles (migration 0008):
 *   - PRIMARY KEY on (id)
 *     Used by Query 2a — role lookup by ID.
 *   - idx_roles_org ON (organization_id)
 *     Supports the .eq("organization_id", tenantId) filter.
 *
 * role_permissions (migration 0035):
 *   - idx_role_permissions_role ON (role_id)
 *     Used by Query 2b — permission lookup by role.
 *
 * If adding a new query to this function, document its index dependency here.
 * ───────────────────────────────────────────────────────────────────
 */
/**
 * A failed query is NOT an answer about membership.
 *
 * Every read below used to collapse `error` into the same `null` that means "this
 * user is not a member", and `requirePermission` turns `null` into
 * `403 No active membership in this organization`. So any transient database
 * failure told the user they had been removed from their own organization — and
 * they would reasonably believe it, because the message is specific and certain.
 *
 * It is not hypothetical. PostgREST drops its Neon connection when the pooler
 * recycles it (`SSL connection has been closed unexpectedly`) and takes a few
 * seconds to reconnect and reload its schema cache; every request in that window
 * answered 403. Raising `service_unavailable` makes it a 503, which is both true
 * and retryable.
 */
function throwIfUnavailable(error: { message: string } | null, what: string): void {
  if (!error) return;
  throw new DomainError(
    "The database is temporarily unavailable. Try again in a moment.",
    "service_unavailable",
    error,
    { operation: `resolvePermissions:${what}` },
  );
}

async function resolvePermissionsFromDb(userId: string, tenantId: string, email: string): Promise<ResolvedAuth | null> {
  // Query 1: Fetch membership (validates user belongs to tenant and is active)
  const { data: membership, error: membershipError } = await dbClient
    .from("organization_memberships")
    .select("role_id, is_owner, status")
    .eq("organization_id", tenantId)
    .eq("user_id", userId)
    .eq("status", "active")
    .maybeSingle();

  throwIfUnavailable(membershipError, "membership");
  // No row, no error: the user really is not an active member of this tenant.
  if (!membership) return null;

  const roleId = membership.role_id;
  if (!roleId) return null;

  // Query 2: Fetch role + permissions in parallel (2 queries → 1 round-trip)
  const [roleResult, permResult] = await Promise.all([
    dbClient
      .from("roles")
      .select("id, system_key")
      .eq("id", roleId)
      .eq("organization_id", tenantId)
      .maybeSingle(),
    dbClient
      .from("role_permissions")
      .select("permission_id")
      .eq("role_id", roleId),
  ]);

  throwIfUnavailable(roleResult.error, "role");
  throwIfUnavailable(permResult.error, "permissions");
  if (!roleResult.data) return null;

  const role = roleResult.data;
  const permissions = (permResult.data ?? []).map((rp) => rp.permission_id as PermissionKey);

  return {
    userId,
    email,
    tenantId,
    roleId: role.id,
    systemKey: role.system_key ?? null,
    // The owner holds every permission whatever the role says. The role is editable (an
    // Admin with role:manage can strip it), and an owner who could be locked out of their
    // own organization could not repair it: role editing itself needs role:manage.
    permissions: membership.is_owner ? [...ALL_PERMISSIONS] : permissions,
    isOwner: membership.is_owner ?? false,
    hierarchyLevel: getHierarchyLevel(role.system_key ?? null),
  };
}

/**
 * Check if a user has ALL of the specified permissions.
 */
export function hasPermissions(resolved: ResolvedAuth, required: PermissionKey[]): boolean {
  return required.every((p) => resolved.permissions.includes(p));
}

/**
 * Check if a user can assign a set of permissions.
 * Users cannot assign critical permissions they don't possess.
 */
/**
 * The `requirePermission` check for routes that cannot use the preHandler: a
 * WebSocket authenticates from its query string, after the upgrade. Same cached
 * resolution, so a member without the permission is refused the same way.
 */
export async function authHasPermissions(
  auth: { userId: string; tenantId: string; email: string },
  required: PermissionKey[],
): Promise<boolean> {
  const resolved = await resolvePermissions(auth.userId, auth.tenantId, auth.email);
  return resolved !== null && hasPermissions(resolved, required);
}
/** A role as the escalation check sees it: its system key and its permission ids. */
export interface ManagedRole {
  systemKey: string | null;
  permissions: readonly string[];
}
/**
 * Whether an actor may assign, edit, delete or act on holders of a role: at
 * their own hierarchy level or below AND holding every permission of it.
 *
 * The level alone was not enough: custom roles have no level (Infinity), so a
 * custom role with user:manage could hand out or remove any custom role,
 * including one with more permissions than its own. Creating and editing roles
 * already required holding the permissions (roles.ts); this closes assignment.
 */
export function canManageRole(actor: ResolvedAuth, target: ManagedRole): boolean {
  if (actor.isOwner) return true;
  if (actor.hierarchyLevel > getHierarchyLevel(target.systemKey)) return false;
  return target.permissions.every((p) => actor.permissions.includes(p as PermissionKey));
}
/** Permission ids of a role, for canManageRole. No role (a member without one) has none. */
export async function loadRolePermissions(roleId: string | null): Promise<string[]> {
  if (!roleId) return [];
  const { data, error } = await dbClient.from("role_permissions").select("permission_id").eq("role_id", roleId);
  if (error) throw new Error("Failed to load role permissions");
  return (data ?? []).map((row) => row.permission_id);
}

export const authorizationPlugin = fp(async (app: FastifyInstance) => {
  /**
   * Middleware factory: requires the authenticated user to have ALL specified permissions.
   */
  app.decorate("requirePermission", (...permissions: PermissionKey[]) => {
    // The permissions travel with the guard so the OpenAPI document can name
    // them per route (`x-required-permissions`) — see http/api-security.ts.
    return markGuard(async (request: FastifyRequest, reply: FastifyReply) => {
      // First ensure the user is authenticated
      await app.requireAuth(request, reply);
      if (reply.sent) return;

      const auth = getAuth(request);
      const resolved = await resolvePermissions(auth.userId, auth.tenantId, auth.email);

      if (!resolved) {
        return reply.forbidden("No active membership in this organization");
      }

      request.resolvedAuth = resolved;

      if (!hasPermissions(resolved, permissions)) {
        return reply.forbidden("Insufficient permissions");
      }
    }, { scheme: "bearerAuth", requires: permissions });
  });

  /**
   * Middleware: requires the user to be the Owner of the organization.
   * Used for critical actions: organization.delete, ownership.transfer, billing.manage.
   */
  app.decorate("requireOwner", markGuard(async (request: FastifyRequest, reply: FastifyReply) => {
    await app.requireAuth(request, reply);
    if (reply.sent) return;

    const auth = getAuth(request);
    const resolved = await resolvePermissions(auth.userId, auth.tenantId, auth.email);

    if (!resolved) {
      return reply.forbidden("No active membership in this organization");
    }

    request.resolvedAuth = resolved;

    if (!resolved.isOwner) {
      return reply.forbidden("Organization owner access required");
    }
    // Not a permission key: no role can hold owner-only capabilities, which is
    // why it reads as a phrase in the document rather than a `resource:action`.
  }, { scheme: "bearerAuth", requires: ["organization owner"] }));
});
