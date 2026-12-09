-- Baseline: the whole schema as of migration 0101, in one file.
--
-- Migrations 0003-0101 built this schema over two years and are kept, unapplied,
-- in `migrations/legacy/` as the historical record. They are no longer replayed:
-- most of their statements were later undone (columns added then dropped, the
-- Supabase `auth` coupling added then removed), and replaying them needed a
-- `bootstrap-legacy-compat.sql` that invented a fake `auth` schema and four
-- Supabase roles just so 0100 could delete them again. A fresh database gets this
-- file instead and reaches the same schema in one step.
--
-- Generated with pg_dump 18.7 from a database built by replaying the full history
-- on an empty Postgres 18, so it is the history's own output and not a hand copy.
-- To regenerate after a schema change (normally unnecessary — new changes are new
-- numbered migrations):
--
--   pg_dump "$MIGRATE_URL" --schema-only --no-owner --schema=public \
--     | sed -e '/^\\restrict/d' -e '/^\\unrestrict/d' > migrations/0000_baseline.sql
--
-- Two edits over the raw pg_dump output, both deliberate:
--   * `\restrict` / `\unrestrict` removed: psql 18 meta-commands that a psql 16
--     or 17 client fails on, and this file is applied by whatever psql the
--     operator has.
--   * `CREATE SCHEMA public` removed: every database already has it, and the
--     statement would fail.
--
-- There is no seed data to carry: replaying the history leaves every table empty
-- (0065's `quality_gates` row was the only seed, and 0081 dropped that table).
-- Role grants are absent for the same reason — 0100 dropped the Supabase roles,
-- and PostgREST connects as the schema owner (`POSTGREST_ROLE`).

--
-- PostgreSQL database dump
--


-- Dumped from database version 18.7
-- Dumped by pg_dump version 18.7

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: actionable_finding_counts(text[]); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.actionable_finding_counts(p_scan_ids text[]) RETURNS TABLE(scan_id text, counts jsonb, distinct_files bigint)
    LANGUAGE sql STABLE
    SET search_path TO 'public', 'pg_temp'
    AS $$
  WITH actionable AS (
    SELECT f.scan_id, f.rule_id, f.severity, f.file_path
    FROM findings f
    WHERE f.scan_id = ANY(p_scan_ids)
      AND f.suppressed_by_llm = false
      AND f.rule_id NOT LIKE 'sensitive-data.%'
  ),
  grouped AS (
    SELECT a.scan_id, a.rule_id, a.severity, count(*) AS n
    FROM actionable a
    GROUP BY a.scan_id, a.rule_id, a.severity
  )
  SELECT
    g.scan_id,
    jsonb_agg(jsonb_build_object('rule_id', g.rule_id, 'severity', g.severity, 'n', g.n)),
    (SELECT count(DISTINCT a.file_path) FROM actionable a WHERE a.scan_id = g.scan_id AND a.file_path <> '')
  FROM grouped g
  GROUP BY g.scan_id;
$$;


--
-- Name: append_deployment_log(text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.append_deployment_log(p_deployment_id text, p_line text) RETURNS void
    LANGUAGE sql
    SET search_path TO 'public', 'pg_temp'
    AS $$
  UPDATE deployments
  SET logs = COALESCE(logs, '') || p_line || E'\n'
  WHERE id = p_deployment_id;
$$;


--
-- Name: latest_scans_for_projects(text, text[]); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.latest_scans_for_projects(p_organization_id text, p_project_ids text[]) RETURNS TABLE(project_id text, scan_count bigint, latest jsonb, latest_completed jsonb)
    LANGUAGE sql STABLE
    SET search_path TO 'public', 'pg_temp'
    AS $$
  SELECT
    p.id,
    (SELECT count(*) FROM scans s
      WHERE s.organization_id = p_organization_id AND s.project_id = p.id),
    (SELECT to_jsonb(s) FROM scans s
      WHERE s.organization_id = p_organization_id AND s.project_id = p.id
      ORDER BY s.updated_at DESC LIMIT 1),
    (SELECT to_jsonb(s) FROM scans s
      WHERE s.organization_id = p_organization_id AND s.project_id = p.id AND s.status = 'completed'
      ORDER BY s.updated_at DESC LIMIT 1)
  FROM unnest(p_project_ids) AS p(id);
$$;


--
-- Name: list_tenant_users(uuid, text, integer, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.list_tenant_users(p_tenant uuid, p_search text, p_limit integer, p_offset integer) RETURNS TABLE(id uuid, email text, name text, avatar_url text, country text, language text, timezone text, organization_id uuid, created_at timestamp without time zone, total_count bigint)
    LANGUAGE sql STABLE
    SET search_path TO 'public', 'pg_temp'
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


--
-- Name: open_findings_total(text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.open_findings_total(p_organization_id text) RETURNS bigint
    LANGUAGE sql STABLE
    SET search_path TO 'public', 'pg_temp'
    AS $$
  WITH latest AS (
    SELECT DISTINCT ON (s.project_id) s.id
    FROM scans s
    WHERE s.organization_id = p_organization_id AND s.status = 'completed'
    ORDER BY s.project_id, s.updated_at DESC
  )
  SELECT count(*)
  FROM latest l
  JOIN findings f ON f.scan_id = l.id
  WHERE f.suppressed_by_llm = false
    AND f.rule_id NOT LIKE 'sensitive-data.%';
$$;


--
-- Name: replace_role_permissions(text, text[]); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.replace_role_permissions(_role_id text, _permission_ids text[]) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
BEGIN
  -- Delete all existing permissions for this role
  DELETE FROM role_permissions WHERE role_id = _role_id;

  -- Insert new permissions
  IF array_length(_permission_ids, 1) > 0 THEN
    INSERT INTO role_permissions (role_id, permission_id)
    SELECT _role_id, unnest(_permission_ids);
  END IF;

  RETURN true;
END;
$$;


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: project_tags; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.project_tags (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    name text NOT NULL,
    color text DEFAULT '#3b82f6'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: set_project_tags(uuid, text, uuid[]); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.set_project_tags(p_organization_id uuid, p_project_id text, p_tag_ids uuid[]) RETURNS SETOF public.project_tags
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
DECLARE
  v_valid_count INT;
  v_expected_count INT;
BEGIN
  v_expected_count := array_length(p_tag_ids, 1);

  -- If no tags provided, just delete all and return empty
  IF v_expected_count IS NULL OR v_expected_count = 0 THEN
    DELETE FROM project_tag_assignments
    WHERE organization_id = p_organization_id
      AND project_id = p_project_id;
    RETURN;
  END IF;

  -- Verify all tag IDs belong to this organization
  SELECT count(*) INTO v_valid_count
  FROM project_tags
  WHERE id = ANY(p_tag_ids)
    AND organization_id = p_organization_id;

  IF v_valid_count <> v_expected_count THEN
    RAISE EXCEPTION 'One or more tags not found'
      USING ERRCODE = 'P0002'; -- no_data_found
  END IF;

  -- Delete existing assignments
  DELETE FROM project_tag_assignments
  WHERE organization_id = p_organization_id
    AND project_id = p_project_id;

  -- Insert new assignments
  INSERT INTO project_tag_assignments (organization_id, project_id, tag_id)
  SELECT p_organization_id, p_project_id, unnest(p_tag_ids)
  ON CONFLICT (project_id, tag_id) DO NOTHING;

  -- Return the assigned tags
  RETURN QUERY
  SELECT pt.*
  FROM project_tags pt
  WHERE pt.id = ANY(p_tag_ids)
    AND pt.organization_id = p_organization_id
  ORDER BY pt.name ASC;
END;
$$;


--
-- Name: transfer_ownership(uuid, uuid, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.transfer_ownership(_organization_id uuid, _current_owner_id uuid, _new_owner_id uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
BEGIN
  -- Remove owner flag from current owner
  UPDATE organization_memberships
  SET is_owner = false
  WHERE organization_id = _organization_id
    AND user_id = _current_owner_id
    AND is_owner = true;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Current user is not the owner of this organization';
  END IF;

  -- Set owner flag on new owner
  UPDATE organization_memberships
  SET is_owner = true
  WHERE organization_id = _organization_id
    AND user_id = _new_owner_id
    AND status = 'active';

  IF NOT FOUND THEN
    -- Rollback: restore current owner since target wasn't found
    UPDATE organization_memberships
    SET is_owner = true
    WHERE organization_id = _organization_id
      AND user_id = _current_owner_id;
    RAISE EXCEPTION 'Target user is not an active member of this organization';
  END IF;

  RETURN true;
END;
$$;


--
-- Name: analysis_cache; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.analysis_cache (
    id text NOT NULL,
    organization_id text DEFAULT ''::text NOT NULL,
    project_id text DEFAULT ''::text,
    repo text NOT NULL,
    branch text NOT NULL,
    commit_sha text NOT NULL,
    result jsonb NOT NULL,
    created_at timestamp without time zone DEFAULT now() NOT NULL
);


--
-- Name: background_processes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.background_processes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    project_id text NOT NULL,
    name text DEFAULT ''::text NOT NULL,
    type text DEFAULT 'queue_worker'::text NOT NULL,
    command text NOT NULL,
    status text DEFAULT 'stopped'::text NOT NULL,
    runtime text DEFAULT 'node'::text NOT NULL,
    runtime_version text,
    connection text,
    num_processes integer DEFAULT 1 NOT NULL,
    queue text,
    backoff integer DEFAULT 0 NOT NULL,
    sleep integer DEFAULT 3 NOT NULL,
    rest integer DEFAULT 0 NOT NULL,
    timeout integer DEFAULT 60 NOT NULL,
    tries integer DEFAULT 1 NOT NULL,
    memory integer DEFAULT 128 NOT NULL,
    env text,
    force boolean DEFAULT false NOT NULL,
    working_directory text,
    graceful_shutdown integer DEFAULT 15 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT background_processes_status_check CHECK ((status = ANY (ARRAY['running'::text, 'stopped'::text, 'errored'::text]))),
    CONSTRAINT background_processes_type_check CHECK ((type = ANY (ARRAY['queue_worker'::text, 'custom'::text])))
);


--
-- Name: commands; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.commands (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    project_id text NOT NULL,
    user_id uuid NOT NULL,
    command text NOT NULL,
    status text DEFAULT 'running'::text NOT NULL,
    output text DEFAULT ''::text NOT NULL,
    started_at timestamp without time zone DEFAULT now() NOT NULL,
    finished_at timestamp without time zone,
    created_at timestamp without time zone DEFAULT now() NOT NULL,
    CONSTRAINT commands_command_check CHECK ((char_length(command) <= 2000)),
    CONSTRAINT commands_status_check CHECK ((status = ANY (ARRAY['running'::text, 'finished'::text, 'failed'::text, 'timed_out'::text])))
);


--
-- Name: custom_rule_overrides; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.custom_rule_overrides (
    id text NOT NULL,
    organization_id text NOT NULL,
    rule_id text NOT NULL,
    enabled boolean NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: custom_rules; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.custom_rules (
    id text NOT NULL,
    organization_id text DEFAULT ''::text NOT NULL,
    rule_id text NOT NULL,
    severity text DEFAULT 'warning'::text NOT NULL,
    message text NOT NULL,
    pattern text NOT NULL,
    extensions text[] DEFAULT '{}'::text[] NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    type text DEFAULT 'custom'::text NOT NULL,
    yaml_content text DEFAULT ''::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: deployments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.deployments (
    id text NOT NULL,
    organization_id text DEFAULT ''::text NOT NULL,
    provider_id text NOT NULL,
    git_connection_id text,
    project_id text DEFAULT ''::text NOT NULL,
    repo text NOT NULL,
    branch text DEFAULT 'main'::text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    logs text DEFAULT ''::text NOT NULL,
    app_url text DEFAULT ''::text NOT NULL,
    tofu_script text DEFAULT ''::text NOT NULL,
    commit_hash text DEFAULT ''::text NOT NULL,
    docker_image text DEFAULT ''::text NOT NULL,
    deploy_strategy text DEFAULT 'managed'::text NOT NULL,
    created_at timestamp without time zone DEFAULT now() NOT NULL,
    updated_at timestamp without time zone DEFAULT now() NOT NULL,
    infra jsonb DEFAULT '{}'::jsonb NOT NULL,
    build_method text,
    triggered_by text DEFAULT 'manual'::text NOT NULL
);


--
-- Name: COLUMN deployments.infra; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.deployments.infra IS 'Infrastructure metadata stored at deploy time. Shape varies by provider/strategy. Common fields: region, adapter, containerName, instanceId, stackName, serverIp, clusterName, serviceName, gcpProjectId.';


--
-- Name: dokploy_applications; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.dokploy_applications (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id text NOT NULL,
    dokploy_application_id text NOT NULL,
    dokploy_server_id text,
    build_type text DEFAULT 'nixpacks'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    app_name text,
    container_port integer
);


--
-- Name: dokploy_composes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.dokploy_composes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id text NOT NULL,
    dokploy_compose_id text NOT NULL,
    dokploy_server_id text,
    app_name text,
    compose_path text DEFAULT './docker-compose.yml'::text NOT NULL,
    entry_service text,
    entry_port integer,
    service_names text[],
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: dokploy_databases; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.dokploy_databases (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id text NOT NULL,
    service_type text NOT NULL,
    engine text NOT NULL,
    dokploy_database_id text NOT NULL,
    db_host text NOT NULL,
    db_name text,
    db_user text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: dokploy_servers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.dokploy_servers (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id text NOT NULL,
    provider_id text NOT NULL,
    dokploy_server_id text NOT NULL,
    server_ip text NOT NULL,
    instance_id text,
    server_status text DEFAULT 'provisioning'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    ssh_private_key_encrypted text,
    region text
);


--
-- Name: dokploy_tenant_projects; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.dokploy_tenant_projects (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    dokploy_project_id text NOT NULL,
    dokploy_environment_id text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: domains; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.domains (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    project_id text NOT NULL,
    name text NOT NULL,
    is_primary boolean DEFAULT false NOT NULL,
    redirect_www boolean DEFAULT true NOT NULL,
    wildcard boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: email_otps; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.email_otps (
    email text NOT NULL,
    code_hash text NOT NULL,
    purpose text DEFAULT 'sign_in'::text NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT email_otps_purpose_check CHECK ((purpose = ANY (ARRAY['sign_in'::text, 'sign_up'::text])))
);


--
-- Name: findings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.findings (
    id text NOT NULL,
    organization_id text DEFAULT ''::text NOT NULL,
    scan_id text NOT NULL,
    rule_id text NOT NULL,
    severity text NOT NULL,
    message text NOT NULL,
    file_path text NOT NULL,
    start_line integer NOT NULL,
    end_line integer NOT NULL,
    snippet text DEFAULT ''::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    suppressed_by_llm boolean DEFAULT false NOT NULL,
    suppression_reason text
);


--
-- Name: COLUMN findings.suppressed_by_llm; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.findings.suppressed_by_llm IS 'True when the LLM false-positive filter judged this finding a false positive. The row is retained either way; filtered views use WHERE NOT suppressed_by_llm.';


--
-- Name: COLUMN findings.suppression_reason; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.findings.suppression_reason IS 'Model-supplied justification for a suppression. NULL when not suppressed.';


--
-- Name: git_connections; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.git_connections (
    id text NOT NULL,
    organization_id text DEFAULT ''::text NOT NULL,
    provider text NOT NULL,
    personal_token text NOT NULL,
    label text DEFAULT ''::text NOT NULL,
    repo_url text DEFAULT ''::text NOT NULL,
    endpoint text DEFAULT ''::text NOT NULL,
    created_at timestamp without time zone DEFAULT now() NOT NULL,
    personal_token_encrypted text
);


--
-- Name: heartbeats; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.heartbeats (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    project_id text NOT NULL,
    name text NOT NULL,
    frequency text DEFAULT 'every_minute'::text NOT NULL,
    grace_period text DEFAULT 'after_5_minutes'::text NOT NULL,
    status text DEFAULT 'waiting'::text NOT NULL,
    last_pinged_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT heartbeats_frequency_check CHECK ((frequency = ANY (ARRAY['every_minute'::text, 'every_5_minutes'::text, 'every_10_minutes'::text, 'every_15_minutes'::text, 'every_30_minutes'::text, 'hourly'::text, 'daily'::text, 'weekly'::text, 'monthly'::text, 'custom'::text]))),
    CONSTRAINT heartbeats_grace_period_check CHECK ((grace_period = ANY (ARRAY['after_1_minute'::text, 'after_5_minutes'::text, 'after_10_minutes'::text, 'after_15_minutes'::text, 'after_30_minutes'::text, 'after_1_hour'::text]))),
    CONSTRAINT heartbeats_status_check CHECK ((status = ANY (ARRAY['healthy'::text, 'missed'::text, 'waiting'::text])))
);


--
-- Name: notification_channels; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.notification_channels (
    id text NOT NULL,
    organization_id text DEFAULT ''::text NOT NULL,
    type text NOT NULL,
    config text DEFAULT '{}'::text NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    created_at timestamp without time zone DEFAULT now() NOT NULL
);


--
-- Name: notifications; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.notifications (
    id text NOT NULL,
    organization_id text DEFAULT ''::text NOT NULL,
    channel text NOT NULL,
    title text NOT NULL,
    message text NOT NULL,
    read boolean DEFAULT false NOT NULL,
    created_at timestamp without time zone DEFAULT now() NOT NULL,
    metadata jsonb
);


--
-- Name: opengrep_rules; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.opengrep_rules (
    id text NOT NULL,
    organization_id text DEFAULT ''::text NOT NULL,
    rule_id text NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: organization_memberships; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.organization_memberships (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    user_id uuid NOT NULL,
    role_id text,
    is_owner boolean DEFAULT false NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: organizations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.organizations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    slug text NOT NULL,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    billing jsonb DEFAULT '{}'::jsonb NOT NULL
);


--
-- Name: permissions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.permissions (
    id text NOT NULL,
    key text NOT NULL,
    resource text NOT NULL,
    action text NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: pm_integrations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.pm_integrations (
    id text NOT NULL,
    organization_id text DEFAULT ''::text NOT NULL,
    provider text NOT NULL,
    name text DEFAULT ''::text NOT NULL,
    credentials_encrypted text DEFAULT ''::text NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: project_activity; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.project_activity (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    project_id text NOT NULL,
    user_id uuid,
    event_type text NOT NULL,
    description text NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: project_env_files; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.project_env_files (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    project_id text NOT NULL,
    encrypted_content text NOT NULL,
    iv text NOT NULL,
    auth_tag text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: project_tag_assignments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.project_tag_assignments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    project_id text NOT NULL,
    tag_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: project_wp_configs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.project_wp_configs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    project_id text NOT NULL,
    encrypted_content text NOT NULL,
    iv text NOT NULL,
    auth_tag text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: projects; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.projects (
    id text NOT NULL,
    organization_id uuid,
    name text NOT NULL,
    repository text DEFAULT ''::text NOT NULL,
    branch text DEFAULT ''::text NOT NULL,
    connection_id text DEFAULT ''::text NOT NULL,
    platform text DEFAULT ''::text NOT NULL,
    source_type text DEFAULT 'repository'::text NOT NULL,
    template text DEFAULT ''::text NOT NULL,
    config jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp without time zone DEFAULT now() NOT NULL,
    updated_at timestamp without time zone,
    settings jsonb DEFAULT '{}'::jsonb NOT NULL,
    infra_state text DEFAULT 'none'::text NOT NULL,
    workspace_id uuid
);


--
-- Name: redirect_rules; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.redirect_rules (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    project_id text NOT NULL,
    from_path text NOT NULL,
    to_path text NOT NULL,
    type text DEFAULT 'temporary'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT redirect_rules_type_check CHECK ((type = ANY (ARRAY['temporary'::text, 'permanent'::text])))
);


--
-- Name: repo_cache; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.repo_cache (
    id text NOT NULL,
    organization_id text DEFAULT ''::text NOT NULL,
    connection_id text NOT NULL,
    repos jsonb NOT NULL,
    created_at timestamp without time zone DEFAULT now() NOT NULL
);


--
-- Name: role_permissions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.role_permissions (
    role_id text NOT NULL,
    permission_id text NOT NULL
);


--
-- Name: roles; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.roles (
    id text NOT NULL,
    organization_id text DEFAULT ''::text NOT NULL,
    name text NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    system_key text,
    is_system boolean DEFAULT false NOT NULL,
    is_editable boolean DEFAULT true NOT NULL,
    is_deletable boolean DEFAULT true NOT NULL,
    deleted_at timestamp with time zone,
    created_at timestamp without time zone DEFAULT now() NOT NULL
);


--
-- Name: scans; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.scans (
    id text NOT NULL,
    organization_id text DEFAULT ''::text NOT NULL,
    project_id text NOT NULL,
    connection_id text NOT NULL,
    repo text NOT NULL,
    branch text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    summary jsonb DEFAULT '{}'::jsonb NOT NULL,
    commit_sha text DEFAULT ''::text NOT NULL,
    commit_message text DEFAULT ''::text NOT NULL,
    commit_author text DEFAULT ''::text NOT NULL,
    commit_date timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    engine_status jsonb DEFAULT '{}'::jsonb NOT NULL,
    cancel_requested_at timestamp with time zone
);


--
-- Name: COLUMN scans.engine_status; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.scans.engine_status IS 'Per-engine outcome: {"semgrep": {"status": "ok", "error": null}, ...}. Any engine with status != ok means the scan is incomplete; scans.status is then ''partial''.';


--
-- Name: scheduled_jobs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.scheduled_jobs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    project_id text NOT NULL,
    name text NOT NULL,
    command text NOT NULL,
    "user" text DEFAULT 'root'::text NOT NULL,
    frequency text DEFAULT 'weekly'::text NOT NULL,
    custom_cron text,
    monitor_heartbeat boolean DEFAULT false NOT NULL,
    heartbeat_url text,
    status text DEFAULT 'installed'::text NOT NULL,
    last_run_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT scheduled_jobs_frequency_check CHECK ((frequency = ANY (ARRAY['every_minute'::text, 'hourly'::text, 'nightly'::text, 'weekly'::text, 'monthly'::text, 'on_reboot'::text, 'custom'::text]))),
    CONSTRAINT scheduled_jobs_status_check CHECK ((status = ANY (ARRAY['installed'::text, 'paused'::text])))
);


--
-- Name: security_rule_credentials; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.security_rule_credentials (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    security_rule_id uuid NOT NULL,
    username text NOT NULL,
    password_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    password_encrypted text
);


--
-- Name: security_rules; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.security_rules (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    project_id text NOT NULL,
    name text NOT NULL,
    path text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: sensitive_cache; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.sensitive_cache (
    id text NOT NULL,
    project_id text NOT NULL,
    result jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: server_providers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.server_providers (
    id text NOT NULL,
    organization_id text DEFAULT ''::text NOT NULL,
    provider text NOT NULL,
    label text NOT NULL,
    region text DEFAULT ''::text NOT NULL,
    created_at timestamp without time zone DEFAULT now() NOT NULL,
    credentials jsonb DEFAULT '{}'::jsonb NOT NULL,
    credentials_encrypted text
);


--
-- Name: sonarqube_rules; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.sonarqube_rules (
    id text NOT NULL,
    organization_id text DEFAULT ''::text NOT NULL,
    rule_id text NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: ssh_keys; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ssh_keys (
    id text NOT NULL,
    organization_id text DEFAULT ''::text NOT NULL,
    label text NOT NULL,
    public_key text NOT NULL,
    fingerprint text DEFAULT ''::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: ssl_certificates; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ssl_certificates (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    project_id text NOT NULL,
    domain_id uuid,
    type text DEFAULT 'lets_encrypt'::text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    domain_name text NOT NULL,
    expires_at timestamp with time zone,
    issued_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    provider_ref text,
    validation_record jsonb,
    verification_state text DEFAULT 'pending'::text NOT NULL,
    verification_message text,
    attach_started_at timestamp with time zone,
    CONSTRAINT ssl_certificates_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'active'::text, 'expired'::text, 'failed'::text]))),
    CONSTRAINT ssl_certificates_type_check CHECK ((type = ANY (ARRAY['lets_encrypt'::text, 'custom'::text, 'clone'::text, 'acm'::text, 'gcp_managed'::text]))),
    CONSTRAINT ssl_certificates_verification_state_check CHECK ((verification_state = ANY (ARRAY['pending'::text, 'awaiting_dns'::text, 'provisioning'::text, 'attaching'::text, 'live'::text, 'failed'::text, 'timed_out'::text])))
);


--
-- Name: stack_cache; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.stack_cache (
    id text NOT NULL,
    organization_id text DEFAULT ''::text NOT NULL,
    project_id text DEFAULT ''::text,
    repo text NOT NULL,
    branch text DEFAULT 'main'::text NOT NULL,
    result jsonb NOT NULL,
    created_at timestamp without time zone DEFAULT now() NOT NULL
);


--
-- Name: stats_cache; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.stats_cache (
    id text NOT NULL,
    organization_id text DEFAULT ''::text NOT NULL,
    project_id text DEFAULT ''::text,
    repo text NOT NULL,
    branch text DEFAULT 'main'::text NOT NULL,
    result jsonb NOT NULL,
    created_at timestamp without time zone DEFAULT now() NOT NULL
);


--
-- Name: users; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.users (
    id uuid NOT NULL,
    email text NOT NULL,
    password_hash text,
    name text DEFAULT ''::text NOT NULL,
    organization_id uuid,
    avatar_url text,
    country text DEFAULT ''::text NOT NULL,
    language text DEFAULT 'en'::text NOT NULL,
    timezone text DEFAULT 'UTC'::text NOT NULL,
    two_factor_enabled boolean DEFAULT false NOT NULL,
    created_at timestamp without time zone DEFAULT now() NOT NULL,
    updated_at timestamp without time zone,
    two_factor_secret_encrypted text,
    two_factor_recovery_codes jsonb DEFAULT '[]'::jsonb NOT NULL,
    two_factor_last_counter bigint
);


--
-- Name: workspaces; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.workspaces (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    name text NOT NULL,
    slug text NOT NULL,
    is_default boolean DEFAULT false NOT NULL,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone
);


--
-- Name: analysis_cache analysis_cache_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.analysis_cache
    ADD CONSTRAINT analysis_cache_pkey PRIMARY KEY (id);


--
-- Name: background_processes background_processes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.background_processes
    ADD CONSTRAINT background_processes_pkey PRIMARY KEY (id);


--
-- Name: commands commands_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.commands
    ADD CONSTRAINT commands_pkey PRIMARY KEY (id);


--
-- Name: custom_rule_overrides custom_rule_overrides_organization_id_rule_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_rule_overrides
    ADD CONSTRAINT custom_rule_overrides_organization_id_rule_id_key UNIQUE (organization_id, rule_id);


--
-- Name: custom_rule_overrides custom_rule_overrides_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_rule_overrides
    ADD CONSTRAINT custom_rule_overrides_pkey PRIMARY KEY (id);


--
-- Name: custom_rules custom_rules_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_rules
    ADD CONSTRAINT custom_rules_pkey PRIMARY KEY (id);


--
-- Name: deployments deployments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.deployments
    ADD CONSTRAINT deployments_pkey PRIMARY KEY (id);


--
-- Name: dokploy_applications dokploy_applications_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dokploy_applications
    ADD CONSTRAINT dokploy_applications_pkey PRIMARY KEY (id);


--
-- Name: dokploy_applications dokploy_applications_project_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dokploy_applications
    ADD CONSTRAINT dokploy_applications_project_id_key UNIQUE (project_id);


--
-- Name: dokploy_composes dokploy_composes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dokploy_composes
    ADD CONSTRAINT dokploy_composes_pkey PRIMARY KEY (id);


--
-- Name: dokploy_composes dokploy_composes_project_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dokploy_composes
    ADD CONSTRAINT dokploy_composes_project_id_key UNIQUE (project_id);


--
-- Name: dokploy_databases dokploy_databases_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dokploy_databases
    ADD CONSTRAINT dokploy_databases_pkey PRIMARY KEY (id);


--
-- Name: dokploy_databases dokploy_databases_project_id_service_type_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dokploy_databases
    ADD CONSTRAINT dokploy_databases_project_id_service_type_key UNIQUE (project_id, service_type);


--
-- Name: dokploy_servers dokploy_servers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dokploy_servers
    ADD CONSTRAINT dokploy_servers_pkey PRIMARY KEY (id);


--
-- Name: dokploy_servers dokploy_servers_project_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dokploy_servers
    ADD CONSTRAINT dokploy_servers_project_id_key UNIQUE (project_id);


--
-- Name: dokploy_tenant_projects dokploy_tenant_projects_organization_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dokploy_tenant_projects
    ADD CONSTRAINT dokploy_tenant_projects_organization_id_key UNIQUE (organization_id);


--
-- Name: dokploy_tenant_projects dokploy_tenant_projects_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dokploy_tenant_projects
    ADD CONSTRAINT dokploy_tenant_projects_pkey PRIMARY KEY (id);


--
-- Name: domains domains_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.domains
    ADD CONSTRAINT domains_pkey PRIMARY KEY (id);


--
-- Name: email_otps email_otps_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.email_otps
    ADD CONSTRAINT email_otps_pkey PRIMARY KEY (email);


--
-- Name: findings findings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.findings
    ADD CONSTRAINT findings_pkey PRIMARY KEY (id);


--
-- Name: git_connections git_connections_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.git_connections
    ADD CONSTRAINT git_connections_pkey PRIMARY KEY (id);


--
-- Name: heartbeats heartbeats_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.heartbeats
    ADD CONSTRAINT heartbeats_pkey PRIMARY KEY (id);


--
-- Name: notification_channels notification_channels_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.notification_channels
    ADD CONSTRAINT notification_channels_pkey PRIMARY KEY (id);


--
-- Name: notifications notifications_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.notifications
    ADD CONSTRAINT notifications_pkey PRIMARY KEY (id);


--
-- Name: opengrep_rules opengrep_rules_org_rule_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.opengrep_rules
    ADD CONSTRAINT opengrep_rules_org_rule_id_key UNIQUE (organization_id, rule_id);


--
-- Name: opengrep_rules opengrep_rules_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.opengrep_rules
    ADD CONSTRAINT opengrep_rules_pkey PRIMARY KEY (id);


--
-- Name: organization_memberships organization_memberships_organization_id_user_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organization_memberships
    ADD CONSTRAINT organization_memberships_organization_id_user_id_key UNIQUE (organization_id, user_id);


--
-- Name: organization_memberships organization_memberships_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organization_memberships
    ADD CONSTRAINT organization_memberships_pkey PRIMARY KEY (id);


--
-- Name: organizations organizations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organizations
    ADD CONSTRAINT organizations_pkey PRIMARY KEY (id);


--
-- Name: organizations organizations_slug_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organizations
    ADD CONSTRAINT organizations_slug_key UNIQUE (slug);


--
-- Name: permissions permissions_key_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.permissions
    ADD CONSTRAINT permissions_key_key UNIQUE (key);


--
-- Name: permissions permissions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.permissions
    ADD CONSTRAINT permissions_pkey PRIMARY KEY (id);


--
-- Name: pm_integrations pm_integrations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pm_integrations
    ADD CONSTRAINT pm_integrations_pkey PRIMARY KEY (id);


--
-- Name: project_activity project_activity_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.project_activity
    ADD CONSTRAINT project_activity_pkey PRIMARY KEY (id);


--
-- Name: project_env_files project_env_files_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.project_env_files
    ADD CONSTRAINT project_env_files_pkey PRIMARY KEY (id);


--
-- Name: project_tag_assignments project_tag_assignments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.project_tag_assignments
    ADD CONSTRAINT project_tag_assignments_pkey PRIMARY KEY (id);


--
-- Name: project_tags project_tags_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.project_tags
    ADD CONSTRAINT project_tags_pkey PRIMARY KEY (id);


--
-- Name: project_wp_configs project_wp_configs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.project_wp_configs
    ADD CONSTRAINT project_wp_configs_pkey PRIMARY KEY (id);


--
-- Name: projects projects_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.projects
    ADD CONSTRAINT projects_pkey PRIMARY KEY (id);


--
-- Name: redirect_rules redirect_rules_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.redirect_rules
    ADD CONSTRAINT redirect_rules_pkey PRIMARY KEY (id);


--
-- Name: repo_cache repo_cache_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.repo_cache
    ADD CONSTRAINT repo_cache_pkey PRIMARY KEY (id);


--
-- Name: role_permissions role_permissions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.role_permissions
    ADD CONSTRAINT role_permissions_pkey PRIMARY KEY (role_id, permission_id);


--
-- Name: roles roles_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.roles
    ADD CONSTRAINT roles_pkey PRIMARY KEY (id);


--
-- Name: scans scans_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scans
    ADD CONSTRAINT scans_pkey PRIMARY KEY (id);


--
-- Name: scheduled_jobs scheduled_jobs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scheduled_jobs
    ADD CONSTRAINT scheduled_jobs_pkey PRIMARY KEY (id);


--
-- Name: security_rule_credentials security_rule_credentials_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.security_rule_credentials
    ADD CONSTRAINT security_rule_credentials_pkey PRIMARY KEY (id);


--
-- Name: security_rules security_rules_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.security_rules
    ADD CONSTRAINT security_rules_pkey PRIMARY KEY (id);


--
-- Name: sensitive_cache sensitive_cache_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sensitive_cache
    ADD CONSTRAINT sensitive_cache_pkey PRIMARY KEY (id);


--
-- Name: server_providers server_providers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.server_providers
    ADD CONSTRAINT server_providers_pkey PRIMARY KEY (id);


--
-- Name: sonarqube_rules sonarqube_rules_org_rule_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sonarqube_rules
    ADD CONSTRAINT sonarqube_rules_org_rule_id_key UNIQUE (organization_id, rule_id);


--
-- Name: sonarqube_rules sonarqube_rules_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sonarqube_rules
    ADD CONSTRAINT sonarqube_rules_pkey PRIMARY KEY (id);


--
-- Name: ssh_keys ssh_keys_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ssh_keys
    ADD CONSTRAINT ssh_keys_pkey PRIMARY KEY (id);


--
-- Name: ssl_certificates ssl_certificates_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ssl_certificates
    ADD CONSTRAINT ssl_certificates_pkey PRIMARY KEY (id);


--
-- Name: stack_cache stack_cache_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stack_cache
    ADD CONSTRAINT stack_cache_pkey PRIMARY KEY (id);


--
-- Name: stats_cache stats_cache_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stats_cache
    ADD CONSTRAINT stats_cache_pkey PRIMARY KEY (id);


--
-- Name: users users_email_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_email_key UNIQUE (email);


--
-- Name: users users_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);


--
-- Name: workspaces workspaces_organization_id_slug_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspaces
    ADD CONSTRAINT workspaces_organization_id_slug_key UNIQUE (organization_id, slug);


--
-- Name: workspaces workspaces_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspaces
    ADD CONSTRAINT workspaces_pkey PRIMARY KEY (id);


--
-- Name: idx_analysis_cache_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_analysis_cache_created ON public.analysis_cache USING btree (created_at);


--
-- Name: idx_analysis_cache_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_analysis_cache_org ON public.analysis_cache USING btree (organization_id);


--
-- Name: idx_analysis_cache_org_repo_branch; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_analysis_cache_org_repo_branch ON public.analysis_cache USING btree (organization_id, repo, branch);


--
-- Name: idx_analysis_cache_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_analysis_cache_project ON public.analysis_cache USING btree (project_id);


--
-- Name: idx_background_processes_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_background_processes_org ON public.background_processes USING btree (organization_id);


--
-- Name: idx_background_processes_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_background_processes_project ON public.background_processes USING btree (project_id);


--
-- Name: idx_commands_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_commands_org ON public.commands USING btree (organization_id);


--
-- Name: idx_commands_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_commands_project ON public.commands USING btree (project_id);


--
-- Name: idx_commands_project_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_commands_project_created ON public.commands USING btree (project_id, created_at DESC);


--
-- Name: idx_custom_rules_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_custom_rules_org ON public.custom_rules USING btree (organization_id);


--
-- Name: idx_custom_rules_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_custom_rules_type ON public.custom_rules USING btree (type);


--
-- Name: idx_deployments_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_deployments_org ON public.deployments USING btree (organization_id);


--
-- Name: idx_deployments_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_deployments_project ON public.deployments USING btree (project_id);


--
-- Name: idx_deployments_repo_commit; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_deployments_repo_commit ON public.deployments USING btree (repo, branch, commit_hash);


--
-- Name: idx_deployments_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_deployments_status ON public.deployments USING btree (status);


--
-- Name: idx_dokploy_databases_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_dokploy_databases_project ON public.dokploy_databases USING btree (project_id);


--
-- Name: idx_dokploy_servers_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_dokploy_servers_status ON public.dokploy_servers USING btree (server_status);


--
-- Name: idx_domains_name_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_domains_name_unique ON public.domains USING btree (organization_id, name);


--
-- Name: idx_domains_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_domains_project ON public.domains USING btree (organization_id, project_id);


--
-- Name: idx_email_otps_expires_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_email_otps_expires_at ON public.email_otps USING btree (expires_at);


--
-- Name: idx_findings_app; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_findings_app ON public.findings USING btree (organization_id);


--
-- Name: idx_findings_scan; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_findings_scan ON public.findings USING btree (scan_id);


--
-- Name: idx_findings_scan_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_findings_scan_active ON public.findings USING btree (scan_id) WHERE (NOT suppressed_by_llm);


--
-- Name: idx_git_connections_app; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_connections_app ON public.git_connections USING btree (organization_id);


--
-- Name: idx_git_connections_org_provider_label; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_git_connections_org_provider_label ON public.git_connections USING btree (organization_id, provider, label);


--
-- Name: idx_heartbeats_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_heartbeats_project ON public.heartbeats USING btree (organization_id, project_id);


--
-- Name: idx_notification_channels_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_notification_channels_org ON public.notification_channels USING btree (organization_id);


--
-- Name: idx_notification_channels_org_type; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_notification_channels_org_type ON public.notification_channels USING btree (organization_id, type);


--
-- Name: idx_notifications_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_notifications_org ON public.notifications USING btree (organization_id);


--
-- Name: idx_notifications_unread; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_notifications_unread ON public.notifications USING btree (organization_id, read) WHERE (read = false);


--
-- Name: idx_opengrep_rules_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_opengrep_rules_org ON public.opengrep_rules USING btree (organization_id);


--
-- Name: idx_org_memberships_org_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_org_memberships_org_user ON public.organization_memberships USING btree (organization_id, user_id);


--
-- Name: idx_org_memberships_owner; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_org_memberships_owner ON public.organization_memberships USING btree (organization_id, is_owner) WHERE (is_owner = true);


--
-- Name: idx_org_memberships_role; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_org_memberships_role ON public.organization_memberships USING btree (role_id);


--
-- Name: idx_org_memberships_single_owner; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_org_memberships_single_owner ON public.organization_memberships USING btree (organization_id) WHERE (is_owner = true);


--
-- Name: idx_org_memberships_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_org_memberships_status ON public.organization_memberships USING btree (status);


--
-- Name: idx_org_memberships_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_org_memberships_user ON public.organization_memberships USING btree (user_id);


--
-- Name: idx_organizations_slug; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_organizations_slug ON public.organizations USING btree (slug);


--
-- Name: idx_permissions_resource; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_permissions_resource ON public.permissions USING btree (resource);


--
-- Name: idx_pm_integrations_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_pm_integrations_org ON public.pm_integrations USING btree (organization_id);


--
-- Name: idx_pm_integrations_org_provider; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_pm_integrations_org_provider ON public.pm_integrations USING btree (organization_id, provider);


--
-- Name: idx_project_activity_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_project_activity_created ON public.project_activity USING btree (project_id, created_at DESC);


--
-- Name: idx_project_activity_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_project_activity_project ON public.project_activity USING btree (organization_id, project_id);


--
-- Name: idx_project_env_files_project; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_project_env_files_project ON public.project_env_files USING btree (organization_id, project_id);


--
-- Name: idx_project_tag_assignments_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_project_tag_assignments_project ON public.project_tag_assignments USING btree (organization_id, project_id);


--
-- Name: idx_project_tag_assignments_tag; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_project_tag_assignments_tag ON public.project_tag_assignments USING btree (tag_id);


--
-- Name: idx_project_tag_assignments_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_project_tag_assignments_unique ON public.project_tag_assignments USING btree (project_id, tag_id);


--
-- Name: idx_project_tags_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_project_tags_org ON public.project_tags USING btree (organization_id);


--
-- Name: idx_project_tags_org_name; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_project_tags_org_name ON public.project_tags USING btree (organization_id, name);


--
-- Name: idx_project_wp_configs_project; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_project_wp_configs_project ON public.project_wp_configs USING btree (organization_id, project_id);


--
-- Name: idx_projects_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_projects_org ON public.projects USING btree (organization_id);


--
-- Name: idx_projects_workspace; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_projects_workspace ON public.projects USING btree (workspace_id);


--
-- Name: idx_redirect_rules_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_redirect_rules_project ON public.redirect_rules USING btree (organization_id, project_id);


--
-- Name: idx_repo_cache_connection; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_repo_cache_connection ON public.repo_cache USING btree (connection_id);


--
-- Name: idx_repo_cache_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_repo_cache_org ON public.repo_cache USING btree (organization_id);


--
-- Name: idx_role_permissions_permission; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_role_permissions_permission ON public.role_permissions USING btree (permission_id);


--
-- Name: idx_role_permissions_role; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_role_permissions_role ON public.role_permissions USING btree (role_id);


--
-- Name: idx_roles_deleted; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_roles_deleted ON public.roles USING btree (deleted_at) WHERE (deleted_at IS NULL);


--
-- Name: idx_roles_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_roles_org ON public.roles USING btree (organization_id);


--
-- Name: idx_roles_org_name_live; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_roles_org_name_live ON public.roles USING btree (organization_id, name) WHERE (deleted_at IS NULL);


--
-- Name: idx_roles_system_key; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_roles_system_key ON public.roles USING btree (organization_id, system_key);


--
-- Name: idx_scans_one_running_per_project; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_scans_one_running_per_project ON public.scans USING btree (project_id) WHERE (status = 'running'::text);


--
-- Name: idx_scans_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_scans_org ON public.scans USING btree (organization_id);


--
-- Name: idx_scans_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_scans_project ON public.scans USING btree (project_id);


--
-- Name: idx_scheduled_jobs_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_scheduled_jobs_org ON public.scheduled_jobs USING btree (organization_id);


--
-- Name: idx_scheduled_jobs_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_scheduled_jobs_project ON public.scheduled_jobs USING btree (project_id);


--
-- Name: idx_security_rule_credentials_rule; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_security_rule_credentials_rule ON public.security_rule_credentials USING btree (security_rule_id);


--
-- Name: idx_security_rules_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_security_rules_project ON public.security_rules USING btree (organization_id, project_id);


--
-- Name: idx_sensitive_cache_project; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_sensitive_cache_project ON public.sensitive_cache USING btree (project_id);


--
-- Name: idx_server_providers_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_server_providers_org ON public.server_providers USING btree (organization_id);


--
-- Name: idx_sonarqube_rules_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sonarqube_rules_org ON public.sonarqube_rules USING btree (organization_id);


--
-- Name: idx_ssh_keys_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ssh_keys_org ON public.ssh_keys USING btree (organization_id);


--
-- Name: idx_ssl_certificates_domain; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ssl_certificates_domain ON public.ssl_certificates USING btree (domain_id);


--
-- Name: idx_ssl_certificates_pending_verification; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ssl_certificates_pending_verification ON public.ssl_certificates USING btree (verification_state) WHERE (verification_state <> ALL (ARRAY['live'::text, 'failed'::text]));


--
-- Name: idx_ssl_certificates_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ssl_certificates_project ON public.ssl_certificates USING btree (organization_id, project_id);


--
-- Name: idx_ssl_certificates_static_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_ssl_certificates_static_unique ON public.ssl_certificates USING btree (project_id, domain_name) WHERE (type = ANY (ARRAY['acm'::text, 'gcp_managed'::text]));


--
-- Name: idx_stack_cache_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_stack_cache_org ON public.stack_cache USING btree (organization_id);


--
-- Name: idx_stack_cache_org_repo_branch; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_stack_cache_org_repo_branch ON public.stack_cache USING btree (organization_id, repo, branch);


--
-- Name: idx_stack_cache_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_stack_cache_project ON public.stack_cache USING btree (project_id);


--
-- Name: idx_stats_cache_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_stats_cache_org ON public.stats_cache USING btree (organization_id);


--
-- Name: idx_stats_cache_org_repo_branch; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_stats_cache_org_repo_branch ON public.stats_cache USING btree (organization_id, repo, branch);


--
-- Name: idx_stats_cache_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_stats_cache_project ON public.stats_cache USING btree (project_id);


--
-- Name: idx_users_email; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_users_email ON public.users USING btree (email);


--
-- Name: idx_users_name; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_users_name ON public.users USING btree (name);


--
-- Name: idx_users_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_users_org ON public.users USING btree (organization_id);


--
-- Name: idx_workspaces_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_workspaces_org ON public.workspaces USING btree (organization_id);


--
-- Name: idx_workspaces_single_default; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_workspaces_single_default ON public.workspaces USING btree (organization_id) WHERE is_default;


--
-- Name: analysis_cache analysis_cache_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.analysis_cache
    ADD CONSTRAINT analysis_cache_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: background_processes background_processes_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.background_processes
    ADD CONSTRAINT background_processes_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: background_processes background_processes_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.background_processes
    ADD CONSTRAINT background_processes_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: commands commands_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.commands
    ADD CONSTRAINT commands_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: commands commands_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.commands
    ADD CONSTRAINT commands_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: deployments deployments_git_connection_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.deployments
    ADD CONSTRAINT deployments_git_connection_id_fkey FOREIGN KEY (git_connection_id) REFERENCES public.git_connections(id);


--
-- Name: deployments deployments_provider_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.deployments
    ADD CONSTRAINT deployments_provider_id_fkey FOREIGN KEY (provider_id) REFERENCES public.server_providers(id);


--
-- Name: dokploy_applications dokploy_applications_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dokploy_applications
    ADD CONSTRAINT dokploy_applications_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: dokploy_composes dokploy_composes_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dokploy_composes
    ADD CONSTRAINT dokploy_composes_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: dokploy_databases dokploy_databases_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dokploy_databases
    ADD CONSTRAINT dokploy_databases_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: dokploy_servers dokploy_servers_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dokploy_servers
    ADD CONSTRAINT dokploy_servers_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: dokploy_tenant_projects dokploy_tenant_projects_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dokploy_tenant_projects
    ADD CONSTRAINT dokploy_tenant_projects_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: domains domains_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.domains
    ADD CONSTRAINT domains_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: domains domains_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.domains
    ADD CONSTRAINT domains_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: findings findings_scan_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.findings
    ADD CONSTRAINT findings_scan_id_fkey FOREIGN KEY (scan_id) REFERENCES public.scans(id) ON DELETE CASCADE;


--
-- Name: deployments fk_deployments_project; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.deployments
    ADD CONSTRAINT fk_deployments_project FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: organization_memberships fk_org_memberships_role; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organization_memberships
    ADD CONSTRAINT fk_org_memberships_role FOREIGN KEY (role_id) REFERENCES public.roles(id) ON DELETE SET NULL;


--
-- Name: heartbeats heartbeats_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.heartbeats
    ADD CONSTRAINT heartbeats_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: heartbeats heartbeats_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.heartbeats
    ADD CONSTRAINT heartbeats_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: organization_memberships organization_memberships_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organization_memberships
    ADD CONSTRAINT organization_memberships_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: organization_memberships organization_memberships_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organization_memberships
    ADD CONSTRAINT organization_memberships_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;


--
-- Name: organizations organizations_created_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organizations
    ADD CONSTRAINT organizations_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.users(id) ON DELETE SET NULL;


--
-- Name: project_activity project_activity_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.project_activity
    ADD CONSTRAINT project_activity_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: project_activity project_activity_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.project_activity
    ADD CONSTRAINT project_activity_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: project_activity project_activity_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.project_activity
    ADD CONSTRAINT project_activity_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE SET NULL;


--
-- Name: project_env_files project_env_files_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.project_env_files
    ADD CONSTRAINT project_env_files_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: project_env_files project_env_files_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.project_env_files
    ADD CONSTRAINT project_env_files_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: project_tag_assignments project_tag_assignments_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.project_tag_assignments
    ADD CONSTRAINT project_tag_assignments_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: project_tag_assignments project_tag_assignments_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.project_tag_assignments
    ADD CONSTRAINT project_tag_assignments_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: project_tag_assignments project_tag_assignments_tag_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.project_tag_assignments
    ADD CONSTRAINT project_tag_assignments_tag_id_fkey FOREIGN KEY (tag_id) REFERENCES public.project_tags(id) ON DELETE CASCADE;


--
-- Name: project_tags project_tags_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.project_tags
    ADD CONSTRAINT project_tags_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: project_wp_configs project_wp_configs_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.project_wp_configs
    ADD CONSTRAINT project_wp_configs_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: project_wp_configs project_wp_configs_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.project_wp_configs
    ADD CONSTRAINT project_wp_configs_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: projects projects_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.projects
    ADD CONSTRAINT projects_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: projects projects_workspace_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.projects
    ADD CONSTRAINT projects_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES public.workspaces(id) ON DELETE RESTRICT;


--
-- Name: redirect_rules redirect_rules_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.redirect_rules
    ADD CONSTRAINT redirect_rules_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: redirect_rules redirect_rules_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.redirect_rules
    ADD CONSTRAINT redirect_rules_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: repo_cache repo_cache_connection_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.repo_cache
    ADD CONSTRAINT repo_cache_connection_id_fkey FOREIGN KEY (connection_id) REFERENCES public.git_connections(id) ON DELETE CASCADE;


--
-- Name: role_permissions role_permissions_permission_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.role_permissions
    ADD CONSTRAINT role_permissions_permission_id_fkey FOREIGN KEY (permission_id) REFERENCES public.permissions(id) ON DELETE CASCADE;


--
-- Name: role_permissions role_permissions_role_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.role_permissions
    ADD CONSTRAINT role_permissions_role_id_fkey FOREIGN KEY (role_id) REFERENCES public.roles(id) ON DELETE CASCADE;


--
-- Name: scans scans_connection_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scans
    ADD CONSTRAINT scans_connection_id_fkey FOREIGN KEY (connection_id) REFERENCES public.git_connections(id) ON DELETE CASCADE;


--
-- Name: scans scans_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scans
    ADD CONSTRAINT scans_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: scheduled_jobs scheduled_jobs_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scheduled_jobs
    ADD CONSTRAINT scheduled_jobs_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: scheduled_jobs scheduled_jobs_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scheduled_jobs
    ADD CONSTRAINT scheduled_jobs_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: security_rule_credentials security_rule_credentials_security_rule_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.security_rule_credentials
    ADD CONSTRAINT security_rule_credentials_security_rule_id_fkey FOREIGN KEY (security_rule_id) REFERENCES public.security_rules(id) ON DELETE CASCADE;


--
-- Name: security_rules security_rules_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.security_rules
    ADD CONSTRAINT security_rules_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: security_rules security_rules_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.security_rules
    ADD CONSTRAINT security_rules_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: sensitive_cache sensitive_cache_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sensitive_cache
    ADD CONSTRAINT sensitive_cache_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: ssl_certificates ssl_certificates_domain_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ssl_certificates
    ADD CONSTRAINT ssl_certificates_domain_id_fkey FOREIGN KEY (domain_id) REFERENCES public.domains(id) ON DELETE SET NULL;


--
-- Name: ssl_certificates ssl_certificates_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ssl_certificates
    ADD CONSTRAINT ssl_certificates_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: ssl_certificates ssl_certificates_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ssl_certificates
    ADD CONSTRAINT ssl_certificates_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: stack_cache stack_cache_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stack_cache
    ADD CONSTRAINT stack_cache_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: stats_cache stats_cache_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stats_cache
    ADD CONSTRAINT stats_cache_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: users users_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE SET NULL;


--
-- Name: workspaces workspaces_created_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspaces
    ADD CONSTRAINT workspaces_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.users(id) ON DELETE SET NULL;


--
-- Name: workspaces workspaces_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspaces
    ADD CONSTRAINT workspaces_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;


--
-- Name: analysis_cache; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.analysis_cache ENABLE ROW LEVEL SECURITY;

--
-- Name: background_processes; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.background_processes ENABLE ROW LEVEL SECURITY;

--
-- Name: commands; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.commands ENABLE ROW LEVEL SECURITY;

--
-- Name: custom_rule_overrides; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.custom_rule_overrides ENABLE ROW LEVEL SECURITY;

--
-- Name: custom_rules; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.custom_rules ENABLE ROW LEVEL SECURITY;

--
-- Name: deployments; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.deployments ENABLE ROW LEVEL SECURITY;

--
-- Name: dokploy_applications; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.dokploy_applications ENABLE ROW LEVEL SECURITY;

--
-- Name: dokploy_composes; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.dokploy_composes ENABLE ROW LEVEL SECURITY;

--
-- Name: dokploy_databases; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.dokploy_databases ENABLE ROW LEVEL SECURITY;

--
-- Name: dokploy_servers; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.dokploy_servers ENABLE ROW LEVEL SECURITY;

--
-- Name: dokploy_tenant_projects; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.dokploy_tenant_projects ENABLE ROW LEVEL SECURITY;

--
-- Name: domains; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.domains ENABLE ROW LEVEL SECURITY;

--
-- Name: email_otps; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.email_otps ENABLE ROW LEVEL SECURITY;

--
-- Name: findings; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.findings ENABLE ROW LEVEL SECURITY;

--
-- Name: git_connections; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.git_connections ENABLE ROW LEVEL SECURITY;

--
-- Name: heartbeats; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.heartbeats ENABLE ROW LEVEL SECURITY;

--
-- Name: notification_channels; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.notification_channels ENABLE ROW LEVEL SECURITY;

--
-- Name: notifications; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;

--
-- Name: opengrep_rules; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.opengrep_rules ENABLE ROW LEVEL SECURITY;

--
-- Name: organization_memberships; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.organization_memberships ENABLE ROW LEVEL SECURITY;

--
-- Name: organizations; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.organizations ENABLE ROW LEVEL SECURITY;

--
-- Name: permissions; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.permissions ENABLE ROW LEVEL SECURITY;

--
-- Name: pm_integrations; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.pm_integrations ENABLE ROW LEVEL SECURITY;

--
-- Name: project_activity; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.project_activity ENABLE ROW LEVEL SECURITY;

--
-- Name: project_env_files; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.project_env_files ENABLE ROW LEVEL SECURITY;

--
-- Name: project_tag_assignments; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.project_tag_assignments ENABLE ROW LEVEL SECURITY;

--
-- Name: project_tags; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.project_tags ENABLE ROW LEVEL SECURITY;

--
-- Name: project_wp_configs; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.project_wp_configs ENABLE ROW LEVEL SECURITY;

--
-- Name: projects; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.projects ENABLE ROW LEVEL SECURITY;

--
-- Name: redirect_rules; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.redirect_rules ENABLE ROW LEVEL SECURITY;

--
-- Name: repo_cache; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.repo_cache ENABLE ROW LEVEL SECURITY;

--
-- Name: role_permissions; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.role_permissions ENABLE ROW LEVEL SECURITY;

--
-- Name: roles; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.roles ENABLE ROW LEVEL SECURITY;

--
-- Name: scans; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.scans ENABLE ROW LEVEL SECURITY;

--
-- Name: scheduled_jobs; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.scheduled_jobs ENABLE ROW LEVEL SECURITY;

--
-- Name: security_rule_credentials; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.security_rule_credentials ENABLE ROW LEVEL SECURITY;

--
-- Name: security_rules; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.security_rules ENABLE ROW LEVEL SECURITY;

--
-- Name: sensitive_cache; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.sensitive_cache ENABLE ROW LEVEL SECURITY;

--
-- Name: server_providers; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.server_providers ENABLE ROW LEVEL SECURITY;

--
-- Name: sonarqube_rules; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.sonarqube_rules ENABLE ROW LEVEL SECURITY;

--
-- Name: ssh_keys; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.ssh_keys ENABLE ROW LEVEL SECURITY;

--
-- Name: ssl_certificates; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.ssl_certificates ENABLE ROW LEVEL SECURITY;

--
-- Name: stack_cache; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.stack_cache ENABLE ROW LEVEL SECURITY;

--
-- Name: stats_cache; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.stats_cache ENABLE ROW LEVEL SECURITY;

--
-- Name: users; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;

--
-- Name: workspaces; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.workspaces ENABLE ROW LEVEL SECURITY;

--
-- Name: FUNCTION actionable_finding_counts(p_scan_ids text[]); Type: ACL; Schema: public; Owner: -
--

REVOKE ALL ON FUNCTION public.actionable_finding_counts(p_scan_ids text[]) FROM PUBLIC;


--
-- Name: FUNCTION latest_scans_for_projects(p_organization_id text, p_project_ids text[]); Type: ACL; Schema: public; Owner: -
--

REVOKE ALL ON FUNCTION public.latest_scans_for_projects(p_organization_id text, p_project_ids text[]) FROM PUBLIC;


--
-- Name: FUNCTION list_tenant_users(p_tenant uuid, p_search text, p_limit integer, p_offset integer); Type: ACL; Schema: public; Owner: -
--

REVOKE ALL ON FUNCTION public.list_tenant_users(p_tenant uuid, p_search text, p_limit integer, p_offset integer) FROM PUBLIC;


--
-- Name: FUNCTION open_findings_total(p_organization_id text); Type: ACL; Schema: public; Owner: -
--

REVOKE ALL ON FUNCTION public.open_findings_total(p_organization_id text) FROM PUBLIC;


--
-- Name: FUNCTION replace_role_permissions(_role_id text, _permission_ids text[]); Type: ACL; Schema: public; Owner: -
--

REVOKE ALL ON FUNCTION public.replace_role_permissions(_role_id text, _permission_ids text[]) FROM PUBLIC;


--
-- Name: FUNCTION transfer_ownership(_organization_id uuid, _current_owner_id uuid, _new_owner_id uuid); Type: ACL; Schema: public; Owner: -
--

REVOKE ALL ON FUNCTION public.transfer_ownership(_organization_id uuid, _current_owner_id uuid, _new_owner_id uuid) FROM PUBLIC;


--
-- PostgreSQL database dump complete
--


