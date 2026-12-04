import type { PermissionKey } from "@/config/permissions";
import type { Deployment, Project } from "@/types";
import {
  isSettingsMainTabKey,
  SETTINGS_SECTION_TABS,
  visibleSettingsSectionTabs,
} from "./settings/settingsNav";
import { isRuntimeTabVisible } from "./navAlarms";

/**
 * The project surface's tab model: the groups, the leaf order and who may see
 * each leaf. Pure, so the rules are testable without mounting the surface — the
 * same reason navAlarms.ts exists next door.
 */

/**
 * Four primary groups, consolidated from the former five-cluster sidebar
 * (docs/delivery/project-detail-ia.md). Each group but Overview opens onto a
 * secondary sub-nav of leaf tabs. Overview is bespoke content (details, tech,
 * deploy config, activity), so it has no leaves.
 */
export const GROUPS = [
  { key: "overview", label: "Overview" },
  { key: "security", label: "Security" },
  { key: "deployments", label: "Deployments" },
  { key: "settings", label: "Settings" },
] as const;

export type GroupKey = (typeof GROUPS)[number]["key"];

export interface LeafTab {
  key: string;
  label: string;
  group: Exclude<GroupKey, "overview">;
}

/**
 * Leaf tabs, in sub-nav order per group. Keys are reused from the former flat
 * tab model so existing deep links (`?tab=domains`, `?tab=settingsGeneral`) and
 * the content switch keep working unchanged. The group is derived from the leaf.
 */
export const LEAF_TABS: readonly LeafTab[] = [
  { key: "security", label: "Scans", group: "security" },
  { key: "dependencies", label: "Dependencies", group: "security" },
  { key: "sensitiveData", label: "Sensitive data", group: "security" },
  { key: "deployments", label: "Deploys", group: "deployments" },
  { key: "commands", label: "Commands", group: "deployments" },
  { key: "processes", label: "Processes", group: "deployments" },
  { key: "network", label: "Network", group: "deployments" },
  { key: "domains", label: "Domains", group: "deployments" },
  { key: "observe", label: "Observe", group: "deployments" },
  ...SETTINGS_SECTION_TABS.map((tab) => ({
    key: tab.key,
    label: tab.label,
    group: "settings" as const,
  })),
];

export function groupForLeaf(key: string): GroupKey {
  return LEAF_TABS.find((t) => t.key === key)?.group ?? "overview";
}

export function isLeafVisible(
  leaf: LeafTab,
  has: (permission: PermissionKey) => boolean,
  isOwner: boolean,
  project: Project,
  deploys: readonly Deployment[] | undefined,
): boolean {
  if (isSettingsMainTabKey(leaf.key)) {
    if (!(isOwner || has("project:manage"))) return false;
    // A settings section can also be absent for this project (e.g. no WordPress
    // config), which visibleSettingsSectionTabs decides from the project row.
    return visibleSettingsSectionTabs(project).some((t) => t.key === leaf.key);
  }

  // Processes, Network, Domains and Observe describe a running server. On a
  // repository that has never deployed they are dead ends, so they stay out of
  // the Deployments sub-nav until there is a runtime to describe.
  if (!isRuntimeTabVisible(leaf.key, deploys)) return false;

  switch (leaf.key) {
    case "security":
      return has("scan:view");
    case "deployments":
      return has("deploy:view");
    case "dependencies":
    case "sensitiveData":
    case "commands":
    case "processes":
    case "network":
    case "domains":
    case "observe":
      return has("project:view");
    default:
      return false;
  }
}
