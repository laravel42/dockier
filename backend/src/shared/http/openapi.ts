import cors from "@fastify/cors";
import sensible from "@fastify/sensible";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import type { FastifyInstance } from "fastify";
import {
  jsonSchemaTransform,
  jsonSchemaTransformObject,
  serializerCompiler,
  validatorCompiler,
} from "fastify-type-provider-zod";
import { env } from "../config.js";
import { routeSecurityFor } from "./api-security.js";

/**
 * Document metadata, exported so the emitted file and the live `/docs` cannot
 * describe themselves differently.
 *
 * The version is the API contract's, not the package's: there is no `/v1` and
 * no deprecation policy, because every consumer of this API ships with it (the
 * SPA). Treat a change here as a decision, not a release chore.
 */
export const API_VERSION = "0.1.0";

export const API_DESCRIPTION = [
  "The HTTP API behind the Dockier dashboard.",
  "",
  "**Internal.** Every route is consumed by this product's own SPA, which is why the",
  "document describes an administrative surface — provisioning, credentials, teardown —",
  "rather than a product API. A production backend serves neither `/docs` nor",
  "`/docs/json`; this file is generated from the code (`pnpm openapi:emit`).",
  "",
  "**Authentication.** Neon Auth proves who the person is; this API issues the bearer",
  "token that scopes a request to one organization. Routes additionally name the",
  "permissions they need in `x-required-permissions`; a route with an empty `security`",
  "is deliberately unauthenticated.",
  "",
  "**Request conventions.** `X-Workspace-Id` selects the active workspace on",
  "project-scoped routes and falls back to the organization's default workspace.",
  "`x-request-id` is echoed and flows into job logs as a correlation id.",
  "",
  "**Two things the schemas cannot tell you.** List endpoints are capped at 1000 rows by",
  "PostgREST, so a response at that size is probably truncated. And several routes run",
  "for minutes (project teardown, a synchronous deploy step) with no handler deadline,",
  "so a client timeout means \"still running\", never \"failed\".",
].join("\n");

/** One per service module. Routes tag themselves; this only adds the descriptions. */
export const API_TAGS = [
  { name: "platform", description: "Liveness and readiness probes" },
  { name: "auth", description: "Passwordless sign-in, sessions, memberships and 2FA" },
  { name: "users", description: "User profiles and organization membership" },
  { name: "projects", description: "Projects, workspaces, environment variables and tags" },
  { name: "roles", description: "Role definitions and permission sets" },
  { name: "deploy", description: "Cloud providers, deployments, SSH keys and the deploy hook" },
  { name: "domains", description: "Custom domains and their certificates" },
  { name: "network", description: "Basic Auth credentials and redirect rules on a deployed site" },
  { name: "commands", description: "Saved commands run on a project's server" },
  { name: "processes", description: "Long-running processes on a project's server" },
  { name: "observe", description: "Logs, heartbeats and activity for a deployed project" },
  { name: "notifications", description: "Channels and in-app notifications" },
  { name: "integrations", description: "Project-management integrations (Jira, Linear, ...)" },
  { name: "code-analysis", description: "Security scans, findings and rule management" },
  { name: "git-integration", description: "Git connections and repository intelligence" },
];

/**
 * Static security response headers.
 *
 * Deliberately a hook rather than @fastify/helmet: four static headers do not
 * justify a new dependency and its transitives. No CSP — this is a JSON API,
 * and a wrong policy would break swagger-ui for no gain.
 */
const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  // Stop content-type sniffing turning a JSON response into something else.
  "X-Content-Type-Options": "nosniff",
  // No part of this API is meant to be framed.
  "X-Frame-Options": "DENY",
  // Don't leak path or query (which can carry ids) to third-party origins.
  "Referrer-Policy": "no-referrer",
  // Force HTTPS for a year. Safe behind Railway, which terminates TLS.
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
};

function registerSecurityHeaders(app: FastifyInstance) {
  app.addHook("onSend", async (request, reply) => {
    // swagger-ui serves HTML/JS assets and sets its own CSP via staticCSP.
    // Leave its subtree alone so the docs page keeps working.
    if (request.url.startsWith("/docs")) return;

    for (const [header, value] of Object.entries(SECURITY_HEADERS)) {
      // Don't clobber a header a route set deliberately.
      if (!reply.hasHeader(header)) reply.header(header, value);
    }
  });
}

export async function registerPlatformPlugins(app: FastifyInstance, serviceName: string) {
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await app.register(cors, {
    origin: env.CORS_ORIGIN === "*" ? true : env.CORS_ORIGIN,
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  });
  await app.register(sensible);
  registerSecurityHeaders(app);
  // Every route's `security` is derived from the guards actually attached to
  // it, not declared per route. Added BEFORE swagger is registered so this
  // onRoute hook runs before the one swagger uses to collect routes — Fastify
  // runs them in the order they were added, and swagger must see the finished
  // schema. See http/api-security.ts for why this is derived.
  app.addHook("onRoute", (route) => {
    const { security, requires } = routeSecurityFor(route.preHandler);
    route.schema = {
      ...route.schema,
      security,
      ...(requires.length > 0 ? { "x-required-permissions": requires } : {}),
    };
  });

  await app.register(swagger, {
    openapi: {
      info: {
        title: `Dockier ${serviceName} API`,
        version: API_VERSION,
        description: API_DESCRIPTION,
      },
      // At least one ABSOLUTE url, or a reference UI cannot build a request
      // example from the document and shows "A valid request URL is required"
      // where the example belongs. The relative entry stays last so the
      // document is still usable from whatever host serves it.
      servers: [
        ...(env.API_PUBLIC_URL ? [{ url: env.API_PUBLIC_URL, description: "This deployment" }] : []),
        { url: `http://localhost:${env.PORT}`, description: "Local development" },
        { url: "/", description: "Same origin as the document" },
      ],
      tags: API_TAGS,
      components: {
        securitySchemes: {
          bearerAuth: {
            type: "http",
            scheme: "bearer",
            bearerFormat: "JWT",
            description:
              "This product's own tenant-scoped session token, valid for 7 days. Obtained by " +
              "posting a Neon Auth token to `POST /auth/neon/exchange` — Neon Auth (Managed Better " +
              "Auth) owns the credential and emails the one-time code; this API owns the session, " +
              "the organization scope and the permissions. There are no API keys.",
          },
          webhookSignature: {
            type: "apiKey",
            in: "header",
            name: "x-webhook-signature",
            description:
              "Hex HMAC-SHA256 of the raw request body, keyed with `WEBHOOK_SECRET`. Dockier's own " +
              "scheme for a caller that implements it (a CI job) — no git provider sends this header.",
          },
        },
      },
    },
    transform: jsonSchemaTransform,
    transformObject: jsonSchemaTransformObject,
  });

  // Development only. The complete OpenAPI document of a multi-tenant API maps
  // every route, parameter and error shape in the product, so production serves
  // neither /docs nor /docs/json. The spec is still generated above, so
  // `app.swagger()` keeps working for anything that wants to emit a file.
  if (env.NODE_ENV !== "production") {
    await app.register(swaggerUi, {
      routePrefix: "/docs",
      staticCSP: true,
      uiConfig: {
        docExpansion: "list",
        deepLinking: true,
      },
    });
  }
}
