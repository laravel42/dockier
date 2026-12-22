import { describe, expect, it } from "vitest";
import { normalizeRootDirectory } from "../root-directory.js";

/**
 * The value reaches two dangerous places: `join(repoDir, rootDirectory)` on the
 * backend's own filesystem, and Dokploy's git build path. A project whose value
 * cannot be used must deploy exactly as it did before the field existed, which
 * is why everything unusable collapses to "" rather than throwing mid-deploy.
 */
describe("normalizeRootDirectory", () => {
  it("keeps a plain repo-relative path", () => {
    expect(normalizeRootDirectory("apps/web")).toBe("apps/web");
    expect(normalizeRootDirectory("packages/api/server")).toBe("packages/api/server");
  });

  it("tidies what a user types by hand", () => {
    expect(normalizeRootDirectory(" apps/web ")).toBe("apps/web");
    expect(normalizeRootDirectory("/apps/web/")).toBe("apps/web");
    expect(normalizeRootDirectory("./apps//web")).toBe("apps/web");
  });

  it("treats nothing-at-all as the repository root", () => {
    expect(normalizeRootDirectory("")).toBe("");
    expect(normalizeRootDirectory("   ")).toBe("");
    expect(normalizeRootDirectory("/")).toBe("");
    expect(normalizeRootDirectory(".")).toBe("");
    expect(normalizeRootDirectory(undefined)).toBe("");
    expect(normalizeRootDirectory(null)).toBe("");
  });

  it("refuses to climb out of the clone", () => {
    expect(normalizeRootDirectory("../../etc")).toBe("");
    expect(normalizeRootDirectory("apps/../../secrets")).toBe("");
    expect(normalizeRootDirectory("..")).toBe("");
  });

  it("refuses separators and control characters that survive a path join", () => {
    expect(normalizeRootDirectory("apps\\web")).toBe("");
    expect(normalizeRootDirectory("apps/web\u0000/etc")).toBe("");
    expect(normalizeRootDirectory("apps/\nweb")).toBe("");
  });

  it("ignores a value too long to be a real path", () => {
    expect(normalizeRootDirectory("a".repeat(501))).toBe("");
    expect(normalizeRootDirectory("a".repeat(500))).toBe("a".repeat(500));
  });
});
