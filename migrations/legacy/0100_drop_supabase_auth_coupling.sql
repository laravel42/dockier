-- Remove every dependency on Supabase's `auth` schema.
--
-- `public.users` is the whole user directory now (see 0099 and
-- services/auth/domain/email-otp.ts). What is left to undo is the plumbing that
-- assumed a second, authoritative copy of each account in `auth.users`:
--
--   1. four foreign keys pointing at `auth.users(id)`
--   2. the `profiles` table and the trigger on `auth.users` that filled it
--   3. the RLS policies and helpers built on `auth.uid()`
--   4. the `auth` schema itself
--
-- The shim that let migrations 0003-0098 replay on plain Postgres
-- (`infra/db/bootstrap-legacy-compat.sql`) is removed here as well, which is why
-- that file is bootstrap and not a numbered migration: on a fresh database it
-- creates these objects, the history uses them, and this migration takes them away.

-- ─── Guard ──────────────────────────────────────────────────────────────────
-- This migration must never run against a real Supabase database: dropping the
-- `auth` schema there destroys every account. The stub has exactly one table;
-- Supabase's has around fifteen, so the shape of the schema is the test. It also
-- refuses if any account exists only in `auth.users` (re-pointing the foreign keys
-- would leave those memberships without an owner) or if any stored user id is not
-- a UUID (the type change below would fail halfway).
DO $$
DECLARE
  auth_tables INTEGER;
  bad         INTEGER;
  uuid_re     TEXT := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
BEGIN
  SELECT count(*) INTO auth_tables FROM pg_tables WHERE schemaname = 'auth';

  IF auth_tables > 1 THEN
    RAISE EXCEPTION
      'The auth schema has % tables, so this is a real Supabase auth schema and not the compatibility stub. Refusing: dropping it would delete every account.',
      auth_tables;
  END IF;

  IF auth_tables = 1 THEN
    -- `::text` because public.users.id is TEXT and auth.users.id is UUID. That
    -- mismatch is the reason for the type change below.
    SELECT count(*) INTO bad
    FROM auth.users a
    WHERE NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = a.id::text);

    IF bad > 0 THEN
      RAISE EXCEPTION
        '% account(s) exist in auth.users but not in public.users. Copy them over first, or their memberships lose their owner.',
        bad;
    END IF;
  END IF;

  -- `::text` so the check also works once the column is already UUID, which is
  -- the state on a second run.
  SELECT count(*) INTO bad FROM public.users WHERE id::text !~ uuid_re;
  IF bad > 0 THEN
    RAISE EXCEPTION '% row(s) in public.users have an id that is not a UUID.', bad;
  END IF;

  SELECT count(*) INTO bad
  FROM public.project_activity
  WHERE user_id IS NOT NULL AND user_id::text !~ uuid_re;
  IF bad > 0 THEN
    RAISE EXCEPTION '% row(s) in project_activity have a user_id that is not a UUID.', bad;
  END IF;
END
$$;

-- ─── 1. profiles ────────────────────────────────────────────────────────────
-- Created by 0027 to receive a trigger on `auth.users`. Nothing in the product ever
-- read it; its only writer was the admin seeder, which no longer does. Dropped
-- before the type change below, because its own foreign key is on `users`.
DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
DROP FUNCTION IF EXISTS public.handle_new_user();
DROP TABLE IF EXISTS profiles;

-- ─── 2. RLS policies and helpers ────────────────────────────────────────────
-- These were defence in depth for a threat that no longer exists: Supabase
-- published a PostgREST endpoint to the internet with anon and authenticated keys,
-- so a missing policy was a leak. The database is now reached only by the backend,
-- over a private connection, as the owner role.
--
-- RLS stays ENABLED on every table with no policy at all, which denies everyone
-- except the owner. That is a stricter default than the policy set it replaces,
-- and it holds for a role that is added later and forgotten about.
--
-- This has to come before the type change below: Postgres refuses to alter a
-- column that a policy definition mentions, and `users.id` is named by three of
-- them.
-- These were defence in depth for a threat that no longer exists: Supabase
-- published a PostgREST endpoint to the internet with anon and authenticated keys,
-- so a missing policy was a leak. The database is now reached only by the backend,
-- over a private connection, as the owner role.
--
-- RLS stays ENABLED on every table with no policy at all, which denies everyone
-- except the owner. That is a stricter default than the policy set it replaces,
-- and it holds for a role that is added later and forgotten about.
DROP POLICY IF EXISTS "Members can view their organizations" ON organizations;
DROP POLICY IF EXISTS "Members can view memberships in their org" ON organization_memberships;
DROP POLICY IF EXISTS "Users can view themselves" ON users;
DROP POLICY IF EXISTS "Users can view org members" ON users;
DROP POLICY IF EXISTS "Users can update themselves" ON users;
DROP POLICY IF EXISTS "Members can view roles in their org" ON roles;
DROP POLICY IF EXISTS "Members can view pm integrations in their org" ON pm_integrations;

-- Anything 0036 or a later migration added that is not named above. Dropping by
-- name alone would leave a policy behind the moment one was added without this
-- file being updated, and a leftover policy referencing a dropped `auth.uid()`
-- makes the table unreadable rather than merely over-permissive.
DO $$
DECLARE pol RECORD;
BEGIN
  FOR pol IN
    SELECT schemaname, tablename, policyname
    FROM pg_policies
    WHERE schemaname = 'public'
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I.%I', pol.policyname, pol.schemaname, pol.tablename);
  END LOOP;
END
$$;

DROP FUNCTION IF EXISTS public.is_member_of(UUID);
DROP FUNCTION IF EXISTS public.is_member_of_text(TEXT);

-- The event trigger from 0084 enabled RLS on each new table automatically. Every
-- existing table keeps RLS on; from here a new table states it in its own
-- migration, like 0099 does, rather than relying on a trigger that is invisible
-- until it surprises someone.
DROP EVENT TRIGGER IF EXISTS ensure_rls;
DROP FUNCTION IF EXISTS public.rls_auto_enable();

-- ─── 3. One type for a user id ──────────────────────────────────────────────
-- `public.users.id` was declared TEXT by 0005 while every id it ever held came from
-- Supabase's `auth.users`, which is UUID. The two never had to agree, because the
-- foreign keys pointed at `auth.users` and never at this column. Now that they
-- point here, they must: Postgres will not reference a TEXT key from a UUID column.
--
-- UUID is the target rather than TEXT because four of the six columns involved are
-- already UUID, and because it rejects a malformed id instead of storing one.
-- Nothing changes for the application: the driver returns both as strings.
ALTER TABLE project_activity DROP CONSTRAINT IF EXISTS project_activity_user_id_fkey;

ALTER TABLE users ALTER COLUMN id TYPE UUID USING id::uuid;
ALTER TABLE project_activity ALTER COLUMN user_id TYPE UUID USING user_id::uuid;

-- ─── 4. Foreign keys now point at public.users ──────────────────────────────
-- Same columns, same delete behaviour, different target. The names are kept, so
-- anything that refers to a constraint by name still finds it.
ALTER TABLE organizations DROP CONSTRAINT IF EXISTS organizations_created_by_fkey;
ALTER TABLE organizations
  ADD CONSTRAINT organizations_created_by_fkey
  FOREIGN KEY (created_by) REFERENCES public.users(id) ON DELETE SET NULL;

-- ON DELETE CASCADE matters: `cleanUpAfterMembershipRemoval` deletes the user row
-- and relies on the memberships going with it.
ALTER TABLE organization_memberships DROP CONSTRAINT IF EXISTS organization_memberships_user_id_fkey;
ALTER TABLE organization_memberships
  ADD CONSTRAINT organization_memberships_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE workspaces DROP CONSTRAINT IF EXISTS workspaces_created_by_fkey;
ALTER TABLE workspaces
  ADD CONSTRAINT workspaces_created_by_fkey
  FOREIGN KEY (created_by) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE project_activity
  ADD CONSTRAINT project_activity_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE SET NULL;

-- ─── 5. The auth schema ─────────────────────────────────────────────────────
-- CASCADE, not RESTRICT: the stub's `auth.users` is now referenced by nothing, but
-- the guard above has already established that this is the stub and not a real
-- Supabase auth schema.
DROP SCHEMA IF EXISTS auth CASCADE;

-- ─── 6. Shim roles ──────────────────────────────────────────────────────────
-- anon, authenticated and service_role were Supabase's API roles; postgres and
-- supabase_admin were named by 0093's ALTER DEFAULT PRIVILEGES. None can log in
-- and none owns anything here. `DROP OWNED BY` first, because a role cannot be
-- dropped while any grant or default privilege still mentions it.
--
-- Each is dropped on its own and failures are tolerated: on a database where one
-- of these names belongs to something real, leaving a privilege-less role in place
-- is harmless, while failing the migration over it is not worth it.
-- A role is only touched when it both cannot log in and owns no object. That
-- matters most for `postgres`: on many Postgres installations it is the superuser
-- that owns the whole database, and `DROP OWNED BY postgres` there would destroy
-- it. Here it is a NOLOGIN shim that owns nothing, and these two conditions are
-- what tell the two apart.
DO $$
DECLARE
  role_name TEXT;
  owns      INTEGER;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'supabase_admin', 'postgres']
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name AND NOT rolcanlogin) THEN
      CONTINUE;
    END IF;

    SELECT count(*) INTO owns
    FROM pg_class c
    JOIN pg_roles r ON r.oid = c.relowner
    WHERE r.rolname = role_name;

    IF owns > 0 THEN
      RAISE NOTICE 'Left the % role in place: it owns % object(s).', role_name, owns;
      CONTINUE;
    END IF;

    -- Strip the privileges first, and separately from the drop. On a managed
    -- Postgres the owner can revoke but may not be allowed `DROP OWNED BY`, so
    -- without this a role that cannot be dropped keeps the grants 0036-0094 gave
    -- it. The role then survives with no login and no privileges, which is inert.
    EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', role_name);
    EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', role_name);
    EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM %I', role_name);
    EXECUTE format('REVOKE ALL ON SCHEMA public FROM %I', role_name);

    BEGIN
      EXECUTE format('DROP OWNED BY %I', role_name);
      EXECUTE format('DROP ROLE %I', role_name);
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'Left the % role in place, with no login and no privileges: %', role_name, SQLERRM;
    END;
  END LOOP;
END
$$;

-- ─── 7. pgcrypto ────────────────────────────────────────────────────────────
-- Requested by 0003 for `gen_random_uuid()`, which has been part of core Postgres
-- since 13. Nothing else in the schema uses a pgcrypto function, so the extension
-- is vestigial. Dropped without CASCADE on purpose: if anything did depend on it,
-- this fails loudly instead of silently removing that too.
DROP EXTENSION IF EXISTS pgcrypto;
