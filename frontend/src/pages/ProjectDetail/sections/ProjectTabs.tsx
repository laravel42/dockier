import { useCallback, useEffect, useMemo, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import type { RepoAnalysis } from "@/components/DeployWizard";
import type { Scan } from "@/types/scan";
import type { Deployment, Project } from "@/types";
import {
  dependencyAlarm,
  securityAlarm,
  sensitiveDataAlarm,
  type Alarm,
} from "../navAlarms";
import {
  GROUPS,
  LEAF_TABS,
  groupForLeaf,
  isLeafVisible,
  type GroupKey,
  type LeafTab,
} from "../projectTabs";
import ProjectCommandsTab from "./ProjectCommandsTab";
import ProjectProcessesTab from "./ProjectProcessesTab";
import ProjectNetworkTab from "./ProjectNetworkTab";
import ProjectObserveTab from "./ProjectObserveTab";
import ProjectDomainsTab from "./ProjectDomainsTab";
import ProjectSettingsTab from "./ProjectSettingsTab";
import DependenciesPanel from "./DependenciesPanel";
import SensitiveDataPanel from "./SensitiveDataPanel";
import PanelSkeleton from "./PanelSkeleton";
import {
  resolveLegacySettingsTab,
  settingsSectionForTab,
} from "../settings/settingsNav";
import { usePermissions } from "@/context/PermissionsContext";
import { panelId, tabId } from "@/hooks/useTabListKeyboard";
import SlidingTabs from "@/components/ui/SlidingTabs";
import { ShieldCheckIcon } from "lucide-react";
import Button from "@/components/ui/Button";
import RocketIcon from "@/components/icons/outlined/RocketIcon";
import { useSensitiveData } from "../hooks/useSensitiveData";

/** Written out in full: Tailwind cannot see `border-${tone}-line`. */
const ALARM_TONE = {
  danger: "border-danger-line bg-danger-surface text-danger-ink",
  caution: "border-caution-line bg-caution-surface text-caution-ink",
  warning: "border-warning-line bg-warning-surface text-warning-ink",
} as const;

/** The count pill shown on a tab that has an open alarm (shared by both tab rows). */
function AlarmBadge({ alarm }: { alarm: Alarm }) {
  return (
    <span className={`shrink-0 rounded-sm border px-1.5 py-0.5 text-xs font-semibold tabular-nums ${ALARM_TONE[alarm.tone]}`}>
      {alarm.count}
      {/* The number alone is colour-coded shorthand; name what it counts. */}
      <span className="sr-only"> {alarm.label}</span>
    </span>
  );
}

interface Props {
  analysis: RepoAnalysis | null;
  analysisLoading: boolean;
  /** Latest scans — sources the Security alarm count. */
  recentScans?: Scan[];
  /** Deploy history — gates the runtime leaves on ever having shipped. */
  recentDeploys?: Deployment[];
  projectId?: string;
  project: Project;
  onProjectUpdate: (project: Project) => void;
  /** Re-fetches the shared project (e.g. after infrastructure teardown). */
  onInfraRefresh?: () => void | Promise<void>;
  /** The whole Overview tab body (details, tech, deploy config, activity). */
  overviewPanel?: ReactNode;
  /** Recent security scans. */
  securityPanel?: ReactNode;
  /** Deploy history timeline for the deployments tab. */
  deploysPanel?: ReactNode;
  /** Opens the scan launcher — the Scan action in the Security tab. */
  onScan?: () => void;
  /** Opens the deploy wizard — the Deploy action in the Deployments tab. */
  onDeploy?: () => void;
  /** A deploy is running right now; disables the Deploy action. */
  liveDeploy?: boolean;
  /** Bumps after an in-session deploy; drives the transient DNS banner. */
  domainRefreshKey?: number;
  /**
   * False until the deploy fetch settles. The runtime leaves' visibility is
   * derived from `recentDeploys`, so until this is true an empty array means
   * "not known yet", not "never shipped" — and the tab must not be pruned.
   */
  deploysLoaded?: boolean;
}

/**
 * The project surface: four primary groups (see projectTabs.ts), each but
 * Overview opening a secondary sub-nav of leaves. Every panel of any size lives
 * in its own module; what stays here is which tab is open and who may see it.
 */
export default function ProjectTabs({
  analysis,
  analysisLoading,
  recentScans,
  recentDeploys,
  projectId,
  project,
  onProjectUpdate,
  onInfraRefresh,
  overviewPanel,
  securityPanel,
  deploysPanel,
  onScan,
  onDeploy,
  liveDeploy = false,
  domainRefreshKey,
  deploysLoaded = false,
}: Props) {
  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get("tab");
  const sectionParam = searchParams.get("section");
  const legacySettingsTab = resolveLegacySettingsTab(tabParam, sectionParam);
  const { has, isOwner, loading: permissionsLoading } = usePermissions();
  const canScan = has("scan:run");
  const canDeploy = has("deploy:create");

  const setTab = useCallback(
    (key: string, replace = false) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set("tab", key);
          next.delete("section");
          return next;
        },
        { replace },
      );
    },
    [setSearchParams],
  );

  // Flatten legacy ?tab=settings&section=… into ?tab=settingsGeneral, etc.
  useEffect(() => {
    if (!legacySettingsTab) return;
    setTab(legacySettingsTab, true);
  }, [legacySettingsTab, setTab]);

  const visibleLeaves = useMemo(() => {
    if (permissionsLoading) return [] as LeafTab[];
    return LEAF_TABS.filter((leaf) => isLeafVisible(leaf, has, isOwner, project, recentDeploys));
  }, [has, isOwner, permissionsLoading, project, recentDeploys]);

  const visibleGroups = useMemo(
    () => GROUPS.filter((g) => g.key === "overview" || visibleLeaves.some((l) => l.group === g.key)),
    [visibleLeaves],
  );

  // The URL carries the leaf (`?tab=domains`), or `overview`/`activity`/nothing.
  // The active group is derived from it; a leaf outside the current group's
  // visible set falls back to that group's first visible leaf.
  const requestedLeaf =
    legacySettingsTab ??
    (tabParam && tabParam !== "overview" && tabParam !== "activity" ? tabParam : null);
  const requestedGroup = requestedLeaf ? groupForLeaf(requestedLeaf) : "overview";
  const activeGroup: GroupKey = visibleGroups.some((g) => g.key === requestedGroup)
    ? requestedGroup
    : "overview";

  const groupLeaves = useMemo(
    () => visibleLeaves.filter((l) => l.group === activeGroup),
    [visibleLeaves, activeGroup],
  );
  const activeLeaf =
    activeGroup === "overview"
      ? null
      : groupLeaves.some((l) => l.key === requestedLeaf)
        ? (requestedLeaf as string)
        : (groupLeaves[0]?.key ?? null);

  const activateGroup = useCallback(
    (groupKey: string) => {
      if (groupKey === "overview") {
        setTab("overview");
        return;
      }
      const first = visibleLeaves.find((l) => l.group === groupKey);
      setTab(first?.key ?? "overview");
    },
    [visibleLeaves, setTab],
  );

  // Once the inputs that decide visibility have arrived, repair a URL that
  // points at a leaf this viewer cannot see — rewriting to where it resolved,
  // without leaving a dead history entry. Doing it while the deploys were still
  // loading replaced a deep link to any runtime leaf (?tab=domains) with
  // ?tab=overview, and `replace: true` left no history entry to go back to.
  useEffect(() => {
    if (permissionsLoading || !deploysLoaded) return;
    if (requestedLeaf && !visibleLeaves.some((l) => l.key === requestedLeaf)) {
      setTab(activeLeaf ?? "overview", true);
    }
  }, [requestedLeaf, visibleLeaves, activeLeaf, permissionsLoading, deploysLoaded, setTab]);

  const sensitiveData = useSensitiveData(projectId, activeLeaf === "sensitiveData");
  const dependencies = analysis?.dependencies;

  // Rules live in navAlarms.ts so they are testable without mounting this surface.
  const tabAlarms = useMemo(
    (): Record<string, Alarm | undefined> => ({
      security: securityAlarm(recentScans) ?? undefined,
      sensitiveData: sensitiveDataAlarm(sensitiveData.uploaded) ?? undefined,
      dependencies: dependencyAlarm(dependencies) ?? undefined,
    }),
    [recentScans, sensitiveData.uploaded, dependencies],
  );

  const renderLeafContent = () => {
    switch (activeLeaf) {
      case "dependencies":
        return <DependenciesPanel dependencies={dependencies} loading={analysisLoading} />;
      case "sensitiveData":
        return <SensitiveDataPanel state={sensitiveData} projectId={projectId} />;
      case "security":
        return securityPanel;
      case "deployments":
        return deploysPanel;
      case "processes":
        return <ProjectProcessesTab project={project} />;
      case "commands":
        return <ProjectCommandsTab project={project} />;
      case "network":
        return <ProjectNetworkTab project={project} />;
      case "observe":
        return <ProjectObserveTab project={project} />;
      case "domains":
        return <ProjectDomainsTab project={project} domainRefreshKey={domainRefreshKey} />;
      default: {
        const settingsSection = activeLeaf ? settingsSectionForTab(activeLeaf) : null;
        if (settingsSection) {
          return (
            <ProjectSettingsTab
              project={project}
              section={settingsSection}
              analysis={analysis}
              onProjectUpdate={onProjectUpdate}
              onInfraRefresh={onInfraRefresh}
            />
          );
        }
        return null;
      }
    }
  };

  const activeGroupLabel = GROUPS.find((g) => g.key === activeGroup)?.label ?? "";

  return (
    <div className="mb-8">
      {/*
        Four primary pills, Settings-style. The former twelve-peer sidebar is
        gone: each group now opens a secondary sub-nav, so the top level stays at
        four stable destinations. Primary tab/panel ids are namespaced because a
        group key ("security") can equal a leaf key.
      */}
      <SlidingTabs
        variant="primary"
        tabs={visibleGroups.map((group) => {
          const alarm = group.key === "security" ? tabAlarms.security : undefined;
          return { key: group.key, label: group.label, badge: alarm ? <AlarmBadge alarm={alarm} /> : undefined };
        })}
        activeKey={activeGroup}
        onChange={activateGroup}
        ariaLabel="Project sections"
        className="mb-6"
        tabIdFor={(k) => tabId(`${k}Group`)}
        panelIdFor={(k) => panelId(`${k}Group`)}
      />

      {activeGroup === "overview" ? (
        <div role="tabpanel" id={panelId("overviewGroup")} aria-labelledby={tabId("overviewGroup")} tabIndex={0}>
          {permissionsLoading ? <PanelSkeleton rows={4} /> : overviewPanel}
        </div>
      ) : (
        <div role="tabpanel" id={panelId(`${activeGroup}Group`)} aria-labelledby={tabId(`${activeGroup}Group`)}>
          {/* Secondary sub-nav + the group's primary action */}
          <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
            <SlidingTabs
              variant="secondary"
              tabs={groupLeaves.map((leaf) => {
                const alarm = tabAlarms[leaf.key];
                return { key: leaf.key, label: leaf.label, badge: alarm ? <AlarmBadge alarm={alarm} /> : undefined };
              })}
              activeKey={activeLeaf ?? ""}
              onChange={setTab}
              ariaLabel={`${activeGroupLabel} sections`}
            />

            {activeGroup === "security" && canScan && onScan && (
              <Button variant="outline" onClick={onScan} iconLeft={<ShieldCheckIcon className="size-4" />}>
                Scan
              </Button>
            )}
            {activeGroup === "deployments" && canDeploy && onDeploy && (
              <Button
                variant="primary"
                onClick={onDeploy}
                disabled={liveDeploy}
                iconLeft={<RocketIcon className="size-4" />}
              >
                {liveDeploy ? "Deploying…" : "Deploy"}
              </Button>
            )}
          </div>

          {/* Active leaf content */}
          <div
            role="tabpanel"
            id={panelId(activeLeaf ?? activeGroup)}
            aria-labelledby={tabId(activeLeaf ?? activeGroup)}
            tabIndex={0}
            className="min-h-[360px]"
          >
            {renderLeafContent()}
          </div>
        </div>
      )}
    </div>
  );
}
