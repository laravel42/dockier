/**
 * Carrying the wizard's answers from one deploy to the next.
 *
 * A redeploy is the same deploy again: the same cloud, the same region, the
 * same machine size, the same target. The wizard used to open on its defaults
 * every time, so every redeploy re-asked four questions whose answer was
 * already running in production — and getting one wrong (a different region,
 * Server instead of the repo's compose stack) is not a visible mistake until
 * the deploy has already started.
 *
 * Saved on deploy into `projects.settings.deploy` — the deploy is the moment
 * the user commits to the answers, and a wizard opened and closed again has
 * chosen nothing. Restored on open, and every value is validated against what
 * exists NOW: a provider can be deleted, a region list can change, a plan tier
 * can be filtered out. An invalid value is dropped so the normal default
 * applies, never carried into the deploy request.
 */
import type { Plan, Provider, WizardState } from "./types";
import type { ProjectSettings, SavedDeployChoices } from "@/types";
import { PROVIDER_REGIONS } from "./constants";
import { getPlans } from "./plans";

/**
 * Reduce the wizard's state to the choices worth re-offering.
 *
 * Only the service modes the user actually overrode are kept: the rest are
 * detected from the repository's env vars on every run, and pinning a
 * detection result would keep answering with it after the repository changed.
 */
export function toSavedDeployChoices(state: WizardState, planTier?: Plan["tier"]): SavedDeployChoices {
  const serviceModes: Record<string, "vps" | "external"> = {};
  for (const type of state.manualServiceOverrides) {
    const mode = state.servicesModes[type];
    if (mode) serviceModes[type] = mode;
  }
  return {
    provider: state.selectedProvider,
    providerId: state.selectedProviderId,
    strategy: state.deployStrategy,
    environment: state.environment,
    region: state.tofuRegion || undefined,
    planTier,
    useRepoDockerfile: state.useRepoDockerfile,
    ...(Object.keys(serviceModes).length > 0 ? { serviceModes } : {}),
  };
}

/**
 * Wizard state to open on, from the project's saved settings.
 *
 * Returns only the fields that survived validation, to be spread over
 * `INITIAL_WIZARD_STATE`. Deliberately does not validate the compose selection
 * against the analysis — analysis is still loading when the wizard opens, so
 * that check lives in the Target step, which has it.
 */
export function restoreDeployChoices(
  settings: ProjectSettings | undefined,
  providers: Provider[],
  templateId?: string,
): Partial<WizardState> {
  const restored: Partial<WizardState> = {};
  if (settings?.compose?.path) restored.compose = { ...settings.compose };

  const saved = settings?.deploy;
  if (!saved) return restored;

  // Provider and region travel together: a region is one cloud's identifier, so
  // restoring `eu-west-1` under GCP would send the pipeline a region that does
  // not exist. If the saved provider is gone, both are dropped and the wizard's
  // own default picks up.
  // By id first, then by cloud: deleting and re-adding a provider's credentials
  // gives it a new id, and leaving a multi-cloud tenant with nothing selected
  // after that is worse than offering another credential for the same cloud —
  // which is what the wizard's own default already does.
  const provider =
    providers.find((p) => p.id === saved.providerId) ??
    providers.find((p) => p.provider === saved.provider);
  if (provider) {
    restored.selectedProvider = provider.provider;
    restored.selectedProviderId = provider.id;
    // A region this provider no longer lists falls back to its first one, which
    // is what picking the provider by hand does — leaving it empty would show
    // the Plan step with no region selected and deploy to the provider's
    // configured default without saying so.
    const regions = PROVIDER_REGIONS[provider.provider] ?? [];
    restored.tofuRegion = regions.some((r) => r.id === saved.region) ? saved.region! : regions[0]?.id ?? "";
  }

  if (saved.strategy) restored.deployStrategy = saved.strategy;
  if (saved.environment) restored.environment = saved.environment;
  if (typeof saved.useRepoDockerfile === "boolean") restored.useRepoDockerfile = saved.useRepoDockerfile;
  if (saved.serviceModes && Object.keys(saved.serviceModes).length > 0) {
    restored.servicesModes = { ...saved.serviceModes };
    // A saved mode is one the user chose by hand, so it has to outrank env-var
    // detection on this run too — which is what the override list means.
    restored.manualServiceOverrides = Object.keys(saved.serviceModes);
  }

  // The tier is matched against the plans this provider and environment
  // actually offer; WordPress staging drops the smallest, so the saved tier can
  // legitimately have no card to select.
  if (saved.planTier) {
    const plans = getPlans(
      restored.selectedProvider ?? "",
      restored.environment ?? "production",
      restored.servicesModes ?? {},
      templateId,
    );
    const index = plans.findIndex((p) => p.tier === saved.planTier);
    if (index >= 0) restored.selectedPlan = index;
  }

  return restored;
}
