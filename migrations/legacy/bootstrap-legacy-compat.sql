-- Legacy compatibility shims, applied ONCE before the migration history replays.
--
-- Migrations 0003-0098 were written against Supabase and reference three roles
-- (anon, authenticated, service_role) and two objects from its `auth` schema
-- (`auth.users` and `auth.uid()`). Those migrations are already applied in
-- shared environments, so by this repo's own convention they must not be
-- edited -- which means a fresh database still has to be able to replay them.
--
-- This file provides the minimum surface they touch so the replay succeeds on
-- any plain Postgres. It is NOT a numbered migration and is NOT part of the
-- ledger: it is bootstrap, run by `infra/setup-external-db.sh` before the
-- first migration.
--
-- The shims are removed again by the numbered migration that re-points the
-- foreign keys at `public.users` and drops the RLS policies. On a database
-- that replays the whole history, this file creates them and that migration
-- drops them, in that order. Nothing in the running product depends on them.

-- ─── Roles ──────────────────────────────────────────────────────────────────
-- Grant/revoke targets only. NOLOGIN: nothing ever connects as these, and the
-- product's own authorization lives in the `roles`/`permissions` tables.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN NOINHERIT;
  END IF;
  -- Supabase's table owner, named literally in 0093's ALTER DEFAULT PRIVILEGES.
  -- Outside Supabase it owns nothing, so those statements become no-ops; the role
  -- exists only so the statement parses. The real owner here is whoever runs the
  -- migrations, and the equivalent hardening for it is applied by the migration
  -- that removes these shims.
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
    CREATE ROLE postgres NOLOGIN NOINHERIT;
  END IF;
  -- Named by 0093 inside an exception handler, so its absence is already tolerated.
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_admin') THEN
    CREATE ROLE supabase_admin NOLOGIN NOINHERIT;
  END IF;

  -- ALTER DEFAULT PRIVILEGES FOR ROLE <r> requires membership in <r>. On Supabase
  -- the migration role already was postgres; here it is whoever runs this file, so
  -- grant it membership in both shims. They are NOLOGIN and hold no privileges of
  -- their own, so the membership confers nothing and disappears with them.
  EXECUTE format('GRANT postgres TO %I', current_user);
  EXECUTE format('GRANT supabase_admin TO %I', current_user);
END
$$;

-- ─── auth.users ─────────────────────────────────────────────────────────────
-- Four tables reference this as a foreign key (organizations.created_by,
-- organization_memberships.user_id, profiles.id, workspaces.created_by) and
-- migration 0027 hangs a trigger off it. Only the columns those migrations
-- actually name are declared.
CREATE SCHEMA IF NOT EXISTS auth;

CREATE TABLE IF NOT EXISTS auth.users (
  id UUID PRIMARY KEY,
  email TEXT,
  raw_user_meta_data JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ─── auth.uid() ─────────────────────────────────────────────────────────────
-- Read by the RLS helpers and policies in 0036. Returns NULL here: no request
-- ever reaches Postgres carrying an end user's identity, because the backend is
-- the only client and connects as the owner role. A NULL therefore makes every
-- one of those policies deny, which is the correct answer for a role that is
-- not the backend's.
CREATE OR REPLACE FUNCTION auth.uid()
RETURNS UUID
LANGUAGE sql
STABLE
AS $$
  SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;
$$;
