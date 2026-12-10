import type { TableRow } from "../../../shared/database/types.js";

type UserRow = TableRow<"users">;

/**
 * Map a database user row (snake_case) to the API response shape (camelCase).
 *
 * Accepts a Pick of the full UserRow so it works with both full rows and
 * partial selects (e.g., select("id,email,name,...")).
 *
 * `tenantId` is passed in rather than read off the row. It used to come from
 * `users.organization_id`, which recorded the organization a person last signed
 * in to — so for anyone belonging to two, the response named whichever one they
 * had visited last instead of the one being asked about. Every caller already
 * knows the tenant from the request, and two of the four were overriding the
 * mapper's value for exactly that reason.
 */
export function rowToUser(
  row: Pick<UserRow, "id" | "email" | "name" | "avatar_url" | "country" | "language" | "timezone" | "created_at">,
  tenantId: string,
) {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    avatarUrl: row.avatar_url,
    country: row.country ?? "",
    language: row.language ?? "en",
    timezone: row.timezone ?? "UTC",
    tenantId,
    createdAt: row.created_at,
  };
}
