-- Records what started a deployment, so the UI can tell a deploy that a git
-- push triggered from one somebody clicked.
--
-- Until now the only trace was the pg-boss job's `correlationId`
-- ("push-to-deploy:<sha>"), which exists for log correlation and never reaches
-- the deployments table — so nothing in the product could show that
-- push-to-deploy had fired, or that it had not.
--
-- Named `triggered_by`, not `trigger`: TRIGGER is a reserved word in Postgres.
-- Values written today: 'manual' (API/UI), 'push' (a provider push delivery),
-- 'hook' (a deploy hook call with no push payload — a curl or a CI job).
-- Deliberately a plain TEXT with a default and NO check constraint, so a new
-- trigger source does not need a migration to start recording.

ALTER TABLE public.deployments
  ADD COLUMN IF NOT EXISTS triggered_by TEXT NOT NULL DEFAULT 'manual';
