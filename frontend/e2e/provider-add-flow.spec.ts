/**
 * Add Provider is two steps: pick the cloud (and read its IAM policy), then
 * enter credentials. The risk this covers is the first step submitting the form
 * — a "Continue" that is a submit button posts an empty credential payload, and
 * the server would store a provider with no keys.
 */
import { test, expect } from "@playwright/test";
import { mockAuthenticatedApi, seedAuthStorage } from "./fixtures/mock-api";
import { E2E_USER_ID } from "./fixtures/auth";

const CREDENTIAL_USER = {
  userId: E2E_USER_ID,
  email: "e2e@dockier.test",
  name: "E2E User",
  tenantId: "e2e-tenant",
  roleId: "e2e-role",
  roleName: "Owner",
  systemKey: "owner",
  isOwner: true,
  permissions: ["project:view", "credential:view", "credential:manage"],
  memberships: [],
};

test("picks a provider first, then posts its credentials", async ({ page }) => {
  await seedAuthStorage(page);
  await mockAuthenticatedApi(page);
  await page.route("**/auth/me", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(CREDENTIAL_USER) }),
  );
  let posted: unknown = null;
  await page.route("**/deploy/providers", (route) => {
    if (route.request().method() === "POST") {
      posted = route.request().postDataJSON();
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ id: "new" }) });
    }
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ providers: [] }) });
  });

  await page.goto("/settings");
  await page.getByRole("tab", { name: "Providers" }).click();
  await page.getByRole("button", { name: "Add Provider" }).first().click();

  // Step 1: AWS preselected with its policy, and no credential field in reach.
  await expect(page.getByRole("button", { name: /AWS/ })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText("Required IAM permissions")).toBeVisible();
  await expect(page.locator("#provider-access-key-id")).toHaveCount(0);

  // Google Cloud has no IAM policy block and its own single credential field.
  await page.getByRole("button", { name: /Google Cloud/ }).click();
  await expect(page.getByText("Required IAM permissions")).toHaveCount(0);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.locator("#provider-sa-key")).toBeVisible();

  // Back to step 1, switch to AWS, fill in and submit.
  await page.getByRole("button", { name: "Back" }).click();
  await page.getByRole("button", { name: /AWS/ }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.locator("#provider-label").fill("Prod AWS");
  await page.locator("#provider-access-key-id").fill("AKIAEXAMPLE");
  await page.locator("#provider-secret-access-key").fill("s3cr3t");
  await page.getByRole("button", { name: "Add Provider" }).last().click();

  await expect.poll(() => posted).toEqual({
    provider: "aws",
    label: "Prod AWS",
    accessKeyId: "AKIAEXAMPLE",
    secretAccessKey: "s3cr3t",
  });

  // Reopening starts over at step 1 rather than on the previous step's fields.
  await page.getByRole("button", { name: "Add Provider" }).first().click();
  await expect(page.getByText("Required IAM permissions")).toBeVisible();
});
