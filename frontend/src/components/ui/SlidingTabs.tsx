import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { tabId as defaultTabId, panelId as defaultPanelId } from "@/hooks/useTabListKeyboard";

/**
 * SlidingTabs — the one tab-strip primitive for the app.
 *
 * Every peer-tab navigation (Settings sections, the project primary tabs and
 * their sub-navs, the Observe/Processes topbars) renders through this, so they
 * share one behaviour: an active-state background that SLIDES to the selected
 * tab rather than appearing, full APG keyboard support (arrows + Home/End with a
 * roving tabindex), and the ARIA wiring. Before this, the slide lived inline in
 * one file and the other four surfaces were static copies that drifted.
 *
 * It renders the tablist strip ONLY. The caller renders its own `role="tabpanel"`
 * and content — mirroring how all the call sites already switch content — using
 * the same `tabIdFor` / `panelIdFor` so `aria-controls` lines up.
 *
 * The indicator is positioned with offset* (not getBoundingClientRect), so it is
 * correct inside a horizontal-scroll strip where the absolute indicator scrolls
 * with the content. It animates transform + width only (compositor, no reflow)
 * and is switched off under reduced motion.
 *
 * Variants preserve the three existing looks — they are hierarchy, not drift:
 *  - primary   : top-level pills (Settings, project primary tabs)
 *  - secondary : quieter sub-nav pills (project group sub-nav)
 *  - compact    : dense pills for a scrollable topbar (Observe, Processes)
 */

export type SlidingTabVariant = "primary" | "secondary" | "compact";

export interface SlidingTabItem<K extends string> {
  key: K;
  label: ReactNode;
  /** Optional trailing node (e.g. an alarm count badge). Rendered after the label. */
  badge?: ReactNode;
  /** Optional leading node (e.g. an icon). Rendered before the label. */
  icon?: ReactNode;
}

interface SlidingTabsProps<K extends string> {
  tabs: SlidingTabItem<K>[];
  activeKey: K;
  onChange: (key: K) => void;
  /** Accessible name for the tablist. */
  ariaLabel: string;
  /** Size + indicator treatment. Default "primary". */
  variant?: SlidingTabVariant;
  /** Horizontal-scroll strip (many sub-nav items) instead of wrapping. */
  scrollable?: boolean;
  /** Divider line under the strip. Defaults on for primary, off otherwise. */
  bordered?: boolean;
  /** Extra classes on the tablist container — margins, min-width, etc. */
  className?: string;
  /** Namespace the tab id when two tablists are mounted at once. Default tabId. */
  tabIdFor?: (key: K) => string;
  /** Namespace the panel id the tab controls. Default panelId. */
  panelIdFor?: (key: K) => string;
}

const VARIANT: Record<SlidingTabVariant, { size: string; gap: string; contentGap: string; indicator: string }> = {
  primary: { size: "h-9 px-4 text-sm", gap: "gap-2", contentGap: "gap-2", indicator: "bg-primary-500/10" },
  secondary: { size: "h-8 px-3 text-sm", gap: "gap-1", contentGap: "gap-1.5", indicator: "bg-card" },
  compact: { size: "px-3 py-1.5 text-sm", gap: "gap-0.5", contentGap: "gap-1.5", indicator: "bg-primary-500/10" },
};

export default function SlidingTabs<K extends string>({
  tabs,
  activeKey,
  onChange,
  ariaLabel,
  variant = "primary",
  scrollable = false,
  bordered = variant === "primary",
  className = "",
  tabIdFor = defaultTabId,
  panelIdFor = defaultPanelId,
}: SlidingTabsProps<K>) {
  const v = VARIANT[variant];
  const barRef = useRef<HTMLDivElement>(null);
  const btnRefs = useRef(new Map<K, HTMLButtonElement | null>());
  const [ind, setInd] = useState<{ left: number; top: number; width: number; height: number } | null>(null);

  // Measure the active tab so the indicator can slide to it. Observe every tab
  // (not just the active one) so a sibling widening — e.g. an alarm badge
  // arriving — that shifts the active tab's offset re-aligns the indicator.
  useLayoutEffect(() => {
    const bar = barRef.current;
    const active = btnRefs.current.get(activeKey) ?? null;
    if (!bar || !active) {
      setInd(null);
      return;
    }
    const measure = () =>
      setInd({ left: active.offsetLeft, top: active.offsetTop, width: active.offsetWidth, height: active.offsetHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(bar);
    for (const el of btnRefs.current.values()) if (el) ro.observe(el);
    return () => ro.disconnect();
  }, [activeKey, tabs.length]);

  const keys = tabs.map((t) => t.key);
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, key: K) => {
    const idx = keys.indexOf(key);
    if (idx === -1) return;
    let next: number | null = null;
    if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = idx === 0 ? keys.length - 1 : idx - 1;
    else if (e.key === "ArrowRight" || e.key === "ArrowDown") next = idx === keys.length - 1 ? 0 : idx + 1;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = keys.length - 1;
    if (next === null) return;
    e.preventDefault();
    const nextKey = keys[next]!;
    onChange(nextKey);
    btnRefs.current.get(nextKey)?.focus();
  };

  return (
    <div
      ref={barRef}
      role="tablist"
      aria-label={ariaLabel}
      className={[
        "relative flex",
        scrollable ? "-mx-1 items-stretch overflow-x-auto overflow-y-hidden px-1 scrollbar-hide" : "flex-wrap",
        v.gap,
        bordered ? `border-b border-border ${scrollable ? "pb-2" : "pb-3"}` : "",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
    >
      {/* Sliding active background — out-of-flow, transform + width only, so the
          tabs themselves never reflow. */}
      {ind && (
        <span
          aria-hidden
          className={`pointer-events-none absolute left-0 top-0 rounded-md ${v.indicator} transition-[transform,width] duration-200 ease-out motion-reduce:transition-none`}
          style={{ transform: `translate(${ind.left}px, ${ind.top}px)`, width: ind.width, height: ind.height }}
        />
      )}
      {tabs.map((t) => {
        const selected = t.key === activeKey;
        return (
          <button
            key={t.key}
            ref={(el) => {
              btnRefs.current.set(t.key, el);
            }}
            type="button"
            role="tab"
            id={tabIdFor(t.key)}
            aria-controls={panelIdFor(t.key)}
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(t.key)}
            onKeyDown={(e) => onKeyDown(e, t.key)}
            className={`relative z-10 inline-flex shrink-0 items-center ${v.contentGap} whitespace-nowrap rounded-md ${v.size} font-medium transition-colors ${
              selected ? "text-text" : "text-text-muted hover:bg-card/60 hover:text-text"
            }`}
          >
            {t.icon}
            {t.label}
            {t.badge}
          </button>
        );
      })}
    </div>
  );
}
