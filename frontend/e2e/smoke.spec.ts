import { test, expect } from "@playwright/test";
import { mockAuthenticatedApi, seedAuthStorage } from "./fixtures/mock-api";

test.describe("smoke", () => {
  test("login page loads", async ({ page }) => {
    await page.goto("/login");

    await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
    await expect(page.getByLabel("Email")).toBeVisible();
    await expect(page.getByRole("button", { name: "Send sign-in code" })).toBeVisible();
  });

  // Projects is the only top-level destination now. The Dashboard, the
  // deployments list and the global security list were deleted; their paths
  // survive as redirects so bookmarks and old links still land somewhere.
  for (const legacy of ["/dashboard", "/security", "/deploy"]) {
    test(`${legacy} redirects to the projects list`, async ({ page }) => {
      await seedAuthStorage(page);
      await mockAuthenticatedApi(page);

      await page.goto(legacy);

      await expect(page).toHaveURL(/\/projects$/);
      await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();
    });
  }

  test("projects list loads with mocked auth", async ({ page }) => {
    await seedAuthStorage(page);
    await mockAuthenticatedApi(page);

    await page.goto("/projects");

    await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();
    await expect(page.getByText("Smoke Test Project")).toBeVisible();
  });
});
