/**
 * The database client: a PostgREST client pointed at a PostgREST instance we run
 * ourselves, in front of Neon.
 *
 * This used to be `createClient` from `@supabase/supabase-js`, aimed at Supabase's
 * hosted PostgREST. Only the transport changed: `@supabase/postgrest-js` is the
 * query builder that was always inside supabase-js, so every `.from(...)` chain in
 * the services, the generated `Database` types and the PostgREST error codes the
 * query helpers depend on (`PGRST116`, `23505`) behave exactly as before. That is
 * the whole point of this shape — the alternative was rewriting 423 call sites.
 *
 * `db-max-rows` is 1000 on the PostgREST side, matching the cap Supabase applied.
 * `selectAllRows` and the paginated helpers in `query.ts` are written around that
 * number; raising it would silently change what an unpaged select returns.
 *
 * Authentication is a JWT with a `role` claim, signed with `POSTGREST_JWT_SECRET`.
 * It carries no `exp`, deliberately: it is a static service credential kept in the
 * same place as the database password, and an expiring one would need refresh
 * machinery for no gain. The instance is also unreachable from the internet, so
 * this is the second of two locks rather than the only one.
 */
import { PostgrestClient } from "@supabase/postgrest-js";
import jwt from "jsonwebtoken";
import { env } from "../config.js";
import type { Database } from "./types.js";

type Db = PostgrestClient<Database>;

let client: Db | null = null;

function build(): Db {
  // PostgREST decides what a request may do from the `role` claim and nothing
  // else, so this token IS the authorization. The role owns the tables, which is
  // what makes these queries bypass RLS exactly as the Supabase service key did.
  const token = jwt.sign({ role: env.POSTGREST_ROLE }, env.POSTGREST_JWT_SECRET, { algorithm: "HS256" });

  return new PostgrestClient<Database>(env.POSTGREST_URL, {
    headers: { Authorization: `Bearer ${token}` },
    schema: "public",
    // A route handler has no deadline of its own (see the timeouts note in
    // AGENTS.md), so without this a stalled connection holds a request open
    // indefinitely. Generous, because some reporting queries are genuinely slow.
    timeout: 30_000,
  });
}

/**
 * Built on first use, not at import.
 *
 * The previous version called `createClient(env.SUPABASE_URL, …)` at module load,
 * and ESM evaluates imports before the importing file's body runs — so anything
 * that reached this module, however indirectly, threw "Config not initialized"
 * before `initConfig()` had a chance to run. `seed-admin.ts` and
 * `backfill-secret-encryption.ts` each worked around it by constructing their own
 * client, and a unit test importing any domain module failed at import time with
 * no test having run. Deferring construction removes all three cases at once.
 *
 * A Proxy rather than a `getDb()` function because `dbClient.from(...)` is
 * written in 442 places; methods are bound to the real client so `this` is right.
 */
export const dbClient: Db = new Proxy({} as Db, {
  get(_target, prop, _receiver) {
    client ??= build();
    const value = client[prop as keyof Db];
    return typeof value === "function" ? value.bind(client) : value;
  },
});

/** Visible for tests: forces the next access to build a fresh client. */
export function resetDatabaseClient(): void {
  client = null;
}
