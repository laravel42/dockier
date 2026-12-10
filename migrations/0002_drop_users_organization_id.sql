-- Drop users.organization_id: one record of belonging, not two.
--
-- The column did two unrelated jobs under one name.
--
--   1. "The organization this person last signed in to." Written by
--      provisionSession, createUser, the membership cleanup and seed-admin —
--      and read by NOTHING to restore that choice. Sign-in picks the oldest
--      membership, not this column, and the frontend never reads the
--      `tenantId` it produced. Pure write.
--
--   2. A stand-in for a membership row, because `createUser` only created one
--      when a role was supplied. That made it a second, parallel test of
--      whether somebody belongs to a tenant: `isTenantMember`, `removeUser`
--      and `updateUserRole` each had to check membership OR this column, and
--      the RPC below had to UNION them.
--
-- Two tests of the same fact is the bug factory. `removeUser` once checked only
-- the membership table and so answered 404 "User is not a member of this
-- organization" for exactly the rows this RPC had just listed, making those
-- people unremovable from the UI. Any new query about users could reintroduce
-- that by remembering one test and forgetting the other.
--
-- `createUser` now always writes a membership, with `role_id` NULL when no role
-- was given — `organization_memberships.role_id` is nullable and its FK is
-- ON DELETE SET NULL, so a roleless member was always representable. Job 2 has
-- nothing left to cover and job 1 was never read.
--
-- ORDER OF DEPLOY: ship the backend that no longer selects this column BEFORE
-- applying this migration, the reverse of the usual migrate-first order. A
-- running instance that still asks for `organization_id` gets a PostgREST
-- schema-cache error on every user query.

BEGIN;

-- 1. Preserve the linkage the column carried. Anyone attached to a tenant by it
--    alone becomes a real member with no role, which is what they effectively
--    were. Status 'active' matches what `isTenantMember` and the RPC accepted.
--    `created_at` comes from the user row so the history is not rewritten to today.
INSERT INTO organization_memberships (organization_id, user_id, role_id, is_owner, status, created_at)
SELECT u.organization_id, u.id, NULL, false, 'active', u.created_at
FROM users u
WHERE u.organization_id IS NOT NULL
  AND EXISTS (SELECT 1 FROM organizations o WHERE o.id = u.organization_id)
  AND NOT EXISTS (
    SELECT 1 FROM organization_memberships m
    WHERE m.user_id = u.id AND m.organization_id = u.organization_id
  )
ON CONFLICT (organization_id, user_id) DO NOTHING;

-- 2. The RPC loses the OR and the `organization_id` it returned. The argument list
--    is unchanged, so the caller is untouched — but the RETURNS TABLE shape is not,
--    and `CREATE OR REPLACE` refuses to change a function's return type
--    ("cannot change return type of existing function"). It has to be dropped
--    first, which is safe here because the drop and the create share this
--    transaction: no window exists where the function is missing.
DROP FUNCTION IF EXISTS public.list_tenant_users(uuid, text, integer, integer);

CREATE FUNCTION public.list_tenant_users(
  p_tenant uuid,
  p_search text,
  p_limit integer,
  p_offset integer
)
RETURNS TABLE (
  id uuid,
  email text,
  name text,
  avatar_url text,
  country text,
  language text,
  timezone text,
  created_at timestamp without time zone,
  total_count bigint
)
LANGUAGE sql
STABLE
SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT u.id, u.email, u.name, u.avatar_url, u.country, u.language, u.timezone,
         u.created_at, count(*) OVER ()
  FROM users u
  WHERE EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = p_tenant
        AND m.user_id = u.id
        AND m.status = 'active'
    )
    AND (
      coalesce(p_search, '') = ''
      OR strpos(lower(u.name), lower(p_search)) > 0
      OR strpos(lower(u.email), lower(p_search)) > 0
    )
  ORDER BY u.created_at DESC, u.id
  LIMIT p_limit OFFSET p_offset
$function$;

-- 3. The column itself. Dropped last, so steps 1 and 2 can still read it and the
--    whole thing rolls back together if either fails.
ALTER TABLE users DROP COLUMN organization_id;

COMMIT;
