import { describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { RepoAnalysis, WizardProject } from "@/components/DeployWizard/types";

/**
 * Opening the wizard on the last deploy's answers.
 *
 * The analysis-driven defaults run in effects of their own and used to be the
 * only thing that set the target, so they would re-assert Docker Compose over a
 * project the user had deliberately deployed as a single container — on every
 * redeploy, with the wizard showing the switch as if it were their own choice.
 */
vi.mock("@/services/api", () => ({
  deployApi: { createDeployment: vi.fn(), getDeployment: vi.fn(), cancelDeployment: vi.fn() },
  projectsApi: { update: vi.fn() },
}));

const { useDeployWizard } = await import("@/components/DeployWizard/useDeployWizard");

const providers = [{ id: "p-aws", provider: "aws", label: "AWS" }];

/** A repo that ships a deployable compose file — the strongest default there is. */
const analysis = {
  techStack: [],
  deployOptions: [],
  detectedServices: [],
  repoSize: 0,
  primaryLanguage: "TypeScript",
  hasDocker: true,
  hasCi: false,
  compose: {
    candidates: [{ path: "docker-compose.yml", dir: ".", reason: "repository root" }],
    path: "docker-compose.yml",
    services: [],
    requiredVars: [],
    databases: [],
    declaresDatabase: false,
    problems: [],
    warnings: [],
  },
} as unknown as RepoAnalysis;

const project = (settings?: WizardProject["settings"]): WizardProject => ({
  id: "proj-1",
  name: "app",
  repository: "https://github.com/acme/app",
  branch: "main",
  connectionId: "conn-1",
  settings,
});

const open = (p: WizardProject) =>
  renderHook(() => useDeployWizard({ open: true, project: p, analysis, providers, onDeployComplete: undefined }));

describe("deploy wizard — reopening on the last deploy's choices", () => {
  it("keeps the saved target instead of re-defaulting to compose", async () => {
    const { result } = open(project({ deploy: { providerId: "p-aws", strategy: "vps", environment: "staging", region: "eu-west-2" } }));

    await waitFor(() => expect(result.current.state.selectedProviderId).toBe("p-aws"));
    expect(result.current.state.deployStrategy).toBe("vps");
    expect(result.current.state.environment).toBe("staging");
    expect(result.current.state.tofuRegion).toBe("eu-west-2");
  });

  it("still defaults a never-deployed project to the repo's compose stack", async () => {
    const { result } = open(project());

    await waitFor(() => expect(result.current.state.deployStrategy).toBe("compose"));
  });

  it("opens on the review screen, and the full flow once settings are changed", async () => {
    const { result } = open(project({ deploy: { providerId: "p-aws", strategy: "vps" } }));

    await waitFor(() => expect(result.current.reviewing).toBe(true));
    act(() => result.current.editReviewed());
    expect(result.current.reviewing).toBe(false);
    expect(result.current.step).toBe(0);
  });

  it("has nothing to review on a first deploy", async () => {
    const { result } = open(project());

    await waitFor(() => expect(result.current.state.selectedProviderId).toBe("p-aws"));
    expect(result.current.reviewing).toBe(false);
  });

  it("skips the review when the saved provider is gone and none can be defaulted", async () => {
    const { result } = renderHook(() =>
      useDeployWizard({
        open: true,
        project: project({ deploy: { providerId: "deleted", provider: "azure", strategy: "vps" } }),
        analysis,
        // Two clouds, so nothing is default-selected and Deploy would be a dead end.
        providers: [...providers, { id: "p-gcp", provider: "gcp", label: "GCP" }],
        onDeployComplete: undefined,
      }),
    );

    await waitFor(() => expect(result.current.state.deployStrategy).toBe("vps"));
    expect(result.current.reviewing).toBe(false);
  });
});
