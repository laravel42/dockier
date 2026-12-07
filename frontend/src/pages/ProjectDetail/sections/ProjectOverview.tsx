import { useState, type ReactNode } from "react";
import type { CommitInfo, Deployment, Project, Provider, RepoIssue, RepoPullRequest, RepoStats, TechBadgeInfo } from "@/types";
import type { RepoAnalysis } from "@/components/DeployWizard";
import { PROVIDER_REGIONS } from "@/components/DeployWizard/constants";
import { cardCls } from "@/utils/styles";
import { timeAgo } from "@/utils/timeAgo";
import ProjectTechBadges from "@/components/ProjectTechBadges";
import SourceControlBadge from "@/components/SourceControlBadge";
import DevIcon from "@/components/DevIcon";
import { hasDevIcon } from "@/data/devicons";
import { GitBranchIcon, ExternalLinkIcon, ChevronDownIcon, CircleAlertIcon, MessageSquareTextIcon } from "lucide-react";

/** The three activity streams the Recent activity accordion shows the latest of. */
export interface ActivityStreams {
  commits: CommitInfo[];
  commitsLoading: boolean;
  commitsError: string;
  issues: RepoIssue[];
  issuesLoading: boolean;
  issuesError: string;
  onIssueClick: (issue: RepoIssue) => void;
  pullRequests: RepoPullRequest[];
  pullRequestsLoading: boolean;
  pullRequestsError: string;
  onPRClick: (pr: RepoPullRequest) => void;
  /** Issues and PRs only make sense with a connected repository. */
  hasRepo: boolean;
}

interface Props {
  project: Project;
  analysis: RepoAnalysis | null;
  analysisLoading?: boolean;
  stats?: RepoStats | null;
  badges?: TechBadgeInfo[];
  allBadges?: TechBadgeInfo[];
  /** Resolved public site URL (custom domain or deploy URL), when live. */
  siteUrl?: string;
  recentDeploys?: Deployment[];
  allProviders?: Provider[];
  /** Commits, open issues and pull requests for the Recent activity accordion. */
  activity?: ActivityStreams;
}

const secTitleCls = "text-xs font-semibold uppercase tracking-wider text-text-muted";

/** One cloud-provider's brand mark for the config card. */
const PROVIDER_MARKS: Record<string, { bg: string; fg: string; text: string }> = {
  aws: { bg: "#FF9900", fg: "#232F3E", text: "aws" },
  amazon: { bg: "#FF9900", fg: "#232F3E", text: "aws" },
  gcp: { bg: "#4285F4", fg: "#ffffff", text: "GCP" },
  google: { bg: "#4285F4", fg: "#ffffff", text: "GCP" },
  azure: { bg: "#0078D4", fg: "#ffffff", text: "Az" },
  digitalocean: { bg: "#0080FF", fg: "#ffffff", text: "DO" },
  do: { bg: "#0080FF", fg: "#ffffff", text: "DO" },
  dokploy: { bg: "#7C3AED", fg: "#ffffff", text: "Dk" },
};

function providerMark(provider: string): { bg: string; fg: string; text: string } {
  const key = provider.toLowerCase();
  for (const [name, mark] of Object.entries(PROVIDER_MARKS)) {
    if (key.includes(name)) return mark;
  }
  return { bg: "oklch(0.3 0.008 50)", fg: "#e7e2d9", text: provider.slice(0, 2).toUpperCase() };
}

/**
 * Cloud provider → display name + the devicon slug that actually resolves
 * (`/devicons/<slug>.svg`). PROVIDER_META in the deploy wizard carries a broken
 * "amazonaws" slug, so the slugs are mapped here instead.
 */
const PROVIDER_DISPLAY: Record<string, { name: string; icon: string }> = {
  aws: { name: "AWS", icon: "aws" },
  amazon: { name: "AWS", icon: "aws" },
  gcp: { name: "Google Cloud", icon: "googlecloud" },
  google: { name: "Google Cloud", icon: "googlecloud" },
  azure: { name: "Azure", icon: "azure" },
  digitalocean: { name: "DigitalOcean", icon: "digitalocean" },
  do: { name: "DigitalOcean", icon: "digitalocean" },
};

function providerDisplay(slug: string): { name: string; icon: string } | undefined {
  return PROVIDER_DISPLAY[slug.toLowerCase()];
}

/** Provider icon (the devicon we already ship) + readable name, like the mockup. */
function ProviderBadge({ provider }: { provider: Provider }) {
  const meta = providerDisplay(provider.provider);
  const mark = providerMark(provider.provider);
  return (
    <span className="inline-flex items-center gap-2">
      {meta && hasDevIcon(meta.icon) ? (
        <DevIcon src={meta.icon} className="size-4" />
      ) : (
        <span
          className="inline-flex h-4 items-center justify-center rounded-sm px-1 text-[9px] font-bold leading-none"
          style={{ background: mark.bg, color: mark.fg }}
        >
          {mark.text}
        </span>
      )}
      {meta?.name ?? provider.provider}
    </span>
  );
}

/**
 * Region id → the name the deploy wizard showed when it was picked, so the two
 * surfaces agree. An id with no entry (a region added to a cloud but not to the
 * wizard's list) renders as the raw id rather than disappearing.
 */
function regionLabel(providerSlug: string, regionId: string): { name: string; flag: string } | null {
  const match = PROVIDER_REGIONS[providerSlug.toLowerCase()]?.find((r) => r.id === regionId);
  return match ? { name: match.name, flag: match.flag } : null;
}

/** Deploy strategy → a human label. Defensive: the backend also emits `compose`. */
const DEPLOY_TARGET_LABELS: Record<string, string> = {
  vps: "Virtual machine (VPS)",
  managed: "ECS Fargate",
  static: "Static site + CDN",
  compose: "Docker Compose",
};

function detectProvider(repo: string): string {
  if (!repo) return "git";
  if (repo.includes("github")) return "github";
  if (repo.includes("gitlab")) return "gitlab";
  if (repo.includes("bitbucket")) return "bitbucket";
  return "git";
}

const PROVIDER_LABELS: Record<string, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  bitbucket: "Bitbucket",
  git: "repository",
};

function commitHref(repo: string, hash: string): string {
  const base = repo.replace(/\/$/, "");
  if (repo.includes("github.com")) return `${base}/commit/${hash}`;
  return `${base}/-/commit/${hash}`;
}

function DetailGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 items-center gap-2 text-sm">
      <span className="shrink-0 text-text-muted/70">{label}</span>
      <span className="min-w-0 text-text">{children}</span>
    </div>
  );
}

function ConfigRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 border-t border-border/40 py-2.5 text-sm first:border-t-0">
      <span className="shrink-0 text-text-muted">{label}</span>
      <span className="min-w-0 text-right text-text">{children}</span>
    </div>
  );
}

function DeployConfigCard({
  analysis,
  analysisLoading,
  recentDeploys,
  allProviders,
}: Pick<Props, "analysis" | "analysisLoading" | "recentDeploys" | "allProviders">) {
  const lastDeploy = recentDeploys?.[0];
  const provider = allProviders?.find((p) => p.id === lastDeploy?.providerId);
  const ai = analysis?.aiAnalysis;

  // Empty for a project that never deployed, and for a server provisioned
  // before migration 0096 recorded one — in both cases the row is omitted
  // rather than guessing a default the deploy may not have used.
  const region = lastDeploy?.region ?? "";
  const regionName = provider && region ? regionLabel(provider.provider, region) : null;

  const strategy = lastDeploy?.deployStrategy;
  const targetLabel = strategy ? DEPLOY_TARGET_LABELS[strategy] ?? strategy : null;

  const dbEngine =
    analysis?.detectedDbEngine ||
    analysis?.compose?.databases?.[0]?.engine ||
    undefined;
  const estCost = analysis?.deployOptions?.[0]?.estimatedMonthlyCost;

  return (
    <section className={`${cardCls} p-4 sm:p-5`}>
      <p className={secTitleCls}>Deployment configuration</p>
      <div className="mt-2">
        <ConfigRow label="Cloud provider">
          {provider ? (
            <ProviderBadge provider={provider} />
          ) : (
            <span className="text-text-muted">Not selected yet</span>
          )}
        </ConfigRow>
        {region && (
          <ConfigRow label="Region">
            {regionName ? (
              <span className="inline-flex items-center gap-1.5">
                <span aria-hidden>{regionName.flag}</span>
                {regionName.name}
                <code className="font-mono text-xs text-text-muted">{region}</code>
              </span>
            ) : (
              <code className="font-mono text-xs">{region}</code>
            )}
          </ConfigRow>
        )}
        <ConfigRow label="Account">
          {provider ? provider.label : <span className="text-text-muted">—</span>}
        </ConfigRow>
        <ConfigRow label="Deploy target">
          {targetLabel ?? <span className="text-text-muted">Not configured</span>}
        </ConfigRow>
        <ConfigRow label="Build command">
          {analysisLoading && !ai ? (
            <span className="text-text-muted">Analyzing…</span>
          ) : ai?.buildCommand ? (
            <code className="font-mono text-text">{ai.buildCommand}</code>
          ) : (
            <span className="text-text-muted">Auto-detected</span>
          )}
        </ConfigRow>
        <ConfigRow label="Start command">
          {ai?.startCommand ? (
            <code className="font-mono text-text">{ai.startCommand}</code>
          ) : (
            <span className="text-text-muted">—</span>
          )}
        </ConfigRow>
        <ConfigRow label="Port">
          {ai?.port ? <span className="font-mono tabular-nums">{ai.port}</span> : <span className="text-text-muted">—</span>}
        </ConfigRow>
        {dbEngine && (
          <ConfigRow label="Database">
            <span className="capitalize">{dbEngine}</span>
          </ConfigRow>
        )}
        {estCost && (
          <ConfigRow label="Est. cost">
            <span className="tabular-nums">{estCost}</span>
          </ConfigRow>
        )}
      </div>
      <p className="mt-3.5 text-xs text-text-muted">
        Detected from your repository and deploy settings — what ships when you deploy.
      </p>
    </section>
  );
}

/* ── Recent activity accordion ─────────────────────────────────────────────
 * One card, three titled sections (Commits / Open issues / Pull requests).
 * Each shows the latest one; a section with more than one item is an accordion
 * whose title expands it to the full list. ─────────────────────────────── */

function commitRow(commit: CommitInfo): ReactNode {
  const message = commit.message.split("\n")[0].trim();
  const body = (
    <div className="flex items-center gap-3 py-2">
      {commit.authorAvatar ? (
        <img src={commit.authorAvatar} alt="" className="size-6 shrink-0 rounded-full" />
      ) : (
        <span className="size-6 shrink-0 rounded-full bg-muted" aria-hidden />
      )}
      <div className="min-w-0 flex-1">
        <div className="truncate text-base text-text">{message}</div>
        <div className="mt-0.5 flex items-center gap-1.5 text-xs text-text-muted">
          <span className="font-mono text-primary-500">{commit.shortHash || commit.hash.slice(0, 7)}</span>
          <span aria-hidden>·</span>
          <span className="truncate">{commit.author}</span>
          <span aria-hidden>·</span>
          <span className="shrink-0">{timeAgo(commit.date)}</span>
        </div>
      </div>
    </div>
  );
  return commit.url ? (
    <a href={commit.url} target="_blank" rel="noopener noreferrer" className="block rounded-md transition-colors hover:bg-card/50">
      {body}
    </a>
  ) : (
    body
  );
}

function issueRow(issue: RepoIssue, onClick: (issue: RepoIssue) => void): ReactNode {
  return (
    <button type="button" onClick={() => onClick(issue)} className="flex w-full items-center gap-3 rounded-md py-2 text-left transition-colors hover:bg-card/50">
      <CircleAlertIcon className="size-4 shrink-0 text-success-ink" aria-hidden />
      <div className="min-w-0 flex-1">
        <div className="truncate text-base text-text">{issue.title}</div>
        <div className="mt-0.5 text-xs text-text-muted">
          #{issue.number} · opened {timeAgo(issue.createdAt)}{issue.author ? ` · ${issue.author}` : ""}
        </div>
      </div>
      {issue.comments > 0 && (
        <span className="flex shrink-0 items-center gap-1 text-xs tabular-nums text-text-muted">
          <MessageSquareTextIcon className="size-3.5" aria-hidden />
          {issue.comments}
        </span>
      )}
    </button>
  );
}

function prRow(pr: RepoPullRequest, onClick: (pr: RepoPullRequest) => void): ReactNode {
  return (
    <button type="button" onClick={() => onClick(pr)} className="flex w-full items-center gap-3 rounded-md py-2 text-left transition-colors hover:bg-card/50">
      <GitBranchIcon className="size-4 shrink-0 text-primary-500" aria-hidden />
      <div className="min-w-0 flex-1">
        <div className="truncate text-base text-text">{pr.title}</div>
        <div className="mt-0.5 text-xs text-text-muted">
          #{pr.number} · opened {timeAgo(pr.createdAt)}{pr.author ? ` · ${pr.author}` : ""}
        </div>
      </div>
      {pr.draft && (
        <span className="shrink-0 rounded-sm border border-border bg-secondary-50/50 px-1.5 py-0.5 text-xs text-text-muted">Draft</span>
      )}
    </button>
  );
}

function ActivitySection<T>({ title, items, loading, error, emptyText, rowKey, renderRow }: {
  title: string;
  items: T[];
  loading: boolean;
  error: string;
  emptyText: string;
  rowKey: (item: T) => string | number;
  renderRow: (item: T) => ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const total = items.length;
  const canExpand = total > 1;
  const shown = expanded ? items : items.slice(0, 1);

  return (
    <div className="border-t border-border/40 px-4 py-2.5 first:border-t-0 sm:px-5">
      <button
        type="button"
        disabled={!canExpand}
        onClick={() => setExpanded((e) => !e)}
        aria-expanded={canExpand ? expanded : undefined}
        className="flex w-full items-center justify-between gap-2 text-left disabled:cursor-default"
      >
        <span className="flex items-center gap-2">
          <span className="text-sm font-medium text-text">{title}</span>
          {total > 0 && <span className="text-xs tabular-nums text-text-muted">{total}</span>}
        </span>
        {canExpand && (
          <ChevronDownIcon className={`size-4 shrink-0 text-text-muted transition-transform ${expanded ? "rotate-180" : ""}`} aria-hidden />
        )}
      </button>
      <div className="mt-1">
        {loading ? (
          <p className="py-1 text-sm text-text-muted">Loading…</p>
        ) : error ? (
          <p className="py-1 text-sm text-danger-500">{error}</p>
        ) : total === 0 ? (
          <p className="py-1 text-base text-text-muted">{emptyText}</p>
        ) : (
          <div className="flex flex-col divide-y divide-border/30">
            {shown.map((item) => (
              <div key={rowKey(item)}>{renderRow(item)}</div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Recent activity — one card, the latest of each stream, each title an
 * accordion that expands to the full list.
 */
function RecentActivity({ activity }: { activity?: ActivityStreams }) {
  if (!activity) return null;
  return (
    <section className={`${cardCls} min-w-0`}>
      <div className="border-b border-border/40 px-4 py-3 sm:px-5">
        <p className={secTitleCls}>Recent activity</p>
      </div>
      <ActivitySection
        title="Commits"
        items={activity.commits}
        loading={activity.commitsLoading}
        error={activity.commitsError}
        emptyText="No commits on this branch yet."
        rowKey={(c) => c.hash}
        renderRow={commitRow}
      />
      {activity.hasRepo && (
        <>
          <ActivitySection
            title="Open issues"
            items={activity.issues}
            loading={activity.issuesLoading}
            error={activity.issuesError}
            emptyText="No open issues."
            rowKey={(i) => i.number}
            renderRow={(issue) => issueRow(issue, activity.onIssueClick)}
          />
          <ActivitySection
            title="Pull requests"
            items={activity.pullRequests}
            loading={activity.pullRequestsLoading}
            error={activity.pullRequestsError}
            emptyText="No open pull requests."
            rowKey={(p) => p.number}
            renderRow={(pr) => prRow(pr, activity.onPRClick)}
          />
        </>
      )}
    </section>
  );
}

/**
 * Project Overview tab content. Replaces the former README editor with a slim
 * details bar, the tech stack, the deploy configuration (the deploy-wizard
 * facts) and the recent-activity surface.
 */
export default function ProjectOverview({
  project,
  analysis,
  analysisLoading,
  stats,
  badges,
  allBadges,
  siteUrl,
  recentDeploys,
  allProviders,
  activity,
}: Props) {
  const hasRepo = Boolean(project.connectionId && project.repository);
  const displayBadges = allBadges && allBadges.length > 0 ? allBadges : badges;
  const repoProvider = detectProvider(project.repository);
  const repoProviderLabel = PROVIDER_LABELS[repoProvider] ?? "repository";

  const siteHost = siteUrl ? siteUrl.replace(/^https?:\/\//, "") : null;
  const tornDown = project.infraState === "torn_down";

  return (
    <div>
      {/* ── Slim details + tech stack ─────────────────────────────── */}
      <section className={`${cardCls} mb-5`}>
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2.5 px-4 py-3 sm:px-5">
          <DetailGroup label="Branch">
            <span className="inline-flex items-center gap-1.5">
              <GitBranchIcon className="size-3.5 text-text-muted" aria-hidden />
              <span className="font-medium">{project.branch || "main"}</span>
            </span>
          </DetailGroup>

          <DetailGroup label="Commit">
            {stats?.lastCommitHash ? (
              <span className="flex min-w-0 items-center gap-2">
                <a
                  href={commitHref(project.repository, stats.lastCommitHash)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-mono text-xs text-primary-500 transition-colors hover:text-primary-400"
                >
                  {stats.lastCommitHash.substring(0, 7)}
                </a>
                {stats.lastCommitMessage && (
                  <span className="hidden max-w-88 truncate text-text-muted sm:inline">
                    {stats.lastCommitMessage}
                  </span>
                )}
              </span>
            ) : (
              <span className="text-text-muted">—</span>
            )}
          </DetailGroup>

          <DetailGroup label="Site">
            {tornDown ? (
              <span className="text-text-muted">Torn down</span>
            ) : siteHost ? (
              <a
                href={siteUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="truncate text-primary-500 transition-colors hover:text-primary-400"
              >
                {siteHost}
              </a>
            ) : (
              <span className="text-text-muted">—</span>
            )}
          </DetailGroup>

          {hasRepo && (
            <a
              href={project.repository}
              target="_blank"
              rel="noopener noreferrer"
              className="ml-auto inline-flex h-8 shrink-0 items-center gap-2 rounded-lg border border-border/60 bg-card px-3 text-sm text-text transition-colors hover:bg-card/70"
            >
              <SourceControlBadge provider={repoProvider} showName={false} />
              <span>View on {repoProviderLabel}</span>
              <ExternalLinkIcon className="size-3.5 text-text-muted" aria-hidden />
            </a>
          )}
        </div>

        {displayBadges && displayBadges.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 border-t border-border/40 px-4 py-3 sm:px-5">
            <span className="mr-1 shrink-0 text-sm text-text-muted/70">Tech stack</span>
            <ProjectTechBadges badges={displayBadges} limit={8} />
          </div>
        )}
      </section>

      {/* ── Deploy config + recent activity ───────────────────────── */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1.3fr_1fr]">
        <DeployConfigCard
          analysis={analysis}
          analysisLoading={analysisLoading}
          recentDeploys={recentDeploys}
          allProviders={allProviders}
        />
        <RecentActivity activity={activity} />
      </div>
    </div>
  );
}
