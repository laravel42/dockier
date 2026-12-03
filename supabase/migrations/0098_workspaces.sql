-- Workspaces: the layer between an organization (the tenant) and its projects.
--
-- Scope decision: `workspace_id` lives on `projects` and NOWHERE ELSE. Every other
-- project-scoped table (deployments, scans, domains, commands, background_processes,
-- scheduled_jobs, the *_cache tables, dokploy_*) already carries `project_id`, so it
-- inherits the workspace through its project. Adding the column to those ~25 tables
-- would mean backfilling all of them, touching ~450 call sites, and inventing a new
-- failure mode: a row whose workspace_id disagrees with its project's.
--
-- Consequence: the workspace filter applies to the project LIST and CREATE paths.
-- Routes that already name a `:projectId` derive the workspace from the project and
-- keep authorizing by organization + permission, exactly as before.
--
-- A workspace is NOT a permission boundary: every member of the organization sees
-- every workspace. There is deliberately no workspace_memberships table and the
-- permission cache keeps its `${userId}:${tenantId}` key.

CREATE TABLE IF NOT EXISTS workspaces (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  is_default BOOLEAN NOT NULL DEFAULT false,
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ,
  UNIQUE (organization_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_workspaces_org ON workspaces(organization_id);

-- The default workspace is the fallback when a request carries no X-Workspace-Id,
-- so there must be exactly one per organization.
CREATE UNIQUE INDEX IF NOT EXISTS idx_workspaces_single_default
  ON workspaces(organization_id)
  WHERE is_default;

-- No ON DELETE CASCADE from workspaces to projects, on purpose: a cascade would drop
-- projects that own live cloud infrastructure without passing through teardown, leaving
-- VMs, buckets and distributions billing with nothing left in the product naming them.
-- Deleting a workspace that still holds projects is refused in the domain layer
-- (same rule as deleteRole), and RESTRICT makes the database agree.
ALTER TABLE public.projects
  ADD COLUMN IF NOT EXISTS workspace_id UUID REFERENCES workspaces(id) ON DELETE RESTRICT;

-- Backfill: one "Default" workspace per existing organization, then every project of
-- that organization into it. Projects with a NULL organization_id (the column is
-- nullable and some legacy rows have none) cannot be placed and stay NULL.
INSERT INTO workspaces (organization_id, name, slug, is_default, created_by)
SELECT o.id, 'Default', 'default', true, o.created_by
FROM organizations o
WHERE NOT EXISTS (
  SELECT 1 FROM workspaces w WHERE w.organization_id = o.id
);

UPDATE projects p
SET workspace_id = w.id
FROM workspaces w
WHERE p.workspace_id IS NULL
  AND p.organization_id = w.organization_id
  AND w.is_default;

CREATE INDEX IF NOT EXISTS idx_projects_workspace ON projects(workspace_id);

-- Left nullable, matching `projects.organization_id`: the orphan rows above would make
-- a NOT NULL constraint fail the migration, and `listProjects` filters on the column
-- rather than trusting it to be set.
