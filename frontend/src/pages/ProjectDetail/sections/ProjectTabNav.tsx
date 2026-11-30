import { useEffect, useRef, type KeyboardEvent, type RefObject } from "react";
import { useIsMdUp } from "@/hooks/useMediaQuery";
import { panelId, tabId } from "@/hooks/useTabListKeyboard";
import { CLUSTERS, type MainTab, type MainTabKey } from "../projectTabs";
import type { Alarm } from "../navAlarms";

/** Written out in full: Tailwind cannot see `border-${tone}-line`. */
const ALARM_TONE = {
  danger: "border-danger-line bg-danger-surface text-danger-ink",
  caution: "border-caution-line bg-caution-surface text-caution-ink",
  warning: "border-warning-line bg-warning-surface text-warning-ink",
} as const;

interface Props {
  /** Visible tabs in tab order; the clusters are derived from them. */
  tabs: readonly MainTab[];
  activeTab: MainTabKey;
  alarms: Partial<Record<MainTabKey, Alarm>>;
  onSelect: (key: MainTabKey) => void;
  onKeyDown: (e: KeyboardEvent<HTMLElement>, key: MainTabKey) => void;
  /** The parent observes this scroller when measuring the overview fold. */
  navScrollRef?: RefObject<HTMLDivElement | null>;
}

/**
 * Tab nav as a sidebar. Twelve peers never fit a horizontal strip — they
 * overflowed behind a mask with no affordance, hiding Security and Settings,
 * the two highest-stakes destinations. A column shows all of them at once and
 * scrolls independently of the panel beside it. Below md it becomes a scrolling
 * strip, since twelve stacked rows would push content ~430px down a phone.
 */
export default function ProjectTabNav({ tabs, activeTab, alarms, onSelect, onKeyDown, navScrollRef }: Props) {
  // The strip is a sidebar at md+ and a horizontal scroller below it, so the
  // announced orientation has to track the breakpoint. The keyboard handler
  // accepts both axes either way.
  const isSidebar = useIsMdUp();
  const tabListRef = useRef<HTMLDivElement>(null);

  // A deep link can select a tab that sits outside the visible scroll area —
  // on a phone the strip shows ~3 of twelve. Bring it into view without
  // scrolling the page itself.
  useEffect(() => {
    const el = tabListRef.current?.querySelector<HTMLElement>(`#${CSS.escape(tabId(activeTab))}`);
    el?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeTab]);

  return (
    /*
      A plain flex row, so the card is exactly as tall as the taller of nav and
      panel. No fixed floor: 600px left a five-row list floating in air.
    */
    <div className="shrink-0 border-b border-border md:w-52 md:self-stretch md:border-b-0 md:border-r">
      <div
        ref={navScrollRef}
        className="md:sticky md:top-0 md:max-h-[calc(100vh-7rem)] md:overflow-y-auto md:overscroll-contain md:scrollbar-hide"
      >
        <div
          ref={tabListRef}
          className="flex items-stretch gap-0.5 overflow-x-auto overflow-y-hidden p-2 scrollbar-hide mask-[linear-gradient(to_right,black_calc(100%-1.5rem),transparent)] md:flex-col md:overflow-x-visible md:mask-none"
          role="tablist"
          aria-orientation={isSidebar ? "vertical" : "horizontal"}
          aria-label="Project sections"
        >
          {CLUSTERS.map((cluster) => {
            const clusterTabs = tabs.filter((t) => t.cluster === cluster.key);
            if (clusterTabs.length === 0) return null;
            return (
              /*
                role="presentation" keeps the wrapper out of the accessibility tree,
                so the tablist still owns its tabs directly — ARIA has no notion of a
                group inside a tablist. `contents` collapses the wrapper on mobile so
                the buttons stay in the scrolling row.
              */
              <div key={cluster.key} role="presentation" className="contents md:mb-5 md:block md:last:mb-0">
                <div
                  aria-hidden="true"
                  className="hidden rounded-md bg-secondary-50/70 px-3 py-0.5  text-base font-semibold tracking-wide text-text-muted/70 uppercase md:mt-2.5 md:block"
                >
                  {cluster.label}
                </div>
                {clusterTabs.map((tab, tabIndex) => {
                  const alarm = alarms[tab.key];
                  const selected = activeTab === tab.key;
                  return (
                    <button
                      key={tab.key}
                      type="button"
                      role="tab"
                      id={tabId(tab.key)}
                      aria-controls={panelId(tab.key)}
                      aria-selected={selected}
                      tabIndex={selected ? 0 : -1}
                      onClick={() => onSelect(tab.key)}
                      onKeyDown={(e) => onKeyDown(e, tab.key)}
                      className={`flex min-w-0 shrink-0 items-center gap-2 rounded-md px-3 py-1 text-sm font-medium whitespace-nowrap transition-colors md:w-full md:justify-between ${
                        tabIndex === 0 ? "md:mt-1.5" : "md:mt-0.5"
                      } ${
                        selected
                          ? "bg-transparent text-seed-400"
                          : "text-text-muted hover:bg-card/60 hover:text-text"
                      }`}
                    >
                      <span className="min-w-0 truncate">{tab.label}</span>
                      {alarm && (
                        <span
                          className={`shrink-0 rounded-sm border px-1.5 py-0.5 text-xs font-semibold tabular-nums ${ALARM_TONE[alarm.tone]}`}
                        >
                          {alarm.count}
                          {/* The number alone is colour-coded shorthand; name what it counts. */}
                          <span className="sr-only"> {alarm.label}</span>
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
