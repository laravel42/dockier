# SQL migrations

This folder is the **single source of truth** for Dockier’s Postgres schema.

## Files

- `0000_baseline.sql` — the whole schema in one file, and right now the only active migration
- `legacy/` — migrations `0003`-`0101`, kept as the historical record and **never applied again**

A new schema change is a new numbered file here, counting on **from the baseline**:
`0001`, `0002`, and so on. Not from the highest number in `legacy/` — those numbers
belong to a history that `0000_baseline.sql` replaced, and continuing them would
suggest the legacy files are still part of the sequence. `0001_users_auth_subject.sql`
is the first one.

## The baseline

`0000_baseline.sql` is a `pg_dump --schema-only` of the database you get by replaying
the full history, so it is the history's own output rather than a hand-written copy.
It exists because the history had stopped being a useful way to build a database:
most of its statements were later undone, and replaying it required
`legacy/bootstrap-legacy-compat.sql` to invent a fake `auth` schema and four Supabase
roles for the sole purpose of letting `0100` delete them again. A fresh clone now
reaches the same schema in one step, with no shims.

`pnpm db:migrate` handles both cases without being told which it is facing:

- **Empty ledger** (a new database) — the baseline is applied like any migration.
- **Ledger with history** (the Neon database, which predates the baseline) — the
  baseline is recorded as applied *without running it*, since that schema is already
  there. Only migrations after it run.

Regenerate it only if the schema is ever rebuilt from scratch; a normal schema change
is a new numbered migration. The command is in the file's own header.

`legacy/legacy-index.md` maps the even older Encore/service/prisma files to the
numbers in `legacy/`.

## Apply

From the repo root (reads `MIGRATE_URL`, then `DIRECT_URL`, then `DATABASE_URL` from `.env`):

```bash
pnpm db:migrate
```

`MIGRATE_URL` must be a DIRECT connection, not a transaction pooler: DDL needs a session, and `CREATE INDEX CONCURRENTLY` fails outright through a pooler. See `.env.example`.

`pnpm db:migrate --dry-run` lists what is pending without applying it. The runner
asks for confirmation and names the target host, because it can point at production;
`--yes` skips the prompt but refuses a target that came from the shell environment
rather than from `.env`.

To start over on a throwaway database (destructive — drops every table and function
in `public`):

```bash
psql "$MIGRATE_URL" -f infra/db/reset-db.sql
```

## Conventions

- Never edit a migration that has already been applied in shared environments — add a new numbered file. That goes for the baseline too: it is applied in every new database.
- Prefer `IF NOT EXISTS` for `CREATE TABLE` and `CREATE INDEX CONCURRENTLY` where appropriate.
- Backend permission seeds must stay in sync with `backend/src/shared/permissions/constants.ts`.
- After adding a migration, regenerate the manifest `/readyz` reads: `pnpm --filter @dockier/backend-fastify migrations:manifest`.
