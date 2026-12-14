import { useState } from "react";
import { projectsApi, type PushToDeploySetup } from "@/services/projects";
import type { Project } from "@/types";
import { useSaveAction } from "@/hooks/useSaveAction";
import { useOptimisticToggle } from "@/hooks/useOptimisticToggle";
import { useAsyncData } from "@/hooks/useAsyncData";
import { useToast } from "@/context/useToast";
import Button from "@/components/ui/Button";
import CodeEditor from "@/components/CodeEditor";
import { getDefaultDeployScript } from "@/config/frameworks";
import { SectionTitle, SettingsRow, CopyableField } from "./shared";
import SettingsCard from "./SettingsCard";
import ToggleSwitch from "@/components/ui/ToggleSwitch";
import { Input } from "@/components/ui/Input";

interface Props {
  project: Project;
  canManage: boolean;
  onProjectUpdate?: (project: Project) => void;
}

export default function DeploymentsSection({ project, canManage, onProjectUpdate }: Props) {
  const toast = useToast();

  // Enabling push-to-deploy registers a webhook on the git provider, so the
  // state comes from its own endpoint rather than from `project.settings`:
  // only the backend knows whether registration succeeded and which URL (if
  // any) the user still has to paste in.
  const { data: pushSetup, setData: setPushSetup } = useAsyncData<PushToDeploySetup>(
    () => projectsApi.getPushToDeploy(project.id),
    [project.id],
    { enabled: canManage },
  );

  const [pushToDeploy, togglePushToDeploy] = useOptimisticToggle(
    pushSetup?.pushToDeploy ?? ((project.settings?.pushToDeploy as boolean) ?? false),
    async (enabled) => {
      if (enabled) {
        setPushSetup(await projectsApi.enablePushToDeploy(project.id));
      } else {
        const result = await projectsApi.disablePushToDeploy(project.id);
        if (!result.removedWebhook && result.reason) {
          toast.info(`Push-to-deploy is off. The provider webhook could not be removed: ${result.reason}`);
        }
        setPushSetup(await projectsApi.getPushToDeploy(project.id));
      }
      // The toggle also lives on project.settings, which other views read.
      onProjectUpdate?.(await projectsApi.get(project.id));
    },
    { errorFallback: "Failed to update push-to-deploy setting" },
  );

  const { saving: rotating, save: rotateHook } = useSaveAction(
    async () => {
      setPushSetup(await projectsApi.enablePushToDeploy(project.id, true));
      toast.success("A new deploy hook URL has been issued. The previous one no longer works.");
    },
    { errorFallback: "Failed to rotate the deploy hook" },
  );
  /**
   * What the project actually has stored, which is what Save compares against.
   * The platform template below is only a suggestion to start from: seeding
   * BOTH the editor and the comparison with it made `hasScriptChanges` false, so
   * the user read a full Laravel script — `php artisan migrate --force` included
   * — with Save disabled, while `settings.deployScript` was empty and the deploy
   * log said "no migration command is configured — migrations did NOT run".
   *
   * `null` means never configured and is NOT the same as a stored empty string,
   * which is a deliberate "run nothing": conflating them (a truthiness check)
   * puts the template back in front of someone who cleared it on purpose.
   */
  const rawStoredScript = project.settings?.deployScript;
  const storedScript = typeof rawStoredScript === "string" ? rawStoredScript : null;
  const suggestedScript = getDefaultDeployScript(project.platform ?? "other");

  const [deployScript, setDeployScript] = useState(storedScript ?? suggestedScript);
  const hasScriptChanges = deployScript !== (storedScript ?? "");

  const { saving, saved, save: handleSaveScript } = useSaveAction(
    async () => {
      const updated = await projectsApi.update(project.id, { settings: { deployScript } });
      onProjectUpdate?.(updated);
    },
    { errorFallback: "Failed to save deploy script" },
  );

  const apiBase = import.meta.env.VITE_API_BASE || window.location.origin;
  /**
   * The backend returns an absolute URL when it knows its own public address
   * (`API_PUBLIC_URL`) and a bare path otherwise. Only the absolute form is
   * reachable by a provider — prefixing a path with this browser's API base is
   * for local development, where it yields a URL that curl can call.
   */
  const displayHookUrl = (url: string) => (url.startsWith("/") ? `${apiBase}${url}` : url);
  // Fallback for a viewer without project:manage, who cannot read the token.
  const storedHookToken = project.settings?.deployHookToken;
  const hookToken = typeof storedHookToken === "string" && storedHookToken ? storedHookToken : project.id.slice(0, 8);
  const deployHookUrl = pushSetup
    ? displayHookUrl(pushSetup.hookUrl)
    : `${apiBase}/projects/${project.id}/deploy/hook?token=${encodeURIComponent(hookToken)}`;
  const registration = pushSetup?.registration;
  const autoRegistered = registration?.status === "registered";

  // Health checks
  const [healthCheckEnabled, toggleHealthCheck] = useOptimisticToggle(
    (project.settings?.healthCheckEnabled as boolean) ?? false,
    async (enabled) => {
      const updated = await projectsApi.update(project.id, { settings: { healthCheckEnabled: enabled } });
      onProjectUpdate?.(updated);
    },
    { errorFallback: "Failed to update health check setting" },
  );

  const [healthCheckUrl, setHealthCheckUrl] = useState(
    (project.settings?.healthCheckUrl as string) ?? "",
  );
  const originalHealthCheckUrl = (project.settings?.healthCheckUrl as string) ?? "";
  const hasHealthCheckUrlChanges = healthCheckUrl !== originalHealthCheckUrl;

  const { saving: savingHealthCheck, saved: savedHealthCheck, save: handleSaveHealthCheckUrl } = useSaveAction(
    async () => {
      const updated = await projectsApi.update(project.id, { settings: { healthCheckUrl } });
      onProjectUpdate?.(updated);
    },
    { errorFallback: "Failed to save health check URL" },
  );

  return (
    <div className="flex flex-col gap-6">
      <SectionTitle
        title="Deploy"
        description="Manage build and deployment settings."
      />

      {/* Push to deploy */}
      <SettingsCard>
        <SettingsRow
          label="Push to deploy"
          description={`Deploy the ${project.branch || "main"} branch whenever it is pushed. Dockier adds the webhook to your repository; pushes to other branches and tags are ignored.`}
          border={pushToDeploy}
        >
          <ToggleSwitch checked={pushToDeploy} onChange={togglePushToDeploy} disabled={!canManage} />
        </SettingsRow>
        {pushToDeploy && (
          <div className="border-t border-border px-4 py-3 space-y-3">
            {pushSetup && !pushSetup.canDeploy && (
              <p className="text-xs text-warning-500">
                This project has no deployment yet. A push will be received but cannot deploy until you
                deploy once from the Deploy tab — the push reuses that deployment's configuration.
              </p>
            )}

            {autoRegistered ? (
              <p className="text-xs text-text-muted">
                Webhook registered on{" "}
                <span className="text-text">{registration?.provider === "github" ? "GitHub" : "GitLab"}</span>.
                Nothing else to configure; turning this off removes it again.
              </p>
            ) : (
              <>
                <p className="text-xs text-text-muted">
                  {registration?.reason
                    ? `Dockier could not add the webhook for you (${registration.reason}). Add this URL in your Git provider instead:`
                    : "Add this URL as a push webhook in your Git provider:"}
                </p>
                <code className="block text-xs text-text-muted font-mono break-all select-all bg-secondary-50 px-2 py-1 rounded border border-border">
                  {deployHookUrl}
                </code>
                <p className="text-xs text-text-muted">
                  On GitHub, set the content type to <code className="text-xs">application/json</code> and send
                  the push event only. The URL contains a secret — treat it like a password.
                </p>
              </>
            )}

            {canManage && (
              <Button variant="ghost" size="sm" onClick={() => void rotateHook()} loading={rotating}>
                {autoRegistered ? "Re-register webhook" : "Issue a new URL"}
              </Button>
            )}
          </div>
        )}
      </SettingsCard>

      {/* Deploy script */}
      <SettingsCard padded>
        <div className="mb-3">
          <p className="text-sm font-semibold text-text">Deploy script</p>
          <p className="text-xs text-text-muted mt-0.5">
            Commands that run inside the container after deployment. These execute after the container starts and is healthy.
          </p>
          {storedScript === null && (
            <p className="text-xs text-warning-500 mt-1.5">
              Nothing is stored for this project, so no commands run after a deploy — database migrations
              included. What you see below is a suggested starting point for {project.platform ?? "this stack"}; save it to make it run.
            </p>
          )}
        </div>

        <CodeEditor
          value={deployScript}
          onChange={setDeployScript}
          language="shell"
          readOnly={!canManage}
          height="auto"
        />

        <div className="mt-3 flex items-center justify-between">
          <p className="text-xs text-text-muted">
            <code className="rounded border border-border/50 bg-background px-1.5 py-0.5 text-xs font-mono">.env</code> variables are automatically available in your deployment script.
          </p>
          {canManage && hasScriptChanges && (
            <div className="flex items-center gap-3">
              {/* Back to what is stored, which for a project with nothing stored is empty. */}
              <Button variant="ghost" size="sm" onClick={() => setDeployScript(storedScript ?? "")}>
                Reset
              </Button>
              <Button variant="primary" size="sm" onClick={() => void handleSaveScript()} loading={saving}>
                Save
              </Button>
              {saved && <span className="text-xs text-success-500 font-medium">Saved</span>}
            </div>
          )}
        </div>
      </SettingsCard>

      {/* Deploy hook */}
      <SettingsCard padded>
        <div className="mb-3">
          <p className="text-sm font-semibold text-text">Deploy hook</p>
          <p className="text-xs text-text-muted mt-0.5">
            To deploy from a CI service, have it POST to the URL below. It carries its own token, so it
            works whether or not push-to-deploy is on, and a call with no push payload deploys the
            project's configured branch.
          </p>
        </div>
        <CopyableField value={deployHookUrl} />
      </SettingsCard>

      {/* Health checks */}
      <SettingsCard>
        <SettingsRow
          label="Health checks"
          description="After deploying, Dockier will ping a URL in your application to ensure it is still available."
          border={healthCheckEnabled}
        >
          <ToggleSwitch checked={healthCheckEnabled} onChange={toggleHealthCheck} disabled={!canManage} />
        </SettingsRow>
        {healthCheckEnabled && (
          <div className="border-t border-border px-4 py-3">
            <p className="text-xs font-medium text-text-muted mb-1.5">Health check URL</p>
            <p className="text-xs text-text-muted mb-2">
              The URL that will be pinged after a deployment is finished.
            </p>
            <Input
              value={healthCheckUrl}
              onChange={(e) => setHealthCheckUrl(e.target.value)}
              placeholder="https://your-app.example.com"
              disabled={!canManage}
            />
            {canManage && hasHealthCheckUrlChanges && (
              <div className="mt-3 flex items-center justify-end gap-3">
                <Button variant="ghost" size="sm" onClick={() => setHealthCheckUrl(originalHealthCheckUrl)}>
                  Reset
                </Button>
                <Button variant="primary" size="sm" onClick={() => void handleSaveHealthCheckUrl()} loading={savingHealthCheck}>
                  Save
                </Button>
                {savedHealthCheck && <span className="text-xs text-success-500 font-medium">Saved</span>}
              </div>
            )}
          </div>
        )}
      </SettingsCard>

      {/* Keys */}
      <SettingsCard padded>
        <div className="mb-3">
          <p className="text-sm font-semibold text-text">Keys</p>
          <p className="text-xs text-text-muted mt-0.5">Your project's public SSH keys.</p>
        </div>

        <div>
          <span className="mb-1 block text-xs font-medium text-text-muted">Site public key</span>
          <p className="text-xs text-text-muted mb-2">
            Typically, this key will automatically be added to GitHub, GitLab. However, if you need to add it to a source control service manually, you may copy it from here.
          </p>
          <CopyableField value={`ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI... dockier@${project.name}`} />
        </div>
      </SettingsCard>
    </div>
  );
}
