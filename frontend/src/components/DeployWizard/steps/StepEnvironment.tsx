import type { WizardState } from "../types";
import { PROVIDER_REGIONS } from "../constants";
import { getPlans } from "../plans";
import { CircleCheckIcon, FlaskConicalIcon, RocketIcon } from "lucide-react";
import InfraLockNote from "./InfraLockNote";

/**
 * Step 4 — Plan: HOW BIG and WHERE.
 *
 * The deploy TARGET (server / static / compose) moved to StepTarget, which runs
 * before this one. They are different decisions — the target changes which
 * pipeline runs and what the result is, while this step only sizes and places
 * the machine — and Docker Compose's follow-up configuration had no sensible
 * home among region and instance-size cards.
 */
export default function StepEnvironment({ state, templateId, locked, projectId, onCloseWizard, onChange, onRegionChange }: {
  state: WizardState;
  templateId?: string;
  /**
   * Infrastructure is live. Region and size only take effect when a server is
   * provisioned, so while one is running these are a read-out of what the
   * machine is, not a choice. See InfraLockNote.
   */
  locked?: boolean;
  projectId: string;
  onCloseWizard: () => void;
  onChange: (env: "staging" | "production", plan: number) => void;
  onRegionChange: (region: string) => void;
}) {
  const plans = getPlans(state.selectedProvider, state.environment, state.servicesModes, templateId);
  const regions = PROVIDER_REGIONS[state.selectedProvider] || [];
  // A static deploy consumes no instance, so the sizing cards do not apply.
  const isStatic = state.deployStrategy === "static";
  // Locked: show only what is running. The other regions and sizes are not
  // options until the server is released, and rendering them as cards would
  // present them as ones.
  const shownRegions = locked ? regions.filter((r) => r.id === state.tofuRegion) : regions;
  const shownPlans = locked ? plans.filter((_, i) => i === state.selectedPlan) : plans;

  return (
    <div className="space-y-4">
      {/* First, not last: environment, region and size are the three things a
          running server fixes, and all three render above the fold while this
          explanation would sit below it. A lock without its reason is the
          confusion this was added to remove. */}
      {locked && (
        <InfraLockNote projectId={projectId} onNavigate={onCloseWizard} variant={isStatic ? "static" : "server"} />
      )}

      {/* Environment toggle */}
      <div>
        <p className="text-xs font-semibold text-text-muted uppercase tracking-wide mb-2">Environment</p>
        <div className="flex rounded-lg overflow-hidden border border-border w-fit">
          {(["staging", "production"] as const)
            // The toggle's only effect is which instance sizes the plan cards
            // offer, so with the plan locked it would re-pick a plan index and
            // change nothing else.
            .filter((env) => !locked || state.environment === env)
            .map((env) => (
            <button
              key={env}
              type="button"
              disabled={locked}
              aria-pressed={state.environment === env}
              onClick={() => {
                const newPlans = getPlans(state.selectedProvider, env, state.servicesModes, templateId);
                // Default to Standard plan (index 0 if Starter is filtered, index 1 otherwise)
                const standardIdx = newPlans.findIndex(p => p.tier === "balanced");
                onChange(env, standardIdx >= 0 ? standardIdx : 0);
              }}
              className={`px-4 py-2 text-sm font-medium transition-colors capitalize ${
                state.environment === env ? "bg-primary/30 text-white" : "bg-card text-text-secondary hover:bg-secondary-50"
              }`}
            >
              {env === "staging"
                ? <span className="inline-flex items-center gap-1.5"><FlaskConicalIcon className="size-3.5" />Staging</span>
                : <span className="inline-flex items-center gap-1.5"><RocketIcon className="size-3.5" />Production</span>
              }
            </button>
          ))}
        </div>
      </div>

      {/* Region — offered for a static deploy too. It is where the origin
          bucket lives, which bounds every cache-miss fetch from the CDN edge,
          decides where the objects physically sit, and is the region the stack
          is created in. (The pipeline ignored it until the deploy request's
          region reached `stageProviderCredentials`.) */}
      {shownRegions.length > 0 && (
        <div>
          <p className="text-xs font-semibold text-text-muted uppercase tracking-wide mb-2">Region</p>
          {isStatic && !locked && (
            <p className="mb-2 text-xs/relaxed text-text-muted">
              Your site is served from the edge everywhere. This is where its storage bucket lives —
              the origin the CDN fetches from when a cache misses.
            </p>
          )}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-1.5 max-h-48 overflow-y-auto scrollbar-hide">
            {shownRegions.map((r) => (
              <button
                key={r.id}
                type="button"
                disabled={locked}
                aria-pressed={state.tofuRegion === r.id}
                onClick={() => onRegionChange(r.id)}
                className={`flex items-center gap-2 px-3 py-2 rounded-lg border text-left text-xs transition-all ${
                  state.tofuRegion === r.id
                    ? "border-primary-500 bg-primary/10 text-text"
                    : "border-border bg-card text-text-secondary hover:border-primary-300"
                }`}
              >
                <span>{r.flag}</span>
                <div className="min-w-0">
                  <span className="font-medium block truncate">{r.name}</span>
                  <span className="text-text-muted text-xs">{r.id}</span>
                </div>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Plans — instance sizing only applies when a server is provisioned. */}
      {!isStatic && (
      <div>
        <p className="text-xs font-semibold text-text-muted uppercase tracking-wide mb-2">
          {locked ? "Current plan" : "Deployment Plans"}
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          {shownPlans.map((plan) => {
            const i = plans.indexOf(plan);
            const selected = state.selectedPlan === i;
            return (
              <button
                key={plan.tier}
                type="button"
                disabled={locked}
                aria-pressed={selected}
                onClick={() => onChange(state.environment, i)}
                className={`flex flex-col p-4 rounded-xl border-2 text-left transition-all ${
                  selected ? "border-primary-500 bg-primary/10 shadow-(--shadow-xs)" : "border-border bg-card hover:border-primary-300"
                }`}
              >
                <div className="flex items-center justify-between mb-3">
                  <span className={`px-2 py-0.5 rounded text-xs font-semibold ${plan.badgeColor}`}>{plan.badge}</span>
                  {selected && (
                    <CircleCheckIcon className="size-4  text-primary-500" />
                  )}
                </div>
                <p className="text-sm font-semibold text-text mb-2">{plan.label}</p>
                <div className="space-y-1 text-xs text-text-secondary flex-1">
                  <div className="flex justify-between"><span>CPU</span><span className="font-medium text-text">{plan.cpu}</span></div>
                  <div className="flex justify-between"><span>RAM</span><span className="font-medium text-text">{plan.ram}</span></div>
                  <div className="flex justify-between"><span>Storage</span><span className="font-medium text-text">{plan.storage}</span></div>
                  <div className="flex justify-between"><span>Network</span><span className="font-medium text-text">{plan.network}</span></div>
                </div>
                {plan.externalServices.length > 0 && (
                  <div className="mt-2 pt-2 border-t border-border">
                    <p className="text-xs text-text-muted uppercase mb-1">External Services (billed separately)</p>
                    {plan.externalServices.map((s, j) => (
                      <p key={j} className="text-xs text-primary-600">{s}</p>
                    ))}
                  </div>
                )}
                <div className="mt-3 pt-2 border-t border-border">
                  <p className="text-lg font-bold text-primary-500">{plan.monthlyPrice}</p>
                  <p className="text-xs text-text-muted">estimated monthly</p>
                </div>
                {/* Breakdown tooltip */}
                <div className="mt-2 space-y-0.5">
                  {plan.breakdown.map((b, j) => (
                    <div key={j} className="flex justify-between text-xs text-text-muted">
                      <span>{b.item}</span><span>{b.cost}</span>
                    </div>
                  ))}
                </div>
              </button>
            );
          })}
        </div>
      </div>
      )}
    </div>
  );
}
