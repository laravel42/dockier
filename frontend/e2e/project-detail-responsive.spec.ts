import { test, expect, type Page } from "@playwright/test";
import { mockAuthenticatedApi, seedAuthStorage } from "./fixtures/mock-api";

/**
 * AIL G2 — browser evidence.
 *
 * Seventeen of the detector's rules only run against a rendered page, and had
 * never run against this product. These cover the ones that matter most on
 * Project Detail, at the three widths the task names.
 *
 * F2 claimed moving the focus rule into `@layer base` stopped controls
 * rendering two focus indicators. Only a browser resolves the cascade.
 *
 * The nav these tests described — a twelve-peer clustered sidebar — was replaced
 * by four primary groups, each opening a sub-nav (see projectTabs.ts). The
 * orientation test went with it: both strips are horizontal at every width, so
 * there is nothing for `aria-orientation` to track.
 */

const VIEWPORTS = [
  { name: "mobile", width: 375, height: 812 },
  { name: "tablet", width: 768, height: 1024 },
  { name: "desktop", width: 1440, height: 900 },
] as const;

const PROJECT_URL = "/projects/proj-e2e-1";

/** The four primary groups. Each but Overview opens its own sub-nav. */
const GROUP_LABELS = ["Overview", "Security", "Deployments", "Settings"];

async function openProjectDetail(page: Page) {
  await seedAuthStorage(page);
  await mockAuthenticatedApi(page);
  await page.goto(PROJECT_URL);
  await expect(page.getByRole("tablist", { name: "Project sections" })).toBeVisible();
}

for (const vp of VIEWPORTS) {
  test.describe(`Project Detail @ ${vp.width}px (${vp.name})`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test("the page does not scroll horizontally", async ({ page }) => {
      await openProjectDetail(page);
      const overflow = await page.evaluate(() => {
        const el = document.documentElement;
        return { scrollWidth: el.scrollWidth, clientWidth: el.clientWidth };
      });
      // 1px of tolerance for sub-pixel rounding on fractional device widths.
      expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1);
    });

    test("every tab is a usable tap target", async ({ page }) => {
      await openProjectDetail(page);
      const tabs = page.getByRole("tablist", { name: "Project sections" }).getByRole("tab");
      const count = await tabs.count();
      expect(count).toBeGreaterThan(0);

      for (let i = 0; i < count; i++) {
        const box = await tabs.nth(i).boundingBox();
        if (!box) continue; // scrolled out of the strip; not a target right now
        expect(box.height, `tab ${i} height`).toBeGreaterThanOrEqual(24);
      }
    });

    test("a focused tab shows exactly one focus indicator", async ({ page }) => {
      await openProjectDetail(page);
      const tab = page.getByRole("tablist", { name: "Project sections" }).getByRole("tab").first();
      await tab.focus();

      const style = await tab.evaluate((el) => {
        const s = getComputedStyle(el);
        return { outlineStyle: s.outlineStyle, outlineWidth: s.outlineWidth, boxShadow: s.boxShadow };
      });

      const hasOutline = style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0;
      const hasRing = style.boxShadow !== "none" && style.boxShadow !== "";
      // F2: the base rule supplies an outline for controls with no ring of their
      // own. What must never happen is both at once.
      expect(hasOutline || hasRing, "focused tab must show an indicator").toBe(true);
      expect(hasOutline && hasRing, "focused tab must not double up").toBe(false);
    });
  });
}

test.describe("Project Detail @ 1440px", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("the primary strip is the four groups and owns nothing but its tabs", async ({ page }) => {
    await openProjectDetail(page);
    const tablist = page.getByRole("tablist", { name: "Project sections" });

    await expect(tablist.getByRole("tab")).toHaveCount(GROUP_LABELS.length);
    for (const label of GROUP_LABELS) {
      await expect(tablist.getByRole("tab", { name: label })).toBeVisible();
    }

    // The sliding indicator is aria-hidden, so `tab` is the only role inside.
    const roles = await tablist.evaluate((el) =>
      Array.from(el.querySelectorAll("*"))
        .map((n) => n.getAttribute("role"))
        .filter((r): r is string => r !== null),
    );
    expect(new Set(roles)).toEqual(new Set(["tab"]));
  });

  test("the runtime leaves are absent until the project has shipped", async ({ page }) => {
    // The mock returns no deployments, so this project has never shipped.
    await openProjectDetail(page);
    await page.getByRole("tab", { name: "Deployments" }).click();

    const subnav = page.getByRole("tablist", { name: "Deployments sections" });
    await expect(subnav).toBeVisible();
    for (const label of ["Processes", "Network", "Domains", "Observe"]) {
      await expect(subnav.getByRole("tab", { name: label })).toHaveCount(0);
    }
    await expect(subnav.getByRole("tab", { name: "Deploys" })).toBeVisible();
  });

  test("arrow keys move along the primary strip", async ({ page }) => {
    await openProjectDetail(page);
    const tablist = page.getByRole("tablist", { name: "Project sections" });
    await tablist.getByRole("tab").first().focus();

    // Auto-retrying assertion: a bare textContent() read races the re-render
    // that follows the URL change.
    await page.keyboard.press("ArrowRight");
    await expect(tablist.getByRole("tab", { selected: true })).toHaveAccessibleName(/^Security/);

    await page.keyboard.press("ArrowRight");
    await expect(tablist.getByRole("tab", { selected: true })).toHaveAccessibleName("Deployments");
    await expect(tablist.getByRole("tab", { name: "Deployments" })).toBeFocused();
  });

  test("a deep link to a leaf opens its group", async ({ page }) => {
    await seedAuthStorage(page);
    await mockAuthenticatedApi(page);
    await page.goto(`${PROJECT_URL}?tab=settingsEnvironment`);

    const tablist = page.getByRole("tablist", { name: "Project sections" });
    await expect(tablist.getByRole("tab", { selected: true })).toHaveAccessibleName("Settings");
    await expect(
      page.getByRole("tablist", { name: "Settings sections" }).getByRole("tab", { selected: true }),
    ).toHaveAccessibleName("Environment");
  });
});
