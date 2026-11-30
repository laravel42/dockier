import { useLayoutEffect, useState, type RefObject } from "react";

/** Collapsed overview locks the card at this height; past it, "Show all" appears. */
const COLLAPSED_FOLD_PX = 800;

/**
 * Does the overview's content run past the fold?
 *
 * Collapsed, the card is capped at 800px so a long README cannot stretch the
 * panel — which would make overflow never detect and hide "Show all".
 *
 * `remeasureKey` re-runs the measurement when something outside the observed
 * elements changes their layout (the project, the breakpoint, the tab count).
 */
export function useOverviewClip(
  active: boolean,
  expanded: boolean,
  panelRef: RefObject<HTMLDivElement | null>,
  navScrollRef: RefObject<HTMLDivElement | null>,
  remeasureKey: string,
): boolean {
  const [overflows, setOverflows] = useState(true);

  useLayoutEffect(() => {
    if (!active) return;

    const panel = panelRef.current;
    if (!panel) return;

    const measure = () => {
      const editor = panel.querySelector<HTMLElement>(".overview-editor");
      const natural = editor?.scrollHeight ?? panel.scrollHeight;
      // When expanded the panel grows with content — compare against the
      // collapsed fold, not the stretched clientHeight.
      const fold = expanded ? COLLAPSED_FOLD_PX : panel.clientHeight;
      setOverflows(natural > fold + 24);
    };

    const ro = new ResizeObserver(measure);
    ro.observe(panel);
    if (navScrollRef.current) ro.observe(navScrollRef.current);

    const watchEditor = () => {
      const editor = panel.querySelector(".overview-editor");
      if (editor) ro.observe(editor);
    };
    watchEditor();

    const mo = new MutationObserver(() => {
      watchEditor();
      measure();
    });
    mo.observe(panel, { childList: true, subtree: true });

    measure();
    window.addEventListener("resize", measure);
    return () => {
      ro.disconnect();
      mo.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [active, expanded, panelRef, navScrollRef, remeasureKey]);

  return overflows;
}
