import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestEnv } from "../../../../../shared/__tests__/test-helpers.js";

vi.mock("../../../../../shared/config.js", () => ({ env: createTestEnv() }));
// Keep the poll loop instant.
vi.mock("../../../../../shared/utils/time.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sleep: async () => undefined,
}));

const { stageDeployCompose } = await import("../stages/deploy-compose.js");

// ─── Fixtures ──────────────────────────────────────────────────────

type Deployment = {
  deploymentId: string;
  status: string;
  logPath?: string | null;
  errorMessage?: string | null;
  title?: string | null;
};

function createClient(opts: {
  deployments?: Deployment[][];
  domains?: unknown[];
  generated?: string;
  converted?: string;
  containers?: Array<{ containerId: string; name: string; state: string; status: string }>;
} = {}) {
  const queue = [...(opts.deployments ?? [[{ deploymentId: "d-new", status: "done" }]])];
  let last = queue[queue.length - 1] ?? [];

  return {
    listComposeDeployments: vi.fn(async () => {
      const next = queue.shift();
      if (next) last = next;
      return last as never;
    }),
    deployCompose: vi.fn(async () => undefined),
    listComposeDomains: vi.fn(async () => (opts.domains ?? []) as never),
    generateDomain: vi.fn(async () => opts.generated ?? "stack-1-2-3-4.sslip.io"),
    createDomain: vi.fn(async (p: Record<string, unknown>) => ({ host: p.host, https: false })),
    updateDomain: vi.fn(async () => undefined),
    getConvertedCompose: vi.fn(async () => opts.converted ?? "services:\n  web: {}\n"),
    listComposeContainers: vi.fn(async () => (opts.containers ?? []) as never),
  };
}

/** A container row shaped like `docker.getContainersByAppNameMatch` returns. */
function container(service: string, state: string, status: string) {
  return { containerId: `c-${service}`, name: `compose-abc-${service}-1`, state, status };
}

const logLines: string[] = [];
const log = async (line: string) => void logLines.push(line);

function run(client: unknown, extra: Record<string, unknown> = {}) {
  return stageDeployCompose({
    composeId: "dcomp-1",
    appName: "compose-abc",
    serverId: "srv-1",
    entryService: "web",
    entryPort: 3000,
    client: client as never,
    log,
    pollIntervalMs: 1,
    ...extra,
  });
}

beforeEach(() => void (logLines.length = 0));
afterEach(() => vi.clearAllMocks());

// ─── Happy path ────────────────────────────────────────────────────

describe("stageDeployCompose — success", () => {
  it("triggers the deploy and returns the stack URL", async () => {
    const client = createClient();
    const result = await run(client);

    expect(client.deployCompose).toHaveBeenCalledWith(
      expect.objectContaining({ composeId: "dcomp-1" }),
    );
    expect(result).toEqual({ status: "done", appUrl: "http://stack-1-2-3-4.sslip.io" });
  });

  it("registers the domain against the NAMED service, not the stack", async () => {
    // Dokploy attaches a compose domain to one service and writes the port into
    // that service's Traefik loadbalancer label.
    const client = createClient();
    await run(client);

    expect(client.createDomain).toHaveBeenCalledWith(
      expect.objectContaining({
        composeId: "dcomp-1",
        serviceName: "web",
        domainType: "compose",
        port: 3000,
        certificateType: "none",
        https: false,
      }),
    );
    // An application id would make Dokploy attach it to the wrong resource kind.
    expect(client.createDomain.mock.calls[0][0]).not.toHaveProperty("applicationId");
  });

  it("registers the domain BEFORE triggering the deploy", async () => {
    // The whole reason the first deploy of a stack used to serve Traefik's
    // "404 page not found": compose routing is docker labels, and Dokploy bakes
    // them into the compose file at deploy time from the domains existing then.
    // A domain created afterwards never reaches the running containers.
    const client = createClient();
    await run(client);

    expect(client.createDomain.mock.invocationCallOrder[0])
      .toBeLessThan(client.deployCompose.mock.invocationCallOrder[0]);
  });

  it("follows the NEW deployment, not a stale error record from a previous run", async () => {
    // The reason this stage snapshots ids before triggering: an older failed
    // record would otherwise be read as this run failing immediately.
    const client = createClient({
      deployments: [
        [{ deploymentId: "d-old", status: "error" }],
        [{ deploymentId: "d-old", status: "error" }, { deploymentId: "d-new", status: "running" }],
        [{ deploymentId: "d-old", status: "error" }, { deploymentId: "d-new", status: "done" }],
      ],
    });

    const result = await run(client);

    expect(result.status).toBe("done");
  });
});

// ─── Stack health after a "done" deploy ────────────────────────────

describe("stageDeployCompose — stack health", () => {
  it("names the containers that are down, and why the URL 404s", async () => {
    // Dokploy calls the deploy done as soon as `up` returns, so a service that
    // crashes on boot used to be reported as a complete success with a URL.
    const client = createClient({
      containers: [
        container("web", "exited", "Exited (1) 1 second ago"),
        container("nginx", "exited", "Exited (1) 1 second ago"),
        container("db", "running", "Up 1 minute (healthy)"),
      ],
    });

    const result = await run(client, { entryService: "nginx" });

    expect(result.status).toBe("done");
    // appName is the compose PROJECT name; a composeId matches no containers.
    expect(client.listComposeContainers).toHaveBeenCalledWith("compose-abc", "srv-1");
    expect(logLines.some((l) => /2 of 3 container\(s\) are NOT running/.test(l))).toBe(true);
    expect(logLines.some((l) => /• web: Exited \(1\)/.test(l))).toBe(true);
    // The entry service being dead is what makes Traefik answer its own 404.
    expect(logLines.some((l) => /404 page not found/.test(l))).toBe(true);
  });

  it("does not flag a one-shot service that exited 0", async () => {
    // A migration job finishes and stays exited; calling that a broken stack
    // would cry wolf on every deploy of a stack that has one.
    const client = createClient({
      containers: [
        container("web", "running", "Up 2 minutes"),
        container("migrate", "exited", "Exited (0) 1 minute ago"),
      ],
    });

    await run(client);

    expect(logLines.some((l) => /NOT running/.test(l))).toBe(false);
    expect(logLines.some((l) => /All 2 container\(s\) are up/.test(l))).toBe(true);
  });

  it("flags a running container whose healthcheck is failing", async () => {
    const client = createClient({
      containers: [container("web", "running", "Up 2 minutes (unhealthy)")],
    });

    await run(client);

    expect(logLines.some((l) => /• web: Up 2 minutes \(unhealthy\)/.test(l))).toBe(true);
  });

  it("stays silent when the container query comes back empty", async () => {
    // [] means the query failed or matched nothing. Reporting "0 containers"
    // would accuse a stack that may be perfectly healthy.
    const client = createClient();

    const result = await run(client);

    expect(result.status).toBe("done");
    expect(logLines.some((l) => /container/i.test(l))).toBe(false);
  });

  it("keeps the deploy successful when the container query throws", async () => {
    const client = createClient();
    client.listComposeContainers.mockRejectedValue(new Error("boom"));

    await expect(run(client)).resolves.toMatchObject({ status: "done" });
  });
});

// ─── No public service ─────────────────────────────────────────────

describe("stageDeployCompose — nothing to publish", () => {
  it("attaches no domain when no entry service is configured", async () => {
    // An internal-only stack is a legitimate deployment.
    const client = createClient();
    const result = await run(client, { entryService: undefined });

    expect(result).toEqual({ status: "done", appUrl: "" });
    expect(client.createDomain).not.toHaveBeenCalled();
    expect(logLines.some((l) => /no public service is configured/i.test(l))).toBe(true);
  });

  it("attaches no domain when the port is unknown, rather than guessing one", async () => {
    // A guessed port produces a URL that Bad Gateways forever, which is worse
    // than no URL: the user believes the deploy published something.
    const client = createClient();
    const result = await run(client, { entryPort: undefined });

    expect(result.appUrl).toBe("");
    expect(client.createDomain).not.toHaveBeenCalled();
  });

  it("returns a successful deploy even when the domain call fails", async () => {
    const client = createClient({ generated: "" });
    const result = await run(client);

    expect(result.status).toBe("done");
    expect(result.appUrl).toBe("");
  });
});

// ─── Domain reuse ──────────────────────────────────────────────────

describe("stageDeployCompose — existing domain", () => {
  it("reuses a domain already on the entry service", async () => {
    const client = createClient({
      domains: [{ domainId: "dom-1", host: "app.example.com", port: 3000, https: true, path: "/", serviceName: "web" }],
    });

    const result = await run(client);

    expect(result.appUrl).toBe("https://app.example.com");
    expect(client.createDomain).not.toHaveBeenCalled();
    expect(client.updateDomain).not.toHaveBeenCalled();
  });

  it("reconciles a stale port and keeps the service name", async () => {
    // Dropping serviceName would leave Traefik with a router and no service to
    // forward to.
    const client = createClient({
      domains: [{ domainId: "dom-1", host: "app.example.com", port: 8080, https: true, path: "/", serviceName: "web" }],
    });

    await run(client);

    expect(client.updateDomain).toHaveBeenCalledWith(
      expect.objectContaining({
        domainId: "dom-1",
        port: 3000,
        serviceName: "web",
        domainType: "compose",
      }),
    );
  });

  it("still returns the URL when the port update fails", async () => {
    const client = createClient({
      domains: [{ domainId: "dom-1", host: "app.example.com", port: 8080, https: false, path: "/", serviceName: "web" }],
    });
    client.updateDomain.mockRejectedValue(new Error("nope"));

    const result = await run(client);

    expect(result.appUrl).toBe("http://app.example.com");
    expect(logLines.some((l) => /could not update the existing domain/i.test(l))).toBe(true);
  });
});

// ─── Cancellation ──────────────────────────────────────────────────

describe("stageDeployCompose — cancellation", () => {
  it("stops watching and reports cancelled, not failed", async () => {
    const client = createClient({ deployments: [[{ deploymentId: "d-new", status: "running" }]] });

    const result = await run(client, { isCancelled: async () => true });

    expect(result).toEqual({ status: "cancelled", appUrl: "" });
  });
});

// ─── Failure classification ────────────────────────────────────────

describe("stageDeployCompose — failure reporting", () => {
  const failWith = (evidence: string, opts: Record<string, unknown> = {}) =>
    run(
      createClient({
        deployments: [[{ deploymentId: "d-new", status: "error", errorMessage: evidence, logPath: null, title: "fix: thing" }]],
      }),
      opts,
    );

  it("explains a build context that does not exist", async () => {
    // The stale-compose-file failure.
    const result = await failWith('unable to prepare context: path "./services/mystore" not found');

    expect(result.status).toBe("error");
    expect(result.failureReason).toMatch(/\.\/services\/mystore/);
    expect(result.failureReason).toMatch(/does not exist in the repository/i);
  });

  it("explains a missing Dockerfile", async () => {
    const result = await failWith("failed to solve dockerfile: open /src/Dockerfile.prod: no such file");
    expect(result.failureReason).toMatch(/Dockerfile\.prod/);
  });

  it("explains an image that cannot be pulled", async () => {
    const result = await failWith("Error response from daemon: pull access denied for myorg/app:v2");
    expect(result.failureReason).toMatch(/could not be pulled/i);
  });

  it("explains a missing required variable", async () => {
    const result = await failWith('required variable POSTGRES_PASSWORD is missing a value: set it');
    expect(result.failureReason).toMatch(/POSTGRES_PASSWORD/);
  });

  it("explains a missing external network", async () => {
    const result = await failWith('network dokploy-network declared as external, but could not be found');
    expect(result.failureReason).toMatch(/dokploy-network/);
  });

  it("names the failing commit in the generic case", async () => {
    const result = await failWith("something nobody has seen before");
    expect(result.failureReason).toMatch(/fix: thing/);
  });

  it("logs the merged compose file when nothing is recognised", async () => {
    // It is what Dokploy actually ran, including the labels it injected — the
    // most useful artefact left when the patterns do not match.
    await failWith("unrecognised explosion");
    expect(logLines.some((l) => /merged compose file/i.test(l))).toBe(true);
  });

  it("reads the build log tail when one is available", async () => {
    const fetchBuildLog = vi.fn(async () => 'unable to prepare context: path "./missing" not found');
    const result = await run(
      createClient({
        deployments: [[{ deploymentId: "d-new", status: "error", errorMessage: null, logPath: "/var/log/x" }]],
      }),
      { fetchBuildLog },
    );

    expect(fetchBuildLog).toHaveBeenCalledWith("/var/log/x");
    expect(result.failureReason).toMatch(/\.\/missing/);
  });

  it("still reports a reason when the build log cannot be read", async () => {
    const result = await run(
      createClient({
        deployments: [[{ deploymentId: "d-new", status: "error", errorMessage: null, logPath: "/var/log/x" }]],
      }),
      { fetchBuildLog: vi.fn(async () => { throw new Error("ssh down"); }) },
    );

    expect(result.status).toBe("error");
    expect(result.failureReason).toBeTruthy();
  });
});

// ─── Timeout ───────────────────────────────────────────────────────

describe("stageDeployCompose — timeout", () => {
  it("throws when the build never finishes", async () => {
    const client = createClient({ deployments: [[{ deploymentId: "d-new", status: "running" }]] });

    await expect(run(client, { timeoutMs: 5 })).rejects.toThrow(/timed out/i);
  });
});
