import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import StepEnvironment from "@/components/DeployWizard/steps/StepEnvironment";
import StepProvider from "@/components/DeployWizard/steps/StepProvider";
import { INITIAL_WIZARD_STATE } from "@/components/DeployWizard/constants";
import type { WizardState } from "@/components/DeployWizard/types";

/**
 * While a server is running, the region and the machine size are a read-out of
 * what that machine is — the pipeline reuses the box and never compares them
 * against it, so a pick the wizard accepts is a pick the deploy ignores. The
 * lock exists so the wizard cannot accept an answer it will not honour, which
 * means: nothing clickable, and the reason on screen.
 */
const state = (over: Partial<WizardState> = {}): WizardState => ({
  ...INITIAL_WIZARD_STATE,
  selectedProvider: "aws",
  selectedProviderId: "p-aws",
  tofuRegion: "eu-west-1",
  selectedPlan: 1,
  ...over,
});

const providers = [
  { id: "p-aws", provider: "aws", label: "Acme production" },
  { id: "p-aws-2", provider: "aws", label: "Acme staging" },
  { id: "p-gcp", provider: "gcp", label: "Acme GCP" },
];

const renderPlan = (locked: boolean) =>
  render(
    <MemoryRouter>
      <StepEnvironment
        state={state()}
        locked={locked}
        projectId="proj-1"
        onCloseWizard={vi.fn()}
        onChange={vi.fn()}
        onRegionChange={vi.fn()}
      />
    </MemoryRouter>,
  );

describe("deploy wizard — infrastructure lock", () => {
  it("offers nothing to click on the Plan step, and says why", () => {
    renderPlan(true);

    // One environment, one region, one plan — what is running, not a choice.
    expect(screen.getByRole("button", { name: /Production/ })).toBeDisabled();
    expect(screen.queryByRole("button", { name: /Staging/ })).toBeNull();
    const regions = screen.getAllByRole("button", { name: /eu-west|us-east|Europe|US East/ });
    expect(regions).toHaveLength(1);
    expect(regions[0]).toBeDisabled();
    expect(screen.getByText("Current plan")).toBeTruthy();
    expect(screen.getByRole("link", { name: /Tear down the infrastructure/ })).toHaveAttribute(
      "href",
      "/projects/proj-1?tab=settingsGeneral",
    );
  });

  it("offers every region and plan once nothing is running", () => {
    renderPlan(false);

    expect(screen.getByRole("button", { name: /Staging/ })).toBeEnabled();
    expect(screen.getAllByRole("button", { name: /eu-west-1/ })[0]).toBeEnabled();
    expect(screen.getByText("Deployment Plans")).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Tear down/ })).toBeNull();
  });

  it("still offers the region for a static deploy, which has no plan to size", () => {
    // The region is the origin bucket's home, so it is a real choice even though
    // the site is served from the edge — the pipeline reads it now.
    render(
      <MemoryRouter>
        <StepEnvironment
          state={state({ deployStrategy: "static" })}
          projectId="proj-1"
          onCloseWizard={vi.fn()}
          onChange={vi.fn()}
          onRegionChange={vi.fn()}
        />
      </MemoryRouter>,
    );

    expect(screen.getAllByRole("button", { name: /eu-west-1/ })[0]).toBeEnabled();
    expect(screen.queryByText("Deployment Plans")).toBeNull();
  });

  it("hides the other clouds and accounts while one is in use", () => {
    render(
      <MemoryRouter>
        <StepProvider
          state={state()}
          providers={providers}
          locked
          projectId="proj-1"
          onCloseWizard={vi.fn()}
          onChange={vi.fn()}
        />
      </MemoryRouter>,
    );

    expect(screen.queryByText("Google Cloud")).toBeNull();
    expect(screen.getByText("Acme production")).toBeTruthy();
    // The second AWS credential is not an option either: the server is attached
    // to the one it was provisioned with.
    expect(screen.queryByText("Acme staging")).toBeNull();
  });
});
