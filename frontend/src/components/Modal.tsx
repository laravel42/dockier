import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";

interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  children: ReactNode;
  size?: "default" | "lg" | "xl";
  /** When false, modal body does not scroll — content must manage its own overflow. */
  bodyScroll?: boolean;
  /** Extra header content under the title row (e.g. a wizard stepper). Stays fixed. */
  headerExtra?: ReactNode;
  /** Pinned below the scroll body — stays visible while the body scrolls. */
  footer?: ReactNode;
  /** Lock to a consistent tall height (capped at 85vh) so step content never resizes the modal. */
  fixedHeight?: boolean;
  /**
   * When this value changes, the scroll body is reset to the top. A wizard
   * passes its step index so advancing to a new screen starts at the top
   * rather than inheriting the previous screen's scroll position.
   */
  scrollResetKey?: unknown;
}

/**
 * Selector for elements that can receive focus within the modal.
 * Covers interactive elements per WAI-ARIA modal dialog pattern.
 */
const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

export default function Modal({ open, onClose, title, children, size = "default", bodyScroll = true, headerExtra, footer, fixedHeight = false, scrollResetKey }: ModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  // Unique per instance: two modals mounted at once must not both claim id="modal-title".
  const titleId = useId();

  // Reset scroll to the top when the caller signals a new screen (e.g. a wizard
  // step change), so a long prior screen does not leave the next one scrolled.
  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [scrollResetKey]);

  // Close on Escape
  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [open, onClose]);

  // Prevent body scroll when open
  useEffect(() => {
    if (open) document.body.style.overflow = "hidden";
    else document.body.style.overflow = "";
    return () => { document.body.style.overflow = ""; };
  }, [open]);

  // Focus trap: move focus into the dialog on open, trap Tab cycling
  useEffect(() => {
    if (!open || !dialogRef.current) return;

    const dialog = dialogRef.current;
    const previouslyFocused = document.activeElement as HTMLElement | null;

    // Move focus to the first focusable element inside the dialog
    const focusFirst = () => {
      const focusable = dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
      if (focusable.length > 0) focusable[0].focus();
      else dialog.focus();
    };
    // Small delay allows the portal to mount before focus shift
    requestAnimationFrame(focusFirst);

    // Trap Tab key within the dialog
    const handleTab = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;

      const focusable = dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
      if (focusable.length === 0) {
        e.preventDefault();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];

      if (e.shiftKey) {
        if (document.activeElement === first) {
          e.preventDefault();
          last.focus();
        }
      } else {
        if (document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener("keydown", handleTab);

    return () => {
      document.removeEventListener("keydown", handleTab);
      // Restore focus to the previously focused element when modal closes
      previouslyFocused?.focus?.();
    };
  }, [open]);

  if (!open) return null;

  const widthCls = size === "xl" ? "max-w-5xl" : size === "lg" ? "max-w-2xl" : "max-w-lg";

  return createPortal(
    <div className="fixed inset-0 z-50" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      {/* Backdrop */}
      {/* Mouse-only dismissal; Escape closes this surface as well. */}
      <div aria-hidden="true" className="absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={onClose} />

      {/* Dialog */}
      <div className="absolute inset-0 flex items-center justify-center p-4 pointer-events-none">
        <div
          ref={dialogRef}
          className={`${widthCls} w-full pointer-events-auto relative bg-card rounded-card shadow-(--shadow-overlay) border border-border/50 p-5 flex flex-col`}
          style={{ maxHeight: "85vh", ...(fixedHeight ? { height: "640px" } : {}) }}
          tabIndex={-1}
        >
          <div className={`flex items-center justify-between shrink-0 ${headerExtra ? "mb-4" : "mb-5"}`}>
            <h2 id={titleId} className="text-base font-display font-semibold text-text">{title}</h2>
            <button onClick={onClose} className="p-1 rounded-md text-text-muted hover:text-text hover:bg-secondary-50 transition-colors" aria-label="Close">
              <svg xmlns="http://www.w3.org/2000/svg" className="size-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
          {headerExtra && <div className="shrink-0 mb-4 border-b border-border pb-4">{headerExtra}</div>}
          <div
            ref={bodyRef}
            className={`flex-1 min-h-0 ${
              bodyScroll
                // fixedHeight always reserves the scrollbar gutter (overflow-y: scroll)
                // so content width never shifts between a scrolling step and a short
                // one, and clips the x-axis so the step slide-in never flashes a
                // horizontal scrollbar. overflow-y: scroll rather than scrollbar-gutter
                // because Chrome ignores the latter once ::-webkit-scrollbar is styled.
                ? fixedHeight
                  ? "overflow-x-hidden overflow-y-scroll"
                  : "overflow-y-auto"
                : "flex flex-col overflow-hidden"
            }`}
          >
            {children}
          </div>
          {footer && <div className="shrink-0 mt-4 border-t border-border pt-4">{footer}</div>}
        </div>
      </div>
    </div>,
    document.body,
  );
}
