/**
 * Step 0 — Review, shown only when the project has deployed before.
 *
 * A redeploy is the same deploy again, so the wizard's four questions have
 * already been answered. Walking them a second time is work the user did not
 * ask for, and clicking Next four times is also how a wrong answer gets
 * confirmed without being read. This screen puts every answer on one page: one
 * action to repeat it, one to open the full wizard and change something.
 *
 * It is a read-out, not a form — nothing here is editable, which is what keeps
 * it to a glance. It also has to be honest about what a redeploy can and cannot
 * change: the server already exists, so region and plan only take effect the
 * next time Dockier has to provision one.
 */
import type { ReactNode } from "react";
import { ServerIcon, GlobeIcon, LayersIcon } from "lucide-react";
import type { Provider, RepoAnalysis, WizardProject, WizardState } from "../types";
import { PROVIDER_META, PROVIDER_REGIONS } from "../constants";
import { getPlans } from "../plans";
import InfraLockNote from "./InfraLockNote";

const TARGET = {
  vps: { label: "Server", Icon: ServerIcon },
  compose: { label: "Docker Compose", Icon: LayersIcon },
  static: { label: "Static hosting", Icon: GlobeIcon },
} as const;

/** One answer: its name, and the value in the user's own words. */
function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 px-3 py-2 sm:flex-row sm:items-baseline sm:gap-3">
      <dt className="shrink-0 text-xs text-text-muted sm:w-36">{label}</dt>
      <dd className="min-w-0 flex-1 text-ui text-text">{children}</dd>
    </div>
  );
}

export default function StepReview({
  state,
  project,
  providers,
  analysis,
  onCloseWizard,
}: {
  state: WizardState;
  project: WizardProject;
  providers: Provider[];
  analysis: RepoAnalysis | null;
  /** The teardown link must not navigate behind an open modal. */
  onCloseWizard: () => void;
}) {
  const provider = providers.find((p) => p.id === state.selectedProviderId);
  const cloud = provider ? PROVIDER_META[provider.provider]?.name ?? provider.provider : "";
  const region = PROVIDER_REGIONS[state.selectedProvider]?.find((r) => r.id === state.tofuRegion);
  const plan = getPlans(
    state.selectedProvider,
    state.environment,
    state.servicesModes,
    project.sourceType === "template" ? project.template : undefined,
  )[state.selectedPlan];
  const target = TARGET[state.deployStrategy];
  const isStatic = state.deployStrategy === "static";
  const isCompose = state.deployStrategy === "compose";
  const external = Object.entries(state.servicesModes)
    .filter(([, mode]) => mode === "external")
    .map(([type]) => type);
  // Infrastructure is provisioned once. Until it is released, a redeploy reuses
  // it — the machine for a server deploy, the bucket and distribution for a
  // static one — so the provider and region on this screen describe what exists
  // and cannot be changed from here. Static is included: its bucket has a region
  // too, and a changed one would build a second bucket beside the first.
  const infraIsLive = project.infraState === "live";

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-text-secondary">
        Settings from your last deploy of{" "}
        <span className="font-medium text-text">{project.repository.replace(/^https?:\/\/[^/]+\//, "")}</span> on{" "}
        <span className="font-medium text-text">{project.branch || "main"}</span>.
      </p>

      <dl className="divide-y divide-border rounded-lg border border-border bg-card/40">
        <Row label="Provider">
          {provider ? (
            <>
              {cloud}
              {provider.label && provider.label !== cloud && (
                <span className="text-text-muted"> · {provider.label}</span>
              )}
            </>
          ) : (
            <span className="text-text-muted">Not selected</span>
          )}
        </Row>

        <Row label="Target">
          <span className="inline-flex items-center gap-1.5">
            <target.Icon className="size-3.5 shrink-0 text-text-secondary" aria-hidden="true" />
            {target.label}
          </span>
        </Row>

        {isCompose && (
          <Row label="Compose file">
            <span className="break-all">{state.compose.path || "detected on deploy"}</span>
          </Row>
        )}

        {isCompose && (
          <Row label="Public service">
            {state.compose.entryService ? (
              <>
                {state.compose.entryService}
                {state.compose.entryPort ? (
                  <span className="text-text-muted"> · port {state.compose.entryPort}</span>
                ) : (
                  <span className="text-warning-ink"> · no port, so no domain is attached</span>
                )}
              </>
            ) : (
              <span className="text-text-muted">None — the stack runs with no public address</span>
            )}
          </Row>
        )}

        {/* The choice only exists when the repository ships a Dockerfile; with
            none, the platform builds the image and there is nothing to report. */}
        {analysis?.hasDocker && !isCompose && (
          <Row label="Build">
            {state.useRepoDockerfile ? "Your repository Dockerfile" : "Built for you by the platform"}
          </Row>
        )}

        <Row label="Environment">
          <span className="capitalize">{state.environment}</span>
        </Row>

        {/* Shown for a static deploy too: it is where the origin bucket lives,
            not where the site is served from. */}
        <Row label="Region">
          {region ? (
            <>
              {region.flag} {region.name}
              <span className="text-text-muted"> · {region.id}</span>
              {isStatic && <span className="text-text-muted"> · storage bucket</span>}
            </>
          ) : (
            <span className="text-text-muted">{state.tofuRegion || "Provider default"}</span>
          )}
        </Row>

        {!isStatic && plan && (
          <Row label="Plan">
            {plan.label}
            <span className="text-text-muted">
              {" · "}
              {plan.instance} · {plan.monthlyPrice}
            </span>
          </Row>
        )}

        {external.length > 0 && (
          <Row label="External services">
            <span className="capitalize">{external.join(", ")}</span>
            <span className="text-text-muted"> · you provide these, Dockier provisions nothing</span>
          </Row>
        )}
      </dl>

      {infraIsLive && (
        <InfraLockNote
          projectId={project.id}
          onNavigate={onCloseWizard}
          variant={isStatic ? "static" : "server"}
        />
      )}

      {/* The counterpart: with nothing running, every answer above is live
          again. Said explicitly, because the locked state is what the user saw
          last time and silence would read as still locked. */}
      {project.infraState === "torn_down" && (
        <p className="text-xs/relaxed text-text-muted">
          This project has nothing running right now — its infrastructure was torn down. Everything
          above applies to the next deploy, which creates it again.
        </p>
      )}

      {isStatic && !infraIsLive && (
        <p className="text-xs/relaxed text-text-muted">
          Your site is built from source and uploaded to object storage behind a CDN, so no server
          and no instance size apply.
        </p>
      )}
    </div>
  );
}
