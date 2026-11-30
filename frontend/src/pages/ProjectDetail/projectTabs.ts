import type { PermissionKey } from "@/config/permissions";
import { isSettingsMainTabKey, SETTINGS_SECTION_TABS } from "./settings/settingsNav";

/**
 * The project surface's tab model: the clusters, the tab order and who may see
 * each tab. Pure, so the rules are testable without mounting the surface — the
 * same reason navAlarms.ts exists next door.
 */

/**
 * Five clusters, decided in docs/delivery/project-detail-ia.md. Twelve equal nouns
 * in a column are still twelve equal nouns; the grouping is what gives the nav a
 * point of view. Order within MAIN_TABS is the tab order, so arrow-key traversal
 * runs top to bottom across group boundaries without special handling.
 */
export const CLUSTERS = [
  { key: "understand", label: "Understand" },
  { key: "risk", label: "Risk" },
  { key: "ship", label: "Ship" },
  { key: "runtime", label: "Runtime" },
  { key: "configure", label: "Configure" },
] as const;

export type ClusterKey = typeof CLUSTERS[number]["key"];

export const MAIN_TABS = [
  { key: "overview", label: "Overview", cluster: "understand" },
  { key: "activity", label: "Activity", cluster: "understand" },
  { key: "security", label: "Security", cluster: "risk" },
  { key: "sensitiveData", label: "Sensitive Data", cluster: "risk" },
  { key: "dependencies", label: "Dependencies", cluster: "risk" },
  { key: "deployments", label: "Deployments", cluster: "ship" },
  { key: "commands", label: "Commands", cluster: "ship" },
  { key: "processes", label: "Processes", cluster: "runtime" },
  { key: "network", label: "Network", cluster: "runtime" },
  { key: "domains", label: "Domains", cluster: "runtime" },
  { key: "observe", label: "Observe", cluster: "runtime" },
  ...SETTINGS_SECTION_TABS.map((tab) => ({
    key: tab.key,
    label: tab.label,
    cluster: "configure" as const,
  })),
] as const satisfies ReadonlyArray<{ key: string; label: string; cluster: ClusterKey }>;

export type MainTabKey = typeof MAIN_TABS[number]["key"];

export type MainTab = { key: MainTabKey; label: string; cluster: ClusterKey };

export function isMainTabVisible(
  key: MainTabKey,
  has: (permission: PermissionKey) => boolean,
  isOwner: boolean,
  runtimeVisible: boolean,
): boolean {
  // Processes, Network, Domains and Observe describe a running server. On a
  // repository that has never deployed they are four dead ends, so the whole
  // Runtime cluster stays out of the nav until there is a runtime to describe.
  if (!runtimeVisible) return false;

  switch (key) {
    case "overview":
    case "activity":
    case "dependencies":
    case "sensitiveData":
    case "processes":
    case "commands":
    case "network":
    case "observe":
    case "domains":
      return has("project:view");
    case "security":
      return has("scan:view");
    case "deployments":
      return has("deploy:view");
    default:
      if (isSettingsMainTabKey(key)) {
        return isOwner || has("project:manage");
      }
      return false;
  }
}
