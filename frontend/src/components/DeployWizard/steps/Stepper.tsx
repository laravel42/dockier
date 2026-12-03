import { CheckIcon } from "lucide-react";
import type { StepDef } from "../constants";

/**
 * Slim progress stepper for the wizard header: small numbered nodes (done = check,
 * current = filled + ring, upcoming = muted), joined by a thin line that fills to
 * the current step. Labels collapse on narrow widths.
 */
export default function Stepper({ current, steps }: { current: number; steps: StepDef[] }) {
  return (
    <div className="flex items-center">
      {steps.map((s, i) => {
        const done = i < current;
        const active = i === current;
        const last = i === steps.length - 1;
        return (
          <div key={i} className={`flex items-center gap-1.5 ${last ? "" : "flex-1"}`}>
            <span
              className={`grid size-6 shrink-0 place-items-center rounded-full text-[11px] font-semibold transition-colors ${
                done
                  ? "bg-primary-500 text-primary-foreground"
                  : active
                    ? "bg-primary-500 text-primary-foreground ring-2 ring-primary-500/25"
                    : "bg-secondary-100 text-text-muted"
              }`}
            >
              {done ? <CheckIcon className="size-3.5" /> : i + 1}
            </span>
            <span
              className={`hidden whitespace-nowrap text-xs font-medium sm:block ${
                active ? "text-text" : "text-text-muted"
              }`}
            >
              {s.label}
            </span>
            {!last && <div className={`mx-2 h-px flex-1 transition-colors ${done ? "bg-primary-500" : "bg-border"}`} />}
          </div>
        );
      })}
    </div>
  );
}
