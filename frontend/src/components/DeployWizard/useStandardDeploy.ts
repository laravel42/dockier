/**
 * Standard Deploy Hook
 *
 * Manages the standard deployment path (create deployment record + poll status).
 * With the Dokploy pipeline, deployment parameters are simplified — the backend
 * handles build type detection and image building internally.
 */

import { useRef, useCallback } from "react";
import { deployApi, projectsApi } from "@/services/api";
import type { WizardState, RepoAnalysis, WizardProject } from "./types";
import type { ProjectSettings, SavedDeployChoices } from "@/types";

interface StandardDeployParams {
  state: WizardState;
  project: WizardProject;
  analysis: RepoAnalysis | null;
  repo: string;
  instanceType?: string;
  /** The wizard's answers, stored on the project so the next run opens on them. */
  savedChoices?: SavedDeployChoices;
  onStateUpdate: (updater: (prev: WizardState) => WizardState) => void;
  onError: (msg: string) => void;
  onComplete?: () => void;
}

export function useStandardDeploy() {
  const pollRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Bumped by every start and cleanup. A run may only write state while it is the
   *  current one: a status request in flight when the user cancelled used to land
   *  afterwards and put the wizard back to "deploying", with no poll left to fix it. */
  const runRef = useRef(0);

  const cleanup = useCallback(() => {
    runRef.current += 1;
    if (pollRef.current) {
      clearTimeout(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  const start = useCallback(async ({
    state,
    project,
    analysis,
    repo,
    instanceType,
    savedChoices,
    onStateUpdate,
    onError,
    onComplete,
  }: StandardDeployParams) => {
    const run = ++runRef.current;
    const isCurrent = () => run === runRef.current;

    // Persist the compose choices BEFORE creating the deployment: the pipeline
    // reads them from project settings rather than the deploy request, so they
    // survive a redeploy and a rollback and stay editable afterwards. Creating
    // the deployment first risks the worker picking it up before they land.
    const isCompose = state.deployStrategy === "compose" && Boolean(state.compose.path);
    // The backend merges `settings` into the stored ones, so only these keys are sent.
    const settings: ProjectSettings = {
      ...(savedChoices ? { deploy: savedChoices } : {}),
      ...(isCompose
        ? {
            compose: {
              path: state.compose.path,
              entryService: state.compose.entryService,
              entryPort: state.compose.entryPort,
            },
          }
        : {}),
    };
    if (Object.keys(settings).length > 0) {
      try {
        await projectsApi.update(project.id, { settings });
      } catch (err) {
        // The compose block is load-bearing, so a failed write has to stop the
        // deploy. The remembered wizard answers are a convenience: failing a
        // deploy over them would be worse than asking the questions again.
        if (isCompose) throw err;
        console.warn("[deploy] Could not save the wizard's choices for next time:", err);
      }
    }

    const deployment = await deployApi.createDeployment({
      providerId: state.selectedProviderId,
      gitConnectionId: project.connectionId,
      projectId: project.id,
      repo,
      branch: project.branch || "main",
      techStack: analysis?.techStack.map(t => t.name) || [],
      primaryLanguage: analysis?.primaryLanguage || "",
      deployStrategy: state.deployStrategy,
      // Only meaningful when the repo actually has a Dockerfile; otherwise leave
      // it unset so the backend keeps choosing the builder on its own. Sent as
      // `buildMethod` because that column is persisted and reused by
      // redeploy/rollback, so the choice survives beyond this wizard run.
      buildMethod: analysis?.hasDocker ? (state.useRepoDockerfile ? "dockerfile" : "railpack") : undefined,
      instanceType,
      region: state.tofuRegion || undefined,
      templateId: project.sourceType === "template" ? project.template : undefined,
      services: analysis?.detectedServices?.length
        ? analysis.detectedServices.map(svc => ({ type: svc.type, name: svc.name, mode: state.servicesModes[svc.type] || "vps" as const }))
        : undefined,
    });

    // Closed (or reopened) while creating: the deployment runs anyway, but it is no
    // longer this wizard's to follow.
    if (!isCurrent()) return;
    onStateUpdate(prev => ({ ...prev, deploymentId: deployment.id }));

    // Poll deployment status
    const poll = async () => {
      if (!isCurrent()) return;
      try {
        const d = await deployApi.getDeployment(deployment.id);
        if (!isCurrent()) return;
        onStateUpdate(prev => ({
          ...prev,
          deployStatus: d.status,
          deployLogs: d.logs ? d.logs.split("\n").filter(Boolean) : prev.deployLogs,
          deployAppUrl: d.appUrl || prev.deployAppUrl,
        }));

        if (d.status === "success" || d.status === "failed" || d.status === "cancelled") {
          // A cancel is the user's own action: terminal, but not an error, so
          // it is not pushed into the danger-toned error banner.
          if (d.status === "failed") onError("Deployment failed. Check logs for details.");
          onComplete?.();
          return;
        }

        pollRef.current = setTimeout(poll, 1500);
      } catch (err) {
        console.warn("[deploy] Status poll error:", err);
        if (isCurrent()) pollRef.current = setTimeout(poll, 2000);
      }
    };

    pollRef.current = setTimeout(poll, 1000);
  }, []);

  return { start, cleanup };
}
