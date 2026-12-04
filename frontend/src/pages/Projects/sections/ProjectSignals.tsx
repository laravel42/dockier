import type { ReactNode } from "react";
import SeverityBadge from "@/components/SeverityBadge";
import { timeAgo } from "@/utils/timeAgo";
import { scanStatusDot } from "@/utils/scanSummary";
import type { Deployment, InfraState } from "@/types";
import type { ScanActivity } from "../useProjectActivity";
import { deployState, DEPLOY_TONE_BG, type DeployTone } from "@/utils/deployState";

function StatusDot({ cls, anim = "none", size = "sm" }: { cls: string; anim?: "none" | "pulse" | "ping"; size?: "sm" | "lg" }) {
  const dim = size === "lg" ? "size-3" : "size-1.5";
  if (anim === "ping") {
    return (
      <span className={`relative inline-flex ${dim} shrink-0`} aria-hidden="true">
        <span className={`absolute inline-flex size-full rounded-full ${cls} opacity-75 motion-safe:animate-ping`} />
        <span className={`relative inline-flex size-full rounded-full ${cls}`} />
      </span>
    );
  }
  return <span className={`${dim} shrink-0 rounded-full ${cls} ${anim === "pulse" ? "motion-safe:animate-pulse" : ""}`} aria-hidden="true" />;
}

/** A hollow ring — a project added but never deployed. */
function OutlineDot({ size = "sm" }: { size?: "sm" | "lg" }) {
  const dim = size === "lg" ? "size-3" : "size-1.5";
  const bw = size === "lg" ? "border-2" : "border";
  return <span className={`${dim} shrink-0 rounded-full ${bw} border-secondary-400`} aria-hidden="true" />;
}

function deployDotNode(tone: DeployTone, size: "sm" | "lg") {
  if (tone === "none") return <OutlineDot size={size} />;
  const anim = tone === "failed" ? "ping" : tone === "progress" ? "pulse" : "none";
  return <StatusDot cls={DEPLOY_TONE_BG[tone]} anim={anim} size={size} />;
}

/** List Deploy column — the indicator dot plus its label (no tooltip). */
export function DeployIndicator({ deploy, infraState }: { deploy?: Deployment; infraState?: InfraState }) {
  const st = deployState(deploy?.status, infraState);
  const muted = st.tone === "none" || st.tone === "torndown";
  return (
    <span className="flex items-center gap-2 text-sm">
      {deployDotNode(st.tone, "lg")}
      <span className={`truncate ${muted ? "text-text-muted" : ""}`}>{st.tip}</span>
    </span>
  );
}

/* ── List Security column — bare severity badges (own icon + count), no shield,
 * no scan date, each with a hover tooltip. ─────────────────────────────────── */

export function SecuritySignal({ scan }: { scan?: ScanActivity }) {
  const muted = (text: string) => <span className="text-sm text-text-muted">{text}</span>;
  if (!scan || scan.scanCount === 0 || (!scan.latest && !scan.latestCompleted)) return muted("Not scanned yet");
  const newest = scan.latest;
  if (newest && newest.status === "running") return muted("Scanning…");
  if (newest && newest.status === "pending") return muted("Scan queued");
  const completed = scan.latestCompleted;
  if (!completed) return muted(newest ? scanStatusDot(newest.status, newest.summary).label : "Not scanned yet");
  const { errors, warnings } = completed.summary;
  if (errors === 0 && warnings === 0) return <SeverityBadge severity="clean" size="compact" />;
  return (
    <div className="flex flex-wrap items-center gap-1">
      {errors > 0 && (
        <span title={`${errors} ${errors === 1 ? "error" : "errors"}`}>
          <SeverityBadge severity="error" count={errors} size="compact" />
        </span>
      )}
      {warnings > 0 && (
        <span title={`${warnings} ${warnings === 1 ? "warning" : "warnings"}`}>
          <SeverityBadge severity="warning" count={warnings} size="compact" />
        </span>
      )}
    </div>
  );
}

/* ── Card: "signal tiles" — bare text label + date on top, value below ────── */

function Tile({ label, date, onClick, children }: { label: string; date?: string; onClick?: () => void; children: ReactNode }) {
  const cls = `flex flex-col rounded-lg bg-muted/60 px-2.5 py-2${onClick ? " cursor-pointer transition-colors hover:bg-muted" : ""}`;
  // Label + date share the top row and must never wrap — the card grid floor
  // (projectCardGridCls) guarantees each tile is wide enough for both.
  const body = (
    <>
      <div className="flex items-center gap-2 text-xs text-text-muted">
        <span className="whitespace-nowrap">{label}</span>
        {date && <span className="ml-auto shrink-0 whitespace-nowrap">{date}</span>}
      </div>
      <div className="mt-1.5">{children}</div>
    </>
  );
  if (onClick) {
    return (
      <button type="button" onClick={(e) => { e.stopPropagation(); onClick(); }} className={`${cls} w-full text-left`}>
        {body}
      </button>
    );
  }
  return <div className={cls}>{body}</div>;
}

export function DeployTile({ deploy, infraState, onClick }: { deploy?: Deployment; infraState?: InfraState; onClick?: () => void }) {
  const st = deployState(deploy?.status, infraState);
  const muted = st.tone === "none" || st.tone === "torndown";
  const when = deploy ? timeAgo(deploy.updatedAt || deploy.createdAt) : undefined;
  return (
    <Tile label="Deploy" date={when} onClick={onClick}>
      <div className="flex items-center gap-1.5">
        {deployDotNode(st.tone, "sm")}
        <span className={`truncate text-sm font-medium ${muted ? "text-text-muted" : ""}`}>{st.label}</span>
      </div>
    </Tile>
  );
}

export function SecurityTile({ scan, onClick }: { scan?: ScanActivity; onClick?: () => void }) {
  if (!scan || scan.scanCount === 0 || (!scan.latest && !scan.latestCompleted)) {
    return (
      <Tile label="Security" onClick={onClick}>
        <span className="text-sm text-text-muted">Not scanned</span>
      </Tile>
    );
  }
  const newest = scan.latest;
  if (newest && newest.status === "running") {
    return (
      <Tile label="Security" onClick={onClick}>
        <span className="text-sm font-medium">Scanning…</span>
      </Tile>
    );
  }
  const completed = scan.latestCompleted;
  if (!completed) {
    const label = newest ? scanStatusDot(newest.status, newest.summary).label : "Pending";
    return (
      <Tile label="Security" onClick={onClick}>
        <span className="text-sm text-text-muted">{label}</span>
      </Tile>
    );
  }
  const { errors, warnings } = completed.summary;
  const when = timeAgo(completed.updatedAt || completed.createdAt);
  return (
    <Tile label="Security" date={when} onClick={onClick}>
      {errors === 0 && warnings === 0 ? (
        <span className="text-sm font-medium text-success-ink">Clean</span>
      ) : errors > 0 ? (
        <div className="flex items-baseline gap-1">
          <span className="text-lg font-bold leading-none text-danger-ink">{errors}</span>
          {warnings > 0 && <span className="text-xs font-medium text-warning-ink">+{warnings}</span>}
        </div>
      ) : (
        <span className="text-lg font-bold leading-none text-warning-ink">{warnings}</span>
      )}
    </Tile>
  );
}
