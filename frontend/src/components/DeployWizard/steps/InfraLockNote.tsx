/**
 * Why the provider and the region cannot be changed right now.
 *
 * Both pipelines reuse what a project already has and never compare these
 * against it: `stageProvisionServer` keeps the VM for as long as it is alive,
 * and a static deploy republishes to the bucket and distribution that exist.
 * So a different region or cloud picked here does not move anything — it builds
 * a second set beside the first, which keeps running and billing. Letting the
 * user pick one anyway is the worst version of that: the wizard accepting an
 * answer it will not honour.
 *
 * Locked while infrastructure is live, with the way out named. Everything else
 * in the wizard — the deploy target, how the image is built, the compose file
 * and its public service, which services the user provides — does apply to the
 * next deploy and stays editable, which is why this covers a few fields rather
 * than the whole screen.
 */
import type { ReactNode } from "react";
import { Link } from "react-router-dom";

/** What the project has running, since the lock reads differently for each. */
const LEAD: Record<"server" | "static", string> = {
  server:
    "Your server is already running, so the provider, region and machine size cannot change here — a redeploy builds your app and restarts it on the machine that is already there.",
  static:
    "This site's storage bucket and CDN already exist, so the provider and region cannot change here — a redeploy republishes to the bucket that is already there.",
};

export default function InfraLockNote({
  projectId,
  onNavigate,
  variant = "server",
  children,
}: {
  projectId: string;
  /** Closes the wizard, so the link does not navigate behind an open modal. */
  onNavigate: () => void;
  variant?: "server" | "static";
  /** Overrides the lead sentence for a surface that needs its own wording. */
  children?: ReactNode;
}) {
  return (
    <p className="rounded-lg border border-info-line bg-info-surface px-3 py-2 text-xs/relaxed text-info-ink">
      {children ?? LEAD[variant]}{" "}
      <Link
        to={`/projects/${projectId}?tab=settingsGeneral`}
        onClick={onNavigate}
        className="font-medium underline underline-offset-2 hover:no-underline"
      >
        Tear down the infrastructure
      </Link>{" "}
      to release it, and the next deploy creates it again wherever you pick then.
    </p>
  );
}
