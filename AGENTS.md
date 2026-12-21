# AGENTS.md — Dockier

Instructions for AI coding agents working on this codebase.

## Project overview

Dockier is a developer platform that connects source code repositories to security scanning, AI-powered project analysis, deployment automation, and project management — all from a single dashboard. See `PRODUCT.md` for the full feature set and `DESCRIPTION.md` for goals, scope, non-goals, and success criteria.

**Design system:** In-app UX follows the token system implemented in `frontend/src/index.css` — a graphite neutral base with a sand/ochre primary accent, `dusk` / `cream` / `seed` scales, and **Adelphi PE** across every type role (sans, display, heading, mono), with Space Grotesk as its fallback. Adelphi PE arrives from Adobe Typekit via the `use.typekit.net` stylesheet in `frontend/index.html` — it was trialled as an experiment and then adopted, so do NOT "revert the font experiment"; removing that link silently drops the product to the fallback. Theming is token-driven via `data-theme` light and dark variants over shadcn/ui primitives. The berry scale (`dockier-50`…`dockier-900`) is **legacy**, reserved for severity states and marketing accents only — it is not the product's primary identity. `PRODUCT.md` → *Brand Commitments* is the binding record.

> **Superseded:** an earlier UX parity program aligned the app to the sibling `web-berry` design system (Bely/Soleil via Adobe Typekit, berry as the primary world). That is no longer the target, and the sibling repository is not part of this checkout — do not restore it as the authority.

Delivery is tracked in Linear project *Dockier App — UX Parity & Hardening*; see `docs/delivery/multi-agent-playbook.md` for agent routing and quota guidelines.

## Tech stack

- **Backend:** Fastify + TypeScript (modular service routes in `backend/src/services`)
- **Frontend:** React 19 + Vite + Tailwind CSS v4 (in `frontend/`)
- **Database:** Neon Postgres, reached through a self-hosted PostgREST (canonical schema via `migrations/`)
- **Package manager:** pnpm (v11, pinned via root `packageManager`) — do NOT use npm or yarn
- **Language:** TypeScript (strict mode, ES2022 target, bundler module resolution)
- **Testing:** Vitest — tests live in `__tests__/` directories, files named `*.test.ts`
- **AI:** OpenAI API, model from `OPENAI_MODEL` (see `shared/config.ts` for the default) — server-side only
- **Infrastructure:** Pulumi (GCP), CloudFormation (AWS)
- **Scanning:** Semgrep (curated opengrep corpus in `code-analysis/rules/opengrep`), SonarQube Community (self-hosted, see *Security scans*), and Dockier's own regex rules

## Repository structure

```text
├── backend/           → Fastify runtime and service route modules
│   ├── src/services/  → Domain routes (auth, users, deploy, git, etc.)
│   └── src/shared/    → Auth, config, OpenAPI, database client/types
├── code-analysis/     → Security rule assets (`rules/opengrep`)
├── infra/             → Infrastructure configuration
├── frontend/          → React SPA (separate package.json)
└── migrations/        → Canonical SQL migrations
```

## Service conventions

Fastify service route modules live under `backend/src/services/<domain>/routes.ts`.

### Key patterns

- **Database access:** Use `dbClient` from `backend/src/shared/database/client.ts` with typed payloads and explicit row-to-response mapping. It is a PostgREST client (`@supabase/postgrest-js`, the query builder that was always inside supabase-js) pointed at a PostgREST instance we run ourselves in front of Neon — so `PGRST116`, `23505`, `count: exact` and the 1000-row cap all behave as they always did.
- **Secrets:** Local fallback in gitignored root `.env`. Production: Cloudflare Secrets Store (`pnpm secrets:push`, `LOAD_SECRETS_FROM=cloudflare`). Backend hosted on Railway — see `docs/operations/railway.mdx`.
  - Core: `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `JWT_SECRET`, `DATABASE_URL`, `MIGRATE_URL`
  - Git integrations: `GITHUB_APP_*`, `GITLAB_APP_*`
  - AI: `OPENAI_API_KEY`, `OPENAI_MODEL`, `AI_DOCKERFILE_REVIEW`
  - Deploy (Dokploy): `DOKPLOY_API_URL`, `DOKPLOY_API_TOKEN`, `DOKPLOY_SSH_KEY_ID`, `DEPLOY_PROVIDER` (`"dokploy"` | `"native"`)
  - Deploy (legacy/AWS): `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION`
  - Scanning: `SONARQUBE_URL`, `SONARQUBE_TOKEN` (`SONAR_HOST_URL` / `SONAR_TOKEN` are accepted as aliases)
  - Secrets bridge: `LOAD_SECRETS_FROM` (`"cloudflare"` to pull from Cloudflare Secrets Store at boot)
  - **Two tiers, deliberately.** Variables the Fastify process itself reads are declared in the zod schema in `backend/src/shared/config.ts` and reached through the validated `env` object — that is where defaults and format rules live, and the schema is the authoritative list for the running backend. Build- and ops-only variables are consumed *outside* the validated config (`MIGRATE_URL` by `infra/setup-external-db.sh`, `GITHUB_APP_*` / `GITLAB_APP_*` and `AWS_*` by git-integration and infra tooling, `LOAD_SECRETS_FROM` by the secrets bootstrap in `backend/src/shared/env/` which runs *before* validation and therefore cannot depend on it). They are intentionally **not** in the schema; do not force them in, since the backend would then validate variables it never reads through `env`. When adding a variable, put it in the schema only if the Fastify process reads it, and list it in `.env.example` either way.
- **Auth:** **Neon Auth (Managed Better Auth) owns the credential and emails the one-time code.** The SPA signs in through `@neon/auth`, then posts the Neon token to `POST /auth/neon/exchange`, which verifies it against Neon's JWKS and issues this product's own tenant-scoped JWT (7 days) — that token is what every protected endpoint checks, through the auth pre-handler in `backend/src/shared/auth/auth.ts`. Optional TOTP 2FA is ours and gates the tenant token, because Managed Better Auth has no MFA. Supabase Auth is gone; `.kiro/specs/neon-migration/plan.md` records what replaced it and why. `services/auth/domain/email-otp.ts` and its Resend integration still exist behind `POST /auth/passwordless/start|verify`, but **the sign-in UI no longer calls them** — do not describe Resend as the product's code delivery, and do not treat that path as the live one.
- **Row mapping:** Database rows use snake_case. API responses use camelCase. Each service has a `rowToX()` mapper function.
- **The permission cache must be invalidated by every write that REDUCES authority.** `shared/permissions/authorization.ts` caches a resolved decision per `${userId}:${tenantId}` for 30 s. That TTL is fine for a grant and wrong for a revocation, because the permissions a downgrade removes are the ones needed to undo it: a demoted admin used to keep Admin for the rest of the window and restore their own role with a write that outlives the cache. So `updateUserRole` calls `invalidatePermissionCache(userId, tenantId)` and `updateRole` calls `invalidateTenantPermissionCache(tenantId)` — the latter because a role's permission set is shared and the cache has no key per role. `deleteRole` needs neither: it refuses while any membership still holds the role, so no cached holder can exist. Deleting the key alone is not enough — a resolution already in flight would re-cache the pre-write answer — which is why the resolver captures a per-tenant **generation** before reading the database and refuses to cache a result whose generation moved on. `updateUserRole` also refuses a self-targeted change, since `canManageRole` would otherwise judge it against the authority being replaced.

### Workspaces (organization → workspace → project)

A tenant's projects are divided into **workspaces** (`workspaces` table, migration 0098). The hierarchy is `organization_id` → `workspace_id` → `project_id`.

- **`workspace_id` lives on `projects` and nowhere else.** Every other project-scoped table already carries `project_id` and inherits the workspace through it. Do NOT add the column to a child table: it would have to be backfilled, kept in sync, and could then disagree with its project's. The filter belongs in the project list/create path, which is the only place that has no `projectId` to derive it from.
- **A workspace is not a permission boundary.** Every member of the organization sees every workspace, so there is no membership table, no workspace permission, and the permission cache keeps its `${userId}:${tenantId}` key. Routes with a `:projectId` authorize by organization exactly as before — `requireProjectAccess` does not filter on workspace, so a deep link to a project in another workspace of the same tenant still works.
- **Workspace writes are gated on `workspace:manage`**, held by the Admin template and not by Member; reading the list needs `project:view`, since the switcher is on every page. NOT `organization:manage`: that one is in `OWNER_ONLY_PERMISSIONS` and no role can hold it, so gating on it left every Admin with the create/rename/delete controls simply absent (`has()` was false) and the routes answering 403. **A new permission key reaches existing tenants only by a one-off grant**: `seedDefaultRoles` runs only when a tenant is created, so adding a key to a template serves new organizations alone and existing Admin roles keep the set they were seeded with. Deliberately NOT a migration (it changes no schema) — the two idempotent INSERTs are in `.kiro/specs/workspaces/plan.md` → *Puesta en marcha*, run by hand per populated database. Add the key to `frontend/src/config/permissions.ts` too (both `PERMISSION_KEYS` and `PERMISSION_SECTIONS`), or the role editor silently cannot grant it.
- **Settings tabs live in the URL** (`useUrlSection(visibleTabKeys, "tab")`), so `/settings?tab=workspaces` is linkable — which is what the switcher's "Manage workspaces" item needs. Before this the tab was component state and the link landed on Profile.
- **The active workspace arrives in the `X-Workspace-Id` header**, set once in `frontend/src/services/request.ts` and resolved by `resolveWorkspaceId()` in `shared/http/workspace-scope.ts`. Not a JWT claim: the workspace changes several times a session, two tabs can sit in different workspaces, and a token would otherwise stay valid naming a deleted workspace. A header naming another organization's workspace is a 403 — never a silent fallback to the default. A missing header falls back to the organization's `is_default` workspace, which is what `curl` and any pre-header client get.
- **Switching workspace re-scopes the app client-side** (`switchTo` in `frontend/src/context/WorkspaceContext.tsx`): it writes the id to localStorage synchronously — `services/request.ts` reads it there per request — bumps an `epoch`, and navigates to `/projects`. `Layout` keys the routed `<Suspense>` on that epoch, so the pages remount and refetch under the new workspace. The remount is the mechanism and not an accident: pages keep their rows in `useAsyncData` component state and none of them list the workspace in their deps, so without it every open list would keep showing the previous workspace's rows. The epoch never changes on first load, so there is no extra fetch on a normal page view. An earlier version reloaded the document instead; `frontend/e2e/workspace-switch.spec.ts` asserts it does not.
- **The workspace list lives in that context, not in each component.** The switcher, the Settings tab and the project's Workspace row all read it, so a create or rename appears in the navbar without its own refetch, and a stored id that no longer exists (deleted workspace, tenant switch) is replaced through the same `epoch` path — otherwise every project request answers "Workspace not found".
- **Deleting a workspace is refused while it holds projects** (and the default workspace cannot be deleted at all). The FK is `ON DELETE RESTRICT`, deliberately not a cascade: dropping project rows would leave their VMs, buckets and distributions billing with nothing in the product naming them, since those are only released through teardown.
- **Deliberately still tenant-wide:** the Dashboard aggregates (`open_findings_total`, `latest_scans_for_projects`, `actionable_finding_counts`, the badge and favicon batch routes), the notification bell, and `project_tags`. Tags are a shared vocabulary and assignments are per project, so they filter implicitly; the aggregates are left alone because that part of the product is being removed. Consequence to know: Dashboard counts do not match the project list of the active workspace. If one of these ever needs dividing, the pattern is a nullable `workspace_id` where NULL means "visible in every workspace", not a NOT NULL column plus a backfill.
- **Dokploy is unaffected:** `dokploy_tenant_projects` still maps one Dokploy project per organization, and pg-boss jobs carry `projectId`/`tenantId` as before.

### Platform hardening

Cross-cutting behaviour configured on the Fastify factory in `backend/src/app.ts` and in `backend/src/shared/http/`. Treat these as load-bearing — each one exists for a specific failure that already happened or was one refactor away.

- **`trustProxy: (_, hop) => hop < 1`** — one trusted hop. It trusts only the LAST hop of `X-Forwarded-For`, so a client cannot spoof its address by prepending entries (which `true` would allow). `1` is Railway's single proxy hop; raise it only if another proxy layer is added. It is a function rather than the number `1` because Fastify ≥ 5.12 treats a numeric `trustProxy` as trust-nothing, which silently reintroduced the single-bucket failure below; the function keeps the old hop-count semantics and so assumes the app is reachable only through Railway's proxy. Without it `request.ip` is the proxy's address for every caller and the IP-keyed `rateLimit()` in `shared/http/rate-limit.ts` collapses into one global bucket. Covered by tests that inject `x-forwarded-for`.
- **Log redaction** — `shared/http/log-redaction.ts` provides `LOG_REDACT_PATHS` and `redactedReqSerializer`, wired into BOTH the Fastify request logger (`app.ts`) and the standalone worker logger (`shared/logger.ts`). Credential headers are censored and the `?token=` query param is masked, because the scan WebSocket route takes its JWT in the query string (browsers cannot set headers on a `WebSocket`) and Fastify logs full request URLs. Any new logger must reuse both exports.
- **Security response headers** — an `onSend` hook in `shared/http/openapi.ts` sets `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy` and HSTS. Deliberately a hook rather than `@fastify/helmet`: four static headers do not justify the dependency. The `/docs` subtree is excluded so swagger-ui's own `staticCSP` applies, and an existing header is never clobbered. No CSP — this is a JSON API and a wrong policy would break the docs UI. **swagger-ui itself is registered only when `NODE_ENV !== "production"`**, so a production backend serves neither `/docs` nor `/docs/json`: the document maps every route, parameter and error shape of a multi-tenant API. `@fastify/swagger` stays registered either way, so `app.swagger()` still generates the spec in-process. Pinned by `shared/http/__tests__/openapi-docs-gate.test.ts`, which needs its own file because the env is mocked per module.
- **Timeouts — there is no handler deadline.** `requestTimeout: 60_000` is Node's: it bounds how long the client has to send the COMPLETE request, not how long the handler may run. The `handlerTimeout` values on individual routes are **inert** — Fastify has no such route option and nothing here implements one, so a slow route runs to completion however long it takes. The consequence lands on the client: a long synchronous endpoint needs a generous timeout in `frontend/src/services/`, and the caller must treat its own timeout as "still running", not as a failure. The project teardown button did the opposite and reported a failed teardown for infrastructure that had in fact been deleted, inviting a retry against resources that were already gone (`pages/ProjectDetail/hooks/useInfraTeardown.ts` now handles `ApiError.isTimeout` explicitly).
- **Request ids** — `requestIdHeader: "x-request-id"` with a `randomUUID()` fallback, so a trace started by the frontend or a load balancer survives the backend boundary. Fastify's default per-process counter restarted on every deploy and collided across split service instances. `request.id` flows into pg-boss as `correlationId` (see `shared/database/queue.ts`), so worker logs join up with the originating request.
- **Health vs readiness** — `GET /healthz` is liveness and is a static literal; existing platform probes depend on its exact payload, so do not change it. `GET /readyz` is readiness and reports `isQueueReady()` (200 `ready` / 503 `degraded`), because `run-server.ts` tolerates a failed queue start by design and serves traffic anyway — a state `/healthz` cannot express. `/readyz` is intentionally NOT wired to a platform probe: failing closed would pull traffic from an instance that is still serving HTTP correctly.
- **Job retries** — `createWorker` in `shared/database/queue.ts` sets `retryBackoff` with a 30s base delay. pg-boss defaults `retryDelay` to 0, which fired every attempt within seconds of the first and was useless against the failures that dominate here (rate-limited provider APIs, briefly-down dependencies). Exhausted jobs land in a dead-letter queue: `createWorker` defaults `deadLetter: true`, registering `<queueName>-dead` and pointing the queue at it with `updateQueue` (pg-boss's `createQueue` silently ignores a changed `deadLetter` on an existing queue). `cert-poll` opts out — its cron re-derives pending work every minute, so a failed sweep carries no state. There is deliberately no consumer on the dead-letter queues: a worker there would re-run work that already failed every attempt. Inspect with `select id, created_on, data from pgboss.job where name = '<queue>-dead'`; replay by re-sending that `data` to the original queue.

### Push-to-deploy and deploy hook authentication

`POST /projects/:projectId/deploy/hook` (`backend/src/services/deploy/routes/git-push-webhook.ts`) accepts **three** credentials, and all three must keep working:

1. The provider's own delivery signature, for a webhook Dockier registered itself: GitHub's `X-Hub-Signature-256` (HMAC-SHA256 over the raw body) or GitLab's `X-Gitlab-Token` (the secret in plain). Verified in `verifyProviderSignature` against the secret in `settings.deployHook`, which is stored **encrypted** (`encryptJson`). These hook URLs carry NO token, so nothing secret reaches the provider's delivery log.
2. A cryptographically random per-project token stored in the existing `projects.settings` jsonb column (no dedicated column, no migration) — the manual path, and what a CI job uses.
3. The legacy `projectId.slice(0, 8)` prefix, kept as a fallback because hook URLs are already deployed in the wild.

**`requireWebhookSignature` is not a provider check and never was.** It expects an `x-webhook-signature` header carrying a bare hex HMAC, which is Dockier's own scheme: GitHub sends `X-Hub-Signature-256: sha256=…`, GitLab sends a plain token, Bitbucket signs nothing. So `POST /deploy/webhook/git-push` cannot be called by any provider — it is for a caller that implements Dockier's scheme (a CI job), and the UI must not recommend it for a provider webhook. `rawBodyPlugin` buffers the raw body for `x-hub-signature-256` as well, because that HMAC is over the bytes as received.

**The body decides what a delivery deploys** (`deploy/domain/push-delivery.ts`). The route used to ignore it, so any POST deployed the configured branch: a push to a feature branch, a tag push and GitHub's hook-creation `ping` all shipped to production. `classifyPushDelivery` returns `push` (branch pushes only), `ping` (answered 200, no deploy), `ignored` (anything else that looks like a provider delivery) or `manual` (no body — the curl/CI trigger, which keeps deploying the configured branch). An unrecognised provider payload must stay `ignored`: falling through to `manual` is the original bug. A discarded delivery records a `push_ignored` activity event, because a push that deploys nothing is exactly when the user needs to see it arrived.

**These two webhook routes carry a form-urlencoded parser, scoped.** GitHub's webhook form defaults to `application/x-www-form-urlencoded` with the JSON in a `payload` field, and Fastify ships parsers for JSON and text only — that default answered **415** before the handler, which the user sees only as a red delivery in GitHub. `registerGitPushWebhookRoutes` wraps its routes in `app.register()` so the parser does not apply to every JSON API route.

**Enabling the toggle registers the webhook** (`projects/domain/push-to-deploy-setup.ts`, routes at `POST`/`DELETE`/`GET /projects/:projectId/deploy/push-to-deploy`, `project:manage`). Not a plain `PUT /projects/:id` settings write: the response reports whether registration succeeded, and the toggle stays **on** with the manual URL when the provider refuses (a token without `admin:repo_hook` / Maintainer is the common case). Enabling again deletes the previous hook first, so a repository never ends up with two. Disabling clears `settings.deployHook` even when the delete failed, and returns the reason — a stored hook we could not delete would make the next enable report that failure instead of its own result. Bitbucket is deliberately unsupported: it signs no delivery, so registration could only authenticate by the URL token, which is the thing registration exists to avoid. **`API_PUBLIC_URL` is what makes any of this work** — it is the URL handed to the provider. Unset, the backend returns the hook path and the frontend prefixes its own API base, which is useful for `curl` in development and unreachable by a provider.

**Who triggered a deploy is on the row** (`deployments.triggered_by`, migration 0097; `'manual' | 'push' | 'hook'`, plain TEXT with no check constraint). The pg-boss `correlationId` ("push-to-deploy:<sha>") exists for log correlation and never reached the table, so nothing in the product could show that push-to-deploy had fired.

**`handleGitPushEvent` matches a normalized `owner/repo`, not the raw string.** A webhook names the repository `owner/repo` while `projects.repository` holds the provider web URL for every project created from the repo picker (the form submits `repo.url`). The `.eq("repository", …)` this replaced never matched, so the shared endpoint answered `{ success: true, triggered: 0 }` for every push. It narrows on branch in SQL and compares `repoRefKey` (lowercased `parseRepositoryRef`) in Node; an `owner/repo` column is the upgrade if that read ever gets expensive.

Form 2 is not real authentication — it is derived from the `projectId` in the request path, so anyone who can build the URL can compute it. It survives only for backward compatibility; never present it as a security control, and do not extend the pattern to new routes. The route is rate-limited (5/min) because it is an unauthenticated path into the most expensive operation in the product. Tokens are compared with `timingSafeEqual`, mirroring `verifyWebhookSignature` in `shared/http/security.ts`.

**That 5/min is per process, not per cluster.** `shared/http/rate-limit.ts` keeps its counters in an in-process `MemoryCache`, so the effective ceiling is 5 × the number of instances, and every counter resets on deploy. With the legacy token derivable from the URL, this limiter is the only thing standing in front of the route — so do not describe it as a cluster-wide budget, and before scaling the backend horizontally either accept the multiplied ceiling or move the store to Redis (the file's own header says as much).

The response shape is deliberately `200 { success: false }` on a bad token rather than a `401`. That is worse REST but a client may depend on it; changing it is a contract break.

The sibling route `POST /deploy/webhook/git-push` is protected by `requireWebhookSignature` and is the pattern to copy for a webhook **Dockier itself** calls. It is NOT a provider path (see above), and its `WEBHOOK_SECRET` is shared instance-wide while the route matches projects by repo+branch across tenants — the cross-tenant fan-out the per-project route deliberately avoids. Prefer the per-project route for anything provider-facing.

### Docker Compose deploys

`deployStrategy: "compose"` runs the repo's own compose file as ONE Dokploy Compose resource
holding N containers. Pipeline: `deploy/domain/dokploy/compose-pipeline.ts`.

**Compose is a resource KIND, not a build type.** Dokploy's `compose` table has no build type and
there is no `compose.saveBuildType` — each service builds from its own `build:` or runs its own
`image:`. So it is parallel to an application (and to `mysql`/`postgres`/`redis`), not a seventh
member of `DokployBuildType`. Nothing from `configure-app` carries over: no build type, no run
command, no PORT/HOST injection, no Railpack tuning.

**Routing inverts `DEPLOY_PROVIDER`, like static does.** `routePipeline` sends compose to Dokploy
always: the native pipeline builds one image and runs one container and has no compose target at
all, so `native` would fail obscurely rather than deploy.

**Two tables, two purposes.** The user's choices (which compose file, which service is public, its
port) live in `projects.settings.compose` — they must survive a redeploy and a rollback and be
editable without deploying. The Dokploy ids live in `dokploy_composes` (migration 0079), which
keeps `UNIQUE (project_id)` because a stack is one resource. `getProjectResource()` in
`dokploy/mappings.ts` is the single chokepoint every consumer branches on; it checks compose first,
so a stale application row can never win over a live stack.

**The entry port is the routing decision, not metadata.** Dokploy writes whatever is passed to
`domain.create` straight into that service's Traefik `loadbalancer.server.port` label (verified via
`compose.getConvertedCompose`). A wrong value is a Bad Gateway behind a valid certificate, with no
other symptom. So when the port cannot be determined, **no domain is attached** and the log says
why — never a 3000 default. Resolution chain, first hit wins (`lib/compose/entry.ts`): `ports:`
(the CONTAINER side of `8080:3000`) → `expose:` → the service's own Traefik loadbalancer label →
`EXPOSE` in the service's build Dockerfile → ask the user.

**The domain is registered BEFORE the deploy is triggered** (`stages/deploy-compose.ts`), the
opposite of the application path, and this ordering is the feature. Compose routing is docker
LABELS, which Dokploy bakes into the compose file it writes at `compose.deploy` time from the
domains that exist then; a domain created afterwards is in the database and in
`compose.getConvertedCompose` but not on the running containers, so Traefik has no router and the
new URL answers its own plain-text `404 page not found`. The application path is right to resolve
its URL afterwards — Dokploy writes application routing into a standalone Traefik dynamic-config
file that takes effect without redeploying, and compose has no such file. A 404 with
`Content-Type: text/plain` and 19 bytes is Traefik's, never the app's.

**Entry-service choice is not a ports heuristic.** The reference repo publishes no ports at all.
Order: on `dokploy-network` AND declaring no Traefik router of its own (a service that routes
itself is already reachable and is not the front door) → on `dokploy-network` → has a published
port → conventionally named → give up and ask. Build-only pseudo-services (`network_mode: none`,
`entrypoint: ["true"]`) are never candidates.

**Compose files are not at the repo root.** `lib/compose/discovery.ts` scans the whole tree and
ranks candidates (a path containing `dokploy` → the root → a deploy/prod path → everything else;
local/dev/test/CI paths sort last). `build.context` is relative to the **compose file's directory**,
not the repo root — resolving it against the root reports every context as missing.

**Dokploy does not read `env_file`.** The project's env vars are the ONLY source, written via
`compose.saveEnvironment` with `createEnvFile: true`. This is what makes the pre-flight check
possible: `${VAR:?…}` makes `docker compose` abort, and its error reaches only a build log the user
cannot read — so `stageConfigureCompose` blocks the deploy up front and names every missing
variable, before creating anything.

**`composePath` can only be set by `compose.update`.** `compose.create` ignores it and keeps the
`./docker-compose.yml` default. `serverId` is the opposite — fixed at create, absent from the
update schema. `compose.delete` defaults `deleteVolumes` to **false**, so teardown must pass
`true` or the stack's named volumes outlive it.

**Teardown shipped with the deploy path, deliberately.** A compose project's `server.remove` is
rejected while the stack runs ("Server has active services"), so without the compose branch in
`lifecycle/dokploy-teardown.ts` the VM is never terminated and keeps billing on the user's own
cloud account. Domains are enumerated by `domain.byComposeId` — `domain.byApplicationId` returns
nothing for a stack and would leave every host claimed by a deleted resource.

**Deliberately not supported, each for a reason:**
- **Basic Auth and redirects: impossible.** Dokploy's `security` and `redirects` tables reference
  `applications.applicationId` with no compose column, and their create procedures take only an
  applicationId. `network/domain/dokploy-applier.ts` returns an explicit message naming the
  workaround (Traefik middleware labels in the compose file). It still reports compose as a Dokploy
  project, so it cannot fall through to the legacy nginx/SSM applier.
- **Database provisioning**, when the stack declares its own (`lib/compose/databases.ts`).
  Injecting a second Postgres and overriding `DATABASE_URL` points a working stack at the wrong
  server. A file declaring none keeps the normal service picker.
- **Post-deploy commands and command execution.** A stack is N containers named
  `<appName>-<service>-N`; running a command means naming a service first, which the API does not
  express yet.

**A "done" deploy is not a running stack, so the compose path reports container state**
(`reportStackHealth` in `stages/deploy-compose.ts`). `compose.deploy` returns when
`docker compose up -d` returns, which is when the containers are CREATED — a service that crashes
on boot a second later is a completely successful deploy as far as Dokploy is concerned, and the
user has no Dokploy access to discover otherwise. So after a successful deploy the stage waits a
few seconds and reads `docker.getContainersByAppNameMatch` (`appName` IS the compose project name,
because Dokploy runs compose with `-p <appName>`; it filters on the
`com.docker.compose.project` label), then names every container that is not running. `Exited (0)`
is deliberately not reported — a one-shot migration service finishes and stays exited — while a
non-zero exit, a restart loop and `(unhealthy)` are. It is diagnostic only and wrapped in its own
try/catch: it must never turn a successful deploy into a failure.
**Deliberately NOT `verify-deploy.ts`**, the application path's URL probe: that stage reads any
non-gateway status as "routing works, your app answered that", which is precisely wrong for a
stack. A stopped container carries no docker labels, so Traefik drops its router and the URL
answers Traefik's own plain-text 404 — over HTTP that is indistinguishable from the app's own 404,
and in the container list it is unambiguous.

**Status: a single-service and a multi-service compose deploy have been run end to end.**
2026-11-03, `laravel42/amedeusapp` (one service): built, started, reported healthy; the URL served
Traefik's 404 because the domain was registered after the deploy, which is the ordering fixed
above. 2026-12-10, a 7-service stack (api, web, worker, scheduler, redis, db, nginx): built and
deployed, 5 of 7 containers healthy, but `web` exited 1 on boot (its image was a Cloudflare
Workers build running under Node — `ERR_UNSUPPORTED_ESM_URL_SCHEME`, protocol `cloudflare:`) and
nginx died a minute later on `host not found in upstream "web:3000"`. Both repository faults, and
the deploy log called it a success — which is what the container report above now covers. Still
unverified on a real repo: teardown, and the post-fix routing itself (the entry container never
ran long enough to be served).

### Custom domains for static deployments

Two unrelated things in this repo are called "static". Do not conflate them — it wastes a lot of time:

- **The `static` *deploy strategy*** (`deployStrategy: "vps" | "managed" | "static"`). Publishes a built site to object storage behind a CDN, bypassing Dokploy entirely (`deploy/domain/worker.ts` routes it to `executePipeline` regardless of `DEPLOY_PROVIDER`). Adapters: `adapters/aws-s3.ts` (S3 + CloudFront) and `adapters/gcp-storage.ts` (GCS + Cloud CDN). **This** is what custom-domain support below refers to. On AWS the upload is followed by a `/*` CloudFront invalidation in `runPostDeploy` — without it a finished deploy reaches each edge only as the CachingOptimized policy's 24 h TTL expires — and it must never fail the deploy, because a policy attached before that existed lacks `cloudfront:CreateInvalidation`. The complement is `cacheControlFor()`: `immutable` is sent only for a name that provably changes with its content, since a purge reaches CloudFront and never a visitor's browser. The GCS adapter does neither (it sets no `Cache-Control` at all, so GCS applies its 1 h default); it cannot run in the deployed image anyway, since it shells out to Pulumi.
- **Dokploy's `static` *build type*** (`stages/configure-app.ts`). A flag inside the Dokploy pipeline, currently unreachable because `pipeline.ts` hardcodes `isStaticSite: false`. Real static sites on Dokploy build with railpack and `kind: "static"`.

The domains service has **three** branches, selected in `domains/domain/applier.ts` in this order: Dokploy → static → legacy VPS nginx/certbot. The static branch lives in `domains/domain/static/` (`target.ts` resolves the CDN handle, `aws.ts` and `gcp.ts` are the per-cloud reconcilers, `apex.ts` and `certs.ts` are shared).

- **AWS (S3 + CloudFront).** ONE multi-SAN ACM certificate per project, because a distribution has exactly one `ViewerCertificate`. ACM certificates are immutable in their name list, so a changed domain set means a new certificate and a swap. Always requested in **us-east-1** — CloudFront accepts no other region, whatever region the stack lives in. The certificate is driven through the ACM **API**, not CloudFormation: `AWS::CertificateManager::Certificate` blocks stack creation until validation completes and never exposes the validation CNAME, so an interactive "publish this record" flow is impossible with it. The user publishes a validation CNAME plus a routing CNAME to the distribution domain. **Apex domains are refused unless the user has acknowledged** that their DNS provider supports ALIAS/ANAME/CNAME flattening, in which case the attachment proceeds and `verifyDomainDns` verifies it through the flattening fallback. The refusal fires at the moment the domain is added (`domains/routes.ts`, carrying `code: "apex_requires_ack"`), with the reconcile in `static/aws.ts` as a backstop for rows created by any other path; the acknowledgement lives in `projects.settings.apexAliasAck` and is pruned on domain delete so a re-add explains itself again. A blanket refusal would be wrong: Route 53 A-ALIAS and Cloudflare flattening both reach a CloudFront alias, and GCP serves an apex natively — see `.kiro/specs/custom-domain-ux/` decision D1.
- **GCP (GCS + Cloud CDN).** ONE Google-managed certificate per domain set, named from a hash of that set (same immutability constraint). The HTTPS front end — managed certificate, target HTTPS proxy, `:443` forwarding rule — is created over **Compute REST**, reusing the existing url map and global anycast IP. Not Pulumi: the program is frozen at plan time so a later domain change has no workspace to re-run, and the Pulumi CLI is not in `backend/Dockerfile`. Ordering is the **opposite** of AWS — the front end must exist first, because Google validates by reaching the load balancer over HTTP at the domain, so the A record must be live before the certificate can go ACTIVE (15-60 min). **Apex works normally** thanks to the dedicated anycast IP. Because these resources are not in the Pulumi state, `GcpStorageAdapter.destroy()` removes them explicitly via `teardownGcpStaticHttps` or the `:443` rule survives teardown and keeps billing.
- **`verifyDomainDns` is per-cloud.** CNAME against the distribution domain for AWS (an A-record check returns rotating CloudFront edge IPs that can never match, and would tell the user to fix the wrong record type), A record against the persisted `cdnIp` for GCP. There is an ALIAS-flattening fallback for AWS so a correctly configured apex is not reported as broken.
- **Redeploy must preserve domains.** `AwsS3Adapter` reads the project's domains and passes `DomainAliases`/`CertificateArn` through; empty values would make CloudFormation strip the aliases off the distribution and take a working domain offline on an unrelated push. Aliases are only sent together with an issued certificate — CloudFront rejects a distribution with aliases but the default certificate.
- **Certificate state** lives on `ssl_certificates` (migration `0075`): `provider_ref`, `validation_record`, `verification_state`, `verification_message`, `attach_started_at`, and the `type` CHECK widened to include `acm` and `gcp_managed`. The CDN handle (`distributionId`, `distributionDomain`, `cdnIp`, `staticBucket`) lives on `InfraMetadata` in the existing `deployments.infra` jsonb — no migration.
- **Never block a job on a CDN update.** A CloudFront distribution update takes 5-20 minutes and `config-apply` jobs expire well before that; the update is started and observed later. A pg-boss cron sweep (`cert-poll`, every minute, `shared/workers/cert-poll.ts`) observes it: `static/poll-sweep.ts` reads the table, applies the per-cloud cadence and deadline tables in `static/deadlines.ts`, and enqueues `domain-apply` for projects that are due. **`attach_started_at` is the current PHASE's start**, written only when the state being written differs from the one persisted (`setCertState`'s phase-clock invariant) — a clock re-stamped on every look never ages, which silently disables every deadline and both upper backoff tiers. `issued_at` is write-once for the same reason.
- A site deployed before this feature needs **one redeploy** before a domain can attach, because its stack predates the `DomainAliases`/`CertificateArn` parameters. The error message says so explicitly.

### Generated config and masked views

Two places render a security decision into text, and both got it wrong the same way. The shared rule: **never recover structure from text you just rendered, and never let an unrecognised line fall through to the output.**

- **nginx rule generation** (`network/domain/nginx-generator.ts`). Whole-site Basic Auth is returned from `generateSecurityLocations` as `rootAuth: { realm, file }` and emitted from that object. It used to be pushed into `locationBlocks` as text and recovered with `line.includes("location ")`, so a rule **name** containing `location ` was classified as a path block: the root block kept `auth_basic_user_file` and lost `auth_basic`, which makes nginx apply no challenge at all while the rule list and the activity log still report Basic Auth as active. The first whole-site rule wins — two of them used to emit a duplicate `auth_basic` in one block, which nginx rejects outright.
- **The Dokploy security phase is all or nothing** (`network/domain/dokploy-applier.ts`). The reconcile deletes every `security` middleware and recreates them from our rows, and `security.create` needs the PLAINTEXT password — so a credential whose password cannot be recovered (NULL `password_encrypted` from a pre-0072 row, or a changed `ENV_ENCRYPTION_KEY`) cannot be put back. `listSecurityRulesWithSecrets` used to drop such a credential with only a `logger.warn`, so the rule reached the applier looking like one with no credentials, hit the `credentials.length === 0` continue, and left `skippedCreds` at 0 — the app was stripped of Basic Auth and the reconcile answered `success: true` / "Applied 0 security credential(s)". The count now travels on the rule as `unreadableCredentials`, and a non-zero one skips the delete AND the recreate, so whatever Dokploy is already enforcing stays up. Redirects are a separate concern and still reconcile. Note `skippedCreds` counts something else entirely — a `security.create` the Dokploy API rejected — and its message says so; the two failures must not be merged. The same "fail BEFORE deleting" rule is what the application-exists check at step 0 implements.
- **Masked secret views** (`projects/domain/env.ts`, `projects/domain/wp-config.ts`). These are the `project:view` half of a deliberate split: plaintext lives behind `/env/reveal` and `/wp-config/reveal`, which require `project:manage`. `getMaskedEnv` now derives its output from `parseEnvContent`, because `shared/env/parse-env.ts` treats a quoted value as spanning lines and the old per-line mask bulleted the first line of a private key and returned every continuation line verbatim. `getMaskedWpConfig` masks by default against a short allowlist of known **non**-secrets (`NON_SECRET_WP_KEYS`) and redacts any line it cannot classify; the old 13-key sensitive-list echoed everything else, including a wrapped or expression-valued `define`. Consequence to keep: the masked env view shows names only — no comments, no blank lines. The UI renders it blurred and read-only and requires a reveal before saving, so nothing is lost on a round-trip.

### Dockerfile generation + AI review (legacy pipeline)

The **legacy** (`DEPLOY_PROVIDER=native`) deploy pipeline generates a Dockerfile during the analyze stage via `analyzeAndGenerate()` in `backend/src/lib/build-pipeline.ts`.

- **Mechanical generation is authoritative.** `analyzeRepoConfig()` detects the stack and `generateDockerfile()` (in `backend/src/lib/repo-analyzer/`) produces the Dockerfile from rule-based templates. This always runs.
- **Optional AI review layer** (`backend/src/lib/repo-analyzer/ai-review.ts`): after mechanical generation, `aiReviewDockerfile()` may ask OpenAI to improve the Dockerfile. It is **strictly best-effort and non-fatal** — any failure, timeout, invalid response, or rejected revision falls back to the mechanical Dockerfile. It NEVER throws and can never break a deploy.
- **Gating:** runs only when `OPENAI_API_KEY` is set AND `AI_DOCKERFILE_REVIEW !== "off"` AND the Dockerfile was mechanically generated (not when a user's own repo Dockerfile is used via `skipExistingDockerfile`).
- **Validation:** a proposed revision is accepted only if it starts with `FROM`, contains `EXPOSE`, is ≥50% of the original length, contains no secret patterns, and differs from the original (identical revisions are treated as approvals). See `validateRevision()`.
- **Prompt calibration:** the review prompt biases toward approval and revises only for concrete problems (unpinned base image, dependencies installed after copying all source, running as root, wrong build/start command, missing native packages, wrong `EXPOSE`, baked-in secrets). It must NOT make stylistic/cosmetic changes. The model is sensitive to prompt framing — **after changing the prompt or `OPENAI_MODEL`, re-run the live smoke test** (`pnpm --filter @dockier/backend-fastify smoke:ai-review`) to confirm it approves good Dockerfiles and only revises genuinely flawed ones.
- **Secrets:** `.env` is never read. The context is `.env.example` plus non-secret manifests — but note that `readEnvExample` sends that file's whole **body**, values included, not only the variable names an earlier version of this line claimed. Treat anything committed at those paths as leaving the network.
- **The clone is symlink-free, and that is load-bearing.** `cloneRepo` passes `-c core.symlinks=false` (`backend/src/lib/build-pipeline.ts`), so a committed symlink is checked out as a regular file holding its target path. Without it the tree is attacker-authored and every consumer dereferences: `.env.example` as a link to an absolute host path put that host file in the OpenAI prompt, and a `Dockerfile` or `.dockerignore` link made this stage's `writeFile`/`copyFile` **create or truncate** the host file it named — an `existsSync` guard cannot stop that, it dereferences too, and a dangling link reads as absent so the write proceeds. Fixing it at the clone covers every reader and writer at once instead of per call site; `code-analysis/domain/scan-files.ts` makes the same trade by skipping symlinked entries during a scan. Trade-off to know: a repository that legitimately ships a symlink gets a regular file in the build context.
- **Visibility:** outcomes are logged via the deploy `ContextualLogger` (approved / revised-with-summary / skipped-with-reason) and surface in the deploy log stream. There is intentionally no frontend surface for this yet — a UI preview is tracked as Phase 2 in `.kiro/specs/ai-dockerfile-review/`.

### Dokploy deploy pipeline (active)

The primary deploy path (`DEPLOY_PROVIDER=dokploy`) delegates build and deployment to a self-hosted Dokploy instance. See `backend/src/services/deploy/domain/dokploy/`.

**Architecture:**
1. `POST /deploy/deployments` creates a deployment record and enqueues a pg-boss job.
2. The worker calls `executeDokployPipeline()` which coordinates five stages:
   - **Ensure Project** — Maps the Dockier tenant to a Dokploy Project (idempotent via upsert).
   - **Sync Git Credentials** — Prepares git provider config (GitHub/GitLab/custom SSH) for Dokploy.
   - **Provision Server** — Ensures a remote server is registered and healthy in Dokploy. A freshly provisioned VM gets **three** sets of keys in `/root/.ssh/authorized_keys`: Dokploy's (`DOKPLOY_SSH_KEY_ID`, so it can run its own setup), Dockier's per-project command-exec key, and the organization's own keys from Settings → SSH Keys (`listSshKeys`). That third set is why `ssh_keys` exists: before it, the table, the UI and `/deploy/ssh-keys` all worked while nothing on this pipeline read them, so a customer could not SSH into the VM billing on their own cloud account. Reading them is best effort and must stay that way — a database failure there logs and provisions without them, because the instance is still reachable through the provider's console. They are installed at **provisioning time only**, so a key added or deleted later needs a re-provision; say so rather than implying the list is live.
   - **Configure Application** — Creates/configures the Dokploy Application (build type, env vars, git source).
   - **Deploy with Retry** — Triggers the deploy, polls until done/error. On failure, invokes Dokploy's built-in AI to diagnose and fix issues, then retries (up to 3 attempts).

**Build type detection:** Automatically selects `dockerfile`, `static`, `railpack`, or `nixpacks` based on repo analysis — no user configuration needed.

**Build-failure diagnosis (NOT an automated fix).** An earlier version of this section claimed the
pipeline "invokes Dokploy's built-in AI to diagnose and fix issues, then retries". That was never
true on any Dokploy version: the pipeline called `application.aiFixDeployment`, and **that
procedure does not exist on the Dokploy API** — verified against the live instance, where it
returns the same path-less 404 as a name that was never implemented, while a real procedure's 404
carries a `path` field. Every failed deploy logged "Running automated deployment diagnosis…",
received a 404, discarded it, and retried unchanged. A mocked-fetch unit test asserted the request
shape, which is exactly how it went unnoticed for so long.

What exists now (`deploy/domain/dokploy/stages/ai-diagnosis.ts`):

- **Deterministic classifiers first.** `stages/build-failure.ts` for applications (out-of-memory,
  missing start command, Astro platform adapter) and `COMPOSE_FAILURE_PATTERNS` in
  `stages/deploy-compose.ts` for stacks (missing build context, missing Dockerfile, unpullable
  image, empty required variable, missing external network). Free, exact, no network call.
- **An LLM tier for the long tail**, reached only when those find nothing AND a build log tail was
  retrieved. Calls OpenAI directly with Dockier's own `OPENAI_API_KEY`, following the raw-`fetch`
  convention of `lib/repo-analyzer/ai-review.ts` (JSON mode, `temperature: 0`, manual shape
  validation, never throws, `null` on any failure).
- **It diagnoses; it cannot fix.** Nothing can edit a user's repository mid-deploy. The returned
  `{summary, suggestion}` is logged and surfaced in the wizard; the log no longer claims a fix was
  applied.
- **The log tail is redacted before it leaves the network** (`REDACTIONS` in that module). Build
  logs echo env values. Dokploy's own `ai.analyzeLogs` cannot do this — it builds the prompt
  server-side from whatever it is handed.
- **The prompt is constrained to remedies a Dockier user can apply**: their repository, their
  project env vars, or a larger plan. Never "inspect the build server" or "reconfigure CI", which
  they have no access to. (`ai.analyzeLogs` suggested `webpack-bundle-analyzer` for a Vite build.)

`stageDeployWithRetry` still retries twice, because a build can fail transiently (a flaky
dependency download, a registry timeout). It is NOT a retry-after-fix and must not be described as
one. Dokploy's `ai.analyzeLogs` is deliberately unused: it needs an `aiId` from a provider
configured inside Dokploy, and returns unstructured markdown that fits neither the deploy log's
line stream nor the wizard's one-line summary.

`DOKPLOY_STAGE.AI_RECOVERY` ("ai-recovery") is retained as a **reserved, unemitted** id so it is
not recycled while historical deploy logs still contain the marker.

**Pipeline routing — this is the rule, not a flag to tune.** `routePipeline` in `deploy/domain/worker.ts` decides, in this order:

1. `deployStrategy === "static"` → **native** pipeline (`executePipeline`), always, whatever `DEPLOY_PROVIDER` says. Object storage + CDN is cheaper and faster than nginx on a VPS, and Dokploy has no equivalent target. Same inversion applies to teardown (`isNativeOnlyStack` in `lifecycle/project-teardown.ts`) — a static site torn down through the Dokploy path leaves its bucket, distribution and CFN stack running and billing.
2. `deployStrategy === "compose"` → the **compose** pipeline (`executeComposePipeline`), always,
   whatever `DEPLOY_PROVIDER` says. The same inversion as static and for the mirror-image reason:
   the native pipeline builds one image and runs one container, so it has no compose target to fall
   back to. See *Docker Compose deploys* below.
3. Everything else → **Dokploy**. `DEPLOY_PROVIDER` defaults to `"dokploy"` and production never sets it to anything else.

`DEPLOY_PROVIDER=native` for a *server* deploy is a local-only escape hatch, not a supported rollback: the native pipeline shells out to the `pulumi` CLI (`deploy/domain/infra/pulumi-workspace.ts`) and `backend/Dockerfile` does not install it, so it fails with "command not found" in any container. Do not write new code behind the `native` branch, and do not treat `"dokploy"` as conditional — the only real conditional in deploy routing is the static strategy.

**Frontend wizard:** 4 steps — Provider → Analysis → Plan → Deploy. The Build step was removed (Dokploy handles build internally). The Deploy step shows a real-time vertical timeline of pipeline stages parsed from `[stage:xxx]` log markers.

**Key files:**
- `backend/src/services/deploy/domain/dokploy/pipeline.ts` — Orchestrator entry point
- `backend/src/services/deploy/domain/dokploy/client.ts` — Typed HTTP client (tRPC-over-HTTP, retries, error classification)
- `backend/src/services/deploy/domain/dokploy/mappings.ts` — DB operations (concurrency-safe upserts)
- `backend/src/services/deploy/domain/dokploy/stages/` — Individual pipeline stages
- `migrations/0068_dokploy_integration.sql` — Schema for `dokploy_tenant_projects`, `dokploy_servers`, `dokploy_applications`

### Security scans

Code lives in `backend/src/services/code-analysis/`. A scan is created and run by
`domain/scans.ts`, enqueued on the `security-scan` pg-boss queue, and executed by
`domain/worker.ts` → `run-scan-subprocess.ts` → a child process
(`scan-runner.ts` → `scan-worker.ts#executeScan`). Three engines, each toggleable:
Semgrep over the opengrep corpus (1571 rules), Dockier's regex rules from the
`custom_rules` table, and SonarQube via `sonar-scanner`.

**The subprocess is load-bearing; do not inline the scan into the API process.**
Semgrep takes most of the machine's cores and cannot be throttled (`--jobs` was
measured and barely moves it). The child runs at nice 19 so the API wins every CPU
race; without it the whole site stopped responding for the length of a scan.

- **One process group per scan.** The runner is spawned `detached`, so it leads a
  group that Semgrep and sonar-scanner inherit; timeouts and cancels signal
  `-pid`, not the runner alone (which used to leave Semgrep orphaned for up to its
  own 600 s timeout). A final SIGKILL pass runs on close. Live groups are killed
  on parent `exit`, because detaching also drops the terminal's Ctrl-C.
- **The parent cleans up what a killed child cannot.** The child's `finally` never
  runs once signalled, so the parent removes the clone (`build-<scanId[0..8]>-*`
  in tmpdir, never a broad sweep) and deletes the scratch SonarQube project
  (`sonarProjectKeyFor(scanId)`, the single definition of that key).
- **Deadline:** 50 min, kept below the job's `expireInSeconds` (3600) so the scan
  fails through the normal path with its reason named.
- **The child cannot reach the parent's in-process event bus** (`shared/events.ts`
  has no listeners there). Notifications and WebSocket events are relayed over the
  IPC channel (`emitScanNotification`, `relayScanIpc`); calling `emit` directly
  from scan code notifies nobody.

**Progress writes.** `updateScanProgress` is called once per file per engine, all
un-awaited. It claims its 400 ms throttle slot *before* the database round-trip —
claiming it afterwards let every concurrent caller through, which opened
thousands of sockets and killed a 5k-file scan with `EMFILE`. The UPDATE is
scoped to `status in (running, pending)` so a write already in flight cannot
erase the failure reason `markScanFailed` just stored.

**Cancellation** (`domain/scan-cancel.ts`, `POST /code-analysis/scans/:id/cancel`).
The request only stamps `scans.cancel_requested_at`; the instance that owns the
subprocess polls it every 5 s and terminates the group. This works with any
number of backend instances — there is deliberately no registry of
subprocesses to route a request to. A dedicated column, not a key in
`scans.summary`: the progress writers read-modify-write the whole summary, so a
flag stored there is lost whenever it lands between one of their reads and
writes. Rules that must hold:

- A cancelled job **ends**, it does not fail. A job cancelled while queued never starts.
- The `security-scan` queue has `retryLimit: 0`. A failed job has already marked
  its scan failed; a retry re-ran it unseen and flipped it back to `completed`.
- The final `completed` write is status-guarded, like `markScanFailed`: a scan
  marked failed meanwhile (stale or cancelled) stays failed and its result is
  discarded. Clone and sonar-scanner run async so the 10 s heartbeat keeps the
  scan clear of the 90 s stale check.
- **One running scan per project.** A unique partial index (migration 0089)
  enforces it; `createScan` refuses up front so no orphan row is created, and
  `runScan` maps the 23505 of a lost race to the same message. A sibling whose
  owner died is reconciled first, so a crash cannot block a project.
- **Liveness comes from the parent too.** The owning instance's 5 s cancel poll
  (`pollRunningScan`) also refreshes `updated_at`. The child's own heartbeat stops
  whenever its event loop blocks (a tenant regex can do it); without the parent's,
  a live scan read as dead after 90 s and a second run of the project could start.
- `runScan` clears `cancel_requested_at`, or a re-run would start out cancelled.
- A runner that exits 0 just as the kill goes out keeps its result.
- A cancelled scan is stored as `failed` with `summary.cancelled = true` (the
  status enum stays closed). Anything that shows a scan status goes through
  `effectiveScanStatus` / `failedScanDotClass` in `frontend/src/utils/scanSummary.ts`,
  or a scan the user stopped renders as one that broke.

**An engine that did not run is not an engine that found nothing.** Every early
exit of `runSonarScanner` used to return `[]`, so a stopped SonarQube produced a
clean-looking `completed` with 0 findings. Exits that analysed nothing call
`onUnavailable`, and the scan records them in `summary.skippedEngines`; the UI
marks the tab "(did not run)" and shows an "incomplete" notice. The stored reason
is a short user-facing phrase ("could not be reached"); the technical cause —
server URL, scanner output — goes to the backend log only, because the summary
is served to every member of the tenant. Semgrep failing still fails the scan.

`scans.engine_status` is the operator-side half of the same idea, written by
`markScanCompleted` from `buildEngineStatus` (`domain/mappers.ts`): one entry per
engine the run knew about, `ok` / `disabled` / `failed`, keyed by the names the
findings list filters on (`semgrep`, `custom`, `sonarqube`, plus
`sensitive-data`, which has no filter). It exists because the engine toggles
arrive per run in the request body and are persisted nowhere else, so a finished
scan could not say whether an engine found nothing or was never asked. Failure
reasons are **derived** from `summary.skippedEngines` rather than recorded twice —
do not add a second write path for them. No route returns the column yet; it is
read with SQL (`select engine_status from scans where id = …`). A scan that
*failed* leaves it `{}`: `markScanFailed` is also called from cancel and
reconcile, which know nothing about engines, and such a row already carries its
error in `summary.error`.

`summary.filesScanned` follows the same rule. Only the per-file engines can
increment it, so the SonarQube branch credits `filesInRepo` itself — it analyses
the project as a unit and the server never reports a file count. That assignment
is **conditional on the engine having analysed something** (nothing in
`skippedEngines` for it); crediting the total unconditionally would report full
coverage for a scan whose only engine could not be reached. Before this, a
Sonar-only scan stored `filesScanned: 0` beside a non-zero `totalFindings`, which
`SummaryCards` renders verbatim as "Files 0/1247".

**Rule overrides** turn a Semgrep or SonarQube rule off for one organization
(tables `opengrep_rules` / `sonarqube_rules`, keyed by `organization_id`; UI in
Settings → Security Tools). They only take effect if the stored id is the one a
scan reports: for Semgrep the rule's directory plus the `id` inside its YAML
(`listSemgrepRules`, matching `normalizeSemgrepRuleId`), never the file name; for
SonarQube the rule key without the `sonar.` prefix. They apply to scans started
afterwards, which the UI says after every change. Never let a tenant request
write the shared corpus or SonarQube's quality profiles: both once had
endpoints (`PUT /semgrep-rules/content`, `POST /sonar/rules/toggle`), and either
let one organization's admin change the rules every organization is scanned
with.

**Findings filters** (`domain/finding-filters.ts`, applied once after all engines
report): secret-detection rules and `custom.generic.http-no-tls` are dropped in
test files, where every hit is a fixture by construction. Every other rule keeps
reporting in tests — a test can call an unsafe API for real — so do not exclude
test directories from the walk instead.

**Persistence and the Cloudflare edge.** The PostgREST API sits behind a
Cloudflare WAF, and a security scanner stores exactly the code it flags. A
blocked request comes back as an HTML page in `error.message`. `persistFindings`
retries a blocked batch, then bisects it to the offending row and stores that row
with an **empty** snippet (the preview, Fix with AI and issue summaries already
handle one). The only trigger seen so far is `'http://2852039166/'` — the cloud
metadata IP written as a decimal integer — which Cloudflare's SSRF rule blocks in
any request body. Do not "fix" this by escaping the payload to slip past the WAF.
`markScanFailed` deletes a failed scan's partial findings, since a new run gets a
new scan id and nothing else would reclaim them.

**SonarQube** is a server, not a library, so it runs as a container
(`docker-compose.yml`, image pinned, its own Postgres — never the app database).
It listens on host port **9100, not 9000**: php-fpm binds `127.0.0.1:9000` on
machines running PHP, Docker then gets only the IPv6 wildcard, and the scanner
talks FastCGI to an HTTP server ("header parser received no bytes"). That file
is for development only. Production runs SonarQube on a dedicated host behind
Caddy (`infra/sonarqube/`, runbook `docs/operations/sonarqube.mdx`), reached by
the backend over HTTPS; the two stacks share no containers or volumes. Each scan
analyses under a throwaway `scan-<id>` project, deleted afterwards — which is
why the scanner account needs, besides `scan` and `provisioning`,
**Project Creator → Administer** in the default permission template; without
it the delete answers 403, which is only logged, and every scan leaves its
project behind. It does not need `profileadmin`: rules are turned off per
organization through rule overrides, never in SonarQube's shared profiles. Community Edition processes one analysis at a
time, and the backend waits up to 120 s for it; concurrent scans have not been measured
against that limit.

**Docker.** `backend/Dockerfile` pins Semgrep and sonar-scanner and is what
Railway builds. The root `.dockerignore` keeps `.env*` files and virtualenvs out
of the image — without it a local build baked in `backend/.env.local`. The image
installs with `--ignore-scripts` and rebuilds only the backend's own
dependencies, because the root devDependencies' postinstalls (the Railway CLI)
download binaries that do not exist for arm64. The `backend` compose service
reads `.env` at run time and overrides `SONARQUBE_URL` to the compose network;
`init: true` reaps processes a killed scan orphans. It shares the pg-boss queue
with any other backend on the same database, so never run it alongside
`pnpm backend:dev`.

## Database

- The active runtime uses `migrations/` as the canonical schema source.
- Migrations are plain SQL files with monotonic numeric prefixes (`0001_*.sql`, `0046_*.sql`, etc.).
- Postgres is hosted on **Neon** (`MIGRATE_URL` is the direct connection, for DDL; `DATABASE_URL` is the `-pooler` one, for runtime, pg-boss and PostgREST). Every `.from(...)` query goes through a **PostgREST instance we run ourselves** — the `postgrest` service in `docker-compose.yml` locally, a second Railway service in production, never published to the internet. See `.kiro/specs/neon-migration/plan.md` for the move off Supabase and the reasoning behind each decision.
- When writing migrations, always use `IF NOT EXISTS` for CREATE TABLE and `CREATE INDEX CONCURRENTLY` where possible.
- Apply them with `pnpm db:migrate` (`infra/setup-external-db.sh`, plain `psql` — the Supabase CLI is no longer involved), which applies only versions missing from `dockier_migrations.schema_migrations`. Run `pnpm db:migrate --dry-run` first. It asks for confirmation before changing anything and names the target host — kept on purpose, since the script can point at production; `--yes` skips the prompt but refuses a target that came from the environment rather than from `.env`. Do not apply a migration with `psql` and then insert its version by hand: the ledger then says applied, `db:migrate` reports "up to date", and nothing shows the step was skipped.
- **Never load `.env` with `source` in a shell script here.** A connection URL contains `&` (Neon appends `channel_binding=require`), which the shell reads as a background operator: the variable ends up unset, the script falls back to a stale inherited value, and points at the wrong database while reporting success. That is not hypothetical — it ran migrations against production once. Both scripts in `infra/` parse `.env` line by line instead, and the file wins over the environment.
- **`migrations/0000_baseline.sql` is the schema; `migrations/legacy/` is the history and is never applied.** The baseline is a `pg_dump --schema-only` of the database produced by replaying `0003`-`0101`, verified identical to it, so a new database reaches the schema in one file instead of 89. That replay needed `bootstrap-legacy-compat.sql` to invent a stub `auth` schema and the four Supabase roles purely so `0100` could drop them again — that shim now lives in `migrations/legacy/` and nothing runs it. The runner tells the two situations apart by the ledger: empty means new, so the baseline is applied; non-empty means the schema predates the baseline (the Neon database), so the baseline is recorded as applied **without running it** and only later migrations run. Both paths are verified in `migrations/legacy/README.md`'s procedure. A schema change is still a new numbered migration — do not regenerate the baseline for one.
- After adding a migration, regenerate the manifest `/readyz` compares the ledger against: `pnpm --filter @dockier/backend-fastify migrations:manifest`. A test fails if the two disagree.
- A migration that drops data guards itself: it checks the data matches what you expect and `RAISE EXCEPTION`s otherwise, so a database that diverged fails instead of losing rows (see `0081_drop_sast_service_tables.sql`).

## Frontend conventions

- Located in `frontend/` with its own `package.json` — run `pnpm install` there separately.
- React 19 with functional components and hooks only. The one exception is `frontend/src/components/ErrorBoundary.tsx`, which must be a class — React still provides no hook equivalent of `getDerivedStateFromError`. Do not add other class components.
- Tailwind CSS v4 for styling. Dark mode is the default.
- Routing via `react-router-dom`.
- **Projects is the only top-level destination.** The project-centric IA deleted three list surfaces — the Dashboard (`pages/Dashboard`), the deployments list (`pages/Deploy`) and the global security list (`pages/SecurityScans`) — because each answered a question that belongs inside one project. Their paths (`/dashboard`, `/deploy`, `/security`) survive in `App.tsx` as redirects to `/projects`, for bookmarks and old notification links; do not restore the pages behind them. The DETAIL routes are untouched and are where the content lives: `/deploy/:deployId`, `/security/:scanId`, `/security/project/:projectId`. Within a project, the surface is four groups — Overview, Security, Deployments, Settings — each but Overview opening a sub-nav of leaves, modelled in `pages/ProjectDetail/projectTabs.ts` (`GROUPS`, `LEAF_TABS`, `isLeafVisible`). Leaf keys are the old flat tab keys, so `?tab=domains` and `?tab=settingsGeneral` still resolve. The Overview tab shows project facts and activity — the README view was removed with the redesign, and `getNotificationDetailPath` now returns `null` rather than pointing at a list that no longer exists.
- API calls go through `frontend/src/services/` — one file per backend service.
- Auth state managed via React Context (`frontend/src/context/`).
- Shared components in `frontend/src/components/`, page components in `frontend/src/pages/`. Primitives live in `frontend/src/components/ui/` — check there before writing a new one. Already present and used across pages: `PageHeader`, `PageLoading`, `PageError`, `EmptyState`, `DataTable`, `SlidingTabs`, `ViewModeToggle`, `ListToolbar`, `ListSearchBar`, `Pagination`, `TabSpinner`.
- **Tabs:** every peer-tab navigation uses `components/ui/SlidingTabs.tsx` — do NOT hand-roll a `role="tablist"` of buttons. It owns the sliding active-indicator, keyboard nav (arrows + Home/End, roving tabindex) and the ARIA wiring; the caller renders only the `role="tabpanel"` and content. Variants: `primary` (top-level, Settings + project primary tabs), `secondary` (sub-navs), `compact` (scrollable topbars like Observe/Processes). See `DESIGN.md` → Components → *Tabs — one primitive*.
- Cross-cutting hooks and helpers that are easy to miss and must not be reimplemented: `hooks/useViewMode.ts` (card/table preference, owns the `ViewMode` type), `hooks/useProjectBadges.ts` (tech badges), `hooks/useConfirmableAction.ts` (destructive actions — try/catch, error toast, running state), `hooks/useAsyncData.ts` / `usePaginatedData.ts`, `utils/a11y.ts → clickableProps()` (keyboard-operable non-button elements), `services/request.ts` (the single `fetch` wrapper — auth, timeout, retry, 401 handling).
- Shell layout uses `TopNavbar` (not a sidebar); main nav items in `frontend/src/config/nav.ts`.
- Settings pages use `settingsBadgeCls` from `frontend/src/utils/styles.ts` for status/category pills.
- Use TypeScript types from `frontend/src/types/`.

### List pages (Projects, Deployments, Security Scans)

- **Card/table toggle** in the page header (`GridIcon` / `Bars3Icon`), same UX on all three list pages.
- View preference persisted in `localStorage`:
  - `projects-view`
  - `deployments-view`
  - `security-scans-view`
- Table components live under each page’s `sections/` folder (`ProjectTable`, `DeployTable`, `ScanProjectTable`), but the table chrome itself is shared: `components/ui/DataTable.tsx` renders the panel, `<thead>` (with `scope="col"`) and the `aria-label`, and exports `tableRowCls`.
- The toggle itself is `components/ui/ViewModeToggle.tsx` (already carries `aria-label`, `title` and `aria-pressed`); persistence is `hooks/useViewMode.ts`. Toolbar and search are `components/ui/ListToolbar.tsx` and `ListSearchBar.tsx`. Loading, error and empty states are `components/ui/PageLoading`, `PageError` and `EmptyState`. All three pages use all of these — do not re-implement any of them.
- Page hooks expose `viewMode` and `changeViewMode` (see `useProjects`, `useDeploy`, `useSecurityScans`).
- Table rows navigate by a real `<Link>` in the first cell (`tableRowLinkCls` in `utils/styles.ts`); the `<tr>` keeps its `onClick` only as a mouse convenience. A `<tr>` cannot be given `clickableProps()` without destroying its row semantics.

### Tech badges on list pages

- Shared hook: `frontend/src/hooks/useProjectBadges.ts`
- Cache utilities: `frontend/src/utils/projectBadgeCache.ts`
  - `localStorage` cache per project (invalidated when repo, branch, or connection changes)
  - `selectProjectBadges()` filters by `BADGE_WHITELIST`, applies the `BADGE_SUPERSEDES` suppression pass and the `BADGE_SECONDARY` demotion, then returns the top **4** sorted by `confidence`
- Data source: `GET /git/repo-badges` (see git-integration docs for resolution order)
- Cards and tables show up to 4 badges; tables may show 3 in the Tech column for layout
- `PlatformBadge` fallback when no tech badges are available

### Linting and Tailwind

- ESLint flat config: `frontend/eslint.config.js`
- Tailwind canonical classes: `eslint-plugin-better-tailwindcss` rule `better-tailwindcss/enforce-canonical-classes` (auto-fixable; entry point `src/index.css`)
- Commands: `cd frontend && pnpm lint` / `pnpm lint:fix`
- VS Code (`.vscode/settings.json`): ESLint fix-all on save; Tailwind IntelliSense canonical hints disabled to avoid duplicate warnings
- Prefer canonical theme tokens in class names (e.g. `rounded-card`, `shadow-(--shadow-card)`) over arbitrary `var(...)` forms

## Commands

```bash
# Backend
pnpm backend:dev              # Start backend
pnpm backend:typecheck        # Type-check backend
pnpm --filter @dockier/backend-fastify build
pnpm test                     # Run root Vitest tests
pnpm --filter @dockier/backend-fastify smoke:ai-review   # Live OpenAI smoke test for the Dockerfile AI review (needs OPENAI_API_KEY)
pnpm --filter @dockier/backend-fastify smoke:sonar       # Live SonarQube scan of a fixture (needs SONARQUBE_URL/TOKEN and sonar-scanner)
pnpm db:migrate --dry-run     # Show which migrations would be applied
pnpm db:migrate               # Apply them (asks before touching a hosted database)

# Docker (repo root)
docker compose up -d --build                          # SonarQube + its Postgres + the backend (built from backend/Dockerfile)
docker compose up -d --wait sonarqube                 # SonarQube + its Postgres only, on localhost:9100 (run pnpm backend:dev yourself)
docker compose stop backend                           # Stop it before running pnpm backend:dev (shared queue, same port)

# Frontend
cd frontend && pnpm install   # Install frontend dependencies
cd frontend && pnpm dev       # Start frontend dev server (localhost:5173)
cd frontend && pnpm build     # Production build
cd frontend && pnpm lint      # ESLint (includes Tailwind canonical-class checks)
cd frontend && pnpm lint:fix  # ESLint with auto-fix (canonical Tailwind classes, etc.)
cd frontend && pnpm test      # Vitest unit tests (single run)
cd frontend && pnpm test:watch # Vitest in watch mode
cd frontend && pnpm test:e2e  # Playwright e2e (run pnpm test:e2e:install once first)
```

## Code style rules

- Use `const` by default, `let` only when reassignment is needed. Never use `var`.
- Prefer `async/await` over raw Promises.
- Keep DB payloads parameterized and validated; never interpolate untrusted user input.
- Error messages should be user-facing and descriptive (e.g., "Email already registered", not "duplicate key").
- Keep endpoint handlers thin — extract business logic into helper functions.
- Use early returns to reduce nesting.
- Type everything explicitly — avoid `any` unless interfacing with untyped external libraries.
- Imports: use `node:` prefix for Node.js built-ins (e.g., `import { join } from "node:path"`).

## Things to avoid

- Do NOT add new dependencies without checking if an existing one covers the use case.
- Do NOT modify migration files that have already been applied — create new migration files instead.
- Do NOT put secrets, API keys, or credentials in code or config files — use environment variables.
- Do NOT use `npm` or `yarn` — this project uses `pnpm`.
- Do NOT import from `frontend/` in backend code or vice versa — they are separate packages.
