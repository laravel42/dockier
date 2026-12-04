import { LayoutGridIcon, MenuIcon } from "lucide-react";

import type { ViewMode } from "@/hooks/useViewMode";

export type { ViewMode };

interface Props {
  mode: ViewMode;
  onChange: (mode: ViewMode) => void;
}

export default function ViewModeToggle({ mode, onChange }: Props) {
  // The active background is a single pill that slides between the two buttons,
  // so only its text colour fades.
  // rounded-sm (8px) = the container's rounded-md (10px) minus the 2px p-0.5
  // gap, so the pill and the outer frame are concentric.
  const btnCls = (active: boolean) =>
    `relative z-10 grid size-7 place-items-center rounded-sm transition-colors ${
      active ? "text-text" : "text-text-muted hover:text-text"
    }`;

  return (
    <div className="relative flex h-9 items-center rounded-md border border-border/50 bg-card/30 p-0.5">
      {/*
        Sliding active indicator. Animated with transform only — GPU-composited,
        no layout or paint on toggle — and switched off under reduced motion.
        Both buttons are size-7, so a 100% translate lands it exactly on the second.
      */}
      <span
        aria-hidden
        className="pointer-events-none absolute left-0.5 top-1/2 size-7 rounded-sm bg-primary-500/10 transition-transform duration-200 ease-out motion-reduce:transition-none"
        style={{ transform: `translate(${mode === "table" ? "100%" : "0%"}, -50%)` }}
      />
      <button
        type="button"
        onClick={() => onChange("cards")}
        className={btnCls(mode === "cards")}
        title="Card view"
        aria-label="Card view"
        aria-pressed={mode === "cards"}
      >
        <LayoutGridIcon className="size-4" />
      </button>
      <button
        type="button"
        onClick={() => onChange("table")}
        className={btnCls(mode === "table")}
        title="Table view"
        aria-label="Table view"
        aria-pressed={mode === "table"}
      >
        <MenuIcon className="size-4" />
      </button>
    </div>
  );
}
