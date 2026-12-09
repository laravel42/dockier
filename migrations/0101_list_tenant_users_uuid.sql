-- Re-type list_tenant_users after 0100 converted public.users.id to UUID.
--
-- 0094 wrote the function while users.id was TEXT: it declared `id text` and
-- compared `m.user_id::text = u.id`. After 0100 that comparison is `text = uuid`,
-- which Postgres rejects (42883), so the Users tab in Settings answered 500 on
-- every load. The cast is now unnecessary — both sides are uuid.
-- Dropped rather than replaced: the `id` column of the result changes type, and
-- CREATE OR REPLACE cannot change an existing function's return type.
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
  organization_id uuid,
  created_at timestamp without time zone,
  total_count bigint
)
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT u.id, u.email, u.name, u.avatar_url, u.country, u.language, u.timezone,
         u.organization_id, u.created_at, count(*) OVER ()
  FROM users u
  WHERE (
      u.organization_id = p_tenant
      OR EXISTS (
        SELECT 1 FROM organization_memberships m
        WHERE m.organization_id = p_tenant
          AND m.user_id = u.id
          AND m.status = 'active'
      )
    )
    AND (
      coalesce(p_search, '') = ''
      OR strpos(lower(u.name), lower(p_search)) > 0
      OR strpos(lower(u.email), lower(p_search)) > 0
    )
  ORDER BY u.created_at DESC, u.id
  LIMIT p_limit OFFSET p_offset
$$;

REVOKE EXECUTE ON FUNCTION public.list_tenant_users(uuid, text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_tenant_users(uuid, text, integer, integer) TO service_role;
