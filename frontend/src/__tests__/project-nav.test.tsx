import { useState } from "react";
import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { panelId, tabId } from "../hooks/useTabListKeyboard";
import {
  RUNTIME_TABS,
  dependencyAlarm,
  isRuntimeTabVisible,
  securityAlarm,
  sensitiveDataAlarm,
} from "../pages/ProjectDetail/navAlarms";
import { LEAF_TABS, groupForLeaf, isLeafVisible, type LeafTab } from "../pages/ProjectDetail/projectTabs";
import SlidingTabs, { type SlidingTabItem } from "../components/ui/SlidingTabs";
import type { PermissionKey } from "@/config/permissions";
import type { Dependency } from "@/components/DeployWizard";
import type { Deployment, Project } from "@/types";
import type { Scan } from "@/types/scan";

/**
 * The nav rules from docs/delivery/project-detail-ia.md. These call the same
 * functions and render the same nav the project surface does — testing a copy
 * of the rules would pass happily while the component did something else.
 */

const deploy = (status: string) => ({ status }) as Deployment;
const scan = (errors: number, warnings: number, infos: number, totalFindings?: number) =>
  ({ summary: { errors, warnings, infos, totalFindings } }) as Scan;
const dep = (vulns: number, status?: string) =>
  ({ vulnerabilities: Array.from({ length: vulns }, () => ({})), status }) as unknown as Dependency;
/** Not a WordPress template, so the WordPress settings leaf stays hidden. */
const PROJECT = { sourceType: "repository" } as Project;
const leaf = (key: string): LeafTab => {
  const found = LEAF_TABS.find((l) => l.key === key);
  if (!found) throw new Error(`no such leaf: ${key}`);
  return found;
};

describe("Runtime cluster gating", () => {
  it("hides all four Runtime tabs on a project that has never deployed", () => {
    for (const key of RUNTIME_TABS) expect(isRuntimeTabVisible(key, []), key).toBe(false);
  });

  it("still hides them when every deploy failed", () => {
    const deploys = [deploy("failed"), deploy("building")];
    for (const key of RUNTIME_TABS) expect(isRuntimeTabVisible(key, deploys), key).toBe(false);
  });

  it("reveals them once any deploy succeeded, even if the latest failed", () => {
    // A later failure does not un-ship it — the server exists and can be inspected.
    const deploys = [deploy("failed"), deploy("success")];
    for (const key of RUNTIME_TABS) expect(isRuntimeTabVisible(key, deploys), key).toBe(true);
  });

  it("treats undefined deploys as never shipped rather than throwing", () => {
    for (const key of RUNTIME_TABS) expect(isRuntimeTabVisible(key, undefined), key).toBe(false);
  });

  it("never gates a non-Runtime tab", () => {
    for (const key of ["overview", "security", "dependencies", "settingsGeneral"]) {
      expect(isRuntimeTabVisible(key, []), key).toBe(true);
    }
  });
});

describe("alarm counts", () => {
  it("counts errors only, never warnings/infos/totalFindings", () => {
    // 40 infos + 2 warnings are not things the Security badge counts;
    // totalFindings would claim 43.
    expect(securityAlarm([scan(1, 2, 40, 43)])).toMatchObject({ count: 1, tone: "danger" });
  });

  it("shows no badge for an infos-only scan", () => {
    expect(securityAlarm([scan(0, 0, 12)])).toBeNull();
  });

  it("shows no badge when there are only warnings", () => {
    expect(securityAlarm([scan(0, 5, 0)])).toBeNull();
  });

  it("shows no badge on a clean scan, rather than a zero", () => {
    expect(securityAlarm([scan(0, 0, 0)])).toBeNull();
  });

  it("shows no badge when the project has never been scanned", () => {
    expect(securityAlarm([])).toBeNull();
    expect(securityAlarm(undefined)).toBeNull();
  });

  it("names what the number counts, for screen readers", () => {
    expect(securityAlarm([scan(1, 0, 0)])?.label).toBe("1 error needing attention");
    expect(securityAlarm([scan(2, 0, 0)])?.label).toBe("2 errors needing attention");
  });

  it("counts dependencies at risk, not the dependency total", () => {
    const deps = [
      dep(0, "active"),
      dep(0, "active"),
      dep(1, "active"),
      dep(0, "outdated"),
      dep(0, "deprecated"),
    ];
    expect(deps).toHaveLength(5);
    expect(dependencyAlarm(deps)).toMatchObject({ count: 3, tone: "warning" });
  });

  it("shows no dependency badge when everything is current and clean", () => {
    expect(dependencyAlarm([dep(0, "active"), dep(0, "active")])).toBeNull();
  });

  it("flags sensitive fields in the caution tone", () => {
    expect(sensitiveDataAlarm([{}, {}])).toMatchObject({ count: 2, tone: "caution" });
    expect(sensitiveDataAlarm([])).toBeNull();
    expect(sensitiveDataAlarm(null)).toBeNull();
  });
});

describe("leaf visibility", () => {
  const grant = (...keys: PermissionKey[]) => (p: PermissionKey) => keys.includes(p);
  const none = () => false;
  const shipped = [deploy("success")];

  it("gates each leaf on its own permission, not a blanket project:view", () => {
    const viewer = grant("project:view");
    expect(isLeafVisible(leaf("dependencies"), viewer, false, PROJECT, shipped)).toBe(true);
    expect(isLeafVisible(leaf("security"), viewer, false, PROJECT, shipped)).toBe(false);
    expect(isLeafVisible(leaf("deployments"), viewer, false, PROJECT, shipped)).toBe(false);
    expect(isLeafVisible(leaf("security"), grant("scan:view"), false, PROJECT, shipped)).toBe(true);
    expect(isLeafVisible(leaf("deployments"), grant("deploy:view"), false, PROJECT, shipped)).toBe(true);
  });

  it("shows settings sections to the owner, and otherwise only with project:manage", () => {
    expect(isLeafVisible(leaf("settingsEnvironment"), none, true, PROJECT, shipped)).toBe(true);
    expect(isLeafVisible(leaf("settingsEnvironment"), grant("project:manage"), false, PROJECT, shipped)).toBe(true);
    expect(isLeafVisible(leaf("settingsEnvironment"), grant("project:view"), false, PROJECT, shipped)).toBe(false);
  });

  it("hides the WordPress section on a project that is not a WordPress template", () => {
    const wpProject = { sourceType: "template", template: "wordpress" } as Project;
    expect(isLeafVisible(leaf("settingsWordpress"), none, true, PROJECT, shipped)).toBe(false);
    expect(isLeafVisible(leaf("settingsWordpress"), none, true, wpProject, shipped)).toBe(true);
  });

  it("hides a runtime leaf on a project that never shipped, whatever the permissions", () => {
    expect(isLeafVisible(leaf("processes"), grant("project:view"), true, PROJECT, [])).toBe(false);
    expect(isLeafVisible(leaf("processes"), grant("project:view"), true, PROJECT, shipped)).toBe(true);
  });

  it("files every leaf under a group, and nothing under Overview", () => {
    for (const l of LEAF_TABS) {
      expect(groupForLeaf(l.key), l.key).toBe(l.group);
      expect(l.group, l.key).not.toBe("overview");
    }
    // An unknown key is Overview — a deep link to a removed tab lands there.
    expect(groupForLeaf("activity")).toBe("overview");
  });
});

describe("primary tab strip keyboard", () => {
  // The real strip the project surface renders, with the real group model: the
  // keyboard contract has to hold against the component that ships.
  type Key = "overview" | "security" | "deployments" | "settings";

  const Nav = ({ badge }: { badge?: React.ReactNode }) => {
    const [active, setActive] = useState<Key>("overview");
    const tabs: SlidingTabItem<Key>[] = [
      { key: "overview", label: "Overview" },
      { key: "security", label: "Security", badge },
      { key: "deployments", label: "Deployments" },
      { key: "settings", label: "Settings" },
    ];
    return (
      <>
        <SlidingTabs tabs={tabs} activeKey={active} onChange={setActive} ariaLabel="Project sections" />
        <div role="tabpanel" id={panelId(active)} aria-labelledby={tabId(active)} />
      </>
    );
  };

  it("renders one tab per group", () => {
    render(<Nav />);
    expect(screen.getAllByRole("tab")).toHaveLength(4);
  });

  it("arrows along the strip and wraps, with Home/End jumping to the ends", async () => {
    render(<Nav />);
    const user = userEvent.setup();
    await user.tab();

    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { selected: true })).toHaveAccessibleName("Security");

    await user.keyboard("{End}");
    expect(screen.getByRole("tab", { selected: true })).toHaveAccessibleName("Settings");

    // Past the last tab, traversal wraps rather than dead-ending.
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { selected: true })).toHaveAccessibleName("Overview");

    await user.keyboard("{End}{Home}");
    expect(screen.getByRole("tab", { selected: true })).toHaveAccessibleName("Overview");
  });

  it("exposes exactly one tab stop", () => {
    render(<Nav />);
    const stops = screen.getAllByRole("tab").filter((t) => t.getAttribute("tabindex") === "0");
    expect(stops).toHaveLength(1);
  });

  it("names what an alarm badge counts instead of leaving a bare number", () => {
    const alarm = securityAlarm([scan(2, 0, 0)])!;
    render(
      <Nav
        badge={
          <span>
            {alarm.count}
            <span className="sr-only"> {alarm.label}</span>
          </span>
        }
      />,
    );
    expect(screen.getByRole("tab", { name: /Security/ })).toHaveAccessibleName(
      "Security22 errors needing attention",
    );
  });
});
