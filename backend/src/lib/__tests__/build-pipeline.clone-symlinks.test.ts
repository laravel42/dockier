import { describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import type { ContextualLogger } from "../logging.js";

// cloneRepo reads env at module load through shared/config.
vi.mock("../../shared/config.js", () => ({ env: {} }));
vi.mock("../../shared/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { execFileMock, execSyncMock } = vi.hoisted(() => ({
  execFileMock: vi.fn(),
  execSyncMock: vi.fn(),
}));

vi.mock("node:child_process", async () => {
  const { promisify } = await import("node:util");
  return {
    execFile: Object.assign(() => {}, { [promisify.custom]: execFileMock }),
    execSync: execSyncMock,
  };
});

const { cloneRepo } = await import("../build-pipeline.js");

const noopLogger: ContextualLogger = {
  info: async () => {},
  success: async () => {},
  warn: async () => {},
  error: async () => {},
  section: async () => {},
};

/**
 * The clone is the one place the tenant's tree enters the backend host, so it is
 * the only place that can establish "nothing here is a symlink" for every later
 * reader and writer. Without the flag, a committed `.env.example` -> /proc/self/environ
 * is read into the AI review prompt, and a committed `Dockerfile` link makes the
 * analyzer stage truncate the host file it points at.
 */
describe("cloneRepo — a tenant repository cannot deliver symlinks into the clone", () => {
  it("disables core.symlinks for the checkout", async () => {
    execFileMock.mockReset();
    execFileMock.mockResolvedValue({ stdout: "", stderr: "" });
    execSyncMock.mockReset();
    execSyncMock.mockReturnValue("deadbeef\n");

    const result = await cloneRepo({
      git: { provider: "github", token: "", repo: "owner/repo" },
      branch: "main",
      shortId: "test1234",
      logger: noopLogger,
    });
    const workDir: string | undefined = result.workDir;

    const cloneCall = execFileMock.mock.calls.find((c) => Array.isArray(c[1]) && (c[1] as string[]).includes("clone"));
    expect(cloneCall, "cloneRepo should have invoked git clone").toBeDefined();
    const args = cloneCall![1] as string[];

    // The flag must come before the subcommand: `git clone -c …` is not accepted.
    expect(args.slice(0, 3)).toEqual(["-c", "core.symlinks=false", "clone"]);
    expect(args).toContain("--depth");

    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });
});
