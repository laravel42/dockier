import { describe, expect, it } from "vitest";
import { restoreDeployChoices, toSavedDeployChoices } from "@/components/DeployWizard/savedChoices";
import { INITIAL_WIZARD_STATE } from "@/components/DeployWizard/constants";
import type { WizardState } from "@/components/DeployWizard/types";

/**
 * The wizard reopens on the last deploy's answers. Everything restored is also
 * sent to the pipeline on the next deploy, so a value that is no longer valid
 * — a deleted provider, a region from another cloud, a plan tier this project
 * cannot have — has to be dropped rather than preselected.
 */
const providers = [
  { id: "p-aws", provider: "aws", label: "AWS" },
  { id: "p-gcp", provider: "gcp", label: "Google Cloud" },
];

const state = (over: Partial<WizardState> = {}): WizardState => ({ ...INITIAL_WIZARD_STATE, ...over });

describe("toSavedDeployChoices", () => {
  it("keeps only the service modes the user overrode", () => {
    const saved = toSavedDeployChoices(
      state({
        servicesModes: { database: "external", cache: "vps" },
        manualServiceOverrides: ["database"],
      }),
      "balanced",
    );
    // `cache` stays detected: pinning a detection result would keep answering
    // with it after the repository's env vars changed.
    expect(saved.serviceModes).toEqual({ database: "external" });
    expect(saved.planTier).toBe("balanced");
  });

  it("omits an empty region rather than storing one", () => {
    expect(toSavedDeployChoices(state({ tofuRegion: "" })).region).toBeUndefined();
  });
});

describe("restoreDeployChoices", () => {
  it("restores the whole wizard from the last deploy", () => {
    const restored = restoreDeployChoices(
      {
        compose: { path: "deploy/docker-compose.yml", entryService: "web", entryPort: 8080 },
        deploy: {
          provider: "gcp",
          providerId: "p-gcp",
          strategy: "compose",
          environment: "staging",
          region: "europe-west1",
          planTier: "performance",
          useRepoDockerfile: false,
          serviceModes: { database: "external" },
        },
      },
      providers,
    );

    expect(restored).toMatchObject({
      selectedProvider: "gcp",
      selectedProviderId: "p-gcp",
      tofuRegion: "europe-west1",
      deployStrategy: "compose",
      environment: "staging",
      useRepoDockerfile: false,
      selectedPlan: 2,
      servicesModes: { database: "external" },
      compose: { path: "deploy/docker-compose.yml", entryService: "web", entryPort: 8080 },
    });
    // A restored mode is the user's own choice, so env-var detection must not
    // overwrite it on this run either.
    expect(restored.manualServiceOverrides).toEqual(["database"]);
  });

  it("falls back to another credential for the same cloud when the saved one is gone", () => {
    const restored = restoreDeployChoices(
      { deploy: { provider: "aws", providerId: "deleted", region: "eu-west-1" } },
      providers,
    );
    expect(restored.selectedProviderId).toBe("p-aws");
    expect(restored.tofuRegion).toBe("eu-west-1");
  });

  it("drops the provider and its region when that cloud is gone too", () => {
    const restored = restoreDeployChoices(
      { deploy: { provider: "azure", providerId: "deleted", region: "eu-west-1", environment: "staging" } },
      providers,
    );
    expect(restored.selectedProviderId).toBeUndefined();
    expect(restored.tofuRegion).toBeUndefined();
    // Choices that do not depend on the provider still come back.
    expect(restored.environment).toBe("staging");
  });

  it("replaces a region the restored provider does not have", () => {
    const restored = restoreDeployChoices(
      { deploy: { providerId: "p-gcp", region: "eu-west-1" } }, // an AWS region
      providers,
    );
    expect(restored.selectedProviderId).toBe("p-gcp");
    expect(restored.tofuRegion).toBe("us-central1");
  });

  it("drops a plan tier this project is not offered", () => {
    // WordPress staging filters out the smallest plan.
    const restored = restoreDeployChoices(
      { deploy: { providerId: "p-aws", environment: "staging", planTier: "value" } },
      providers,
      "wordpress",
    );
    expect(restored.selectedPlan).toBeUndefined();
  });

  it("returns nothing for a project that has never deployed", () => {
    expect(restoreDeployChoices(undefined, providers)).toEqual({});
    expect(restoreDeployChoices({}, providers)).toEqual({});
  });
});
