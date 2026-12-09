/**
 * Install and build scripts of a tenant's repository run on this machine (static deploys), so they
 * must not inherit the backend's environment NOR its uid: a minimal child environment alone is
 * defeated by reading /proc/<ppid>/environ, which is only unreadable to a different user.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { buildChildEnv, privilegeDropOptions, tenantBuildIds, type RunCmdFn } from "../run-cmd.js";
import { installDeps, buildSite } from "../planning/static-site-builder.js";

/** Pretend this process is root (the backend's image runs as root) or an ordinary user. */
function asUid(uid: number) {
  vi.spyOn(process, "getuid").mockReturnValue(uid);
}

describe("buildChildEnv", () => {
  beforeEach(() => {
    vi.stubEnv("POSTGREST_JWT_SECRET", "postgrest_secret_do_not_leak");
    vi.stubEnv("JWT_SECRET", "jwt_do_not_leak");
    vi.stubEnv("ENV_ENCRYPTION_KEY", "key_do_not_leak");
  });

  it("passes the whole environment by default (pulumi, docker and aws need it)", () => {
    expect(buildChildEnv().JWT_SECRET).toBe("jwt_do_not_leak");
  });

  it("gives an isolated command nothing of the backend's own environment", () => {
    const env = buildChildEnv({ isolateEnv: true, homeDir: "/tmp/build-1" });
    expect(Object.keys(env).sort()).toEqual(["CI", "COREPACK_HOME", "HOME", "LANG", "PATH", "PNPM_HOME"]);
    expect(env.HOME).toBe("/tmp/build-1");
    expect(JSON.stringify(env)).not.toContain("do_not_leak");
  });

  it("points the package manager's writes inside the build's own directory", () => {
    // /pnpm in the image is root-owned, so an unprivileged build cannot write it — and corepack
    // failing is silent, leaving a different package manager version than the repo declares.
    const env = buildChildEnv({ isolateEnv: true, homeDir: "/tmp/build-1" });
    expect(env.PNPM_HOME).toBe("/tmp/build-1/.bin");
    expect(env.COREPACK_HOME).toBe("/tmp/build-1/.corepack");
    expect(env.PATH?.startsWith("/tmp/build-1/.bin:")).toBe(true);
  });

  it("keeps variables the caller passes explicitly", () => {
    const env = buildChildEnv({ isolateEnv: true, env: { NITRO_PRESET: "static" } });
    expect(env.NITRO_PRESET).toBe("static");
  });
});

describe("privilege dropping", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("runs an isolated command as the unprivileged builder account when this process is root", () => {
    asUid(0);
    expect(privilegeDropOptions({ isolateEnv: true })).toEqual({ uid: 10001, gid: 10001 });
    expect(tenantBuildIds()).toEqual({ uid: 10001, gid: 10001 });
  });

  it("leaves a non-isolated command alone (pulumi and docker need this process's own uid)", () => {
    asUid(0);
    expect(privilegeDropOptions({})).toEqual({});
    expect(privilegeDropOptions(undefined)).toEqual({});
  });

  it("does not try to drop privileges it does not have, which would make every spawn EPERM", () => {
    asUid(501);
    expect(privilegeDropOptions({ isolateEnv: true })).toEqual({});
    expect(tenantBuildIds()).toBeUndefined();
  });
});

describe("static builds run the repository's code isolated", () => {
  const calls: Array<{ cmd: string; opts: Parameters<RunCmdFn>[2] }> = [];
  const runCmd: RunCmdFn = async (cmd, _args, opts) => {
    calls.push({ cmd, opts });
    return { code: 0, output: "" };
  };
  const appendLog = async () => {};

  beforeEach(() => {
    calls.length = 0;
    // Not root: keeps handOverBuildDir a no-op, so the suite never shells out to chown against
    // the fake paths below — and stays deterministic when run in a root container.
    asUid(501);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it.each(["npm", "pnpm", "yarn"])("installDeps (%s) isolates every command", async (packageManager) => {
    await installDeps({ repoDir: "/tmp/build-1/repo", packageManager, runCmd, appendLog });
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) {
      expect(c.opts?.isolateEnv).toBe(true);
      expect(c.opts?.homeDir).toBe("/tmp/build-1");
    }
  });

  it.each([
    ["generic", []],
    ["nuxt", ["Nuxt"]],
    ["next", ["Next.js"]],
  ])("buildSite (%s) isolates every command", async (_name, techStack) => {
    // Next throws when the fake build leaves no out/ directory; the commands it ran are what matters.
    await buildSite({ repoDir: "/tmp/build-1/repo", techStack, runCmd, appendLog, packageManager: "pnpm" }).catch(() => {});
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c.opts?.isolateEnv).toBe(true);
  });
});
