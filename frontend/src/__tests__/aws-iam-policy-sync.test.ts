/**
 * The IAM policy exists twice on purpose — in the provider form, where a tenant
 * can reach it, and in docs/operations/aws-static-hosting-iam.md, which explains
 * each permission. A permission added to one and not the other is a support
 * ticket that starts with AccessDenied, so the two action sets must match.
 */
import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { AWS_IAM_POLICY } from "@/data/awsIamPolicy";

// Resolved from cwd, not import.meta.url: under vite/jsdom that is an http URL.
// The suite runs from the repo root and from frontend/, hence both candidates.
const DOC = "docs/operations/aws-static-hosting-iam.md";
const DOC_PATH = [resolve(process.cwd(), DOC), resolve(process.cwd(), "..", DOC)].find(existsSync);

interface Policy {
  Statement: Array<{ Action: string | string[] }>;
}

function actionsOf(policy: Policy): string[] {
  return policy.Statement.flatMap((s) => (Array.isArray(s.Action) ? s.Action : [s.Action])).sort();
}

describe("AWS IAM policy", () => {
  it("grants the same actions in the UI and in the operations doc", () => {
    expect(DOC_PATH, `${DOC} not found from ${process.cwd()}`).toBeDefined();
    const doc = readFileSync(DOC_PATH!, "utf-8");
    const block = doc.match(/```json\n([\s\S]*?)\n```/);
    expect(block, "no JSON policy block in the doc").not.toBeNull();
    const fromDoc = actionsOf(JSON.parse(block![1]) as Policy);
    const fromUi = actionsOf(JSON.parse(AWS_IAM_POLICY) as Policy);
    expect(fromUi).toEqual(fromDoc);
  });
});
