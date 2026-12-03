/**
 * Switching workspace is a client-side re-scope, not a document reload.
 *
 * The pages hold their rows in component state and none of them list the
 * workspace in their fetch deps, so the switch works by remounting the routed
 * subtree (`Layout`'s `key`). This spec is what keeps that honest: it asserts the
 * new header reaches the API, the rows change, and `load` never fires again.
 */
import { test, expect } from "@playwright/test";
import { mockAuthenticatedApi, seedAuthStorage } from "./fixtures/mock-api";

const WS_A = "11111111-1111-4111-8111-111111111111";
const WS_B = "22222222-2222-4222-8222-222222222222";
const workspaces = [
  { id: WS_A, name: "Default", slug: "default", isDefault: true, createdAt: "2025-01-01T00:00:00.000Z" },
  { id: WS_B, name: "Client projects", slug: "client", isDefault: false, createdAt: "2025-02-01T00:00:00.000Z" },
];

function project(id: string, name: string) {
  return {
    id, name, repository: `acme/${name}`, branch: "main", connectionId: "c1",
    platform: "node", sourceType: "repository", template: "", config: {}, settings: {},
    infraState: "none", lastCommitHash: "", createdAt: "2025-01-01T00:00:00.000Z",
  };
}

test("switching workspace refetches the list without reloading the document", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const seenWorkspaceHeaders: string[] = [];
  let documentLoads = 0;
  page.on("load", () => { documentLoads += 1; });

  await seedAuthStorage(page);
  await mockAuthenticatedApi(page);
  await page.route(/\/workspaces(\?|$)/, (route) => route.fulfill({ json: { workspaces } }));
  // Projects answer per workspace, keyed off the header the app sends.
  await page.route(/\/projects(\?|$)/, (route) => {
    // Only the XHR: this pattern also matches the document navigation to /projects,
    // and fulfilling that one serves the JSON as the page (the fixture's own
    // handlers guard the same way).
    const type = route.request().resourceType();
    if (type !== "fetch" && type !== "xhr") return route.continue();
    const ws = route.request().headers()["x-workspace-id"] ?? "";
    seenWorkspaceHeaders.push(ws);
    const projects = ws === WS_B ? [project("b1b2c3d4-1234-4abc-8def-bbbbbbbbbbbb", "client-site")] : [project("a1b2c3d4-1234-4abc-8def-aaaaaaaaaaaa", "default-app")];
    return route.fulfill({ json: { projects, pagination: { total: projects.length, limit: 20, offset: 0 } } });
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/projects");
  await expect(page.getByText("default-app").first()).toBeVisible();
  const loadsAfterFirstRender = documentLoads;

  await page.getByRole("button", { name: /^Workspace: / }).click();
  await page.getByRole("menuitem", { name: "Client projects" }).click();

  // The list belongs to the new workspace…
  await expect(page.getByText("client-site").first()).toBeVisible();
  await expect(page.getByText("default-app")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Workspace: Client projects" })).toBeVisible();
  // …fetched with the new header…
  expect(seenWorkspaceHeaders.at(-1)).toBe(WS_B);
  // …and the document was never reloaded.
  expect(documentLoads).toBe(loadsAfterFirstRender);
  expect(errors).toEqual([]);
});

test("a stale stored workspace is replaced without a reload", async ({ page }) => {
  let documentLoads = 0;
  page.on("load", () => { documentLoads += 1; });
  await seedAuthStorage(page);
  await page.addInitScript(() => localStorage.setItem("workspaceId", "99999999-9999-4999-8999-999999999999"));
  await mockAuthenticatedApi(page);
  await page.route(/\/workspaces(\?|$)/, (route) => route.fulfill({ json: { workspaces } }));

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/projects");
  await expect(page.getByRole("button", { name: "Workspace: Default" })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("workspaceId"))).toBe(WS_A);
  expect(documentLoads).toBe(1);
});
