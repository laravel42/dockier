/**
 * Canonical migration versions, generated from `migrations/`.
 *
 * DO NOT EDIT BY HAND. Run:
 *   pnpm --filter @dockier/backend-fastify migrations:manifest
 *
 * Exists because `migrations/` is not copied into the production image, so the
 * expected set cannot be read from disk at runtime. A test asserts this file
 * matches the directory, so a new migration without a regenerated manifest
 * fails CI.
 */

export const MIGRATION_VERSIONS: readonly string[] = [
  "0000",
  "0001",
  "0002",
  "0003",
  "0004",
];
