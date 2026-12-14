/**
 * `scans.engine_status` exists so a broken or switched-off engine cannot read as
 * a clean repository. The distinction the rest of the row cannot make is
 * "ran and found nothing" vs "never looked", so that is what these pin.
 */

import { describe, it, expect } from "vitest";
import { buildEngineStatus } from "../mappers.js";

describe("buildEngineStatus", () => {
  it("separates an engine that ran clean from one that was switched off", () => {
    const status = buildEngineStatus({ semgrep: true, sonarqube: false });

    expect(status.semgrep).toEqual({ status: "ok", error: null });
    expect(status.sonarqube).toEqual({ status: "disabled", error: null });
  });

  it("records a skipped engine as failed with the reason the UI shows", () => {
    const status = buildEngineStatus({ sonarqube: true }, [
      { engine: "sonarqube", reason: "is not set up on this server" },
    ]);

    expect(status.sonarqube).toEqual({ status: "failed", error: "is not set up on this server" });
  });

  it("reports a disabled engine as disabled even if it also reported a reason", () => {
    // Can't happen today, but "disabled" is the honest answer: it was never asked to run.
    const status = buildEngineStatus({ sonarqube: false }, [{ engine: "sonarqube", reason: "could not be reached" }]);

    expect(status.sonarqube?.status).toBe("disabled");
  });

  it("covers every engine the run knew about and nothing else", () => {
    const status = buildEngineStatus({ semgrep: true, custom: true, "sensitive-data": false, sonarqube: true });

    expect(Object.keys(status)).toEqual(["semgrep", "custom", "sensitive-data", "sonarqube"]);
  });
});
