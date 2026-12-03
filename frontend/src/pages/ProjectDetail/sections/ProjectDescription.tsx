import { useState, useEffect, useLayoutEffect, useCallback, useRef, useMemo, lazy, Suspense, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import type { RepoAnalysis, SensitiveField, Dependency } from "@/components/DeployWizard";
import type { Scan } from "@/types/scan";
import {
  dependencyAlarm,
  isRuntimeTabVisible,
  securityAlarm,
  sensitiveDataAlarm,
  type Alarm,
} from "../navAlarms";
import type { Deployment } from "@/types";
import { cardCls, segmentActiveCls, segmentIdleCls } from "@/utils/styles";
import SensitivityBadge, { getSensitivityStyle } from "@/components/badges/SensitivityBadge";
import { gitApi } from "@/services/api";
import { parseSqlSchema } from "@/utils/sqlSensitivity";
import type { Project } from "@/types";
import ProjectCommandsTab from "./ProjectCommandsTab";
import ProjectProcessesTab from "./ProjectProcessesTab";
import ProjectNetworkTab from "./ProjectNetworkTab";
import ProjectObserveTab from "./ProjectObserveTab";
import ProjectDomainsTab from "./ProjectDomainsTab";
import ProjectSettingsTab from "./ProjectSettingsTab";
import {
  isSettingsMainTabKey,
  resolveLegacySettingsTab,
  settingsSectionForTab,
  SETTINGS_SECTION_TABS,
  visibleSettingsSectionTabs,
} from "../settings/settingsNav";
import { usePermissions } from "@/context/PermissionsContext";
import type { PermissionKey } from "@/config/permissions";
import { panelId, tabId, useTabListKeyboard } from "@/hooks/useTabListKeyboard";
import { FileTextIcon, KeyRoundIcon, UserIcon, CreditCardIcon, LockKeyholeIcon, HeartPulseIcon, MapPinIcon, SettingsIcon, CircleHelpIcon, ShieldCheckIcon } from "lucide-react";
import Button from "@/components/ui/Button";
import RocketIcon from "@/components/icons/outlined/RocketIcon";
import Modal from "@/components/Modal";
import Spinner from "@/components/Spinner";
import { osvApi } from "@/services/osv";
import { TabPanelHeader, tabPanelContentCls } from "@/components/TabPanelHeader";
import EmptyState from "@/components/ui/EmptyState";
import ErrorBoundary from "@/components/ErrorBoundary";
import PanelSkeleton from "./PanelSkeleton";
import TextSkeleton from "./TextSkeleton";

/*
  The md-editor preview (vulnerability details) is megabytes a visit that never
  opens a vulnerability does not need, so it is fetched on demand.
*/
const MarkdownPreview = lazy(() =>
  import("@uiw/react-md-editor").then((m) => ({ default: m.default.Markdown })),
);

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
   * False until the deploy fetch settles. The Runtime cluster's visibility is
   * derived from `recentDeploys`, so until this is true an empty array means
   * "not known yet", not "never shipped" — and the tab must not be pruned.
   */
  deploysLoaded?: boolean;
}

/**
 * Four primary groups, consolidated from the former five-cluster sidebar
 * (docs/delivery/project-detail-ia.md). Each group but Overview opens onto a
 * secondary sub-nav of leaf tabs. Overview is bespoke content (details, tech,
 * deploy config, activity), so it has no leaves.
 */
const GROUPS = [
  { key: "overview", label: "Overview" },
  { key: "security", label: "Security" },
  { key: "deployments", label: "Deployments" },
  { key: "settings", label: "Settings" },
] as const;

type GroupKey = (typeof GROUPS)[number]["key"];

/** Written out in full: Tailwind cannot see `border-${tone}-line`. */
const ALARM_TONE = {
  danger: "border-danger-line bg-danger-surface text-danger-ink",
  caution: "border-caution-line bg-caution-surface text-caution-ink",
  warning: "border-warning-line bg-warning-surface text-warning-ink",
} as const;

interface LeafTab {
  key: string;
  label: string;
  group: Exclude<GroupKey, "overview">;
}

/**
 * Leaf tabs, in sub-nav order per group. Keys are reused from the former flat
 * tab model so existing deep links (`?tab=domains`, `?tab=settingsGeneral`) and
 * the content switch keep working unchanged. The group is derived from the leaf.
 */
const LEAF_TABS: readonly LeafTab[] = [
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

function groupForLeaf(key: string): GroupKey {
  return LEAF_TABS.find((t) => t.key === key)?.group ?? "overview";
}

function isLeafVisible(
  leaf: LeafTab,
  has: (permission: PermissionKey) => boolean,
  isOwner: boolean,
  project: Project,
  deploys: readonly Deployment[] | undefined,
): boolean {
  if (isSettingsMainTabKey(leaf.key)) {
    if (!(isOwner || has("project:manage"))) return false;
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

function readSessionJson<T>(key: string): T | null {
  try {
    const raw = sessionStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

// ─── AI Sensitive Data Result Type ───

interface AiSensitiveTable {
  name: string;
  riskScore: number;
  columns: Array<{
    name: string;
    type: string;
    category: string;
    sensitivity: string;
    reason: string;
    confidence: number;
  }>;
}

interface AiSensitiveResult {
  tables: AiSensitiveTable[];
  summary: {
    totalTables: number;
    highRiskTables: number;
    criticalFindings: string[];
  };
}

// ─── Dropzone for SQL files ───

function SqlDropzone({ onParsed, onAiResult, projectId }: { onParsed: (data: SensitiveField[]) => void; onAiResult: (data: AiSensitiveResult) => void; projectId?: string }) {
  const [dragOver, setDragOver] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [aiLoading, setAiLoading] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const handleFile = useCallback((file: File) => {
    setError(null);
    if (!file.name.endsWith(".sql")) {
      setError("Only .sql files are accepted");
      return;
    }
    const reader = new FileReader();
    reader.onload = (e) => {
      const text = e.target?.result as string;

      // Static parse as fallback
      const staticResults = parseSqlSchema(text);

      // AI analysis (primary)
      setAiLoading(true);
      gitApi.analyzeSensitiveData(text, projectId)
        .then((res) => {
          const fields: SensitiveField[] = [];
          for (const t of res.tables) {
            for (const c of t.columns) {
              if (c.sensitivity !== "low" && c.category !== "internal" && c.category !== "unknown") {
                const sens = c.sensitivity === "critical" ? "secret" : c.sensitivity === "high" ? "sensitive" : "personal";
                fields.push({ entity: t.name, field: c.name, sensitivity: sens as "personal" | "sensitive" | "secret", reason: c.reason });
              }
            }
          }

          if (res.tables.length > 0) {
            onAiResult(res);
            if (fields.length > 0) onParsed(fields);
          } else if (staticResults.length > 0) {
            onParsed(staticResults);
          } else {
            setError("No sensitive fields were detected in the schema.");
          }
        })
        .catch((err: unknown) => {
          console.error("[sensitive-ai]", err);
          // Fallback to static results
          if (staticResults.length > 0) {
            onParsed(staticResults);
          } else {
            setError("Scan failed and no sensitive fields were detected in the schema.");
          }
        })
        .finally(() => setAiLoading(false));
    };
    reader.onerror = () => setError("Failed to read file");
    reader.readAsText(file);
  }, [onParsed, onAiResult, projectId]);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    const file = e.dataTransfer.files[0];
    if (file) handleFile(file);
  }, [handleFile]);

  const handleChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) handleFile(file);
  }, [handleFile]);

  return (
    <div>
      {/* A real button, not a div: this is the only way to start a sensitive-data
          scan, and as a div over a display:none input it was unreachable by
          keyboard and announced as nothing by a screen reader. */}
      <button
        type="button"
        onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
        onDragLeave={() => setDragOver(false)}
        onDrop={handleDrop}
        onClick={() => inputRef.current?.click()}
        className={`w-full border-2 border-dashed rounded-card p-10 text-center cursor-pointer transition-all ${
          dragOver
            ? "border-primary-500 bg-primary-500/10"
            : "border-border hover:border-primary-500/50 hover:bg-secondary-50/50"
        }`}
      >
        <FileTextIcon className="mx-auto mb-3 size-7 text-text-muted" aria-hidden />
        <p className="text-base font-medium text-text mb-1">Drop your schema.sql here</p>
        <p className="text-xs text-text-muted mb-3">or click to browse</p>
        <p className="text-xs text-text-muted">Accepts .sql files</p>
        <input
          ref={inputRef}
          type="file"
          accept=".sql"
          onChange={handleChange}
          className="sr-only"
          tabIndex={-1}
        />
      </button>
      {aiLoading && (
        <div className="flex items-center gap-2 mt-3 justify-center">
          <Spinner className="size-4" />
          <span className="text-xs text-text-muted">Pattern-based scanner is analyzing your schema…</span>
        </div>
      )}
      {error && (
        <p className="text-xs text-danger-ink mt-2 text-center">{error}</p>
      )}
    </div>
  );
}


// ─── Tone badges (shared by the sensitive-data and dependency tabs) ───

type BadgeTone = { bg: string; text: string; border: string };

const SEVERITY_TONES: Record<string, BadgeTone> = {
  critical: { bg: "bg-danger-surface", text: "text-danger-ink", border: "border-danger-line" },
  high: { bg: "bg-caution-surface", text: "text-caution-ink", border: "border-caution-line" },
  medium: { bg: "bg-warning-surface", text: "text-warning-ink", border: "border-warning-line" },
  low: { bg: "bg-info-surface", text: "text-info-ink", border: "border-info-line" },
};

const DEFAULT_TONE_BADGE: BadgeTone = { bg: "bg-secondary-500/30", text: "text-text-secondary", border: "border-border" };

function toneBadgeCls(tone: BadgeTone): string {
  return `rounded-sm border px-1.5 py-0.5 text-xs font-semibold shrink-0 ${tone.bg} ${tone.text} ${tone.border}`;
}

// ─── AI Sensitive Data Tab ───

function riskLevelFromScore(score: number): keyof typeof SEVERITY_TONES {
  if (score > 80) return "critical";
  if (score > 60) return "high";
  if (score > 30) return "medium";
  return "low";
}

function riskBadgeCls(level: string): string {
  return toneBadgeCls(SEVERITY_TONES[level] ?? SEVERITY_TONES.low);
}

const CATEGORY_LABELS: Record<string, { icon: typeof KeyRoundIcon; label: string }> = {
  credentials: { icon: KeyRoundIcon, label: "Credentials" },
  personal_identifiable: { icon: UserIcon, label: "PII" },
  financial: { icon: CreditCardIcon, label: "Financial" },
  authentication: { icon: LockKeyholeIcon, label: "Auth" },
  health: { icon: HeartPulseIcon, label: "Health" },
  location: { icon: MapPinIcon, label: "Location" },
  internal: { icon: SettingsIcon, label: "Internal" },
  unknown: { icon: CircleHelpIcon, label: "Unknown" },
};

function AiSensitiveDataTab({ data }: { data: AiSensitiveResult }) {
  const [selectedTable, setSelectedTable] = useState(data.tables[0]?.name || "");
  const table = data.tables.find(t => t.name === selectedTable);

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      {/* Summary */}
      {data.summary.criticalFindings.length > 0 && (
        <div className="mb-3 shrink-0 p-3 rounded-lg bg-danger-surface border border-danger-line">
          <p className="text-xs font-semibold text-danger-ink mb-1">Critical Findings</p>
          <ul className="space-y-0.5">
            {data.summary.criticalFindings.map((f, i) => (
              <li key={i} className="text-xs text-danger-ink">• {f}</li>
            ))}
          </ul>
        </div>
      )}

      <div className="flex min-h-0 flex-col gap-3 md:h-0 md:flex-1 md:flex-row md:overflow-hidden">
        {/* Left nav — tables */}
        <div className="max-h-40 shrink-0 min-h-0 overflow-y-auto overscroll-contain scrollbar-hide border-b border-border pb-2 space-y-0.5 md:max-h-none md:self-stretch md:border-b-0 md:border-r md:pb-0 md:pr-3 md:w-48">
          {data.tables.map((t) => {
            const risk = riskLevelFromScore(t.riskScore);
            return (
              <button
                key={t.name}
                onClick={() => setSelectedTable(t.name)}
                className={`w-full text-left px-2.5 py-1.5 rounded-md text-xs transition-colors flex items-center justify-between gap-1 ${
                  selectedTable === t.name
                    ? "bg-primary/10 text-foreground font-medium"
                    : "text-text-muted hover:text-foreground hover:bg-card/60"
                }`}
              >
                <span className="truncate">{t.name}</span>
                <span className={riskBadgeCls(risk)}>{t.riskScore}</span>
              </button>
            );
          })}
        </div>

        {/* Right — columns */}
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain scrollbar-hide">
          {table && (
            <div className="border border-border rounded-lg overflow-hidden">
              <div className="bg-secondary-50 px-3 py-1.5 border-b border-border flex items-center justify-between">
                <span className="text-xs font-semibold text-text">{table.name}</span>
                <div className="flex items-center gap-2">
                  <span className={riskBadgeCls(riskLevelFromScore(table.riskScore))}>
                    Risk: {table.riskScore}
                  </span>
                  <span className="text-xs text-text-muted">{table.columns.length} columns</span>
                </div>
              </div>
              <div className="divide-y divide-border">
                {table.columns.map((c, i) => {
                  const severity = c.sensitivity in SEVERITY_TONES ? c.sensitivity : "low";
                  return (
                    <div key={i} className="flex items-center px-3 py-1.5 gap-2">
                      <span className="text-xs font-mono text-text w-1/4 truncate">{c.name}</span>
                      <span className="text-xs text-text-muted w-16 truncate">{c.type}</span>
                      <span className={riskBadgeCls(severity)}>{c.sensitivity}</span>
                      <span className="text-xs text-text-muted inline-flex items-center gap-1">{(() => { const cat = CATEGORY_LABELS[c.category]; if (!cat) return c.category; const CatIcon = cat.icon; return <><CatIcon className="size-3" />{cat.label}</>; })()}</span>
                      <span className="text-xs text-text-muted flex-1 truncate text-right">{c.reason}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── Sensitive Data Tab ───

function SensitiveDataTab({ data }: { data: SensitiveField[] }) {
  const grouped = data.reduce((acc, f) => {
    (acc[f.entity] = acc[f.entity] || []).push(f);
    return acc;
  }, {} as Record<string, SensitiveField[]>);

  const entities = Object.keys(grouped);
  const [selected, setSelected] = useState(entities[0] || "");

  const fields = grouped[selected] || [];

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex min-h-0 flex-col gap-3 md:h-0 md:flex-1 md:flex-row md:overflow-hidden">
        {/* Left nav */}
        <div className="max-h-40 shrink-0 min-h-0 overflow-y-auto overscroll-contain scrollbar-hide border-b border-border pb-2 space-y-0.5 md:max-h-none md:self-stretch md:border-b-0 md:border-r md:pb-0 md:pr-3 md:w-44">
          {entities.map((entity) => {
            const count = grouped[entity].length;
            const hasSecret = grouped[entity].some((f: { sensitivity: string; }) => f.sensitivity === "secret");
            const hasSensitive = grouped[entity].some((f: { sensitivity: string; }) => f.sensitivity === "sensitive");
            const topLevel = hasSecret ? "secret" : hasSensitive ? "sensitive" : "personal";
            const countStyle = getSensitivityStyle(topLevel);
            return (
              <button
                key={entity}
                onClick={() => setSelected(entity)}
                className={`w-full text-left px-2.5 py-1.5 rounded-md text-xs transition-colors flex items-center justify-between gap-1 ${
                  selected === entity
                    ? "bg-primary/10 text-foreground font-medium"
                    : "text-text-muted hover:text-foreground hover:bg-card/60"
                }`}
              >
                <span className="truncate">{entity}</span>
                <span className={`text-xs px-1.5 py-0.5 rounded-sm shrink-0 font-semibold ${countStyle.bg} ${countStyle.text}`}>{count}</span>
              </button>
            );
          })}
        </div>

        {/* Right content */}
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain scrollbar-hide">
          {selected && (
            <div className="border border-border rounded-lg overflow-hidden">
              <div className="bg-secondary-50 px-3 py-1.5 border-b border-border flex items-center justify-between">
                <span className="text-xs font-semibold text-text">{selected}</span>
                <span className="text-xs text-text-muted">{fields.length} fields</span>
              </div>
              <div className="divide-y divide-border">
                {fields.map((f, i) => (
                    <div key={i} className="flex items-center px-3 py-1.5 gap-2">
                      <span className="text-xs font-mono text-text w-2/5 truncate">{f.field}</span>
                      <span className="text-xs text-text-muted flex-1 truncate">{f.reason}</span>
                      <SensitivityBadge level={f.sensitivity} />
                    </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── Vulnerability Modal & Dependencies Tab ───

// Unknown severities rank 0, below "low", so a bad value can never outrank a
// real critical and push it down the table.
const SEVERITY_RANK: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1 };

const severityRank = (severity: string): number => SEVERITY_RANK[severity] ?? 0;

/** A package is as urgent as its worst vulnerability; 0 when it has none. */
const worstSeverity = (dependency: Dependency): number =>
  dependency.vulnerabilities.reduce((worst, v) => Math.max(worst, severityRank(v.severity)), 0);

const DEP_STATUS_TONES: Record<string, BadgeTone> = {
  active: { bg: "bg-success-surface", text: "text-success-ink", border: "border-success-line" },
  outdated: { bg: "bg-warning-surface", text: "text-warning-ink", border: "border-warning-line" },
  deprecated: { bg: "bg-danger-surface", text: "text-danger-ink", border: "border-danger-line" },
};

type VulnDetail = { id: string; severity: string; title: string; details: string; aliases: string[]; url: string; pkg: string };

function VulnModal({ vuln, onClose }: { vuln: VulnDetail; onClose: () => void }) {
  const vs = SEVERITY_TONES[vuln.severity] || SEVERITY_TONES.medium;
  const [details, setDetails] = useState(vuln.details);
  const [aliases, setAliases] = useState(vuln.aliases);
  const [loading, setLoading] = useState(!vuln.details);

  useEffect(() => {
    if (vuln.details) return;
    // Abort on unmount so closing the modal mid-flight neither leaves the
    // request running nor writes state back into a gone component.
    const controller = new AbortController();
    let active = true;
    osvApi.getVuln(vuln.id, controller.signal)
      .then((data) => {
        if (!active) return;
        setDetails(data.details || data.summary || "");
        setAliases(data.aliases || []);
      })
      // Best-effort enrichment: on failure the modal still links out to osv.dev.
      .catch(() => {})
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; controller.abort(); };
  }, [vuln.id, vuln.details]);

  // Modal owns Escape, body scroll lock, the focus trap and focus restore.
  return (
    <Modal open onClose={onClose} title={vuln.title} size="lg" bodyScroll={false}>
      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-hide">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <span className={`text-xs font-semibold px-2 py-0.5 rounded-sm border ${vs.bg} ${vs.text} ${vs.border}`}>{vuln.severity}</span>
          <span className="text-xs font-mono text-text-muted">{vuln.id}</span>
          <span className="text-xs text-text-muted">Package: {vuln.pkg}</span>
        </div>
        {loading ? (
          <div className="flex items-center gap-2 py-4">
            <Spinner className="size-4" />
            <span className="text-xs text-text-muted">Loading details…</span>
          </div>
        ) : (
          <>
            {aliases.length > 0 && (
              <div className="mb-3">
                <p className="text-xs font-semibold text-text-muted uppercase tracking-wide mb-1">Aliases</p>
                <div className="flex flex-wrap gap-1">
                  {aliases.map(a => <span key={a} className="text-xs font-mono text-text-muted bg-secondary-50 border border-border px-1.5 py-0.5 rounded">{a}</span>)}
                </div>
              </div>
            )}
            {details ? (
              <div>
                <p className="text-xs font-semibold text-text-muted uppercase tracking-wide mb-1">Details</p>
                <ErrorBoundary title="Couldn't load the details renderer">
                  <Suspense fallback={<TextSkeleton />}>
                    <MarkdownPreview source={details} style={{ background: "transparent", color: "inherit", fontSize: "0.875rem" }} />
                  </Suspense>
                </ErrorBoundary>
              </div>
            ) : (
              <p className="text-xs text-text-muted py-2">No additional details available.</p>
            )}
          </>
        )}
      </div>
      <div className="mt-3 shrink-0 border-t border-border pt-3">
        <a href={`https://osv.dev/vulnerability/${vuln.id}`} target="_blank" rel="noopener noreferrer" className="text-xs text-primary-500 hover:text-primary-400 font-medium transition-colors">
          View on OSV.dev →
        </a>
      </div>
    </Modal>
  );
}

function DependencyRow({
  dependency,
  onSelectVuln,
}: {
  dependency: Dependency;
  onSelectVuln: (vuln: VulnDetail) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const hasVulns = dependency.vulnerabilities.length > 0;
  const hiddenVulnCount = Math.max(0, dependency.vulnerabilities.length - 3);
  // Worst-first within the row too: only three badges show before collapsing to
  // "+N more", and a critical hidden behind three lows is the one that matters.
  const sortedVulns = [...dependency.vulnerabilities].sort(
    (a, b) => severityRank(b.severity) - severityRank(a.severity),
  );
  const visibleVulns = expanded ? sortedVulns : sortedVulns.slice(0, 3);

  return (
    <div className="px-3 py-1.5 flex items-start gap-3 hover:bg-secondary-50/50 transition-colors">
      <div className="w-2/5 min-w-0">
        <a href={dependency.repoUrl} target="_blank" rel="noopener noreferrer" className="text-xs font-mono text-primary-500 hover:text-primary-400 truncate block">{dependency.name}</a>
        <span className="text-xs text-text-muted">{dependency.ecosystem} · {dependency.type}</span>
      </div>
      <span className="text-xs font-mono text-text w-[10%] truncate">{dependency.version}</span>
      <span className="text-xs font-mono w-[10%] truncate">
        {dependency.latestVersion ? (
          dependency.latestVersion === dependency.version
            ? <span className="text-success-ink">{dependency.latestVersion}</span>
            : <span className="text-warning-ink">{dependency.latestVersion}</span>
        ) : <span className="text-text-muted">—</span>}
      </span>
      <span className="w-[12%]">
        <span className={toneBadgeCls(DEP_STATUS_TONES[dependency.status] ?? DEFAULT_TONE_BADGE)}>
          {dependency.status}
        </span>
      </span>
      <div className="flex-1 min-w-0">
        {hasVulns ? (
          <div className="flex flex-wrap items-center gap-1">
            {visibleVulns.map((v, vi) => {
              const vs = SEVERITY_TONES[v.severity] || SEVERITY_TONES.medium;
              return (
                <button
                  key={`${v.id}-${vi}`}
                  type="button"
                  onClick={() => onSelectVuln({ ...v, pkg: dependency.name })}
                  className={`${toneBadgeCls(vs)} hover:brightness-110 transition-[filter] truncate max-w-35 text-left cursor-pointer`}
                >
                  {v.title || v.id}
                </button>
              );
            })}
            {hiddenVulnCount > 0 && (
              <button
                type="button"
                onClick={() => setExpanded((prev) => !prev)}
                className="inline-flex h-5 shrink-0 items-center px-1 text-xs font-bold leading-none text-primary hover:text-primary/80 transition-colors whitespace-nowrap"
                aria-expanded={expanded}
              >
                {expanded ? "Show less" : `+${hiddenVulnCount} more`}
              </button>
            )}
          </div>
        ) : (
          <span className="text-xs text-text-muted">—</span>
        )}
      </div>
    </div>
  );
}

function DependenciesTab({ data }: { data: Dependency[] }) {
  const [filter, setFilter] = useState<"all" | "production" | "dev" | "vulnerable" | "outdated">("all");
  const [selectedVuln, setSelectedVuln] = useState<VulnDetail | null>(null);

  const filtered = data
    .filter(d => {
      if (filter === "production") return d.type === "production";
      if (filter === "dev") return d.type === "dev";
      if (filter === "vulnerable") return d.vulnerabilities.length > 0;
      if (filter === "outdated") return d.status === "outdated";
      return true;
    })
    // Most urgent first. Name breaks remaining ties so the order is stable
    // across renders rather than dependent on the scanner's output order.
    .sort((a, b) => {
      const bySeverity = worstSeverity(b) - worstSeverity(a);
      if (bySeverity !== 0) return bySeverity;
      const byCount = b.vulnerabilities.length - a.vulnerabilities.length;
      if (byCount !== 0) return byCount;
      return a.name.localeCompare(b.name);
    });

  const vulnCount = data.reduce((sum, d) => sum + d.vulnerabilities.length, 0);
  const outdatedCount = data.filter(d => d.status === "outdated").length;
  const prodCount = data.filter(d => d.type === "production").length;
  const devCount = data.filter(d => d.type === "dev").length;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Filter bar */}
      <div className="mb-4 flex shrink-0 items-center gap-1.5">
        {([
          { key: "all", label: `All (${data.length})` },
          { key: "production", label: `Production (${prodCount})` },
          { key: "dev", label: `Dev (${devCount})` },
          { key: "vulnerable", label: `Vulnerable (${vulnCount > 0 ? vulnCount : 0})` },
          { key: "outdated", label: `Outdated (${outdatedCount})` },
        ] as const).map(f => (
          <button
            key={f.key}
            onClick={() => setFilter(f.key)}
            className={`text-xs px-2 py-1 rounded-md border font-medium transition-colors ${
              filter === f.key
                ? f.key === "vulnerable"
                  ? "border-danger-500/40 bg-danger-500/15 text-danger-400"
                  : f.key === "outdated"
                    ? "border-warning-500/40 bg-warning-500/15 text-warning-ink"
                    : segmentActiveCls
                : `${segmentIdleCls} hover:bg-secondary-50 hover:text-text`
            }`}
          >
            {f.label}
          </button>
        ))}
      </div>

      {/* Table */}
      <div className={`${cardCls} flex min-h-0 flex-1 flex-col`}>
        <div className="flex shrink-0 items-center gap-3 border-b border-border/50 bg-secondary-50 px-3 py-1.5 text-xs font-semibold uppercase tracking-wide text-text-muted">
          <span className="w-2/5">Package</span>
          <span className="w-[10%]">Version</span>
          <span className="w-[10%]">Latest</span>
          <span className="w-[12%]">Status</span>
          <span className="flex-1">Vulnerabilities</span>
        </div>
        {/* No scrollbar-hide: the whole list is here, so the app's own scrollbar
            is what tells you there is more of it below. */}
        <div className="min-h-0 flex-1 divide-y divide-border/40 overflow-y-auto">
          {filtered.map((d) => (
            <DependencyRow
              key={`${d.name}@${d.version}@${d.type}`}
              dependency={d}
              onSelectVuln={setSelectedVuln}
            />
          ))}
          {filtered.length === 0 && (
            <div className="px-3 py-4 text-xs text-text-muted text-center">No dependencies match this filter.</div>
          )}
        </div>
      </div>
      {selectedVuln && <VulnModal vuln={selectedVuln} onClose={() => setSelectedVuln(null)} />}
    </div>
  );
}

// ─── Main Component ───

export default function ProjectDescription({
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

  const visibleGroupKeys = useMemo(() => visibleGroups.map((g) => g.key), [visibleGroups]);
  const groupLeafKeys = useMemo(() => groupLeaves.map((l) => l.key), [groupLeaves]);
  const handleGroupKeyDown = useTabListKeyboard(visibleGroupKeys, activateGroup, "horizontal");
  const handleLeafKeyDown = useTabListKeyboard(groupLeafKeys, setTab, "horizontal");

  // Measure the active primary tab so its background can slide to it rather than
  // just appear. Observing the bar catches wrapping and resize; observing the
  // active tab catches its own width changes (e.g. the Security badge arriving).
  const tabBarRef = useRef<HTMLDivElement>(null);
  const [tabInd, setTabInd] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const bar = tabBarRef.current;
    if (!bar) return;
    const active = bar.querySelector<HTMLElement>(`#${CSS.escape(tabId(`${activeGroup}Group`))}`);
    if (!active) {
      setTabInd(null);
      return;
    }
    const measure = () => {
      const b = bar.getBoundingClientRect();
      const a = active.getBoundingClientRect();
      setTabInd({ left: a.left - b.left, top: a.top - b.top, width: a.width, height: a.height });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(bar);
    ro.observe(active);
    return () => ro.disconnect();
  }, [activeGroup, visibleGroups.length]);

  // Once the inputs that decide visibility have arrived, repair a URL that
  // points at a leaf this viewer cannot see — rewriting to where it resolved,
  // without leaving a dead history entry.
  useEffect(() => {
    if (permissionsLoading || !deploysLoaded) return;
    if (requestedLeaf && !visibleLeaves.some((l) => l.key === requestedLeaf)) {
      setTab(activeLeaf ?? "overview", true);
    }
  }, [requestedLeaf, visibleLeaves, activeLeaf, permissionsLoading, deploysLoaded, setTab]);

  const cacheKey = projectId ? `sensitive:${projectId}` : null;

  const [uploadedSensitiveData, setUploadedSensitiveData] = useState<SensitiveField[] | null>(
    () => (cacheKey ? readSessionJson<SensitiveField[]>(cacheKey) : null),
  );

  const [aiSensitiveResult, setAiSensitiveResult] = useState<AiSensitiveResult | null>(
    () => (cacheKey ? readSessionJson<AiSensitiveResult>(`${cacheKey}:ai`) : null),
  );

  // This component survives a navigation from one project to another (see the
  // overview reset above), and these two held whatever the PREVIOUS project
  // found — so project B showed A's tables, A's columns and A's tab badge.
  // Re-read from the cache whose key actually matches the project on screen.
  const syncedCacheKeyRef = useRef(cacheKey);
  useEffect(() => {
    if (syncedCacheKeyRef.current === cacheKey) return;
    syncedCacheKeyRef.current = cacheKey;
    setUploadedSensitiveData(cacheKey ? readSessionJson<SensitiveField[]>(cacheKey) : null);
    setAiSensitiveResult(cacheKey ? readSessionJson<AiSensitiveResult>(`${cacheKey}:ai`) : null);
  }, [cacheKey]);

  // Fall back to the server-side cache, but only once the tab is actually open:
  // this posts to an AI route (empty schema, projectId only — the backend
  // answers from its cache), and it used to run on every project page load for
  // a tab most visits never open.
  useEffect(() => {
    if (activeLeaf !== "sensitiveData") return;
    if (aiSensitiveResult || !projectId) return;
    let current = true;
    gitApi.analyzeSensitiveData("", projectId)
      .then((res) => {
        if (!current || !res.tables?.length) return;
        setAiSensitiveResult(res);
        if (cacheKey) {
          try { sessionStorage.setItem(`${cacheKey}:ai`, JSON.stringify(res)); } catch { /* quota */ }
        }
      })
      .catch(() => { /* no cache, that's fine */ });
    return () => { current = false; };
  }, [activeLeaf, aiSensitiveResult, projectId, cacheKey]);

  const handleSensitiveParsed = (data: SensitiveField[]) => {
    setUploadedSensitiveData(data);
    if (cacheKey) {
      try { sessionStorage.setItem(cacheKey, JSON.stringify(data)); } catch { /* quota */ }
    }
  };

  const handleAiResult = (data: AiSensitiveResult) => {
    setAiSensitiveResult(data);
    if (cacheKey) {
      try { sessionStorage.setItem(`${cacheKey}:ai`, JSON.stringify(data)); } catch { /* quota */ }
    }
  };

  const clearSensitiveData = () => {
    setUploadedSensitiveData(null);
    setAiSensitiveResult(null);
    if (cacheKey) {
      try { sessionStorage.removeItem(cacheKey); sessionStorage.removeItem(`${cacheKey}:ai`); } catch { /* ignore */ }
    }
  };

  const dependencies = analysis?.dependencies;

  // Rules live in navAlarms.ts so they are testable without mounting this surface.
  const tabAlarms = useMemo(
    (): Record<string, Alarm | undefined> => ({
      security: securityAlarm(recentScans) ?? undefined,
      sensitiveData: sensitiveDataAlarm(uploadedSensitiveData) ?? undefined,
      dependencies: dependencyAlarm(dependencies) ?? undefined,
    }),
    [recentScans, uploadedSensitiveData, dependencies],
  );

  const renderDependenciesSection = () => (
    <div className={tabPanelContentCls}>
      <TabPanelHeader
        title="Dependencies"
        description="Third-party packages detected in your repository."
      />
      {dependencies && dependencies.length > 0 ? (
        <DependenciesTab data={dependencies} />
      ) : analysisLoading ? (
        <PanelSkeleton rows={4} />
      ) : (
        <EmptyState compact description="No dependencies detected." />
      )}
    </div>
  );

  const renderSensitiveDataSection = () => (
    <div className={tabPanelContentCls}>
      <TabPanelHeader
        title="Sensitive Data"
        description="Upload a SQL dump to detect sensitive columns and potential PII exposure."
      />
      {((aiSensitiveResult?.tables.length ?? 0) > 0) || (uploadedSensitiveData && uploadedSensitiveData.length > 0) ? (
        <div className="flex min-h-0 flex-1 flex-col gap-4">
          <div className="flex shrink-0 items-center justify-between">
            <div className="flex items-center gap-3">
              {aiSensitiveResult && (
                <span className="text-xs text-text-muted">
                  {aiSensitiveResult.summary.totalTables} tables · {aiSensitiveResult.summary.highRiskTables} high risk
                </span>
              )}
              {!aiSensitiveResult && uploadedSensitiveData && (
                <span className="text-xs text-text-muted">{uploadedSensitiveData.length} sensitive fields detected</span>
              )}
            </div>
            <button type="button" onClick={clearSensitiveData} className="text-xs text-primary-500 hover:text-primary-400 transition-colors">
              Upload another file
            </button>
          </div>
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {aiSensitiveResult && aiSensitiveResult.tables.length > 0 ? (
              <AiSensitiveDataTab data={aiSensitiveResult} />
            ) : uploadedSensitiveData ? (
              <SensitiveDataTab data={uploadedSensitiveData} />
            ) : null}
          </div>
        </div>
      ) : (
        <SqlDropzone onParsed={handleSensitiveParsed} onAiResult={handleAiResult} projectId={projectId} />
      )}
    </div>
  );

  const renderLeafContent = () => {
    switch (activeLeaf) {
      case "dependencies":
        return renderDependenciesSection();
      case "sensitiveData":
        return renderSensitiveDataSection();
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
      <div
        ref={tabBarRef}
        className="relative mb-6 flex flex-wrap gap-2 border-b border-border pb-3"
        role="tablist"
        aria-label="Project sections"
      >
        {/* Sliding active background — transform (compositor) with a one-shot
            width change on an out-of-flow element, so no reflow of the tabs. */}
        {tabInd && (
          <span
            aria-hidden
            className="pointer-events-none absolute left-0 top-0 rounded-md bg-primary-500/10 transition-[transform,width] duration-200 ease-out motion-reduce:transition-none"
            style={{ transform: `translate(${tabInd.left}px, ${tabInd.top}px)`, width: tabInd.width, height: tabInd.height }}
          />
        )}
        {visibleGroups.map((group) => {
          const selected = activeGroup === group.key;
          const alarm = group.key === "security" ? tabAlarms.security : undefined;
          return (
            <button
              key={group.key}
              type="button"
              role="tab"
              id={tabId(`${group.key}Group`)}
              aria-controls={panelId(`${group.key}Group`)}
              aria-selected={selected}
              tabIndex={selected ? 0 : -1}
              onClick={() => activateGroup(group.key)}
              onKeyDown={(e) => handleGroupKeyDown(e, group.key)}
              className={`relative z-10 inline-flex h-9 items-center gap-2 rounded-md px-4 text-sm font-medium transition-colors ${
                selected ? "text-text" : "text-text-muted hover:bg-card/60 hover:text-text"
              }`}
            >
              {group.label}
              {alarm && (
                <span className={`shrink-0 rounded-sm border px-1.5 py-0.5 text-xs font-semibold tabular-nums ${ALARM_TONE[alarm.tone]}`}>
                  {alarm.count}
                  <span className="sr-only"> {alarm.label}</span>
                </span>
              )}
            </button>
          );
        })}
      </div>

      {activeGroup === "overview" ? (
        <div role="tabpanel" id={panelId("overviewGroup")} aria-labelledby={tabId("overviewGroup")} tabIndex={0}>
          {permissionsLoading ? <PanelSkeleton rows={4} /> : overviewPanel}
        </div>
      ) : (
        <div role="tabpanel" id={panelId(`${activeGroup}Group`)} aria-labelledby={tabId(`${activeGroup}Group`)}>
          {/* Secondary sub-nav + the group's primary action */}
          <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
            <div
              className="flex flex-wrap gap-1"
              role="tablist"
              aria-orientation="horizontal"
              aria-label={`${activeGroupLabel} sections`}
            >
              {groupLeaves.map((leaf) => {
                const selected = activeLeaf === leaf.key;
                const alarm = tabAlarms[leaf.key];
                return (
                  <button
                    key={leaf.key}
                    type="button"
                    role="tab"
                    id={tabId(leaf.key)}
                    aria-controls={panelId(leaf.key)}
                    aria-selected={selected}
                    tabIndex={selected ? 0 : -1}
                    onClick={() => setTab(leaf.key)}
                    onKeyDown={(e) => handleLeafKeyDown(e, leaf.key)}
                    className={`inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-sm font-medium transition-colors ${
                      selected ? "bg-card text-text" : "text-text-muted hover:bg-card/60 hover:text-text"
                    }`}
                  >
                    {leaf.label}
                    {alarm && (
                      <span className={`shrink-0 rounded-sm border px-1.5 py-0.5 text-xs font-semibold tabular-nums ${ALARM_TONE[alarm.tone]}`}>
                        {alarm.count}
                        <span className="sr-only"> {alarm.label}</span>
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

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