# Dockier — Technical Summary

---

## 1. What Dockier is

A SaaS platform that brings into one dashboard what a small team solves today with five tools: connect a repository, understand it, find what is insecure, and deploy it.

**The thesis is in the join, not in the parts.** A security finding does not end in a report: it ends in a merge request carrying an AI-generated fix, or in an issue in the team's own tracker. A deployment requires writing no Dockerfile, no CI YAML, and opening no cloud console.

**The decision that defines the system most:** Dockier owns no compute. Deploy orchestration is delegated to a self-hosted **Dokploy** instance, and the VM that runs the application is provisioned **in the customer's own AWS or GCP account**. One project equals one VM.

---

## 2. Architecture in one view

```mermaid
graph TB
    subgraph Browser["Browser"]
        SPA["React 19 SPA<br/>Cloudflare Pages"]
    end

    subgraph Railway["Railway — ONE container, as root"]
        API["Fastify · SERVICE_NAME=gateway"]
        SVC["14 service modules"]
        WRK["7 pg-boss workers<br/>in the SAME process"]
        SUB["Scan subprocess<br/>nice 19, own process group"]
        BLD["Static site build<br/>uid 10001, unprivileged"]
    end

    PGR["Self-hosted PostgREST<br/>2nd Railway service, no public domain"]
    subgraph Neon
        PG[("Postgres 18<br/>public + pgboss")]
    end

    DOK["Dokploy<br/>ONE self-hosted instance"]

    subgraph Customer["The CUSTOMER's cloud account"]
        VM["One VPS per project"]
        CDN["Bucket + CDN"]
    end

    SPA -->|"Bearer JWT · X-Workspace-Id"| API
    API --> SVC --> PGR --> PG
    API --> WRK --> PGR
    WRK -->|"pg-boss: direct SQL"| PG
    WRK --> SUB
    WRK --> BLD
    SVC --> DOK
    WRK -->|"AWS/GCP SDK"| VM
    WRK -->|"AWS/GCP SDK"| CDN
    DOK -->|SSH as root| VM
```

**The backend is a modular monolith in a single process.** The workers are not separate services: they register in the same process that serves HTTP. The system is *prepared* to be split — `SERVICE_NAME` accepts one specific service and every worker declares which service owns it — but production always runs as `gateway`. The operational consequence is direct: a Semgrep scan competes for CPU with HTTP traffic, which is why the scan is isolated in a subprocess at `nice 19`.

### Decisions and their reasons

| Decision | Reason |
|---|---|
| Modular monolith | A team of three. The `SERVICE_NAME` registry leaves the door open without paying the cost today |
| pg-boss on the application's own Postgres | One dependency fewer; at-least-once delivery and crash persistence using the database that already exists |
| Postgres managed by Neon, behind a PostgREST of our own | The browser **never** talks to the database. That PostgREST has no public domain and sets no `PGRST_DB_ANON_ROLE`, so a request without a token gets a 401 and the role arrives only in a signed claim. All logic lives in the backend |
| Dokploy as the control plane | Container builds, Traefik, TLS and remote server management already solved. The cost is its API's quirks |
| Compute in the customer's account | Zero infrastructure cost per customer, and the customer keeps ownership. The cost is that a failed teardown leaves resources billing in someone else's account, which makes the teardown's ordering load-bearing code |

### The shape of a service

```
services/<domain>/
  routes.ts      → composition
  routes/*.ts    → handlers: zod validation, permissions, mapping
  schemas.ts     → zod schemas + row types
  domain/*.ts    → business logic; the only place that talks to the database
  domain/mappers.ts → rowToX(): snake_case DB → camelCase API
```

The rule respected across the whole repo: **routes hold no business logic and the domain knows nothing about Fastify.** Cross-service calls go through `shared/service-clients/`, a deliberate facade: if a service is ever extracted into its own process, only that file changes.

### HTTP hardening not to touch without reading why

| Mechanism | Why it exists |
|---|---|
| `trustProxy: (_, hop) => hop < 1` | With `true`, a client spoofs its IP by prepending entries to `X-Forwarded-For`. With the number `1`, Fastify ≥ 5.12 trusts nothing and `request.ip` becomes the proxy's: the per-IP rate limit collapses into one global bucket |
| Log redaction | The scan WebSocket route carries the JWT in the query string (a browser cannot set headers on a `WebSocket`) and Fastify logs full request URLs |
| `requestIdHeader: "x-request-id"` | Fastify's per-process counter restarts on every deploy and collides across instances. The id flows into pg-boss as `correlationId` |
| **There is no handler deadline** | `requestTimeout` only bounds receiving the request. The `handlerTimeout` values on routes are **inert**: Fastify has no such option. A slow route runs to completion, and the client must treat its own timeout as "still running" |
| In-memory rate limit | **Per process, not per cluster.** The real ceiling is 5 × instances, and the counters reset on every deploy |

---

## 3. Tenancy, data and permissions

```
organization (tenant)  →  workspace  →  project
```

The **organization** is the isolation boundary: memberships, roles, credentials and every scoped query carry `organization_id`. The **workspace** is organizational, **not** a security boundary: every member of the organization sees every workspace, there is no workspace membership table, and the permission cache keeps its `${userId}:${tenantId}` key.

### Three model invariants

**`workspace_id` lives on `projects` and nowhere else.** The ~25 project-scoped tables inherit the workspace through their `project_id`. Adding the column to each would mean backfilling them, keeping them in sync, and inventing a new failure mode: a row whose workspace disagrees with its project's. The filter applies to the project list and create paths; routes carrying a `:projectId` authorize by organization exactly as before.

**workspace → projects is `ON DELETE RESTRICT`, not a cascade.** A cascade would drop projects that own live infrastructure without passing through teardown, leaving VMs, buckets and distributions billing with nothing left to name them.

**A project has either an application row or a compose row, never both.** The exclusion is enforced in code by `getProjectResource()`, which checks compose first so a stale application row can never win over a live stack.

### Database posture

| Aspect | State |
|---|---|
| Browser access | None. The frontend carries no database client; `supabase-js` is uninstalled |
| `anon` | All privileges revoked (`0093`) |
| `authenticated` | `SELECT` only; the per-organization RLS policies remain as a second layer |
| New tables | RLS enabled by trigger (`0084`) |
| Encryption at rest | AES-256-GCM with `ENV_ENCRYPTION_KEY` for Git PATs, cloud credentials, SSH keys, integrations, network rule passwords, project `.env` files and webhook secrets |

> **Trap:** a `select` silently caps at 1000 rows — it is PostgREST's own ceiling (`PGRST_DB_MAX_ROWS`), and `postgrest-js` behaves exactly like supabase-js because it is the same query builder. Any count or full traversal must use `selectAllRows`. Teardown does exactly this: a stack visible only in older deployments would never be destroyed and would keep billing.

### Authentication

**Neon Auth (Managed Better Auth) owns the credential and emails the code**; the frontend exchanges its token at `POST /auth/neon/exchange`, which verifies it against Neon's JWKS. The session the API uses is Dockier's own HS256 JWT carrying `userId`, `email` and `tenantId`, valid for 7 days. `services/auth/domain/email-otp.ts` and Resend still sit behind `/auth/passwordless/*`, but the sign-in UI no longer calls them. The 2FA challenge is a token with a `purpose`, and `verifyAuthToken` rejects any token carrying one, so a challenge can never be used as a session. No path skips 2FA: the password login and the demo login that did were removed.

### Permissions

`resource:action` keys declared in `shared/permissions/constants.ts` as the source of truth. Roles are per tenant, with Admin and Member templates seeded when the organization is created. `organization:manage`, `organization:delete` and `ownership:transfer` are **owner-only**: no role can hold them.

Two things that are hard to discover on your own:

- **A new key does not reach existing tenants.** `seedDefaultRoles` runs only when a tenant is created, so adding a key to a template serves new organizations alone. It reaches a populated database only through an idempotent INSERT run by hand. And it must be added to `frontend/src/config/permissions.ts` too, or the role editor cannot grant it.
- **The permission cache is invalidated by every write that REDUCES authority.** The 30 s TTL is fine for a grant and wrong for a revocation, because the permissions a downgrade removes are the ones needed to undo it: a demoted admin used to keep Admin for the rest of the window and restore their own role. Deleting the key is not enough — a resolution already in flight would re-cache the previous answer — so the resolver captures a **per-tenant generation** before reading the database and refuses to cache a result whose generation moved on.

### The workspace on a request

It arrives in the `X-Workspace-Id` header, not as a JWT claim: the workspace changes several times a session, two tabs can sit in different workspaces, and a token would otherwise stay valid naming a deleted workspace. A header naming another organization's workspace is a **403**, never a silent fallback. Absent, it falls back to the `is_default` workspace, which is what `curl` and any pre-header client get.

On the client, switching workspace re-scopes the app **without reloading the document**: the id is written to `localStorage`, an `epoch` is bumped, and `Layout` keys the routed `<Suspense>` on that epoch, so the pages remount and refetch. The remount is the mechanism and not an accident: pages keep their rows in component state and none of them list the workspace in their dependencies.

---

## 4. Background jobs

| Queue | Work | Note |
|---|---|---|
| `deploy-pipeline` | Deploy pipelines | `retryLimit: 1` |
| `security-scan` | Scans | **`retryLimit: 0`**: a failed job has already marked its scan failed; a retry re-ran it unseen and flipped it back to `completed` |
| `command-exec` | Remote commands | |
| `config-apply` | Applying network and domain configuration | |
| `cert-poll` | Cron every minute: observes certificates | No dead letter: the cron re-derives pending work |
| `heartbeat-check` | Missed heartbeats | |
| `repo-analysis` | Repository re-analysis after a push | |

- **`retryBackoff` with a 30 s base.** pg-boss defaults to 0, which fired every attempt within seconds: useless against the failures that dominate here, a rate-limited API or a briefly-down dependency.
- **Dead letter by default**, and **nothing consumes it on purpose**: a worker there would re-run work that already failed every attempt. Inspect with `select ... from pgboss.job where name = '<queue>-dead'` and replay by re-sending that `data`.
- **`queued: false` is ambiguous**: it means "do not wait on a worker", and covers two different outcomes — the queue was unavailable and the handler ran in-process, or the queue rejected the job and nothing ran.

---

## 5. Deployment: Dockier and Dokploy

The most complex capability in the product, and the most misread.

### 5.1 Who does what

| Dockier decides | Dokploy executes | The customer's account provides |
|---|---|---|
| Repo and branch | Clones the repo on the VM | The VM (EC2 / Compute Engine) |
| Build strategy | Builds the image | Network: security group or firewall |
| **The container port Traefik must route to** | Starts the container in Swarm | The bill |
| Environment variables | Traefik routing and TLS | |
| The tenant's cloud credentials | Self-hosted databases | |
| VM size and region | Middlewares: BasicAuth and redirects | |
| Build-failure diagnosis | Installs Docker, Swarm and the overlay network over SSH | |
| The teardown ordering | | |

**The exact boundary:** Dockier never builds an image for a server deploy, never writes a Dockerfile on the Dokploy path, and never terminates TLS. Dokploy never sees the customer's cloud credentials, never decides the build strategy, and does not know a tenant exists beyond the project's name.

### 5.2 Topology

```mermaid
graph TB
    API["Dockier backend<br/>DOKPLOY_API_URL and DOKPLOY_API_TOKEN<br/>SINGLE and GLOBAL"]
    DOK["ONE Dokploy instance<br/>holds the global private SSH key"]
    subgraph TA["Tenant A"]
        PA1["Project A1 → VM A1"]
        PA2["Project A2 → VM A2"]
    end
    subgraph TB2["Tenant B"]
        PB1["Project B1 → VM B1"]
    end
    API --> DOK
    DOK -->|SSH| PA1
    DOK -->|SSH| PA2
    DOK -->|SSH| PB1
```

| Fact | Implication |
|---|---|
| **One single Dokploy instance for the whole SaaS** | A single point of failure for deployment, and the system's largest concentration of trust: its private SSH key opens every VM of every customer as `root` |
| **One Dokploy project per organization** | The name is the organization `slug` (`UNIQUE` in the database), so two organizations sharing a display name can never collide; adoption also recognises the earlier `"<display name> [<org id>]"` format |
| **Workspaces do not reach Dokploy** | The mapping is per organization; projects in different workspaces of the same tenant share one Dokploy project |
| **One Dockier project = one VM** | The dominant cost decision: total isolation, the customer's bill, no compute reuse across projects. The VM is reused across redeployments of the same project |
| **Future direction** | What is most firmly planned is **packaging Dokploy** the way SonarQube was packaged. One instance per tenant remains undecided |

### 5.3 Pipeline routing

Three pipelines, and the choice **is not a tunable flag**: it is a property of the project.

```mermaid
flowchart TD
    A["deploy-pipeline job"] --> B{"deployStrategy"}
    B -->|static| C["NATIVE pipeline<br/>object storage + CDN"]
    B -->|compose| D["executeComposePipeline"]
    B -->|"vps / managed"| E{"DEPLOY_PROVIDER"}
    E -->|"dokploy (the default)"| F["executeDokployPipeline"]
    E -->|"native (local only)"| G["executePipeline<br/>needs the Pulumi CLI"]
    style C fill:#2d4a3e,color:#fff
    style G fill:#5a2d2d,color:#fff
```

- **`static` inverts `DEPLOY_PROVIDER` always.** Object storage behind a CDN is cheaper and faster: it consumes no instance and is served from the edge. Dokploy has no equivalent target. The same inversion applies to teardown: a static site destroyed through the Dokploy path would leave the bucket, the distribution and the CloudFormation stack billing.
- **`compose` inverts `DEPLOY_PROVIDER` for the mirror-image reason.** The native pipeline builds one image and runs one container: it has no compose target, so `native` would fail obscurely.
- **`managed` is legacy.** It survives in the API enum, the wizard no longer offers it, and routing sends it to Dokploy. ECS and Cloud Run are no longer targets.
- **`DEPLOY_PROVIDER=native` for a server deploy is not a supported rollback:** it shells out to the `pulumi` CLI, which the image does not install.

### 5.4 The application pipeline

```mermaid
sequenceDiagram
    autonumber
    participant P as Pipeline
    participant DB as Postgres
    participant K as Dokploy
    participant CL as Customer cloud

    P->>P: resolveRuntimeStartCommand
    Note over P: First on purpose: an unbuildable repo fails<br/>BEFORE any resource is created or a VM launched
    P->>DB: status = building
    P->>K: 1 · Ensure Project
    par
        P->>DB: 2 · Sync Git: encrypted PAT → token-authenticated clone URL
    and
        P->>CL: 3 · Provision Server: launch the VM
        P->>DB: persist instanceId NOW, before SSH can fail
        P->>K: server.create → setup → validate
        Note over K,CL: setup installs Docker, Swarm and the overlay network over SSH
    end
    P->>DB: status = deploying
    P->>K: 4 · Self-hosted databases
    P->>K: 5 · Configure Application: git, build type, env
    P->>K: 6 · Deploy with retry (2 attempts), poll every 5 s
    P->>K: 7 · Post-deploy, network, domains, HTTP verification
    P->>DB: infra_state = live, THEN success + app_url atomically
```

#### Non-negotiable rules

| Rule | Reason |
|---|---|
| The `instanceId` is persisted **before** waiting for SSH | A first deploy that launches the VM and dies before `server.create` would leave a running instance with no database row: orphaned and invisible to teardown |
| Reusing a server requires **three** checks: status `ready`, it exists in Dokploy, **and the VM is alive** | The Dokploy record routinely outlives the machine. A teardown that terminated the VM but could not delete the record left a server that still resolved, and reuse pointed the whole deploy at a terminated instance |
| If the server is **not** reused, the database mappings are deleted | The databases lived on the old box; reusing their mappings makes the app connect to a hostname that no longer resolves and return Bad Gateway |
| The **new deployment record** is polled, not the application's status | The global status can still hold a stale `error` from a previous attempt while the new build runs, which read as an immediate failure |
| `infra_state = live` **before** the flip to `success` | A client that trusts the deployment status reads a consistent project row on its first refetch |
| The `app_url` is written **atomically** with `success` | The wizard stops polling once it sees a terminal status: writing it afterwards captured an empty URL |
| A cancel is control flow, not a failure | It unwinds through the single `catch`, which then skips the `failed` write and the notification |

#### Build strategy detection

```
Dockerfile at the root and no opt-out?  → dockerfile
Build output already committed?         → static  (unreachable today)
PHP < 8.2?                              → nixpacks
everything else                         → railpack (the standard)
```

Dokploy's `static` **does not build**: it wraps an nginx image that `COPY`s a publish directory already present in the repo. For a source-only generator (Astro, Vite, Angular) it fails with `COPY dist .: "/dist": not found`. Those build with Railpack, which runs install+build and serves the result with Caddy on port 80. That is why the pipeline hardcodes `isStaticSite: false`.

#### The container port is the routing decision

A wrong port is a **Bad Gateway behind a valid certificate**, with no other symptom.

| Build type | Port |
|---|---|
| `dockerfile` | The Dockerfile's `EXPOSE`; absent one, 80 for PHP and 3000 for everything else |
| `railpack` + static | 80 (Caddy serves the bundle) |
| `railpack` + Python | 8000 (gunicorn/uvicorn ignores `PORT`) |
| `railpack` + Node | 3000, injected as `PORT` |
| `nixpacks` + PHP | 80 |
| everything else | 3000 |

The distinction between `isStaticSite` and `kind: "static"` is load-bearing: a source-only Vite/Angular SPA is `kind: "static"` with `isStaticSite: false`. Without it, a TypeScript SPA is treated as a Node server and routed to 3000 while Caddy serves on 80.

#### Adjustments Dockier applies on the user's behalf

Each answers a reproduced failure: default PHP extensions for Laravel, the PDO driver matching `DB_CONNECTION` (FrankenPHP ships neither, and a deployed app answered *"could not find driver"* to every request), the pnpm version pin (Railpack's own resolution reads only the lockfile and lands on pnpm 9), and `NODE_OPTIONS` sized to the VM that will actually run the build. All of them are collected and reported at the end of a **successful** deploy, so the gap gets fixed in the repository rather than relying on the platform to paper over it forever.

### 5.5 The compose pipeline

**Compose is a resource KIND, not a build type.** Dokploy's `compose` table has no build type and there is no `compose.saveBuildType`: each service builds from its own `build:` or runs its own `image:`. **Nothing from `configure-app` carries over:** no build type, no run command, no `PORT`/`HOST` injection, no Railpack tuning.

**The domain is registered BEFORE the deploy is triggered**, the opposite of the application path, and this inversion *is* the feature. Compose routing is Docker **labels**, which Dokploy bakes into the file it writes at `compose.deploy` time from the domains that exist then. A domain created afterwards is in the database but not on the containers: Traefik has no router and the URL returns its own plain-text `404 page not found`.

> **Field diagnostic:** a 404 with `Content-Type: text/plain` and 19 bytes is Traefik's, never the application's.

Other points:

- **The entry port is not guessed.** Dokploy writes whatever is passed to it straight into the `loadbalancer.server.port` label. When it cannot be determined, **no domain is attached** and the log says why. Chain: `ports:` (the container side) → `expose:` → the service's own label → the service's Dockerfile `EXPOSE` → ask.
- **The entry service is not a ports heuristic:** on `dokploy-network` and declaring no Traefik router of its own → on `dokploy-network` → has a published port → conventionally named → give up. Build-only pseudo-services are never candidates.
- **Compose files are not at the root.** The tree is walked and candidates ranked; `build.context` is relative to the **compose file's directory**, not the repo root.
- **Dokploy does not read `env_file`.** The project's variables are the only source, and that is what makes the pre-flight possible: `${VAR:?…}` aborts `docker compose` and its error reaches only a log the user cannot read, so the deploy is **blocked up front**, naming every missing variable.
- **A stack that declares its own database keeps it.** Injecting a second Postgres and overriding `DATABASE_URL` points a working stack at the wrong server.
- **Unsupported because the API makes it impossible:** BasicAuth and redirects (Dokploy's tables reference `applicationId` and have no compose column) and command execution (a stack is N containers; a service has to be named first).

### 5.6 Build-failure diagnosis

**Dokploy has no AI that fixes a failed deploy, and never had.** The pipeline called `application.aiFixDeployment` and claimed a fix had been applied. That procedure **does not exist** on the API: it returns the same path-less 404 as a name that was never implemented. Every failed deploy logged *"Running automated deployment diagnosis…"*, received a 404, discarded it, and retried unchanged. A mocked-fetch test asserted the request shape, which is how it went unnoticed for so long.

What exists today:

1. **Deterministic classifiers first** — OOM, `pnpm-workspace` with no `packages`, an Astro platform adapter, a missing start command, and the compose patterns. Free, exact, no network call.
2. **An LLM tier for the long tail**, only when the classifiers find nothing and a log tail was retrieved. Dockier's own key, JSON mode, `temperature: 0`, never throws.
3. **It diagnoses; it cannot fix.** Nothing edits the user's repository mid-deploy.

The tail is **redacted** before it leaves the network, because build logs echo environment values — something Dokploy's own `ai.analyzeLogs` cannot do, since it builds the prompt on its server. And the prompt is constrained to remedies the user can apply: their repository, their variables, or a larger plan; never "inspect the build server". The retry exists because a build can fail transiently: **it is not a retry-after-fix.**

### 5.7 Teardown

```
1 · domains → 2 · application or stack → 3 · databases → 4 · server.remove → 5 · terminate the VM → 6 · delete mappings
```

**The ordering is load-bearing.** Dokploy refuses `server.remove` while the server still hosts a service, so the application and the databases must go first — otherwise the VM is never terminated and **keeps billing on the customer's account**.

- **Every delete is verified** before the mapping row is dropped, because a delete can return OK while the resource lingers. A row is deleted only once the thing it tracks is actually gone, so a failed teardown stays **retryable** instead of orphaning resources silently.
- Outcomes: `torn_down`, `partial`, `nothing_to_tear_down`. If the VM was terminated but a Dokploy record could not be removed, the result is still `torn_down`: the VM is the billable resource and billing has stopped.
- **The client's timeout is not a failure.** The button treated its own timeout as an error and reported a failed teardown for infrastructure that had already been deleted, inviting a retry against resources that were gone.

### 5.8 Command execution on the VM

Dockier installs **two** public keys on every VM: Dokploy's, and **one of its own per project** whose private half is stored encrypted. That second one is what lets Dockier SSH in and `docker exec` against the container: panel commands, post-deploy, cron, logs. Locating the container needs the `app_name`, which Dokploy returns only at create time and is therefore persisted.

> **Field trap:** the application container has no `ps`.

### 5.9 Dokploy API quirks

The five that cost the most time (the full list is in the long document):

| Quirk | Detail |
|---|---|
| Authentication | The **`x-api-key`** header, not `Authorization: Bearer`, whatever its documentation says |
| Queries | Parameters as **direct query params** (`?serverId=abc`), **not** in an `?input=<json>` envelope; the envelope produces a 400 |
| Empty 2xx responses | `server.setup`, `saveBuildType`, `saveEnvironment`, `deploy`… return an empty body. `response.json()` throws, and inside the retry loop that turned a success into a four-attempt failure |
| `server.create` does not return the server | The real `serverId` is resolved by querying `server.all` by name + IP |
| Inconsistent per-router naming | `application.**delete**` (the application router has no `remove`), but `server.remove` and `mysql.remove`; and `redirects.create` in the plural against `security.create` in the singular. Calling `application.remove` gives a 404 indistinguishable from "already gone", it is swallowed silently, and the app is never deleted |

---

## 6. Static deploys: the native path

The only strategy that does **not** go through Dokploy: it publishes a built site to object storage behind a CDN, in the customer's account. **AWS (S3 + CloudFront) is verified end to end; GCP (GCS + Cloud CDN) has not been exercised thoroughly.**

> **Naming warning:** "static" means two unrelated things in this repo. The `static` **deploy strategy** is this. Dokploy's `static` **build type** is an internal flag, unreachable today. Conflating them wastes a lot of time.

### The tenant's build runs on our host

This is the part that deserves architectural attention: **the static path executes the install and build scripts of the customer's repository on the backend host.** The defences, and **both halves are necessary**:

- **Unprivileged user:** the child runs as `builder` (uid 10001), not as root. The backend stays root on purpose, because only root can drop privileges.
- **Minimal environment** (`isolateEnv`): the child receives `PATH`, `HOME`, `PNPM_HOME`, `COREPACK_HOME`, locale and `CI`, nothing else.
- **The environment alone was worthless.** A child of the same uid can read `/proc/<ppid>/environ` and recover every variable the parent started with: `ENV_ENCRYPTION_KEY`, `JWT_SECRET`, `SUPABASE_SECRET_KEY`, `DATABASE_URL`, `DOKPLOY_API_TOKEN`. A three-line `postinstall` was enough. Dropping to `builder` makes that file unreadable — verified inside the image and with a real AWS deploy.
- **A per-build `HOME`**, removed with the clone, so package manager caches are not shared between tenants.
- **The clone is symlink-free** (`core.symlinks=false`): the tree is tenant-authored, so a committed symlink is attacker-chosen. Without the flag, a `.env.example` pointing at an absolute host path put that file in the OpenAI prompt, and a linked `Dockerfile` made that stage **create or truncate** the host file. An `existsSync` guard does not help: it dereferences too.

**What remains open:** network and filesystem are still shared with the API process. Full containment means building in a container, or delegating to CodeBuild in the customer's own account.

### Custom domains on static

One certificate per project (multi-SAN ACM on AWS, Google-managed on GCP), because a distribution has exactly one certificate and both are immutable in their name list. On AWS it is requested **always in us-east-1** and through the **ACM API**, not CloudFormation, because the CFN resource blocks stack creation and never exposes the validation CNAME, which would make a "publish this record" flow impossible. The ordering on GCP is the **reverse**: the HTTPS front end must exist first, because Google validates by reaching the load balancer over HTTP.

Three rules that hurt if ignored:

1. **A redeploy must preserve the domains.** Empty values would make CloudFormation strip the aliases and take a live domain offline on an unrelated push.
2. **Never block a job waiting on the CDN.** A CloudFront update takes 5-20 minutes and the jobs expire before that: it is started and observed later by the `cert-poll` cron.
3. **A site deployed before this feature needs one redeploy** before a domain can attach.

---

## 7. Push-to-deploy

`POST /projects/:projectId/deploy/hook` accepts **three** credentials and all three must keep working: the provider's signature (GitHub's HMAC or GitLab's token, with the secret encrypted — these URLs carry no token, so nothing secret reaches the delivery log), a random per-project token, and the legacy `projectId.slice(0, 8)` prefix.

**The legacy one is not real authentication:** it is derived from the `projectId` in the path, so anyone who can build the URL can compute it. It survives only for backward compatibility; it must not be presented as a security control nor extended.

**The body decides what a delivery deploys.** The route used to ignore it, so any POST deployed the configured branch: a push to a feature branch, a tag push and the hook-creation `ping` all went to production. It is now classified as `push`, `ping`, `ignored` or `manual`, and an unrecognised payload must stay `ignored` — falling through to `manual` is the original bug. A discarded delivery records an activity event, because a push that deploys nothing is exactly when the user needs to see it.

Two more things: these routes carry a **scoped form-urlencoded parser**, because GitHub's form uses that type by default and Fastify answered **415** before the handler (which the user sees only as a red delivery); and `requireWebhookSignature` **is not a provider check** — it expects Dockier's own scheme, so `POST /deploy/webhook/git-push` cannot be called by any provider, and its secret is shared instance-wide with cross-tenant fan-out.

---

## 8. Security scans

```
POST /scans → run → security-scan queue → worker → SUBPROCESS at nice 19, own process group
   clone → Semgrep ‖ regex rules ‖ sensitive data ‖ sonar-scanner → deduplicated findings
```

**The subprocess is load-bearing; never inline the scan into the API process.** Semgrep takes most of the cores and cannot be throttled (`--jobs` was measured and barely moves it). Without the `nice 19`, the whole site stopped responding for the length of a scan.

- **One process group per scan.** The runner is spawned `detached`, so Semgrep and sonar-scanner inherit it and timeouts signal `-pid`, not the runner alone (which used to leave Semgrep orphaned for up to its own 600 s timeout).
- **The parent cleans up what a killed child cannot:** the child's `finally` never runs once signalled, so the parent removes the clone and the scratch SonarQube project.
- **The child cannot reach the parent's event bus**: notifications and WebSocket events are relayed over IPC. Calling `emit` from scan code notifies nobody.
- **The progress throttle claims its slot before the round-trip**, not after: claiming it afterwards let every concurrent caller through, opened thousands of sockets and killed a 5k-file scan with `EMFILE`.
- **Cancelling only stamps a column**; the instance that owns the subprocess polls it every 5 s. This works with any number of instances: there is no subprocess registry to route a request to. A dedicated column rather than a key in `summary`, because the progress writers read-modify-write it and a flag there would be lost.
- **One running scan per project**, with a partial unique index. A sibling whose owner died is reconciled first, so a crash cannot block a project.

Scans are **manual**: no cron, no webhook trigger, no scan-on-deploy gate. The only thing automatic after a push is the repository re-analysis (stack, badges, cache).

---

## 9. The rest of the product, briefly

| Capability | What it is |
|---|---|
| **Git integration** | **GitHub and GitLab only** (cloud and self-hosted). PAT authentication, encrypted, and that forces the use of Dokploy's *custom* git provider, because its native providers expect an App registered inside Dokploy |
| **AI repository analysis** | Eight sections, cached by repo + branch + SHA. Every AI flow uses direct `fetch`, JSON mode, manual validation, and **never throws**: it returns a fallback state |
| **Remediation** | Fix plan and apply, PR review, MR generation with a reviewer |
| **Sensitive data and dependencies** | A code scanner with no AI (SQL migrations, Prisma, Eloquent, TS, Python) and OSV.dev for npm, Composer, pip and Bundler |
| **`commands`** | On-demand commands in the container, its own queue, a 2 min timeout, container name validated against injection |
| **`processes`** | Queue workers and cron jobs, installed on the server host, with their own heartbeat. They are **restored** after a deploy, after the post-deploy commands, so a migration a worker depends on runs first |
| **`observe`** | Heartbeats with a public ping endpoint, logs (file or container) and project activity |
| **`network`** | BasicAuth and redirects, through Dokploy's Traefik middlewares or the legacy nginx path. The strategy is read, delete everything, recreate: idempotent and free of drift |
| **`domains`** | Three branches, in order: Dokploy → static → legacy nginx/certbot |
| **Notifications** | Email (Resend), Slack, webhook and in-app, with asynchronous delivery |
| **Project trackers** | **Linear and Jira only.** The Settings tab is hidden on purpose, so there is no way to configure them from the UI today |
| **Frontend** | 12 lazy routes; the project page has 12 tabs in 5 clusters, and the *Runtime* cluster stays out of the nav until the project has deployed: with no runtime to describe they would be four dead ends |

**One lesson that repeats in two places** (the nginx generator and the masked secret views) and is worth internalizing: **never recover structure from text you just rendered, and never let an unrecognised line fall through to the output.** Whole-site BasicAuth was recovered with `line.includes("location ")`, so a rule whose *name* contained `location ` lost its `auth_basic` and nginx stopped challenging at all while the UI still reported it as active.

---

## 10. Operations

| Piece | Where |
|---|---|
| API | Railway, from `backend/Dockerfile`, healthcheck `/healthz` |
| SPA | Cloudflare Pages |
| Data | Neon Postgres |
| Secrets | `.env` locally; Cloudflare Secrets Store in production, resolved by a bridge Worker **before** config validation |
| Migrations | `migrations/`, applied with `pnpm db:migrate` over the direct URL, not the pooler |

**Configuration has two deliberate tiers.** The variables the Fastify process reads are declared in the zod schema in `shared/config.ts`, which is the authoritative list. The build- and ops-only ones (`MIGRATE_URL`, `GITHUB_APP_*`, `AWS_*`, `LOAD_SECRETS_FROM`) are **intentionally not in the schema**: they are consumed by external scripts, or by the secrets bootstrap that runs before validation and therefore cannot depend on it. When adding one: into the schema only if Fastify reads it; into `.env.example` either way.

**Startup fails in production** if `CORS_ORIGIN` is `*`, or if `DATABASE_URL`, `WEBHOOK_SECRET` or `ENV_ENCRYPTION_KEY` is missing.

**`/healthz` and `/readyz` are not the same thing.** The first is liveness and is a static literal, because existing probes depend on its exact payload. The second reports the queue and pending migrations, and is **deliberately not wired to any platform probe**: failing closed would pull traffic from an instance that is still serving HTTP correctly.

**Two local-environment traps:** the root `.env` points at the **production** database, so any script or backfill run from the checkout touches it; and docker compose's `env_file` keeps `KEY=   # note` as the literal value `# note`, which is why `DOKPLOY_DEFAULT_SERVER_IP` has a regex that fails at startup.
