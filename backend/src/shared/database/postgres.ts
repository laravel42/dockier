import type { ConnectionConfig } from "pg";
import { env } from "../config.js";

function databaseUrlRequiresSsl(databaseUrl: string): boolean {
  return (
    databaseUrl.includes("neon.tech") ||
    databaseUrl.includes("sslmode=require") ||
    databaseUrl.includes("sslmode=verify-full")
  );
}

/**
 * Build pg / pg-boss connection options from DATABASE_URL.
 *
 * The certificate chain is VERIFIED. This used to be `rejectUnauthorized: false`
 * because the Supabase pooler presented a chain Node rejected — a deliberate
 * trade-off then, and a plain downgrade now that the database is Neon, whose
 * chain validates. Leaving it would have accepted an impersonated endpoint for
 * no remaining reason. Checked against the live database before changing it.
 */
export function getPostgresConnectionConfig(connectionString?: string): ConnectionConfig {
  const url = connectionString ?? env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is required");
  }

  // pg applies its own meaning to `sslmode` and that conflicts with an explicit
  // `ssl` option, so the parameters that only state a TLS policy are stripped from
  // the URL and expressed in that option instead. `channel_binding` goes with it:
  // pg does not implement it, and Neon puts it in every connection string it hands
  // out, so leaving it in would be a parameter this driver silently ignores.
  const normalizedUrl = url
    .replace(/([?&])(sslmode|channel_binding)=[^&]*&?/g, "$1")
    .replace(/[?&]$/, "");
  const config: ConnectionConfig = { connectionString: normalizedUrl };

  if (databaseUrlRequiresSsl(url)) {
    config.ssl = { rejectUnauthorized: true };
  }

  return config;
}
