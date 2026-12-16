# Dockier

Dockier is a developer platform that connects Git repositories to security scanning, AI-powered project analysis, deployment automation, and team management — from a single dashboard.

**Audience:** Small-to-mid-size engineering teams (roughly 2–15 engineers) who need to ship secure code without juggling separate AppSec, CI, and deployment tools.

**License:** MPL-2.0

See [`PRODUCT.md`](PRODUCT.md) for the feature overview and [`DESCRIPTION.md`](DESCRIPTION.md) for goals, scope, non-goals, and success criteria. See [`AGENTS.md`](AGENTS.md) for AI coding agent conventions.

---

## What Dockier does

| Area | Summary |
| ---- | ------- |
| **Git** | Connect GitHub, GitLab (cloud + self-hosted), and Bitbucket via PATs. Browse repos, branches, files, and stats. |
| **Projects** | Link a repo + branch; track tech stack badges, commits, scans, and deploys. |
| **AI analysis** | Eight-section project overview (OpenAI, model from `OPENAI_MODEL`), cached per commit SHA. |
| **Sensitive data** | Pattern-based scanner for migrations, ORM schemas, and model files — no AI credits. |
| **Dependencies** | Parses npm, Composer, pip, and Bundler manifests; checks OSV.dev. |
| **Security scans** | Semgrep, optional SonarQube, and 30+ custom regex rules. |
| **Remediation** | AI fix suggestions, merge-request drafts, and PM issue creation from findings. |
| **Deploy** | Auto-generated Dockerfiles, AWS (ECS via CodeBuild/CloudFormation) and GCP (Cloud Run, GCE, static CDN via Pulumi). |
| **Notifications** | Email, Slack, webhooks, and in-app alerts with structured metadata for deploys and scans. |
| **Access control** | Multi-tenant organizations, custom roles, 30+ granular permissions, optional TOTP 2FA. |

---

## Architecture

```text
backend/                    Fastify + TypeScript (single gateway binary)
├── src/services/           Domain route modules (auth, deploy, git, scans, …)
├── src/shared/             Auth, config, OpenAPI, database client, pg-boss queue
└── package.json            @dockier/backend-fastify

frontend/                   React 19 + Vite + Tailwind CSS v4 (dark mode default)
├── src/pages/              Dashboard, Projects, Security, Deploy, Settings, …
├── src/services/           Typed API clients
└── wrangler.toml           Cloudflare Pages deployment

migrations/                 Canonical SQL schema (apply with pnpm db:migrate)
code-analysis/rules/        Semgrep / OpenGrep rule assets
docs/                       Mintlify documentation
infra/                      DB setup scripts, Pulumi/AWS helpers
```

**Runtime:** Backend on [Railway](docs/operations/railway.mdx); frontend on Cloudflare Pages. Secrets via Cloudflare Secrets Store in production (`pnpm secrets:push`).

**Database:** Neon Postgres, reached through a self-hosted PostgREST. Sign-in is this product's own email code, not a hosted auth service. Background jobs use **pg-boss** on the same database when `DATABASE_URL` is configured.

**API:** OpenAPI-first routes (Zod schemas). Swagger UI at `/docs` when the backend is running outside production.

**Deeper reference:** [`docs/architecture/technical-documentation.md`](docs/architecture/technical-documentation.md) is the full technical guide — architecture, data model, tenancy, how deployment works through Dokploy, the three pipelines, and the open risks. [`docs/architecture/technical-summary.md`](docs/architecture/technical-summary.md) is the same ground in about 12 pages. Both describe what the code does today; where `PRODUCT.md` or `DESCRIPTION.md` disagree, they are the ones that are out of date.

---

## Prerequisites

- Node.js 22 (what CI and the backend image use; newer versions also work)
- pnpm 11 (pinned via `packageManager`; `corepack enable` picks it up)
- Docker, only for SonarQube or for running the backend in a container (see [Running with Docker](#running-with-docker))

---

## Quick start

```bash
# Install
pnpm install
cd frontend && pnpm install

# Configure (copy and fill in the Neon, PostgREST and JWT values)
cp .env.example .env

# Apply schema
pnpm db:migrate

# Terminal 1 — API gateway (all services)
pnpm backend:dev

# Terminal 2 — SPA
pnpm frontend:dev
```

- Frontend: http://localhost:5173  
- Backend: http://localhost:4000  
- Swagger UI: http://localhost:4000/docs — see [API documentation](#api-documentation)  

Seed an admin user (optional):

```bash
pnpm backend:seed:admin
```

---

## Running with Docker

Security scans use SonarQube, which runs as a container. Without it, scans
still complete but report SonarQube as not run. From the repo root:

```bash
# SonarQube (UI on http://localhost:9100) + the backend, built from backend/Dockerfile like production
docker compose up -d --build
# ...or SonarQube + its Postgres only, with the backend on pnpm backend:dev
docker compose up -d --wait sonarqube
docker compose logs -f backend   # backend logs
docker compose stop backend      # stop it before going back to pnpm backend:dev
docker compose down              # stop everything, keeping data
```

- The first SonarQube start takes a few minutes. Log in once as `admin` /
  `admin`, change the password, and generate a token (My Account → Security).
  Put it in `.env` as `SONARQUBE_TOKEN`, with `SONARQUBE_URL=http://localhost:9100`.
  Use a token of this local server only — never production's.
- **Never run the Docker backend and `pnpm backend:dev` at the same time.** Both
  use port 4000 and the same job queue, so they would take each other's scans.
- The frontend always runs with `pnpm frontend:dev`.

Production SonarQube runs on its own host: see
[`docs/operations/sonarqube.mdx`](docs/operations/sonarqube.mdx).

---

## API documentation

Every route declares its request and response shapes as Zod schemas, and the
OpenAPI document is generated from them — so the reference lists every route,
parameter, status code and required permission, and cannot describe something
the code does not do. There are two ways to read it and one way to regenerate it.

### The documentation site (the readable one)

```bash
pnpm docs:dev     # → http://localhost:3000
```

Open the **API reference** tab. Endpoints are grouped by service in the sidebar;
each page shows the authorization it needs, its parameters with their ranges, a
response example built from the schema, and a `curl` you can copy. URLs look
like `/api-reference/projects/list-projects`. The **Documentation** tab holds the
written pages: [`docs/api/overview.mdx`](docs/api/overview.mdx) for
authentication and request conventions, one page per service for the behaviour
schemas cannot express, and Operations.

### Swagger UI (the one that is already running)

With the backend up, `http://localhost:4000/docs` serves the same document from
Fastify itself, with `/docs/json` as the raw spec. **Neither route exists when
`NODE_ENV=production`** — the full route map of a multi-tenant API is not
something to publish — so on a deployed instance the committed
`docs/api/openapi.json` is the way to read it. That file also imports into
Postman, Insomnia, Bruno or Scalar as a plain OpenAPI 3 document.

### Trying an endpoint

Both UIs send real requests, and almost every route needs a tenant session
token. The quickest way to get one is to sign in to the SPA and copy it:

```js
// browser console at http://localhost:5173, signed in
localStorage.getItem("token")        // → paste as: Authorization: Bearer <token>
localStorage.getItem("workspaceId")  // → optional: X-Workspace-Id
```

The token is this product's own, valid for 7 days, and it names the
organization the request acts on. `X-Workspace-Id` only matters for the project
list and create routes; without it they fall back to the organization's default
workspace. Routes marked with an empty `security` need no token at all.

### Regenerating

```bash
pnpm openapi:emit     # rewrites docs/api/openapi.json from the route schemas
```

Run it after changing any route schema. A test fails when the committed file no
longer matches the code, so a change to a response shape shows up as a diff in
review rather than as a surprise for whoever is consuming it.

---

## Common commands

```bash
# Quality
pnpm test                  # Root Vitest suite
pnpm typecheck             # Backend + frontend
pnpm lint                  # Backend + frontend ESLint

# Backend
pnpm backend:typecheck
pnpm backend:start:gateway

# Frontend
pnpm frontend:build
pnpm frontend:lint:fix     # Includes Tailwind canonical-class fixes

# Docs
pnpm docs:dev              # Documentation site + API reference on :3000
pnpm docs:build            # mint validate — parses every .md under docs/
pnpm openapi:emit          # Regenerate docs/api/openapi.json from the route schemas

# Production deploy
pnpm publish:prod          # Railway backend + Cloudflare Pages frontend
pnpm publish:railway
pnpm publish:cloudflare
```

---

## Environment

Copy [`.env.example`](.env.example) → `.env` (gitignored). Required keys include `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY`, and `JWT_SECRET`. Optional: `OPENAI_API_KEY`, `DATABASE_URL` (pg-boss), cloud provider credentials for deploy flows.

Production secrets: `pnpm secrets:push` → Cloudflare Secrets Store; Railway loads them when `LOAD_SECRETS_FROM=cloudflare`. See `docs/operations/cloudflare.mdx` and `docs/operations/railway.mdx`.

---

## Database migrations

All schema changes belong in **`migrations/`** with monotonic numeric prefixes (`0046_*.sql`, …). Do not edit migrations that have already been applied — add new files instead.

```bash
pnpm db:migrate    # Uses MIGRATE_URL or pooler URLs from .env
# Drop every table and function in `public` (destructive, run deliberately):
#   psql "$MIGRATE_URL" -f infra/db/reset-db.sql
```

A new database is built from `migrations/0000_baseline.sql` — the whole schema in one file — and then any later migration. The history that produced it is kept unapplied in [`migrations/legacy/`](migrations/legacy/README.md).

---

## Repository map

| Path | Purpose |
| ---- | ------- |
| [`docs/architecture/technical-documentation.md`](docs/architecture/technical-documentation.md) | Full technical guide: architecture, data model, the Dokploy deploy model, debt and risks |
| [`docs/architecture/technical-summary.md`](docs/architecture/technical-summary.md) | The same ground, condensed to ~12 pages |
| [`backend/README.md`](backend/README.md) | Backend services, auth model, run modes |
| [`frontend/README.md`](frontend/README.md) | UI structure, design tokens, linting |
| [`AGENTS.md`](AGENTS.md) | Conventions for AI agents |
| [`.kiro/specs/`](.kiro/specs/) | Historical feature design docs (not product source of truth) |
