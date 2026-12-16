/**
 * What credential a route actually requires, read off the guard that enforces it.
 *
 * The OpenAPI document has to state how to authenticate, and the only honest
 * source for that is the pre-handler list: a hand-maintained `security` on each
 * route schema drifts the first time someone adds a route and forgets, and a
 * document that claims a route is authenticated when it is not is worse than one
 * that says nothing. So each guard carries its own answer and `openapi.ts`
 * derives the route's security from whichever guards are attached.
 *
 * Marked with a `Symbol.for` key rather than a plain property so it cannot
 * collide with anything Fastify puts on a handler, and so it never shows up in
 * a serialized handler or a log line.
 */

/** Keys of `components.securitySchemes` in the generated document. */
export type SecurityScheme = "bearerAuth" | "webhookSignature";

export interface GuardSecurity {
  scheme: SecurityScheme;
  /**
   * What the guard checks beyond the credential itself: permission keys, or a
   * short phrase for a check that is not a permission ("organization owner").
   * Surfaced as `x-required-permissions`, which is the question an internal
   * reader has about a route most often and the one the schemas cannot answer.
   */
  requires?: readonly string[];
}

const GUARD_SECURITY = Symbol.for("dockier.guardSecurity");

/** Record what a pre-handler enforces. Returns the same function. */
export function markGuard<T extends (...args: never[]) => unknown>(fn: T, security: GuardSecurity): T {
  Object.defineProperty(fn, GUARD_SECURITY, { value: security, enumerable: false });
  return fn;
}

function guardSecurityOf(handler: unknown): GuardSecurity | undefined {
  if (typeof handler !== "function") return undefined;
  return (handler as unknown as Record<symbol, GuardSecurity | undefined>)[GUARD_SECURITY];
}

export interface RouteSecurity {
  /** OpenAPI `security` for the route. Empty array = deliberately public. */
  security: Array<Record<string, string[]>>;
  /** Everything the attached guards check, deduplicated. */
  requires: string[];
}

/**
 * Resolve a route's security from its pre-handlers.
 *
 * A route can carry several guards (`requireProjectPermission` is a permission
 * check plus a project-ownership check), and an unmarked pre-handler — a rate
 * limiter, a body size check — contributes nothing, which is why this reads the
 * marks rather than counting handlers.
 */
export function routeSecurityFor(preHandler: unknown): RouteSecurity {
  const handlers = Array.isArray(preHandler) ? preHandler : preHandler ? [preHandler] : [];
  const schemes = new Set<SecurityScheme>();
  const requires = new Set<string>();

  for (const handler of handlers) {
    const guard = guardSecurityOf(handler);
    if (!guard) continue;
    schemes.add(guard.scheme);
    for (const requirement of guard.requires ?? []) requires.add(requirement);
  }

  return {
    security: [...schemes].map((scheme) => ({ [scheme]: [] })),
    requires: [...requires],
  };
}
