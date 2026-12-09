import { execFile, spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

export interface RunCmdOptions {
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
  /**
   * Run as an unprivileged user with a minimal environment instead of a copy of this process's.
   * Required for anything that executes a tenant's code (install scripts, build scripts).
   *
   * Both halves are load-bearing, and the environment alone is NOT enough: a child of the same
   * uid can read /proc/<ppid>/environ and recover every variable this process was started with —
   * ENV_ENCRYPTION_KEY, JWT_SECRET, POSTGREST_JWT_SECRET, DATABASE_URL, DOKPLOY_API_TOKEN. A
   * three-line postinstall in any repository published as a static site was enough. Dropping to
   * `builder` makes that file unreadable (mode 0400, owned by root) and takes the rest of the
   * filesystem out of write reach at the same time.
   */
  isolateEnv?: boolean;
  /** HOME for an isolated command. Defaults to the system temp dir; give it a per-build directory. */
  homeDir?: string;
}
export type RunCmdFn = (
  cmd: string,
  args: string[],
  opts?: RunCmdOptions
) => Promise<{ code: number; output: string }>;

/** Augmented PATH that includes Pulumi binary locations. */
function getAugmentedPath(): string {
  const pulumiHome = join(homedir(), ".pulumi", "bin");
  const pathSep = ":";
  const extraPaths = [pulumiHome, "/usr/local/bin"];
  return [...extraPaths, process.env.PATH || ""].join(pathSep);
}

const augmentedPath = getAugmentedPath();

/**
 * uid/gid of the unprivileged `builder` account created in `backend/Dockerfile`.
 * The two must stay in step — a mismatch leaves tenant builds unable to write their own clone.
 */
const TENANT_BUILD_ID = 10001;

/**
 * The ids an isolated child runs as, or undefined when this process cannot drop privileges.
 *
 * Only root may change uid, and the backend deliberately stays root for exactly that reason. On a
 * developer machine the process is already unprivileged, so there is nothing to drop and passing
 * a uid would make every spawn fail with EPERM — hence the guard rather than a hard requirement.
 *
 * shortcut: a non-root backend therefore keeps the old behaviour silently. Acceptable because the
 * only environment that matters here runs the image above, whose default user is root; harden it
 * into a startup assertion if the backend is ever hosted somewhere that forces a non-root user.
 */
export function tenantBuildIds(): { uid: number; gid: number } | undefined {
  if (process.getuid?.() !== 0) return undefined;
  return { uid: TENANT_BUILD_ID, gid: TENANT_BUILD_ID };
}

/** The spawn options that put an isolated command on the unprivileged account. Empty otherwise. */
export function privilegeDropOptions(opts?: RunCmdOptions): { uid?: number; gid?: number } {
  if (!opts?.isolateEnv) return {};
  return tenantBuildIds() ?? {};
}

/**
 * Hand a build directory over to the account that will run the tenant's code in it.
 *
 * The clone is made by this process (root), so without this the unprivileged child cannot write
 * its own node_modules or build output. No-op when privileges cannot be dropped, so the directory
 * keeps its current owner and the build runs as today.
 *
 * `chown -R` rather than a hand-rolled walk: it is one call, and the directory is one this
 * process created under the system temp dir, never a path from a request.
 */
export async function handOverBuildDir(dir: string): Promise<void> {
  const ids = tenantBuildIds();
  if (!ids) return;
  // execFile, not exec: no shell involved.
  await promisify(execFile)("chown", ["-R", `${ids.uid}:${ids.gid}`, dir]);
}

/**
 * The environment a child process gets. Isolated children see only what they need to run
 * (PATH, HOME, package manager homes, locale, CI) plus whatever the caller passes explicitly in
 * `opts.env`.
 *
 * shortcut: this hides the environment and, together with privilegeDropOptions, write access to
 * the host — not the network, and not files that are world-readable. Upgrade to running the build
 * in a container (or in the tenant's own CodeBuild project) if tenant builds must be fully
 * contained.
 */
export function buildChildEnv(opts?: RunCmdOptions): Record<string, string | undefined> {
  if (!opts?.isolateEnv) return { ...process.env, PATH: augmentedPath, ...opts?.env };
  const home = opts.homeDir ?? tmpdir();
  // Both package manager homes are redirected into the build's own directory, because the image's
  // are root-owned and the build is not root:
  //  - PNPM_HOME is /pnpm in the image, where pnpm writes global binaries. Unwritable here, so it
  //    moves to the build's bin directory, which then has to be on PATH to stay resolvable.
  //  - COREPACK_HOME is where corepack downloads the package manager version a repository pins in
  //    `packageManager`. The default already sits under HOME, so this is belt and braces — but it
  //    is the path that decides whether a pinned version can be fetched at all, and a failure
  //    there is silent: the build simply runs the version baked into the image instead.
  // The corepack SHIM is not involved: it lives next to the node binary and is installed at image
  // build time, so `corepack enable` inside a build is a no-op success and stays non-fatal.
  const binDir = join(home, ".bin");
  return {
    PATH: `${binDir}:${augmentedPath}`,
    HOME: home,
    PNPM_HOME: binDir,
    COREPACK_HOME: join(home, ".corepack"),
    LANG: "C.UTF-8",
    CI: "true",
    ...opts.env,
  };
}

/**
 * Run a command and collect its output. No log streaming — just returns code + output.
 * Used by destroy and other non-streaming contexts.
 */
export function runCmd(
  cmd: string,
  args: string[],
  opts?: RunCmdOptions
): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    const proc = spawn(cmd, args, {
      cwd: opts?.cwd,
      env: buildChildEnv(opts),
      stdio: [opts?.stdin ? "pipe" : "ignore", "pipe", "pipe"],
      ...privilegeDropOptions(opts),
    });
    if (opts?.stdin) {
      proc.stdin!.write(opts.stdin);
      proc.stdin!.end();
    }
    let output = "";
    proc.stdout!.on("data", (d: Buffer) => { output += d.toString(); });
    proc.stderr!.on("data", (d: Buffer) => { output += d.toString(); });
    proc.on("close", (code) => resolve({ code: code ?? 1, output }));
    proc.on("error", (err) => resolve({ code: 1, output: err.message }));
  });
}

/**
 * Run a command with live log streaming to the deployment log.
 * Filters noisy Docker/Pulumi progress lines and verbose build output.
 */
export function createStreamingRunCmd(
  deploymentId: string,
  logFn: (deploymentId: string, line: string) => Promise<void>,
  tsFn: () => string
): RunCmdFn {
  return (cmd, args, opts) => {
    return new Promise((resolve) => {
      const proc = spawn(cmd, args, {
        cwd: opts?.cwd || undefined,
        env: buildChildEnv(opts),
        stdio: [opts?.stdin ? "pipe" : "ignore", "pipe", "pipe"],
        ...privilegeDropOptions(opts),
      });
      if (opts?.stdin) {
        proc.stdin!.write(opts.stdin);
        proc.stdin!.end();
      }
      let output = "";
      let suppressedCount = 0;
      const onData = async (data: Buffer) => {
        const lines = data.toString().split("\n").filter(Boolean);
        for (const line of lines) {
          output += line + "\n";
          if (shouldSuppressLine(line)) {
            suppressedCount++;
            continue;
          }
          if (suppressedCount > 20) {
            await logFn(deploymentId, `[${tsFn()}] ... (${suppressedCount} verbose lines suppressed)`).catch(() => {});
          }
          suppressedCount = 0;
          await logFn(deploymentId, `[${tsFn()}] ${line}`).catch(() => {});
        }
      };
      proc.stdout!.on("data", onData);
      proc.stderr!.on("data", onData);
      proc.on("close", async (code) => {
        if (suppressedCount > 20) {
          await logFn(deploymentId, `[${tsFn()}] ... (${suppressedCount} verbose lines suppressed)`).catch(() => {});
        }
        resolve({ code: code ?? 1, output });
      });
      proc.on("error", (err) => resolve({ code: 1, output: err.message }));
    });
  };
}

/**
 * Determine if a log line should be suppressed from user-visible deploy logs.
 */
function shouldSuppressLine(line: string): boolean {
  const stripped = line.replace(/^#\d+\s+[\d.]+\s+/, "");

  // Docker layer progress
  if (/^[0-9a-f]{12}:\s*(Waiting|Preparing|Layer already exists|Pushing|Pulling fs layer|Pushed)\s*$/i.test(stripped)) return true;
  if (/^sha256:[0-9a-f]+\s+[\d.]+[kMG]?B\s*\/\s*[\d.]+[kMG]?B/.test(stripped)) return true;
  if (/^extracting\s+sha256:/.test(stripped)) return true;
  if (/^\s*\.+\s*$/.test(line)) return true;
  if (/^@ updating/.test(line)) return true;
  if (/^\s*Waiting\s*$/.test(line)) return true;
  if (/^[0-9a-f]{12}: Pushed\s*$/.test(stripped)) return true;

  // C/C++ compilation noise
  if (/^\s*(cc|gcc|g\+\+|\/usr\/bin\/cc)\s+.*-[IDo]\s/.test(stripped)) return true;
  if (/^\/bin\/bash\s+.*libtool\s+--.*--mode=(compile|link|install)/.test(stripped)) return true;
  if (/^\s*(cc|gcc)\s+-shared\s/.test(stripped)) return true;
  if (/\.(lo|la|o|dep)\s*$/.test(stripped) && /\s-[co]\s/.test(stripped)) return true;
  if (/^(creating|cp\s+\.\/\.libs\/)/.test(stripped)) return true;
  if (/^\(cd \.libs && rm -f/.test(stripped)) return true;
  if (/^PATH=.*ldconfig\s/.test(stripped)) return true;
  if (/^\s*ldconfig\s/.test(stripped)) return true;
  if (/^\+?\s*strip\s+--strip-all/.test(stripped)) return true;

  // ./configure and autotools noise
  if (/^checking\s+(for|whether|if|how|the|build|host|target|command|dynamic)\s/.test(stripped)) return true;
  if (/^(yes|no|ok|none needed|none required|GNU\/Linux ld\.so)$/i.test(stripped.trim())) return true;
  if (/^\/usr\/(bin|lib|local|include)\/\S*$/.test(stripped.trim())) return true;
  if (/^(a\.out|o|\.libs|lib|cc -E|-I\/usr\/local\/include)$/.test(stripped.trim())) return true;
  if (/^configure:\s*(creating|patching)/.test(stripped)) return true;
  if (/^config\.status:/.test(stripped)) return true;
  if (/^appending configuration tag/.test(stripped)) return true;
  if (/^creating libtool$/.test(stripped.trim())) return true;

  // PHP extension build noise
  if (/^Configuring for:$/.test(stripped.trim())) return true;
  if (/^(PHP Api Version|Zend (Module Api No|Extension Api No)):/.test(stripped.trim())) return true;
  if (/^Build complete\.$/.test(stripped.trim())) return true;
  if (/^Don't forget to run 'make test'\.$/.test(stripped.trim())) return true;
  if (/^Installing (shared extensions|header files):/.test(stripped.trim())) return true;
  if (/^###\s*(INSTALLING|RESTORING|WARNING|MARKING)/.test(stripped)) return true;
  if (/^#\d+\s+[\d.]+\s+###\s+(INSTALLING|RESTORING|WARNING|MARKING)/.test(line)) return true;
  if (/was already set to manually installed/.test(stripped)) return true;
  if (/set to manually installed/.test(stripped)) return true;
  if (/^#\s+Packages to be (kept|used)/.test(stripped)) return true;
  if (/^-+$/.test(stripped.trim())) return true;
  if (/^Libraries have been installed in:/.test(stripped.trim())) return true;
  if (/^If you ever happen to want to link against/.test(stripped.trim())) return true;
  if (/^in a given directory, LIBDIR/.test(stripped.trim())) return true;
  if (/^specify the full pathname of the library/.test(stripped.trim())) return true;
  if (/^flag during linking and do at least one/.test(stripped.trim())) return true;
  if (/^- (add LIBDIR|use the|have your system)/.test(stripped.trim())) return true;
  if (/^during (execution|linking)$/.test(stripped.trim())) return true;
  if (/^See any operating system documentation/.test(stripped.trim())) return true;
  if (/^more information, such as the ld/.test(stripped.trim())) return true;
  if (/^\+$/.test(stripped.trim())) return true;
  if (/^#\d+\s+[\d.]+\s*$/.test(line)) return true;

  // apt-get / dpkg noise
  if (/^(Reading database|\(Reading database|Selecting previously|Preparing to unpack|Unpacking |Setting up )/.test(stripped)) return true;
  if (/^Get:\d+/.test(stripped)) return true;
  if (/debconf:/.test(line)) return true;
  if (/^Processing triggers for/.test(stripped)) return true;
  if (/^(Fetched|Reading package lists)/.test(stripped)) return true;
  if (/^(Updating channel|Channel .* is up to date)/.test(stripped)) return true;

  // make/mkdir/rm/find noise
  if (/^mkdir\s/.test(stripped)) return true;
  if (/^mkdir: cannot create directory.*File exists/.test(stripped)) return true;
  if (/^find\s+\.\s+-name/.test(stripped)) return true;
  if (/^rm\s+-f/.test(stripped)) return true;

  // Composer noise
  if (/^\s*-\s+(Downloading|Installing|Extracting)\s/.test(stripped)) return true;
  if (/^\s*\d+\/\d+\s+\[=*>?-*\]\s+\d+%/.test(stripped)) return true;

  // npm/yarn noise
  if (/^npm warn/.test(stripped)) return true;
  if (/^added \d+ packages/.test(stripped)) return true;

  return false;
}
