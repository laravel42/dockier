/**
 * The organization's own SSH keys reach a freshly provisioned VM.
 *
 * `ssh_keys`, Settings → SSH Keys and `/deploy/ssh-keys` all existed while
 * nothing on this pipeline read them: a customer uploaded a key, saw it listed
 * with its fingerprint, and still could not SSH into the VM running on their own
 * cloud account. Only Dokploy's key and Dockier's command-exec key were
 * installed. Reading them is best effort — the VM is still reachable through the
 * provider's console, so a database failure here must not fail a deploy.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestEnv } from "../../../../../shared/__tests__/test-helpers.js";

vi.mock("../../../../../shared/config.js", () => ({ env: createTestEnv({ DOKPLOY_SSH_KEY_ID: "ssh-key-1" }) }));
vi.mock("../../../../../shared/utils/time.js", () => ({
  sleep: () => Promise.resolve(),
  logTimestamp: () => "2025-01-01T00:00:00Z",
}));

vi.mock("../mappings.js", () => ({
  getServer: vi.fn().mockResolvedValue(null),
  upsertServer: vi.fn().mockResolvedValue(undefined),
  updateServerStatus: vi.fn().mockResolvedValue(undefined),
  deleteServerMapping: vi.fn().mockResolvedValue(undefined),
}));

const provisionEc2Instance = vi.fn();
vi.mock("../provisioning/aws-ec2.js", () => ({
  provisionEc2Instance: (...a: unknown[]) => provisionEc2Instance(...a),
  ec2InstanceIsAlive: vi.fn(),
}));
const provisionGceInstance = vi.fn();
vi.mock("../provisioning/gcp-gce.js", () => ({
  provisionGceInstance: (...a: unknown[]) => provisionGceInstance(...a),
  gceInstanceIsAlive: vi.fn(),
}));
const waitForSsh = vi.fn();
vi.mock("../provisioning/wait-for-ssh.js", () => ({ waitForSsh: (...a: unknown[]) => waitForSsh(...a) }));
vi.mock("../provisioning/ssh-keygen.js", () => ({
  generateDockierSshKey: () => ({ publicKeyOpenssh: "ssh-rsa DOCKIER", privateKeyPem: "-----PEM-----" }),
}));

const getProviderCredentialsSafe = vi.fn();
vi.mock("../../../../../lib/provider-credentials.js", () => ({
  getProviderCredentialsSafe: (...a: unknown[]) => getProviderCredentialsSafe(...a),
  toAwsCredentials: (c: { accessKeyId: string; secretAccessKey: string }, region?: string) => ({ ...c, region }),
  toGcpServiceAccountKey: (c: { serviceAccountKey: string }) => c.serviceAccountKey,
}));

const listSshKeys = vi.fn();
vi.mock("../../ssh-keys.js", () => ({ listSshKeys: (...a: unknown[]) => listSshKeys(...a) }));

const { stageProvisionServer } = await import("../stages/provision-server.js");
import type { DokployClient } from "../client.js";

const logs: string[] = [];
const log = async (line: string) => { logs.push(line); };
const client = { listSSHKeys: vi.fn(async () => [{ sshKeyId: "ssh-key-1", publicKey: "ssh-rsa DOKPLOY" }]) } as unknown as DokployClient;

/** SSH never comes up, so the stage throws right after the VM is created — which is all these assert on. */
function arrangeAwsProvision() {
  getProviderCredentialsSafe.mockResolvedValue({
    provider: "aws",
    region: "us-east-1",
    credential: { kind: "aws", accessKeyId: "AKIA", secretAccessKey: "secret" },
  });
  provisionEc2Instance.mockResolvedValue({ instanceId: "i-1", publicIp: "9.9.9.9", instanceType: "t3.medium" });
  waitForSsh.mockResolvedValue(false);
}

beforeEach(() => {
  logs.length = 0;
  listSshKeys.mockReset();
});
afterEach(() => vi.clearAllMocks());

describe("stageProvisionServer — organization SSH keys", () => {
  it("installs them alongside Dockier's own key", async () => {
    arrangeAwsProvision();
    listSshKeys.mockResolvedValue([
      { id: "k1", label: "oscar", publicKey: "ssh-ed25519 TENANT1 oscar@mac", fingerprint: "", createdAt: "" },
      { id: "k2", label: "ci", publicKey: "ssh-ed25519 TENANT2", fingerprint: "", createdAt: "" },
    ]);

    await expect(
      stageProvisionServer({ projectId: "proj-1", providerId: "prov-1", tenantId: "tenant-1", client, log }),
    ).rejects.toThrow(/SSH-reachable/i);

    expect(listSshKeys).toHaveBeenCalledWith("tenant-1");
    expect(provisionEc2Instance).toHaveBeenCalledWith(
      expect.objectContaining({
        extraPublicKeys: ["ssh-rsa DOCKIER", "ssh-ed25519 TENANT1 oscar@mac", "ssh-ed25519 TENANT2"],
      }),
    );
  });

  it("provisions without them when they cannot be read", async () => {
    arrangeAwsProvision();
    listSshKeys.mockRejectedValue(new Error("database unavailable"));

    await expect(
      stageProvisionServer({ projectId: "proj-1", providerId: "prov-1", tenantId: "tenant-1", client, log }),
    ).rejects.toThrow(/SSH-reachable/i);

    // The VM is still created: a key the customer cannot use is not worth a failed deploy.
    expect(provisionEc2Instance).toHaveBeenCalledWith(
      expect.objectContaining({ extraPublicKeys: ["ssh-rsa DOCKIER"] }),
    );
    expect(logs.join("\n")).toMatch(/Could not read the organization's SSH keys/);
  });

  it("applies to the GCP path too", async () => {
    getProviderCredentialsSafe.mockResolvedValue({
      provider: "gcp",
      region: "us-central1",
      credential: { kind: "gcp", serviceAccountKey: "{}" },
    });
    provisionGceInstance.mockResolvedValue({ instanceId: "gce-1", publicIp: "9.9.9.9", machineType: "e2-medium" });
    waitForSsh.mockResolvedValue(false);
    listSshKeys.mockResolvedValue([{ id: "k1", label: "oscar", publicKey: "ssh-ed25519 TENANT1", fingerprint: "", createdAt: "" }]);

    await expect(
      stageProvisionServer({ projectId: "proj-1", providerId: "prov-1", tenantId: "tenant-1", client, log }),
    ).rejects.toThrow(/SSH-reachable/i);

    expect(provisionGceInstance).toHaveBeenCalledWith(
      expect.objectContaining({ extraPublicKeys: ["ssh-rsa DOCKIER", "ssh-ed25519 TENANT1"] }),
    );
  });

  it("keeps each key to one line, since GCE metadata is newline-separated", async () => {
    arrangeAwsProvision();
    listSshKeys.mockResolvedValue([
      { id: "k1", label: "pasted", publicKey: "ssh-ed25519 TENANT1\nroot:ssh-ed25519 INJECTED", fingerprint: "", createdAt: "" },
    ]);

    await expect(
      stageProvisionServer({ projectId: "proj-1", providerId: "prov-1", tenantId: "tenant-1", client, log }),
    ).rejects.toThrow(/SSH-reachable/i);

    expect(provisionEc2Instance).toHaveBeenCalledWith(
      expect.objectContaining({ extraPublicKeys: ["ssh-rsa DOCKIER", "ssh-ed25519 TENANT1"] }),
    );
  });
});
