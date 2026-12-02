/**
 * What a deploy hook delivery is allowed to deploy.
 *
 * The hook ignored its body entirely, so every POST deployed the project's
 * configured branch: a push to a feature branch, a tag push, and GitHub's
 * hook-creation ping all shipped to production.
 */
import { describe, it, expect } from "vitest";
import { classifyPushDelivery, parseGitPushEvent } from "../domain/push-delivery.js";

describe("classifyPushDelivery", () => {
  it("treats a bodyless or empty call as a manual trigger", () => {
    expect(classifyPushDelivery(undefined)).toEqual({ kind: "manual" });
    expect(classifyPushDelivery({})).toEqual({ kind: "manual" });
    expect(classifyPushDelivery("")).toEqual({ kind: "manual" });
    expect(classifyPushDelivery({ source: "ci" })).toEqual({ kind: "manual" });
  });

  it("reads a GitHub branch push", () => {
    expect(
      classifyPushDelivery({
        ref: "refs/heads/main",
        after: "abc123",
        repository: { full_name: "acme/my-app" },
      }),
    ).toEqual({
      kind: "push",
      event: { repository: "acme/my-app", branch: "main", commitSha: "abc123", provider: "github" },
    });
  });

  it("reads a GitLab branch push", () => {
    expect(
      classifyPushDelivery({
        ref: "refs/heads/dev",
        after: "def456",
        project: { path_with_namespace: "group/sub/my-app" },
      }),
    ).toEqual({
      kind: "push",
      event: { repository: "group/sub/my-app", branch: "dev", commitSha: "def456", provider: "gitlab" },
    });
  });

  it("answers the GitHub ping instead of deploying", () => {
    expect(classifyPushDelivery({ zen: "Design for failure.", hook_id: 1, hook: {} })).toEqual({ kind: "ping" });
  });

  it("refuses a tag push, naming the tag", () => {
    const result = classifyPushDelivery({
      ref: "refs/tags/v1.2.3",
      repository: { full_name: "acme/my-app" },
    });
    expect(result.kind).toBe("ignored");
    expect(result.kind === "ignored" && result.reason).toContain("v1.2.3");
  });

  it("refuses a provider delivery that is not a push, rather than falling through to manual", () => {
    const result = classifyPushDelivery({
      object_kind: "merge_request",
      project: { path_with_namespace: "acme/my-app" },
    });
    expect(result.kind).toBe("ignored");
  });
});

describe("parseGitPushEvent", () => {
  it("reads a Bitbucket branch change and skips a tag change", () => {
    expect(
      parseGitPushEvent({
        repository: { full_name: "acme/my-app" },
        push: { changes: [{ new: { type: "branch", name: "main", target: { hash: "aaa" } } }] },
      }),
    ).toEqual({ repository: "acme/my-app", branch: "main", commitSha: "aaa", provider: "bitbucket" });

    expect(
      parseGitPushEvent({
        repository: { full_name: "acme/my-app" },
        push: { changes: [{ new: { type: "tag", name: "v1" } }] },
      }),
    ).toBeNull();
  });
});
