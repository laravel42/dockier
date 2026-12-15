-- Record the machine size a provisioned VM was actually launched with.
--
-- `stageProvisionServer` returns an `instanceType` that consumers log and show,
-- but for a REUSED server it had nothing to return: the launched size was never
-- stored, so it answered with the size of the plan selected for the deploy that
-- is running now. On a redeploy where the plan changed, that reported the new
-- size for a box still running the old one — its own `shortcut:` comment said
-- so. The deploy log is the user's only window into their build server, so it
-- stating a size the machine does not have is worse than stating nothing.
--
-- Same shape and same rule as `region` (legacy migration 0096): nullable,
-- written only when Dockier launched the VM itself, and NULL for every server
-- that predates this column or was pre-provisioned by the operator
-- (DOKPLOY_DEFAULT_SERVER_IP) — in both cases the plan says nothing about the
-- hardware, so callers must treat NULL as "unknown", never as a default.
ALTER TABLE dokploy_servers ADD COLUMN instance_type text;

COMMENT ON COLUMN dokploy_servers.instance_type IS
  'Machine size the VM was launched with (e.g. t3.medium, n2d-standard-2). NULL when Dockier did not launch it, or for servers provisioned before this column existed.';
