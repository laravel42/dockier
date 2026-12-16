/**
 * The committed OpenAPI document, and the two things it must not get wrong.
 *
 * 1. DRIFT. `docs/api/openapi.json` is generated from the route schemas, and a
 *    stale copy is a contract nobody is holding to. Regenerate with
 *    `pnpm openapi:emit`.
 *
 * 2. A ROUTE REPORTED AS PUBLIC THAT IS NOT. Each route's `security` is derived
 *    from the guards attached to it (shared/http/api-security.ts), which cannot
 *    see a guard invoked INSIDE a wrapper pre-handler — the domain-resume route
 *    was reported as unauthenticated for exactly that reason. A document that
 *    says a route needs no credential is worse than one that says nothing, so
 *    every unauthenticated operation is listed here with why.
 *
 * Deliberately no config mock: the generator fills placeholder env itself and
 * boots the gateway in process, which is what makes the document real rather
 * than a second description of it.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  OPENAPI_PATH,
  buildOpenApiDocument,
  serializeOpenApiDocument,
  type OpenApiDocument,
} from "../generate-openapi.js";

/**
 * Operations that deliberately require no credential.
 *
 * Adding a line here is a security decision, which is the point: a new route
 * that lands in this list without one fails the test instead of appearing in a
 * published document as open.
 */
const PUBLIC_OPERATIONS: Record<string, string> = {
  "GET /healthz": "Liveness probe. Static literal, no tenant data.",
  "GET /readyz": "Readiness probe, reports queue state only.",
  "POST /auth/passwordless/start": "Sign-in: asks for the emailed code. Rate-limited.",
  "POST /auth/passwordless/verify": "Sign-in: exchanges the code for the session token.",
  "POST /auth/register/start": "Sign-up: the caller has no account yet.",
  "POST /auth/2fa/verify": "Second factor, verified against the challenge token in the body.",
  "GET /auth/neon/config": "Public client config for the Neon Auth exchange.",
  "POST /auth/neon/exchange": "Exchanges a Neon Auth token for this product's session token.",
  "GET /heartbeats/{heartbeatId}/ping":
    "Pinged by a customer's own cron or agent, which holds no session. The unguessable id in the path is the credential.",
  "POST /projects/{projectId}/deploy/hook":
    "Provider webhook. Authenticated inside the handler by the provider's delivery signature or a per-project token, and rate-limited — see AGENTS.md.",
};

function operationIds(document: OpenApiDocument, predicate: (op: Record<string, unknown>) => boolean): string[] {
  const found: string[] = [];
  for (const [path, item] of Object.entries(document.paths)) {
    for (const [verb, operation] of Object.entries(item)) {
      if (predicate(operation as Record<string, unknown>)) {
        found.push(`${verb.toUpperCase()} ${path}`);
      }
    }
  }
  return found.sort();
}

const { document } = await buildOpenApiDocument();

describe("the committed OpenAPI document", () => {
  it("matches what the code generates", () => {
    const committed = readFileSync(OPENAPI_PATH, "utf8");
    // A whole-document diff is unreadable, so compare the operation list first:
    // an added or renamed route is the common cause and this names it.
    const committedPaths = Object.keys((JSON.parse(committed) as OpenApiDocument).paths).sort();
    expect(committedPaths).toEqual(Object.keys(document.paths).sort());
    expect(committed).toBe(serializeOpenApiDocument(document));
  });

  it("describes every route the gateway serves", () => {
    // A route whose schema carries no tag is absent from every generated
    // reference page, so the surface silently shrinks.
    const untagged = operationIds(document, (op) => !Array.isArray(op.tags) || op.tags.length === 0);
    expect(untagged).toEqual([]);
  });

  it("states a credential for every route except the ones listed here", () => {
    const open = operationIds(document, (op) => Array.isArray(op.security) && op.security.length === 0);
    expect(open).toEqual(Object.keys(PUBLIC_OPERATIONS).sort());
  });

  it("declares the schemes those credentials refer to", () => {
    const schemes = (document.components as { securitySchemes?: Record<string, unknown> })?.securitySchemes ?? {};
    const used = new Set<string>();
    for (const [, item] of Object.entries(document.paths)) {
      for (const [, operation] of Object.entries(item)) {
        for (const requirement of ((operation as { security?: Array<Record<string, unknown>> }).security ?? [])) {
          for (const scheme of Object.keys(requirement)) used.add(scheme);
        }
      }
    }
    expect([...used].sort()).toEqual(Object.keys(schemes).sort());
  });
});
