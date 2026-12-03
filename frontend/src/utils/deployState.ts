import type { DeploymentStatus, InfraState } from "@/types";

/*
 * Deploy state — one source of truth for the Projects card, the list column and
 * the project-detail header. `label` is the concise wording, `tip` the
 * descriptive one. Keyed off the latest deploy's status plus the project's infra
 * state: a failure still reads "Failed" even after teardown, and a torn-down
 * project reads "Torn down" rather than "Deployed".
 */
export type DeployTone = "live" | "progress" | "failed" | "torndown" | "none";

export function deployState(
  status: DeploymentStatus | undefined,
  infraState: InfraState | undefined,
): { tone: DeployTone; label: string; tip: string } {
  if (status === "building" || status === "deploying" || status === "pending") return { tone: "progress", label: "Deploying", tip: "Deploying now" };
  if (status === "failed") return { tone: "failed", label: "Failed", tip: "Failed" };
  if (infraState === "torn_down" || status === "destroyed" || status === "cancelled") return { tone: "torndown", label: "Torn down", tip: "Infrastructure torn down" };
  if (infraState === "live" || status === "success") return { tone: "live", label: "Live", tip: "Deployed" };
  return { tone: "none", label: "Not deployed", tip: "Awaiting first deploy" };
}

/** Dot background per tone. `none` has no fill — render a hollow ring instead. */
export const DEPLOY_TONE_BG: Record<Exclude<DeployTone, "none">, string> = {
  live: "bg-success-500",
  progress: "bg-warning-500",
  failed: "bg-danger-500",
  torndown: "bg-secondary-400",
};
