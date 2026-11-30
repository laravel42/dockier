import { useState, useEffect, useCallback, useRef, useMemo, lazy, Suspense, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import type { RepoAnalysis } from "@/components/DeployWizard";
import type { Scan } from "@/types/scan";
import type { Deployment, Project } from "@/types";
import {
  dependencyAlarm,
  isRuntimeTabVisible,
  securityAlarm,
  sensitiveDataAlarm,
  type Alarm,
} from "../navAlarms";
import { MAIN_TABS, isMainTabVisible, type MainTabKey } from "../projectTabs";
import { cardCls } from "@/utils/styles";
import ProjectCommandsTab from "./ProjectCommandsTab";
import ProjectProcessesTab from "./ProjectProcessesTab";
import ProjectNetworkTab from "./ProjectNetworkTab";
import ProjectObserveTab from "./ProjectObserveTab";
import ProjectDomainsTab from "./ProjectDomainsTab";
import ProjectSettingsTab from "./ProjectSettingsTab";
import ProjectTabNav from "./ProjectTabNav";
import DependenciesPanel from "./DependenciesPanel";
import SensitiveDataPanel from "./SensitiveDataPanel";
import {
  isSettingsMainTabKey,
  resolveLegacySettingsTab,
  settingsSectionForTab,
  visibleSettingsSectionTabs,
} from "../settings/settingsNav";
import { usePermissions } from "@/context/PermissionsContext";
import { panelId, tabId, useTabListKeyboard } from "@/hooks/useTabListKeyboard";
import { useIsMdUp } from "@/hooks/useMediaQuery";
import { useOverviewClip } from "../hooks/useOverviewClip";
import { useSensitiveData } from "../hooks/useSensitiveData";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import Button from "@/components/ui/Button";
import { TabPanelHeader, tabPanelContentCls } from "@/components/TabPanelHeader";
import ErrorBoundary from "@/components/ErrorBoundary";
import TextSkeleton from "./TextSkeleton";

/*
  The overview editor is fetched on demand. It is the default tab, but it is
  megabytes that a visit to any other tab never needs, and even on Overview the
  fetch now overlaps the README request instead of blocking the route chunk.
*/
const OverviewEditor = lazy(() => import("./OverviewEditor"));

interface Props {
  analysis: RepoAnalysis | null;
  analysisLoading: boolean;
  /** Latest scans — sources the Security alarm count. */
  recentScans?: Scan[];
  /** Deploy history — gates the Runtime cluster on ever having shipped. */
  recentDeploys?: Deployment[];
  projectId?: string;
  project: Project;
  onProjectUpdate: (project: Project) => void;
  /** Re-fetches the shared project (e.g. after infrastructure teardown). */
  onInfraRefresh?: () => void | Promise<void>;
  /** Commits, contributors, issues and pull requests. */
  activityPanel?: ReactNode;
  /** Recent security scans. */
  securityPanel?: ReactNode;
  /** Deploy history timeline for the deployments tab. */
  deploysPanel?: ReactNode;
  /** Bumps after an in-session deploy; drives the transient DNS banner. */
  domainRefreshKey?: number;
  /**
   * False until the deploy fetch settles. The Runtime cluster's visibility is
   * derived from `recentDeploys`, so until this is true an empty array means
   * "not known yet", not "never shipped" — and the tab must not be pruned.
   */
  deploysLoaded?: boolean;
}

/**
 * The project surface: the clustered tab nav (see projectTabs.ts) and the panel
 * beside it. Every panel of any size lives in its own module; what stays here is
 * which tab is open, who may see it, and the overview's collapse behaviour.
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
  activityPanel,
  securityPanel,
  deploysPanel,
  domainRefreshKey,
  deploysLoaded = false,
}: Props) {
  const isSidebar = useIsMdUp();
  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get("tab");
  const sectionParam = searchParams.get("section");
  const legacySettingsTab = resolveLegacySettingsTab(tabParam, sectionParam);
  const activeMainTab: MainTabKey = legacySettingsTab
    ?? (MAIN_TABS.some((t) => t.key === tabParam) ? (tabParam as MainTabKey) : "overview");

  const setActiveMainTab = useCallback(
    (key: MainTabKey, replace = false) => {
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
    setActiveMainTab(legacySettingsTab, true);
  }, [legacySettingsTab, setActiveMainTab]);

  const { has, isOwner, loading: permissionsLoading } = usePermissions();

  const navScrollRef = useRef<HTMLDivElement>(null);
  const overviewClipRef = useRef<HTMLDivElement>(null);
  const [overviewExpanded, setOverviewExpanded] = useState(false);

  const visibleMainTabs = useMemo(() => {
    if (permissionsLoading) return [];
    const settingsKeys = new Set(visibleSettingsSectionTabs(project).map((t) => t.key));
    return MAIN_TABS.filter((tab) => {
      if (isSettingsMainTabKey(tab.key) && !settingsKeys.has(tab.key)) return false;
      return isMainTabVisible(tab.key, has, isOwner, isRuntimeTabVisible(tab.key, recentDeploys));
    });
  }, [has, isOwner, permissionsLoading, recentDeploys, project]);

  const visibleMainTabKeys = useMemo(() => visibleMainTabs.map((t) => t.key), [visibleMainTabs]);
  const handleMainTabKeyDown = useTabListKeyboard(visibleMainTabKeys, setActiveMainTab, "both");

  const activeMainTabSafe = visibleMainTabs.some((t) => t.key === activeMainTab)
    ? activeMainTab
    : (visibleMainTabs[0]?.key ?? "overview");

  // Rewriting the URL is only safe once the inputs that decide visibility have
  // arrived. While the deploys were still loading this replaced a deep link to
  // any Runtime tab (?tab=domains) with ?tab=overview — and `replace: true`
  // left no history entry to go back to.
  useEffect(() => {
    if (permissionsLoading || !deploysLoaded) return;
    if (!visibleMainTabs.some((t) => t.key === activeMainTab)) {
      setActiveMainTab(visibleMainTabs[0]?.key ?? "overview", true);
    }
  }, [activeMainTab, visibleMainTabs, permissionsLoading, deploysLoaded, setActiveMainTab]);

  useEffect(() => {
    setOverviewExpanded(false);
  }, [project.id]);

  const overviewActive = activeMainTabSafe === "overview";
  const overviewOverflows = useOverviewClip(
    overviewActive,
    overviewExpanded,
    overviewClipRef,
    navScrollRef,
    `${project.id}:${isSidebar}:${visibleMainTabs.length}`,
  );
  const overviewCollapsed = overviewActive && !overviewExpanded;
  const clipOverview = overviewCollapsed && overviewOverflows;

  const sensitiveData = useSensitiveData(projectId, activeMainTabSafe === "sensitiveData");
  const dependencies = analysis?.dependencies;

  // Rules live in navAlarms.ts so they are testable without mounting this surface.
  const tabAlarms = useMemo(
    (): Partial<Record<MainTabKey, Alarm>> => ({
      security: securityAlarm(recentScans) ?? undefined,
      sensitiveData: sensitiveDataAlarm(sensitiveData.uploaded) ?? undefined,
      dependencies: dependencyAlarm(dependencies) ?? undefined,
    }),
    [recentScans, sensitiveData.uploaded, dependencies],
  );

  const renderMainTabContent = () => {
    switch (activeMainTabSafe) {
      case "dependencies":
        return <DependenciesPanel dependencies={dependencies} loading={analysisLoading} />;
      case "sensitiveData":
        return <SensitiveDataPanel state={sensitiveData} projectId={projectId} />;
      case "activity":
        return (
          <div className={tabPanelContentCls}>
            <TabPanelHeader
              title="Activity"
              description="Recent commits, open issues, and pull requests from your repository."
            />
            {activityPanel}
          </div>
        );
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
        const settingsSection = settingsSectionForTab(activeMainTabSafe);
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

  return (
    <div
      className={`${cardCls} mb-8 flex flex-col ${
        overviewCollapsed ? "h-[800px] overflow-hidden" : "min-h-[800px]"
      }`}
    >
      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <ProjectTabNav
          tabs={visibleMainTabs}
          activeTab={activeMainTabSafe}
          alarms={tabAlarms}
          onSelect={setActiveMainTab}
          onKeyDown={handleMainTabKeyDown}
          navScrollRef={navScrollRef}
        />

        <div
          ref={overviewClipRef}
          className={`relative flex h-full min-h-0 min-w-0 flex-1 flex-col px-4 sm:px-5 pb-4 sm:pb-5${
            overviewActive ? " pt-0" : " pt-4 sm:pt-5"
          }${overviewCollapsed ? " overflow-hidden" : ""}`}
        >
          <div
            role="tabpanel"
            id={panelId(activeMainTabSafe)}
            aria-labelledby={tabId(activeMainTabSafe)}
            tabIndex={0}
            className={`relative flex min-h-0 min-w-0 flex-1 flex-col${overviewActive ? " pl-0 pr-2" : ""}`}
          >
            {overviewActive ? (
              permissionsLoading ? (
                <TextSkeleton lines={8} />
              ) : (
                <ErrorBoundary title="Couldn't load the overview">
                  <Suspense fallback={<TextSkeleton lines={8} />}>
                    <OverviewEditor project={project} clipOverflow={clipOverview} />
                  </Suspense>
                </ErrorBoundary>
              )
            ) : (
              renderMainTabContent()
            )}
            {overviewActive && overviewOverflows && overviewExpanded && (
              <div className="flex justify-center pt-4 pb-1">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  iconLeft={<ChevronUpIcon className="size-3.5" />}
                  onClick={() => {
                    setOverviewExpanded(false);
                    overviewClipRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
                  }}
                  aria-expanded
                >
                  Show less
                </Button>
              </div>
            )}
          </div>
          {clipOverview && (
            <div className="pointer-events-none absolute inset-x-0 bottom-0 flex justify-center bg-linear-to-t from-card via-card/85 to-transparent pt-16 pb-3">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="pointer-events-auto"
                iconRight={<ChevronDownIcon className="size-3.5" />}
                onClick={() => setOverviewExpanded(true)}
                aria-expanded={false}
              >
                Show all
              </Button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
