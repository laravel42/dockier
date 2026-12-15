import type { DeployWizardProps } from "./types";
import { STEP, STEPS, PROVIDER_REGIONS } from "./constants";
import { useDeployWizard } from "./useDeployWizard";
import Modal from "../Modal";
import Button from "../ui/Button";
import Stepper from "./steps/Stepper";
import StepReview from "./steps/StepReview";
import StepProvider from "./steps/StepProvider";
import StepAnalysis from "./steps/StepAnalysis";
import StepTarget from "./steps/StepTarget";
import StepEnvironment from "./steps/StepEnvironment";
import StepDeploy from "./steps/StepDeploy";
import RocketIcon from "../icons/outlined/RocketIcon";
import { ArrowLeftIcon, ArrowRightIcon, RotateCwIcon, SlidersHorizontalIcon } from "lucide-react";

export default function DeployWizard({ open, onClose, project, analysis, analysisLoading, analysisError, providers, onDeployComplete }: DeployWizardProps) {
  const {
    step, direction, state, setState,
    deployError,
    canNext, handleNext, handleBack,
    reviewing, deployReviewed, editReviewed,
    startDeploy, cancelDeploy, cancellingDeploy,
    isDeploying,
  } = useDeployWizard({ open, project, analysis, analysisLoading, providers, onDeployComplete });

  // A running server fixes the provider, the region and the machine size: the
  // pipeline reuses it and never compares those against it, so offering them as
  // choices is offering an answer the deploy will not honour. They unlock when
  // the infrastructure is torn down. `torn_down` and `none` both mean nothing
  // is running; only `live` locks (a PARTIAL teardown leaves it `live` on
  // purpose, because resources may remain).
  const infraLocked = project.infraState === "live";

  return (
    // Closing mid-deploy is allowed: the pipeline is a pg-boss job, so closing
    // only stops the status poll and never cancels. StepDeploy links to
    // /deploy/:id so the run stays followable once the wizard is gone.
    <Modal
      open={open}
      onClose={onClose}
      title={step === STEP.DEPLOY ? "Deploying…" : "Deploy"}
      size="xl"
      fixedHeight
      scrollResetKey={reviewing ? "review" : step}
      // No stepper on the review screen: it is not one of the steps, and showing
      // the flow with step 1 lit would promise four screens the user is about to
      // skip.
      headerExtra={reviewing ? undefined : <Stepper current={step} steps={STEPS} />}
      footer={
        reviewing ? (
          <div className="flex items-center justify-end gap-2">
            <Button variant="outline" size="lg" onClick={editReviewed} iconLeft={<SlidersHorizontalIcon className="size-4" />}>
              Change settings
            </Button>
            {/* The deploy request carries the repository analysis (stack,
                services, build method), so deploying before it resolves would
                send less than the last deploy did. */}
            <Button variant="primary" size="lg" onClick={deployReviewed} loading={analysisLoading}>
              <RocketIcon />
              Deploy
            </Button>
          </div>
        ) : (
        <div className="flex items-center justify-between">
          <div>
            {step > STEP.PROVIDER && step <= STEP.DEPLOY && !isDeploying && (
              <Button
                variant="outline"
                size="lg"
                className="border-0 hover:bg-background! hover:opacity-90!"
                onClick={handleBack}
                iconLeft={<ArrowLeftIcon className="size-4" />}
              >
                Back
              </Button>
            )}
          </div>
          <div className="flex items-center gap-2">
            {isDeploying && (
              <button
                type="button"
                onClick={cancelDeploy}
                disabled={cancellingDeploy}
                className="h-10 px-4 text-sm font-medium text-warning-ink border border-warning-line rounded-(--radius-btn) hover:bg-warning-surface transition-colors disabled:opacity-50"
              >
                {cancellingDeploy ? "Cancelling…" : "Cancel Deploy"}
              </button>
            )}
            {step === STEP.DEPLOY && (
              <Button variant="outline" size="lg" onClick={onClose}>
                Close
              </Button>
            )}
            {step === STEP.DEPLOY && state.deployStatus === "failed" && (
              <Button variant="primary" size="lg" onClick={startDeploy} iconLeft={<RotateCwIcon className="size-4" />}>
                Retry
              </Button>
            )}
            {step < STEP.PLAN && !isDeploying && (
              <Button variant="primary" size="lg" onClick={handleNext} disabled={!canNext()}>
                Next
                <ArrowRightIcon className="size-4" />
              </Button>
            )}
            {step === STEP.PLAN && !isDeploying && (
              <Button variant="primary" size="lg" onClick={handleNext} disabled={!canNext()}>
                <RocketIcon />
                Deploy
              </Button>
            )}
          </div>
        </div>
        )
      }
    >
      {/* Keyed by step so each advance remounts and replays the directional
          slide-in; the direction decides which side it enters from. The review
          screen takes its own key so leaving it animates like any other
          advance. */}
      <div
        key={reviewing ? "review" : step}
        className={direction === "back" ? "wizard-step-back" : "wizard-step-forward"}
      >
      {reviewing && (
        <StepReview
          state={state}
          project={project}
          providers={providers}
          analysis={analysis}
          onCloseWizard={onClose}
        />
      )}
      {!reviewing && step === STEP.PROVIDER && (
        <StepProvider
          state={state}
          providers={providers}
          locked={infraLocked}
          projectId={project.id}
          onCloseWizard={onClose}
          onChange={(provider, providerId) => setState(prev => ({
            ...prev,
            selectedProvider: provider,
            selectedProviderId: providerId,
            tofuRegion: PROVIDER_REGIONS[provider]?.[0]?.id || "",
          }))}
        />
      )}
      {step === STEP.ANALYSIS && (
        <StepAnalysis
          state={state}
          analysis={analysis}
          analysisLoading={analysisLoading}
          analysisError={analysisError}
          detectionHints={state.envDetectionHints || {}}
          onDockerfileChoice={(useRepoDockerfile) => setState(prev => ({ ...prev, useRepoDockerfile }))}
          onChange={(modes) => {
            const changed = Object.keys(modes).filter(k => modes[k] !== state.servicesModes[k]);
            setState(prev => ({
              ...prev,
              servicesModes: modes,
              manualServiceOverrides: [...new Set([...prev.manualServiceOverrides, ...changed])],
            }));
          }}
        />
      )}
      {step === STEP.TARGET && (
        <StepTarget
          state={state}
          analysis={analysis}
          onStrategyChange={(strategy) => setState(prev => ({ ...prev, deployStrategy: strategy }))}
          onComposeChange={(compose) => setState(prev => ({ ...prev, compose }))}
        />
      )}
      {step === STEP.PLAN && (
        <StepEnvironment
          state={state}
          templateId={project.sourceType === "template" ? project.template : undefined}
          locked={infraLocked}
          projectId={project.id}
          onCloseWizard={onClose}
          onChange={(env, plan) => setState(prev => ({ ...prev, environment: env, selectedPlan: plan }))}
          onRegionChange={(region) => setState(prev => ({ ...prev, tofuRegion: region }))}
        />
      )}
      {step === STEP.DEPLOY && <StepDeploy state={state} onClose={onClose} />}

      {deployError && step === STEP.DEPLOY && (
        <div className="mt-3 rounded-lg bg-danger-500/10 border border-danger-500/20 px-3 py-2 text-sm text-danger-500">{deployError}</div>
      )}
      </div>
    </Modal>
  );
}
