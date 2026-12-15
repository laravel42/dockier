import { useId } from "react";
import { Link } from "react-router-dom";
import type { WizardState, Provider } from "../types";
import { PROVIDER_META } from "../constants";
import { CircleCheckIcon } from "lucide-react";
import DevIcon from "@/components/DevIcon";
import { hasDevIcon } from "@/data/devicons";
import InfraLockNote from "./InfraLockNote";

/** Cloud-provider slug → the devicon we ship (PROVIDER_META's own slug is broken). */
const PROVIDER_ICON: Record<string, string> = { aws: "aws", gcp: "googlecloud" };

export default function StepProvider({ state, providers, locked, projectId, onCloseWizard, onChange }: {
  state: WizardState;
  providers: Provider[];
  /**
   * Infrastructure is live, so the provider cannot change: the pipeline reuses
   * the existing server and would deploy to the old cloud while the deployment
   * row recorded the new one. See InfraLockNote.
   */
  locked?: boolean;
  projectId: string;
  onCloseWizard: () => void;
  onChange: (provider: string, providerId: string) => void;
}) {
  const fid = useId();
  const slugs = Object.keys(PROVIDER_META);
  const accountsFor = (slug: string) => providers.filter((p) => p.provider === slug);
  const selectedAccounts = accountsFor(state.selectedProvider);
  // Locked: the alternatives are not choices, so they are not shown. Only what
  // is running, stated as a fact — the same treatment the Target step gives a
  // server-only repository.
  const shownSlugs = locked ? slugs.filter((slug) => slug === state.selectedProvider) : slugs;
  const shownAccounts = locked
    ? selectedAccounts.filter((p) => p.id === state.selectedProviderId)
    : selectedAccounts;

  return (
    <div className="flex flex-col gap-6">
      {/* Full width and above both columns: the lock applies to the provider
          AND the account, so it is not a caption for one of them. It leads for
          the same reason as on the Plan step — the user came here to change
          something, and this is the answer to why they cannot. */}
      {locked && (
        /* Deliberately not "your server": the same lock applies to a static
           site, whose infrastructure is a bucket and a CDN. */
        <InfraLockNote projectId={projectId} onNavigate={onCloseWizard}>
          This project&apos;s infrastructure already runs on this account and a redeploy reuses it,
          so switching cloud here would leave it running and billing while the new one is built
          elsewhere.
        </InfraLockNote>
      )}

      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
      {/* ── Provider ─────────────────────────────────────────────── */}
      <div>
        <p className="mb-3 text-sm text-text-secondary">Cloud provider</p>
        <div className="flex flex-col gap-2">
          {shownSlugs.map((slug) => {
            const meta = PROVIDER_META[slug];
            const accounts = accountsFor(slug);
            const connected = accounts.length > 0;
            const selected = state.selectedProvider === slug;
            const iconSlug = PROVIDER_ICON[slug];

            const logo = iconSlug && hasDevIcon(iconSlug) ? (
              <span className={`grid size-9 shrink-0 place-items-center rounded-lg bg-secondary-50 ${connected ? "" : "opacity-50 grayscale"}`}>
                <DevIcon src={iconSlug} className="size-5" />
              </span>
            ) : (
              <span className={`grid size-9 shrink-0 place-items-center rounded-lg text-xs font-bold text-white ${meta.color} ${connected ? "" : "opacity-50"}`}>
                {meta.name.slice(0, 2).toUpperCase()}
              </span>
            );

            if (!connected) {
              return (
                <div key={slug} className="flex items-center gap-3 rounded-xl border border-border/60 bg-card/40 px-3 py-2.5">
                  {logo}
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium text-text-muted">{meta.name}</p>
                    <p className="text-xs text-text-muted/70">Not connected</p>
                  </div>
                  <Link to="/settings" className="shrink-0 text-xs font-medium text-primary-500 transition-colors hover:text-primary-400">
                    Connect →
                  </Link>
                </div>
              );
            }

            return (
              <button
                key={slug}
                type="button"
                disabled={locked}
                aria-pressed={selected}
                onClick={() => onChange(slug, accounts[0].id)}
                className={`flex items-center gap-3 rounded-xl border-2 px-3 py-2.5 text-left transition-all ${
                  selected
                    ? "border-primary-500 bg-primary/10"
                    : "border-border bg-card hover:border-primary-300 hover:bg-card/60"
                }`}
              >
                {logo}
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-text">{meta.name}</p>
                  {/* The account count is a measure of choice, and locked there
                      is none — "2 accounts" beside a single offered account read
                      as a second option that is simply missing. */}
                  <p className="text-xs text-text-muted">
                    {locked ? "In use" : `${accounts.length} account${accounts.length === 1 ? "" : "s"}`}
                  </p>
                </div>
                {selected && <CircleCheckIcon className="size-4 shrink-0 text-primary-500" />}
              </button>
            );
          })}
        </div>
        {!locked && (
          <p className="mt-3 text-xs text-text-muted">
            A provider must be connected in Settings before you can deploy to it.
          </p>
        )}
      </div>

      {/* ── Account ──────────────────────────────────────────────── */}
      <div className="flex flex-col">
        <p className="mb-3 text-sm text-text-secondary">Account</p>
        {state.selectedProvider && shownAccounts.length > 0 ? (
          <div role="radiogroup" aria-labelledby={`${fid}-acct`} className="flex flex-col gap-1.5">
            <span id={`${fid}-acct`} className="sr-only">Select account</span>
            {shownAccounts.map((p) => {
              const active = state.selectedProviderId === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  role="radio"
                  disabled={locked}
                  aria-checked={active}
                  onClick={() => onChange(state.selectedProvider, p.id)}
                  className={`flex items-center gap-3 rounded-lg border-2 px-3 py-2.5 text-left transition-all ${
                    active
                      ? "border-primary-500 bg-primary/10"
                      : "border-border bg-card hover:border-primary-300 hover:bg-card/60"
                  }`}
                >
                  <span className={`size-2 shrink-0 rounded-full ${active ? "bg-primary-500" : "bg-border"}`} />
                  <div className="min-w-0 flex-1">
                    <span className="text-sm font-medium text-text">{p.label}</span>
                    <span className="ml-2 text-xs text-text-muted">({p.id.slice(0, 8)}…)</span>
                  </div>
                  {active && <CircleCheckIcon className="size-4 shrink-0 text-primary-500" />}
                </button>
              );
            })}
          </div>
        ) : (
          <div className="flex flex-1 items-center justify-center rounded-xl border border-dashed border-border/60 px-4 py-10 text-center text-sm text-text-muted">
            Select a connected provider to choose an account.
          </div>
        )}
      </div>
      </div>
    </div>
  );
}
