import { useEffect, useState } from "react";
import type { Dependency } from "@/components/DeployWizard";
import MarkdownViewer from "@/components/MarkdownViewer";
import Modal from "@/components/Modal";
import Spinner from "@/components/Spinner";
import { TabPanelHeader, tabPanelContentCls } from "@/components/TabPanelHeader";
import EmptyState from "@/components/ui/EmptyState";
import { osvApi } from "@/services/osv";
import { cardCls, segmentActiveCls, segmentIdleCls } from "@/utils/styles";
import PanelSkeleton from "./PanelSkeleton";
import { DEFAULT_TONE_BADGE, SEVERITY_TONES, toneBadgeCls, type BadgeTone } from "../utils/toneBadges";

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
                {/*
                  Same viewer as PR bodies and the overview. It replaced
                  @uiw/react-md-editor, which rendered this text — fetched
                  straight from api.osv.dev — through rehype-raw with no
                  sanitizer, so advisory HTML reached the DOM as-is. Milkdown
                  renders commonmark only, so embedded HTML shows as text.
                  MarkdownViewer brings its own boundary and Suspense.
                */}
                <MarkdownViewer markdown={details} />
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

function DependenciesTable({ data }: { data: Dependency[] }) {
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

/** The Dependencies tab panel. */
export default function DependenciesPanel({
  dependencies,
  loading,
}: {
  dependencies: Dependency[] | undefined;
  loading: boolean;
}) {
  return (
    <div className={tabPanelContentCls}>
      <TabPanelHeader
        title="Dependencies"
        description="Third-party packages detected in your repository."
      />
      {dependencies && dependencies.length > 0 ? (
        <DependenciesTable data={dependencies} />
      ) : loading ? (
        <PanelSkeleton rows={4} />
      ) : (
        <EmptyState compact description="No dependencies detected." />
      )}
    </div>
  );
}
