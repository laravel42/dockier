/**
 * Tests for provisionEc2Instance — the AWS VPS launcher used by the Dokploy
 * provision-server stage. The AWS SDK is mocked at the getEc2() loader so we
 * can assert command inputs and simulate success/error/idempotency paths.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

// ─── AWS SDK Mock ──────────────────────────────────────────────────

// Command classes are simple carriers: `new Cmd(input)` → { __type, input }.
function makeCommand(type: string) {
  return class {
    __type = type;
    input: unknown;
    constructor(input?: unknown) {
      this.input = input;
    }
  };
}

const ImportKeyPairCommand = makeCommand("ImportKeyPair");
const DescribeKeyPairsCommand = makeCommand("DescribeKeyPairs");
const CreateSecurityGroupCommand = makeCommand("CreateSecurityGroup");
const DescribeSecurityGroupsCommand = makeCommand("DescribeSecurityGroups");
const AuthorizeSecurityGroupIngressCommand = makeCommand("AuthorizeSecurityGroupIngress");
const DescribeImagesCommand = makeCommand("DescribeImages");
const DescribeInstanceTypeOfferingsCommand = makeCommand("DescribeInstanceTypeOfferings");
const DescribeSubnetsCommand = makeCommand("DescribeSubnets");
const RunInstancesCommand = makeCommand("RunInstances");
const DescribeInstancesCommand = makeCommand("DescribeInstances");

const sendMock = vi.fn();
const ec2ClientCtor = vi.fn();

class EC2Client {
  config: unknown;
  constructor(config: unknown) {
    ec2ClientCtor(config);
    this.config = config;
  }
  send(command: { __type: string; input: unknown }) {
    return sendMock(command);
  }
}

vi.mock("../../../../../lib/aws-sdk.js", () => ({
  getEc2: async () => ({
    EC2Client,
    ImportKeyPairCommand,
    DescribeKeyPairsCommand,
    CreateSecurityGroupCommand,
    DescribeSecurityGroupsCommand,
    AuthorizeSecurityGroupIngressCommand,
    DescribeImagesCommand,
    DescribeInstanceTypeOfferingsCommand,
    DescribeSubnetsCommand,
    RunInstancesCommand,
    DescribeInstancesCommand,
  }),
}));

const { provisionEc2Instance } = await import("../provisioning/aws-ec2.js");

// ─── Helpers ───────────────────────────────────────────────────────

const CREDS = { accessKeyId: "AKIA_TEST", secretAccessKey: "secret", region: "eu-west-1" };

function baseParams(overrides: Record<string, unknown> = {}) {
  return {
    credentials: CREDS,
    instanceType: "t3.small",
    sshPublicKey: "ssh-ed25519 AAAA... dockier",
    keyPairName: "dockier-abc12345",
    instanceName: "dockier-abc12345",
    // Fast polling so tests don't wait on the 5s production default.
    pollIntervalMs: 5,
    pollTimeoutMs: 2000,
    ...overrides,
  };
}

/** Build an awsError-like object with a `name` that the code branches on. */
function awsError(name: string, message = name) {
  const err = new Error(message);
  err.name = name;
  return err;
}

/**
 * Wire up sendMock to respond per command type. `describeInstances` is a
 * function so tests can vary the response across poll iterations.
 */
function routeSend(opts: {
  importKeyPair?: () => unknown;
  describeKeyPairs?: () => unknown;
  describeSecurityGroups?: () => unknown;
  createSecurityGroup?: () => unknown;
  authorizeIngress?: () => unknown;
  describeImages?: () => unknown;
  describeInstanceTypeOfferings?: () => unknown;
  describeSubnets?: () => unknown;
  runInstances?: () => unknown;
  describeInstances?: () => unknown;
}) {
  sendMock.mockImplementation((command: { __type: string }) => {
    switch (command.__type) {
      case "ImportKeyPair": return Promise.resolve((opts.importKeyPair ?? (() => ({})))());
      case "DescribeKeyPairs": return Promise.resolve((opts.describeKeyPairs ?? (() => ({ KeyPairs: [{ KeyName: "k" }] })))());
      case "DescribeSecurityGroups": return Promise.resolve((opts.describeSecurityGroups ?? (() => ({ SecurityGroups: [] })))());
      case "CreateSecurityGroup": return Promise.resolve((opts.createSecurityGroup ?? (() => ({ GroupId: "sg-123" })))());
      case "AuthorizeSecurityGroupIngress": return Promise.resolve((opts.authorizeIngress ?? (() => ({})))());
      case "DescribeImages": return Promise.resolve((opts.describeImages ?? (() => ({ Images: [{ ImageId: "ami-newest", CreationDate: "2025-01-01T00:00:00Z" }] })))());
      case "DescribeInstanceTypeOfferings": return Promise.resolve((opts.describeInstanceTypeOfferings ?? (() => ({ InstanceTypeOfferings: [{ Location: "eu-west-1a" }, { Location: "eu-west-1b" }] })))());
      case "DescribeSubnets": return Promise.resolve((opts.describeSubnets ?? (() => ({ Subnets: [{ SubnetId: "subnet-a", AvailabilityZone: "eu-west-1a", VpcId: "vpc-1", DefaultForAz: true }, { SubnetId: "subnet-b", AvailabilityZone: "eu-west-1b", VpcId: "vpc-1", DefaultForAz: true }] })))());
      case "RunInstances": return Promise.resolve((opts.runInstances ?? (() => ({ Instances: [{ InstanceId: "i-abc" }] })))());
      case "DescribeInstances": return Promise.resolve((opts.describeInstances ?? (() => ({ Reservations: [{ Instances: [{ State: { Name: "running" }, PublicIpAddress: "1.2.3.4" }] }] })))());
      default: throw new Error(`Unexpected command: ${command.__type}`);
    }
  });
}

// The subset of each EC2 command input these tests assert on. Declared here
// rather than pulled from the AWS SDK types so the tests stay readable and
// don't depend on the SDK's deeply-optional shapes.
interface RunInstancesInput {
  InstanceType: string;
  SubnetId?: string;
  KeyName: string;
  ImageId: string;
  SecurityGroupIds: string[];
  BlockDeviceMappings: Array<{ Ebs: { VolumeSize: number; VolumeType: string } }>;
  TagSpecifications: Array<{ Tags: Array<{ Key: string; Value: string }> }>;
}

interface ImportKeyPairInput {
  KeyName: string;
  PublicKeyMaterial: Buffer;
}

interface AuthorizeIngressInput {
  IpPermissions: Array<{ FromPort: number }>;
}

/** Find the input passed to `send` for a given command type. */
function inputFor<T>(type: string): T {
  const call = sendMock.mock.calls.find((c) => c[0]?.__type === type);
  return call?.[0]?.input as T;
}

afterEach(() => {
  vi.clearAllMocks();
});

// ─── Happy path ────────────────────────────────────────────────────

describe("provisionEc2Instance — happy path", () => {
  it("launches an instance and returns id + public IP", async () => {
    routeSend({});

    const result = await provisionEc2Instance(baseParams());

    expect(result).toEqual({ instanceId: "i-abc", publicIp: "1.2.3.4", instanceType: "t3.small" });
  });

  it("constructs the EC2 client with the tenant credentials + region", async () => {
    routeSend({});

    await provisionEc2Instance(baseParams());

    expect(ec2ClientCtor).toHaveBeenCalledWith({
      region: "eu-west-1",
      credentials: { accessKeyId: "AKIA_TEST", secretAccessKey: "secret" },
    });
  });

  it("passes the selected instance type and a 30GB gp3 root volume to RunInstances", async () => {
    routeSend({});

    await provisionEc2Instance(baseParams({ instanceType: "m6i.large" }));

    const input = inputFor<RunInstancesInput>("RunInstances");
    expect(input.InstanceType).toBe("m6i.large");
    expect(input.KeyName).toBe("dockier-abc12345");
    expect(input.SecurityGroupIds).toEqual(["sg-123"]);
    expect(input.BlockDeviceMappings[0].Ebs).toMatchObject({ VolumeSize: 30, VolumeType: "gp3" });
    expect(input.TagSpecifications[0].Tags).toEqual(
      expect.arrayContaining([{ Key: "ManagedBy", Value: "dockier" }]),
    );
  });

  it("defaults the instance type when none is provided", async () => {
    routeSend({});

    await provisionEc2Instance(baseParams({ instanceType: undefined }));

    expect(inputFor<RunInstancesInput>("RunInstances").InstanceType).toBe("t3.medium");
  });

  it("imports the SSH key with the provided public key material", async () => {
    routeSend({});

    await provisionEc2Instance(baseParams());

    const input = inputFor<ImportKeyPairInput>("ImportKeyPair");
    expect(input.KeyName).toBe("dockier-abc12345");
    expect(Buffer.from(input.PublicKeyMaterial).toString()).toBe("ssh-ed25519 AAAA... dockier");
  });

  it("applies cost-attribution tags alongside Name and ManagedBy", async () => {
    routeSend({});

    await provisionEc2Instance(baseParams({ tags: { "dockier-project": "proj-1", "dockier-tenant": "tenant-9" } }));

    const tags = inputFor<RunInstancesInput>("RunInstances").TagSpecifications[0].Tags;
    const byKey = Object.fromEntries(tags.map((t) => [t.Key, t.Value]));
    expect(byKey["Name"]).toBe("dockier-abc12345");
    expect(byKey["ManagedBy"]).toBe("dockier");
    expect(byKey["dockier-project"]).toBe("proj-1");
    expect(byKey["dockier-tenant"]).toBe("tenant-9");
  });
});

// ─── AMI resolution ────────────────────────────────────────────────

describe("provisionEc2Instance — AMI resolution", () => {
  it("selects the newest available Ubuntu AMI by creation date", async () => {
    routeSend({
      describeImages: () => ({
        Images: [
          { ImageId: "ami-old", CreationDate: "2023-01-01T00:00:00Z" },
          { ImageId: "ami-new", CreationDate: "2025-06-01T00:00:00Z" },
          { ImageId: "ami-mid", CreationDate: "2024-03-01T00:00:00Z" },
        ],
      }),
    });

    await provisionEc2Instance(baseParams());

    expect(inputFor<RunInstancesInput>("RunInstances").ImageId).toBe("ami-new");
  });

  it("throws a clear error when no Ubuntu AMI is found", async () => {
    routeSend({ describeImages: () => ({ Images: [] }) });

    await expect(provisionEc2Instance(baseParams())).rejects.toThrow(/Ubuntu AMI/i);
  });
});

// ─── Availability-zone selection ───────────────────────────────────

describe("provisionEc2Instance — availability zone", () => {
  it("launches in a default subnet whose AZ offers the instance type", async () => {
    // us-east-1e-style AZ: a default subnet exists there, but the type is not
    // sold in it, so that subnet must not be chosen.
    routeSend({
      describeInstanceTypeOfferings: () => ({ InstanceTypeOfferings: [{ Location: "eu-west-1b" }] }),
      describeSubnets: () => ({
        Subnets: [
          { SubnetId: "subnet-noinstances", AvailabilityZone: "eu-west-1a", VpcId: "vpc-1", DefaultForAz: true },
          { SubnetId: "subnet-ok", AvailabilityZone: "eu-west-1b", VpcId: "vpc-1", DefaultForAz: true },
        ],
      }),
    });

    await provisionEc2Instance(baseParams());

    expect(inputFor<RunInstancesInput>("RunInstances").SubnetId).toBe("subnet-ok");
  });

  it("falls back to a public non-default subnet of the default VPC", async () => {
    // A real tenant account: the only default subnet left is in an AZ that
    // sells no t3, and an ordinary public subnet exists in one that does.
    routeSend({
      describeInstanceTypeOfferings: () => ({ InstanceTypeOfferings: [{ Location: "eu-west-1b" }] }),
      describeSubnets: () => ({
        Subnets: [
          { SubnetId: "subnet-default-noinstances", AvailabilityZone: "eu-west-1a", VpcId: "vpc-1", DefaultForAz: true },
          { SubnetId: "subnet-plain", AvailabilityZone: "eu-west-1b", VpcId: "vpc-1", MapPublicIpOnLaunch: true },
        ],
      }),
    });

    await provisionEc2Instance(baseParams());

    expect(inputFor<RunInstancesInput>("RunInstances").SubnetId).toBe("subnet-plain");
  });

  it("ignores a non-default subnet in another VPC or without a public IP", async () => {
    // The security group is created in the default VPC, so a subnet elsewhere
    // would fail the launch; a private subnet never reports a public IP.
    routeSend({
      describeInstanceTypeOfferings: () => ({ InstanceTypeOfferings: [{ Location: "eu-west-1b" }] }),
      describeSubnets: () => ({
        Subnets: [
          { SubnetId: "subnet-default-noinstances", AvailabilityZone: "eu-west-1a", VpcId: "vpc-1", DefaultForAz: true },
          { SubnetId: "subnet-other-vpc", AvailabilityZone: "eu-west-1b", VpcId: "vpc-2", MapPublicIpOnLaunch: true },
          { SubnetId: "subnet-private", AvailabilityZone: "eu-west-1b", VpcId: "vpc-1", MapPublicIpOnLaunch: false },
        ],
      }),
    });

    await provisionEc2Instance(baseParams());

    expect(inputFor<RunInstancesInput>("RunInstances").SubnetId).toBeUndefined();
  });

  it("fails with a region-level message when no AZ offers the instance type", async () => {
    routeSend({ describeInstanceTypeOfferings: () => ({ InstanceTypeOfferings: [] }) });

    await expect(provisionEc2Instance(baseParams())).rejects.toThrow(/not offered in this region/);
    expect(inputFor<RunInstancesInput>("RunInstances")).toBeUndefined();
  });

  it("lets EC2 pick the subnet when the offerings lookup is not permitted", async () => {
    routeSend({
      describeInstanceTypeOfferings: () => { throw awsError("UnauthorizedOperation"); },
    });

    const result = await provisionEc2Instance(baseParams());

    expect(result.instanceId).toBe("i-abc");
    expect(inputFor<RunInstancesInput>("RunInstances").SubnetId).toBeUndefined();
  });

  it("retries in an AZ named by the error when EC2 picked an unsupported one", async () => {
    // What a tenant whose IAM policy predates the two describe permissions
    // sees: no up-front AZ choice, and EC2 lands on us-east-1e.
    let attempt = 0;
    routeSend({
      describeInstanceTypeOfferings: () => { throw awsError("UnauthorizedOperation"); },
      runInstances: () => {
        attempt += 1;
        if (attempt === 1) {
          throw awsError(
            "Unsupported",
            "Your requested instance type (t3.small) is not supported in your requested Availability Zone (us-east-1e). "
            + "Please retry your request by not specifying an Availability Zone or choosing us-east-1a, us-east-1b.",
          );
        }
        return { Instances: [{ InstanceId: "i-retried" }] };
      },
    });

    const result = await provisionEc2Instance(baseParams());

    expect(result.instanceId).toBe("i-retried");
    const retry = sendMock.mock.calls.filter((c) => c[0]?.__type === "RunInstances").at(-1);
    // The AZ that failed is named first in the message and must not be reused.
    expect((retry?.[0]?.input as { Placement: { AvailabilityZone: string } }).Placement)
      .toEqual({ AvailabilityZone: "us-east-1a" });
  });

  it("walks past a suggested AZ that has no default subnet", async () => {
    // AWS lists the AZs that sell the type; this account's default subnets were
    // partly deleted, so the first suggestion is unusable for a different
    // reason and the next one must still be tried.
    let attempt = 0;
    routeSend({
      describeInstanceTypeOfferings: () => { throw awsError("UnauthorizedOperation"); },
      runInstances: () => {
        attempt += 1;
        if (attempt === 1) {
          throw awsError(
            "Unsupported",
            "Your requested instance type (t3.small) is not supported in your requested Availability Zone (us-east-1e). "
            + "Please retry your request by not specifying an Availability Zone or choosing us-east-1a, us-east-1b.",
          );
        }
        if (attempt === 2) throw awsError("InvalidParameterValue", "No default subnet for availability zone: 'us-east-1a'.");
        return { Instances: [{ InstanceId: "i-third" }] };
      },
    });

    const result = await provisionEc2Instance(baseParams());

    expect(result.instanceId).toBe("i-third");
    const placements = sendMock.mock.calls
      .filter((c) => c[0]?.__type === "RunInstances")
      .map((c) => (c[0]?.input as { Placement?: { AvailabilityZone: string } }).Placement?.AvailabilityZone);
    expect(placements).toEqual([undefined, "us-east-1a", "us-east-1b"]);
  });

  it("explains how to fix it when no suggested AZ has a default subnet", async () => {
    let attempt = 0;
    routeSend({
      describeInstanceTypeOfferings: () => { throw awsError("UnauthorizedOperation"); },
      runInstances: () => {
        attempt += 1;
        if (attempt === 1) {
          throw awsError(
            "Unsupported",
            "Your requested instance type (t3.small) is not supported in your requested Availability Zone (us-east-1e). "
            + "Please retry your request by not specifying an Availability Zone or choosing us-east-1a.",
          );
        }
        // The only suggestion is also unusable — this is the error the user sees.
        throw awsError("InvalidParameterValue", "No default subnet for availability zone: 'us-east-1a'.");
      },
    });

    await expect(provisionEc2Instance(baseParams())).rejects.toThrow(/create-default-subnet/);
  });

  it("does not retry a launch failure that is not about the AZ", async () => {
    routeSend({ runInstances: () => { throw awsError("VcpuLimitExceeded"); } });

    await expect(provisionEc2Instance(baseParams())).rejects.toThrow(/capacity or quota limit/);
    expect(sendMock.mock.calls.filter((c) => c[0]?.__type === "RunInstances")).toHaveLength(1);
  });
});

// ─── Security group idempotency ────────────────────────────────────

describe("provisionEc2Instance — security group", () => {
  it("reuses an existing security group and skips creation", async () => {
    routeSend({
      describeSecurityGroups: () => ({ SecurityGroups: [{ GroupId: "sg-existing" }] }),
    });

    await provisionEc2Instance(baseParams());

    expect(inputFor<RunInstancesInput>("RunInstances").SecurityGroupIds).toEqual(["sg-existing"]);
    // No create call when one already exists.
    expect(sendMock.mock.calls.some((c) => c[0].__type === "CreateSecurityGroup")).toBe(false);
  });

  it("creates a security group opening 22/80/443 when none exists", async () => {
    routeSend({});

    await provisionEc2Instance(baseParams());

    const ingress = inputFor<AuthorizeIngressInput>("AuthorizeSecurityGroupIngress");
    const ports = ingress.IpPermissions.map((p) => p.FromPort).sort((a, b) => a - b);
    expect(ports).toEqual([22, 80, 443]);
  });

  it("tolerates a duplicate-ingress error (idempotent authorize)", async () => {
    routeSend({
      authorizeIngress: () => { throw awsError("InvalidPermission.Duplicate"); },
    });

    await expect(provisionEc2Instance(baseParams())).resolves.toMatchObject({ instanceId: "i-abc" });
  });
});

// ─── Key pair idempotency ──────────────────────────────────────────

describe("provisionEc2Instance — key pair", () => {
  it("continues when the key pair already exists (Duplicate)", async () => {
    routeSend({
      importKeyPair: () => { throw awsError("InvalidKeyPair.Duplicate"); },
    });

    const result = await provisionEc2Instance(baseParams());

    expect(result.instanceId).toBe("i-abc");
    // It should verify existence via DescribeKeyPairs.
    expect(sendMock.mock.calls.some((c) => c[0].__type === "DescribeKeyPairs")).toBe(true);
  });
});

// ─── Polling for public IP ─────────────────────────────────────────

describe("provisionEc2Instance — public IP polling", () => {
  it("returns the IP once the instance is running", async () => {
    let calls = 0;
    routeSend({
      describeInstances: () => {
        calls += 1;
        if (calls === 1) return { Reservations: [{ Instances: [{ State: { Name: "pending" } }] }] };
        return { Reservations: [{ Instances: [{ State: { Name: "running" }, PublicIpAddress: "5.6.7.8" }] }] };
      },
    });

    const result = await provisionEc2Instance(baseParams());

    expect(result.publicIp).toBe("5.6.7.8");
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it("throws if the instance terminates before becoming reachable", async () => {
    routeSend({
      describeInstances: () => ({ Reservations: [{ Instances: [{ State: { Name: "terminated" } }] }] }),
    });

    await expect(provisionEc2Instance(baseParams())).rejects.toThrow(/terminated|reachable/i);
  });
});

// ─── Error mapping ─────────────────────────────────────────────────

describe("provisionEc2Instance — error mapping", () => {
  it("maps auth failures to an actionable credentials message", async () => {
    routeSend({
      importKeyPair: () => { throw awsError("AuthFailure"); },
    });

    await expect(provisionEc2Instance(baseParams())).rejects.toThrow(/invalid or lack permission|invalid/i);
  });

  it("maps quota/capacity failures to an actionable message", async () => {
    routeSend({
      runInstances: () => { throw awsError("VcpuLimitExceeded"); },
    });

    await expect(provisionEc2Instance(baseParams())).rejects.toThrow(/capacity or quota limit/i);
  });

  it("throws when RunInstances returns no instance id", async () => {
    routeSend({ runInstances: () => ({ Instances: [] }) });

    await expect(provisionEc2Instance(baseParams())).rejects.toThrow(/instance ID|launch/i);
  });
});
