import { useState } from "react";
import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { panelId, tabId, useTabListKeyboard } from "../hooks/useTabListKeyboard";
import {
  RUNTIME_TABS,
  dependencyAlarm,
  isRuntimeTabVisible,
  securityAlarm,
  sensitiveDataAlarm,
} from "../pages/ProjectDetail/navAlarms";
import { isMainTabVisible, type MainTab, type MainTabKey } from "../pages/ProjectDetail/projectTabs";
import ProjectTabNav from "../pages/ProjectDetail/sections/ProjectTabNav";
import type { PermissionKey } from "@/config/permissions";
import type { Dependency } from "@/components/DeployWizard";
import type { Deployment } from "@/types";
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

describe("tab visibility", () => {
  const grant = (...keys: PermissionKey[]) => (p: PermissionKey) => keys.includes(p);
  const none = () => false;

  it("gates each tab on its own permission, not a blanket project:view", () => {
    const viewer = grant("project:view");
    expect(isMainTabVisible("overview", viewer, false, true)).toBe(true);
    expect(isMainTabVisible("security", viewer, false, true)).toBe(false);
    expect(isMainTabVisible("deployments", viewer, false, true)).toBe(false);
    expect(isMainTabVisible("security", grant("scan:view"), false, true)).toBe(true);
    expect(isMainTabVisible("deployments", grant("deploy:view"), false, true)).toBe(true);
  });

  it("shows settings sections to the owner, and otherwise only with project:manage", () => {
    expect(isMainTabVisible("settingsEnvironment", none, true, true)).toBe(true);
    expect(isMainTabVisible("settingsEnvironment", grant("project:manage"), false, true)).toBe(true);
    expect(isMainTabVisible("settingsEnvironment", grant("project:view"), false, true)).toBe(false);
  });

  it("hides a tab whose Runtime cluster is not visible, whatever the permissions", () => {
    expect(isMainTabVisible("processes", grant("project:view"), true, false)).toBe(false);
  });
});

describe("grouped tablist keyboard", () => {
  // The real nav, with a representative slice of the real tab model: the
  // keyboard contract has to hold against the component that ships.
  const TABS = [
    { key: "overview", label: "Overview", cluster: "understand" },
    { key: "activity", label: "Activity", cluster: "understand" },
    { key: "security", label: "Security", cluster: "risk" },
    { key: "settingsGeneral", label: "General", cluster: "configure" },
  ] as const satisfies readonly MainTab[];
  const KEYS = TABS.map((t) => t.key) as MainTabKey[];

  const GroupedNav = ({ alarms = {} }: { alarms?: Parameters<typeof ProjectTabNav>[0]["alarms"] }) => {
    const [active, setActive] = useState<MainTabKey>("overview");
    const onKeyDown = useTabListKeyboard(KEYS, setActive, "both");
    return (
      <>
        <ProjectTabNav
          tabs={TABS}
          activeTab={active}
          alarms={alarms}
          onSelect={setActive}
          onKeyDown={onKeyDown}
        />
        <div role="tabpanel" id={panelId(active)} aria-labelledby={tabId(active)} />
      </>
    );
  };

  it("keeps the tablist owning every tab despite the group wrappers", () => {
    render(<GroupedNav />);
    expect(screen.getAllByRole("tab")).toHaveLength(4);
  });

  it("arrows across a group boundary, not just within a group", async () => {
    render(<GroupedNav />);
    const user = userEvent.setup();
    await user.tab();

    await user.keyboard("{ArrowRight}"); // Overview -> Activity, same group
    expect(screen.getByRole("tab", { selected: true })).toHaveAccessibleName("Activity");

    await user.keyboard("{ArrowRight}"); // Activity -> Security, crosses into "Risk"
    expect(screen.getByRole("tab", { selected: true })).toHaveAccessibleName("Security");

    await user.keyboard("{End}"); // jumps to the last tab in the last group
    expect(screen.getByRole("tab", { selected: true })).toHaveAccessibleName("General");
  });

  it("exposes exactly one tab stop across all groups", () => {
    render(<GroupedNav />);
    const stops = screen.getAllByRole("tab").filter((t) => t.getAttribute("tabindex") === "0");
    expect(stops).toHaveLength(1);
  });

  it("keeps group headings out of the accessibility tree", () => {
    render(<GroupedNav />);
    // aria-hidden, so present in the DOM but never announced and never a tab stop.
    expect(screen.getByText("Understand")).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryAllByRole("heading")).toHaveLength(0);
    expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual([
      "Overview",
      "Activity",
      "Security",
      "General",
    ]);
  });

  it("names what an alarm badge counts instead of leaving a bare number", () => {
    render(<GroupedNav alarms={{ security: securityAlarm([scan(2, 0, 0)])! }} />);
    expect(screen.getByRole("tab", { name: /Security/ })).toHaveAccessibleName(
      "Security22 errors needing attention",
    );
  });
});
