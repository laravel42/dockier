# Legacy migrations — not applied

These are migrations `0003`-`0101`, the history that produced `migrations/0000_baseline.sql`.
They are kept as the record of why the schema looks the way it does, and as the audit
trail for decisions a single dump cannot express. **Nothing applies them any more**, and
`pnpm db:migrate` does not look in this folder.

So:

- A new database gets `0000_baseline.sql`, which is a dump of the result of replaying
  every file here.
- Editing a file here changes nothing anywhere. If you need a schema change, add a new
  numbered migration in `migrations/`.
- `bootstrap-legacy-compat.sql` was the shim that made this replay possible on plain
  Postgres (a stub `auth` schema and the four Supabase roles, which `0100` then dropped).
  It is only needed to replay the history, which is now an archaeological exercise.
- `legacy-index.md` maps the even older Encore/service/prisma filenames to these numbers.

To rebuild the baseline from this history — the procedure used to create it, in case it
is ever needed again:

```bash
docker run --rm -d --name pgbase -e POSTGRES_PASSWORD=base postgres:18-alpine
# The owner must NOT be called `postgres`: the bootstrap does `GRANT postgres TO <owner>`,
# which fails when they are the same role. On Neon the owner is `neondb_owner`.
psql ... -c "CREATE ROLE dockier_owner LOGIN SUPERUSER" -c "CREATE DATABASE dockier OWNER dockier_owner"
psql ... -f migrations/legacy/bootstrap-legacy-compat.sql
for f in migrations/legacy/0*.sql; do psql ... -f "$f"; done   # unwrapped if it uses CONCURRENTLY
pg_dump ... --schema-only --no-owner --schema=public
```
