# SQL migrations

This folder is the **single source of truth** for Dockier’s Postgres schema.

## Files

- `000x_*.sql` — ordered migrations (apply in numeric order)
- `legacy-index.md` — mapping from historical Encore/service/prisma migrations to these files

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

- Never edit a migration that has already been applied in shared environments — add a new numbered file.
- Prefer `IF NOT EXISTS` for `CREATE TABLE` and `CREATE INDEX CONCURRENTLY` where appropriate.
- Backend permission seeds must stay in sync with `backend/src/shared/permissions/constants.ts`.

Do not maintain a separate root `migrations/` folder; all schema changes belong here.
