/**
 * The subdirectory of a repository that holds the application, for a monorepo.
 *
 * Stored as `projects.settings.rootDirectory`, typed by the user, and then
 * joined with a path on the backend's own filesystem (the static builder runs
 * `installDeps` and `findOutputDir` inside it) and sent to Dokploy as the git
 * build path. Both make it untrusted input that reaches a path, so it is
 * normalized at every read rather than trusted from the column.
 */

/** Longest value accepted, matching the zod schema on the settings field. */
const MAX_LENGTH = 500;

/**
 * Reduce a stored root directory to a safe repo-relative path, or "" when there
 * is nothing usable.
 *
 * Returns "" — meaning "build from the repository root", today's behaviour —
 * rather than throwing, because this runs inside a deploy that is already in
 * flight and a project whose value is unusable must still deploy the way it did
 * before the field existed.
 *
 * Rejected outright: anything containing a `..` segment (path traversal out of
 * the clone), a backslash (a Windows separator would survive `join` on Linux as
 * part of a filename) and control characters.
 */
export function normalizeRootDirectory(value: string | undefined | null): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_LENGTH) return "";
  // eslint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001f]/.test(trimmed)) return "";

  const segments = trimmed.split("/").filter((segment) => segment.length > 0 && segment !== ".");
  if (segments.some((segment) => segment === "..")) return "";

  return segments.join("/");
}
