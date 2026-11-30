/**
 * Severity badge tones shared by the Sensitive Data and Dependencies panels.
 * Written out in full: Tailwind cannot see `bg-${severity}-surface`.
 */

export type BadgeTone = { bg: string; text: string; border: string };

export const SEVERITY_TONES: Record<string, BadgeTone> = {
  critical: { bg: "bg-danger-surface", text: "text-danger-ink", border: "border-danger-line" },
  high: { bg: "bg-caution-surface", text: "text-caution-ink", border: "border-caution-line" },
  medium: { bg: "bg-warning-surface", text: "text-warning-ink", border: "border-warning-line" },
  low: { bg: "bg-info-surface", text: "text-info-ink", border: "border-info-line" },
};

export const DEFAULT_TONE_BADGE: BadgeTone = {
  bg: "bg-secondary-500/30",
  text: "text-text-secondary",
  border: "border-border",
};

export function toneBadgeCls(tone: BadgeTone): string {
  return `rounded-sm border px-1.5 py-0.5 text-xs font-semibold shrink-0 ${tone.bg} ${tone.text} ${tone.border}`;
}

export function riskLevelFromScore(score: number): keyof typeof SEVERITY_TONES {
  if (score > 80) return "critical";
  if (score > 60) return "high";
  if (score > 30) return "medium";
  return "low";
}

export function riskBadgeCls(level: string): string {
  return toneBadgeCls(SEVERITY_TONES[level] ?? SEVERITY_TONES.low);
}
