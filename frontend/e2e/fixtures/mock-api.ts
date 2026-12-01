import type { Page, Route } from "@playwright/test";
import { E2E_TOKEN, E2E_USER_ID } from "./auth";

const mockMe = {
  userId: E2E_USER_ID,
  email: "e2e@dockier.test",
  name: "E2E User",
  tenantId: "e2e-tenant",
  roleId: "e2e-role",
  roleName: "Owner",
  systemKey: "owner",
  isOwner: true,
  permissions: [
    "project:view",
    "project:create",
    "project:delete",
    "project:edit",
    "deploy:view",
    "deploy:create",
    "deploy:manage",
    "scan:view",
    "scan:manage",
  ],
  memberships: [],
};

/** Shape of GET /users/:id, which AuthContext loads for the signed-in user. */
const mockUser = {
  id: E2E_USER_ID,
  email: "e2e@dockier.test",
  name: "E2E User",
  country: "MX",
  language: "en",
  timezone: "America/Mexico_City",
  roleId: "e2e-role",
  roleName: "Owner",
  createdAt: "2026-01-01T00:00:00.000Z",
};

const mockProject = {
  id: "proj-e2e-1",
  name: "Smoke Test Project",
  repository: "acme/smoke-test",
  branch: "main",
  connectionId: "conn-e2e-1",
  createdAt: "2026-01-01T00:00:00.000Z",
};

function json(route: Route, body: unknown, status = 200): Promise<void> {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

/**
 * Every list endpoint answers `{ <items>, pagination }`, and the Dashboard reads
 * `pagination.total` for its KPI tiles — omitting it threw "Cannot read
 * properties of undefined (reading 'total')" and rendered the error state.
 */
function pagination(total: number) {
  return { total, limit: 20, offset: 0 };
}

function isApiRequest(route: Route): boolean {
  const type = route.request().resourceType();
  return type === "fetch" || type === "xhr";
}

export interface MockApiOptions {
  projects?: Array<typeof mockProject>;
}

/** Intercept API calls so smoke tests run without a live backend. */
export async function mockAuthenticatedApi(
  page: Page,
  options: MockApiOptions = {},
): Promise<void> {
  const projects = options.projects ?? [mockProject];

  // Registered FIRST on purpose: Playwright checks handlers in reverse order, so
  // the broadest one has to go in before the specific ones that must beat it —
  // and before a test's own routes, which are added after this call.
  //
  // It has to be this broad. The previous `**/api/**` fallback matched nothing
  // the app actually calls, so an endpoint nobody mocked went to the real API
  // origin: locally that is a live backend on :4000 (which answered 401 and sent
  // the app to /login, failing two smoke tests), and on CI it is the dev server
  // answering index.html. `isApiRequest` keeps documents, scripts and styles out
  // of this, so only fetch/XHR is served the empty object.
  await page.route("**/*", (route) => {
    if (!isApiRequest(route)) return route.continue();
    return json(route, {});
  });

  await page.route("**/auth/me", (route) => {
    if (!isApiRequest(route)) return route.continue();
    return json(route, mockMe);
  });

  // A regex, not a glob: the list is paginated, so the real URL carries a query
  // string (`/projects?limit=…`) that `**/projects` does not match. Anchored so
  // it cannot swallow `/projects/<id>/…` sub-resources.
  await page.route(/\/projects(\?|$)/, (route) => {
    if (!isApiRequest(route)) return route.continue();
    if (route.request().method() === "GET") {
      return json(route, { projects, pagination: pagination(projects.length) });
    }
    return route.fallback();
  });

  // The app loads the signed-in user's profile (AuthContext) and the open-finding
  // count (Dashboard) on every authenticated page.
  await page.route("**/code-analysis/findings/open-total", (route) => {
    if (!isApiRequest(route)) return route.continue();
    return json(route, { total: 0 });
  });
  await page.route(`**/users/${E2E_USER_ID}`, (route) => {
    if (!isApiRequest(route)) return route.continue();
    if (route.request().method() === "GET") return json(route, mockUser);
    return route.fallback();
  });

  await page.route("**/deploy/deployments**", (route) => {
    if (!isApiRequest(route)) return route.continue();
    return json(route, { deployments: [], pagination: pagination(0) });
  });
  await page.route("**/deploy/providers", (route) => {
    if (!isApiRequest(route)) return route.continue();
    return json(route, { providers: [] });
  });
  await page.route("**/code-analysis/scans**", (route) => {
    if (!isApiRequest(route)) return route.continue();
    return json(route, { scans: [], pagination: pagination(0) });
  });
  await page.route("**/git/repo-badges**", (route) => {
    if (!isApiRequest(route)) return route.continue();
    return json(route, { badges: [] });
  });
  await page.route("**/git/repo-favicon**", (route) => {
    if (!isApiRequest(route)) return route.continue();
    return json(route, { favicon: null, deployId: null });
  });

  // Single project, for the detail route.
  await page.route(`**/projects/${projects[0]?.id ?? "none"}`, (route) => {
    if (!isApiRequest(route)) return route.continue();
    if (route.request().method() === "GET") return json(route, projects[0]);
    return route.fallback();
  });

}

export async function seedAuthStorage(page: Page): Promise<void> {
  await page.addInitScript(
    ({ token, userId }) => {
      localStorage.setItem("token", token);
      localStorage.setItem("userId", userId);
    },
    { token: E2E_TOKEN, userId: E2E_USER_ID },
  );
}
