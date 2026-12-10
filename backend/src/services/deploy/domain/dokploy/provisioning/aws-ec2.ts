/**
 * AWS EC2 VPS Provisioning (Dokploy path)
 *
 * Launches a bare Ubuntu VPS on the *tenant's own* AWS account, so Dokploy
 * can register it as a remote deploy target and run its own setup (Docker,
 * Traefik, build tools). We intentionally do the minimum here — no user-data
 * bootstrapping — because Dokploy's `server.setup` handles software install.
 *
 * Idempotent building blocks:
 *   - Key pair is imported by a deterministic name (reused if present).
 *   - Security group is found-or-created by name.
 *   - The instance itself is NOT deduplicated here; the caller (provision-server
 *     stage) guards against duplicate launches via the dokploy_servers mapping.
 */

import { getEc2 } from "../../../../../lib/aws-sdk.js";
import { pollUntil } from "../../infra/poll-until.js";
import { getErrMsg } from "../../../../../shared/utils/error-message.js";

// t3.medium (4 GB) is the floor for source builds. t3.small (2 GB) reliably
// OOM-kills memory-hungry builds (e.g. Vite/webpack), which surface as
// "exit code 137 / cannot allocate memory". Swap is also added at boot (see
// user-data) as a safety net for spiky builds.
const DEFAULT_INSTANCE_TYPE = "t3.medium";
const SG_NAME = "dockier-dokploy-sg";
// AWS EC2 requires GroupDescription to be ASCII only — no em dashes or other
// non-ASCII characters (it rejects them with "Character sets beyond ASCII are
// not supported"). Keep this to plain ASCII.
const SG_DESCRIPTION = "Dockier/Dokploy - SSH + HTTP/HTTPS ingress";
// Canonical's AWS account ID — owner of official Ubuntu AMIs.
const CANONICAL_OWNER_ID = "099720109477";
const UBUNTU_AMI_NAME_PATTERN = "ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*";
// Fallback pattern for regions/generations where the gp3 lineage isn't published.
const UBUNTU_AMI_NAME_PATTERN_FALLBACK = "ubuntu/images/hvm-ssd/ubuntu-*-22.04-amd64-server-*";

export interface Ec2Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
}

export interface ProvisionEc2Params {
  credentials: Ec2Credentials;
  /** Instance type from the selected plan (e.g. "t3.small"). */
  instanceType?: string;
  /** Public SSH key to install for the default user (the Dokploy-managed key). */
  sshPublicKey: string;
  /**
   * Additional public SSH keys to install in root's authorized_keys (OpenSSH
   * line format), e.g. Dockier's own key for command execution. Installed
   * alongside `sshPublicKey`.
   */
  extraPublicKeys?: string[];
  /** Stable name for the imported EC2 key pair (e.g. per-project). */
  keyPairName: string;
  /** Tag value applied to the instance Name tag. */
  instanceName: string;
  /** Extra tags for cost attribution / traceability (e.g. dockier:project, dockier:tenant). */
  tags?: Record<string, string>;
  /** Optional progress log. */
  log?: (line: string) => Promise<void> | void;
  /** Poll interval (ms) while waiting for a public IP. Default 5000. */
  pollIntervalMs?: number;
  /** Max time (ms) to wait for a public IP. Default 180000. */
  pollTimeoutMs?: number;
}

export interface ProvisionEc2Result {
  instanceId: string;
  publicIp: string;
  /** The instance type actually launched (the caller's, or the default). */
  instanceType: string;
}

/** Swap file size added at boot to absorb memory-spiky builds. */
const SWAP_SIZE = "4G";

/**
 * cloud-init user-data that (1) enables root SSH with the provisioning key and
 * (2) adds a swap file.
 *
 * Ubuntu cloud images disable direct root SSH — connecting as root returns a
 * banner ("Please login as the user \"ubuntu\" ..."). Dokploy registers the
 * server as `root` and runs its setup over SSH as root (Docker, Swarm,
 * Traefik all need root), so root login must actually work. Without this, the
 * SSH banner is returned in place of command output and Dokploy's
 * `server.validate` fails with "Failed to parse output: ... Please log ...".
 *
 * The swap file is a safety net for source builds: Vite/webpack/etc. are
 * memory-spiky and OOM-kill on small instances (exit code 137, "cannot
 * allocate memory"). Swap lets a spike spill to disk instead of killing the
 * build. It complements the larger default instance type, not replaces it.
 */
function rootSshUserData(sshPublicKey: string, extraPublicKeys: string[] = []): string {
  // All keys go into authorized_keys: the first (Dokploy's) is written to
  // create the file; each extra (e.g. Dockier's command-exec key) is appended.
  const keyLines = [
    `echo ${JSON.stringify(sshPublicKey.trim())} > /root/.ssh/authorized_keys`,
    ...extraPublicKeys.map((k) => `echo ${JSON.stringify(k.trim())} >> /root/.ssh/authorized_keys`),
  ];
  const script = [
    "#!/bin/bash",
    "set -e",
    "mkdir -p /root/.ssh",
    "chmod 700 /root/.ssh",
    // Write the raw key (no forced-command wrapper) so root login is unrestricted.
    ...keyLines,
    "chmod 600 /root/.ssh/authorized_keys",
    // Ensure sshd allows root login with keys.
    "sed -i 's/^#\\?PermitRootLogin.*/PermitRootLogin prohibit-password/' /etc/ssh/sshd_config",
    "systemctl restart ssh || systemctl restart sshd || true",
    // Add a swap file (idempotent) so memory-spiky builds don't get OOM-killed.
    `if [ ! -f /swapfile ]; then fallocate -l ${SWAP_SIZE} /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=4096; chmod 600 /swapfile; mkswap /swapfile; swapon /swapfile; echo '/swapfile none swap sw 0 0' >> /etc/fstab; fi`,
  ].join("\n");
  return Buffer.from(script).toString("base64");
}

/**
 * Launch a single EC2 instance and return its id + public IP once running.
 * Throws with actionable messages on credential/quota/permission failures.
 */
export async function provisionEc2Instance(params: ProvisionEc2Params): Promise<ProvisionEc2Result> {
  const { credentials, instanceType, sshPublicKey, extraPublicKeys, keyPairName, instanceName } = params;
  const log = params.log ?? (() => {});

  const {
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
  } = await getEc2();

  const ec2 = new EC2Client({
    region: credentials.region,
    credentials: {
      accessKeyId: credentials.accessKeyId,
      secretAccessKey: credentials.secretAccessKey,
    },
  });

  // ─── 1. Key pair (import, idempotent by name) ──────────────────
  await log(`Importing SSH key pair "${keyPairName}"...`);
  try {
    await ec2.send(new ImportKeyPairCommand({
      KeyName: keyPairName,
      PublicKeyMaterial: Buffer.from(sshPublicKey),
    }));
  } catch (err) {
    if (isDuplicateError(err)) {
      // Already imported — confirm it exists and move on.
      await ec2.send(new DescribeKeyPairsCommand({ KeyNames: [keyPairName] }));
    } else {
      throw wrapAwsError(err, "import SSH key pair");
    }
  }

  // ─── 2. Security group (find-or-create) ────────────────────────
  const securityGroupId = await ensureSecurityGroup(ec2, {
    DescribeSecurityGroupsCommand,
    CreateSecurityGroupCommand,
    AuthorizeSecurityGroupIngressCommand,
  }, log);

  // ─── 3. Resolve a recent Ubuntu AMI ────────────────────────────
  const imageId = await resolveUbuntuAmi(ec2, DescribeImagesCommand, log);

  // ─── 4. Launch the instance ────────────────────────────────────
  const type = instanceType || DEFAULT_INSTANCE_TYPE;

  // Pin the subnet to an AZ that actually offers this instance type.
  const subnetId = await resolveSubnetForType(ec2, {
    DescribeInstanceTypeOfferingsCommand,
    DescribeSubnetsCommand,
  }, type, log);

  await log(`Launching EC2 instance (${type}, ${imageId})...`);

  const launchInput: import("@aws-sdk/client-ec2").RunInstancesCommandInput = {
    ImageId: imageId,
    InstanceType: type as never,
    MinCount: 1,
    MaxCount: 1,
    KeyName: keyPairName,
    SecurityGroupIds: [securityGroupId],
    ...(subnetId ? { SubnetId: subnetId } : {}),
    // Enable root SSH on first boot so Dokploy (which connects as root) can
    // run its server setup — Ubuntu blocks root SSH by default.
    UserData: rootSshUserData(sshPublicKey, extraPublicKeys),
    BlockDeviceMappings: [{
      DeviceName: "/dev/sda1",
      Ebs: { VolumeSize: 30, VolumeType: "gp3", DeleteOnTermination: true },
    }],
    TagSpecifications: [{
      ResourceType: "instance",
      Tags: [
        { Key: "Name", Value: instanceName },
        { Key: "ManagedBy", Value: "dockier" },
        ...Object.entries(params.tags ?? {}).map(([Key, Value]) => ({ Key, Value })),
      ],
    }],
  };

  const run = async (input: typeof launchInput) => {
    const runResult = await ec2.send(new RunInstancesCommand(input));
    const launched = runResult.Instances?.[0]?.InstanceId;
    if (!launched) throw new Error("RunInstances returned no instance ID");
    return launched;
  };

  let instanceId: string | undefined;
  try {
    instanceId = await run(launchInput);
  } catch (err) {
    // Second line of defence for the AZ problem resolveSubnetForType solves up
    // front: when that lookup was not permitted, EC2 still picked the AZ, and
    // it can pick one that does not offer the type. The error names the AZs
    // that do, so walk them. Placement alone is enough — with no SubnetId, EC2
    // uses the default subnet of the named AZ.
    //
    // Every suggested AZ is tried, not just the first: AWS lists the AZs that
    // offer the instance type, which is not the same as the AZs this account
    // has a default subnet in. An account whose default subnets were partly
    // deleted answers "No default subnet for availability zone" for some of
    // them, and that is a reason to try the next one, not to give up.
    let lastErr: unknown = err;
    const azs = suggestedAzs(getErrMsg(err));
    if (azs.length === 0) throw wrapAwsError(err, "launch EC2 instance");

    for (const az of azs) {
      await log(`${type} cannot launch in the AZ EC2 picked; trying ${az}...`);
      try {
        instanceId = await run({ ...launchInput, Placement: { AvailabilityZone: az } });
        break;
      } catch (retryErr) {
        lastErr = retryErr;
        if (!isAzRetryable(getErrMsg(retryErr))) break;
      }
    }

    if (!instanceId) throw wrapAwsError(lastErr, "launch EC2 instance");
  }

  await log(`Instance ${instanceId} launched. Waiting for public IP...`);

  // ─── 5. Poll until running with a public IP ────────────────────
  const publicIp = await waitForPublicIp(ec2, DescribeInstancesCommand, instanceId, log, {
    timeoutMs: params.pollTimeoutMs,
    intervalMs: params.pollIntervalMs,
  });

  await log(`Instance ${instanceId} is running at ${publicIp}`);
  return { instanceId, publicIp, instanceType: type };
}

// ─── Helpers ─────────────────────────────────────────────────────

async function ensureSecurityGroup(
  ec2: import("@aws-sdk/client-ec2").EC2Client,
  cmds: {
    DescribeSecurityGroupsCommand: typeof import("@aws-sdk/client-ec2").DescribeSecurityGroupsCommand;
    CreateSecurityGroupCommand: typeof import("@aws-sdk/client-ec2").CreateSecurityGroupCommand;
    AuthorizeSecurityGroupIngressCommand: typeof import("@aws-sdk/client-ec2").AuthorizeSecurityGroupIngressCommand;
  },
  log: (line: string) => Promise<void> | void,
): Promise<string> {
  const { DescribeSecurityGroupsCommand, CreateSecurityGroupCommand, AuthorizeSecurityGroupIngressCommand } = cmds;

  // Find existing by name (default VPC).
  try {
    const existing = await ec2.send(new DescribeSecurityGroupsCommand({
      Filters: [{ Name: "group-name", Values: [SG_NAME] }],
    }));
    const found = existing.SecurityGroups?.[0]?.GroupId;
    if (found) {
      await log(`Reusing security group ${found}`);
      return found;
    }
  } catch (err) {
    throw wrapAwsError(err, "look up security group");
  }

  // Create + authorize ingress 22/80/443.
  await log(`Creating security group "${SG_NAME}"...`);
  let groupId: string;
  try {
    const created = await ec2.send(new CreateSecurityGroupCommand({
      GroupName: SG_NAME,
      Description: SG_DESCRIPTION,
    }));
    if (!created.GroupId) throw new Error("CreateSecurityGroup returned no GroupId");
    groupId = created.GroupId;
  } catch (err) {
    throw wrapAwsError(err, "create security group");
  }

  try {
    await ec2.send(new AuthorizeSecurityGroupIngressCommand({
      GroupId: groupId,
      IpPermissions: [22, 80, 443].map((port) => ({
        IpProtocol: "tcp",
        FromPort: port,
        ToPort: port,
        IpRanges: [{ CidrIp: "0.0.0.0/0" }],
      })),
    }));
  } catch (err) {
    if (!isDuplicateError(err)) throw wrapAwsError(err, "authorize security group ingress");
  }

  return groupId;
}

/**
 * The AZ names AWS suggests in an "instance type is not supported in your
 * requested Availability Zone" error: "... or choosing us-east-1a, us-east-1b".
 *
 * shortcut: parses the message, because the structured error carries no AZ
 * list. Only the text after "choosing" is read, so the AZ that just failed
 * (named earlier, in parentheses) is never among the results. Returns nothing
 * for any other error, which the caller treats as "not retryable". Drop this
 * once the tenant policy reliably allows DescribeInstanceTypeOfferings and the
 * up-front subnet choice can be trusted.
 */
function suggestedAzs(message: string): string[] {
  const tail = message.split(/\bchoosing\b/i)[1];
  if (!tail || !/not supported in your requested availability zone/i.test(message)) return [];
  return [...tail.matchAll(/[a-z]{2}-[a-z]+-\d[a-z]/g)].map((m) => m[0]);
}

/**
 * Is this launch failure specific to the AZ that was tried, i.e. worth trying
 * the next suggested one? A missing default subnet and a sold-out AZ are; a
 * quota or credential problem is not, and would just repeat five times.
 */
function isAzRetryable(message: string): boolean {
  return /no default subnet for availability zone|not supported in your requested availability zone|InsufficientInstanceCapacity|Unsupported/i.test(message);
}

/**
 * Pick a default subnet in an AZ that offers `instanceType`.
 *
 * Without a SubnetId, EC2 picks a default subnet on its own — at random across
 * the AZs of the default VPC. Not every AZ offers every instance type: the
 * older ones (classically `us-east-1e`) have no Nitro hardware, so no `t3.*`,
 * and landing there fails the launch outright with "not supported in your
 * requested Availability Zone". The AZ was never requested, which makes AWS's
 * own advice ("retry without specifying an Availability Zone") a dead end —
 * what pins it is the implicit subnet. Roughly one launch in six failed.
 *
 * Best-effort: returns undefined when the offerings or subnets cannot be read
 * (e.g. the tenant's IAM policy omits DescribeInstanceTypeOfferings), leaving
 * EC2 to choose as before rather than turning a working deploy into a failure.
 */
async function resolveSubnetForType(
  ec2: import("@aws-sdk/client-ec2").EC2Client,
  cmds: {
    DescribeInstanceTypeOfferingsCommand: typeof import("@aws-sdk/client-ec2").DescribeInstanceTypeOfferingsCommand;
    DescribeSubnetsCommand: typeof import("@aws-sdk/client-ec2").DescribeSubnetsCommand;
  },
  instanceType: string,
  log: (line: string) => Promise<void> | void,
): Promise<string | undefined> {
  const { DescribeInstanceTypeOfferingsCommand, DescribeSubnetsCommand } = cmds;
  try {
    const offerings = await ec2.send(new DescribeInstanceTypeOfferingsCommand({
      LocationType: "availability-zone",
      Filters: [{ Name: "instance-type", Values: [instanceType] }],
    }));
    const zones = new Set(
      (offerings.InstanceTypeOfferings ?? []).map((o) => o.Location).filter(Boolean),
    );
    // Zero offerings is a definitive answer, not a failed lookup: the type is
    // sold in no AZ of this region. Say so instead of letting RunInstances
    // report it as an AZ problem.
    if (zones.size === 0) {
      throw new Error(
        `Instance type ${instanceType} is not offered in this region. Pick another region or plan.`,
      );
    }

    // Every subnet, not only the default-for-az ones: an account whose default
    // subnets were deleted in the AZs that sell the type can still have an
    // ordinary public subnet there (observed on a tenant account where the only
    // default subnet left was in us-east-1e, which sells no t3).
    const subnets = await ec2.send(new DescribeSubnetsCommand({}));
    const all = subnets.Subnets ?? [];
    const usable = all
      .filter((s) => s.SubnetId && s.AvailabilityZone && zones.has(s.AvailabilityZone)
        && (s.AvailableIpAddressCount ?? 1) > 0)
      .sort((a, b) => (a.AvailabilityZone! < b.AvailabilityZone! ? -1 : 1));

    // A default subnet first; then a non-default one in the DEFAULT VPC, which
    // is where ensureSecurityGroup put the security group (it creates it with
    // no VpcId) — a subnet in another VPC makes RunInstances fail with
    // "security group and subnet belong to different networks". It must also
    // auto-assign a public IP, since the caller waits for one and Dokploy
    // reaches the VM over SSH. Its route to an internet gateway is NOT checked:
    // that needs ec2:DescribeRouteTables, which the tenant policy does not
    // grant. shortcut: a public-IP subnet without an IGW launches fine and
    // fails later in Dokploy's setup; add the permission if that ever happens.
    const defaultVpcId = all.find((s) => s.DefaultForAz)?.VpcId;
    const chosen = usable.find((s) => s.DefaultForAz)
      ?? (defaultVpcId
        ? usable.find((s) => s.VpcId === defaultVpcId && s.MapPublicIpOnLaunch)
        : undefined);
    if (!chosen?.SubnetId) {
      await log(`Could not find a subnet in an AZ offering ${instanceType}; letting EC2 choose.`);
      return undefined;
    }
    await log(
      `Using ${chosen.DefaultForAz ? "subnet" : "non-default subnet"} ${chosen.SubnetId}`
      + ` (${chosen.AvailabilityZone}), which offers ${instanceType}`,
    );
    return chosen.SubnetId;
  } catch (err) {
    // A region with no offerings is a real failure — surface it. Anything else
    // (permissions, transient API error) falls back to EC2's own choice.
    if (err instanceof Error && err.message.includes("not offered in this region")) throw err;
    const denied = /not authorized|UnauthorizedOperation|AccessDenied/i.test(getErrMsg(err));
    await log(
      denied
        ? `This provider's AWS credentials cannot call ec2:DescribeInstanceTypeOfferings / ec2:DescribeSubnets, so the Availability Zone cannot be chosen up front. Add both to the provider's IAM policy (Settings → Providers shows it). Letting EC2 choose for now.`
        : `Could not verify which AZs offer ${instanceType} (${getErrMsg(err)}); letting EC2 choose.`,
    );
    return undefined;
  }
}

async function resolveUbuntuAmi(
  ec2: import("@aws-sdk/client-ec2").EC2Client,
  DescribeImagesCommand: typeof import("@aws-sdk/client-ec2").DescribeImagesCommand,
  log: (line: string) => Promise<void> | void,
): Promise<string> {
  for (const pattern of [UBUNTU_AMI_NAME_PATTERN, UBUNTU_AMI_NAME_PATTERN_FALLBACK]) {
    try {
      const result = await ec2.send(new DescribeImagesCommand({
        Owners: [CANONICAL_OWNER_ID],
        Filters: [
          { Name: "name", Values: [pattern] },
          { Name: "architecture", Values: ["x86_64"] },
          { Name: "state", Values: ["available"] },
          { Name: "root-device-type", Values: ["ebs"] },
        ],
      }));

      const newest = (result.Images ?? [])
        .filter((img) => img.ImageId && img.CreationDate)
        .sort((a, b) => (b.CreationDate! < a.CreationDate! ? -1 : 1))[0];

      if (newest?.ImageId) {
        await log(`Resolved Ubuntu AMI ${newest.ImageId}`);
        return newest.ImageId;
      }
    } catch (err) {
      throw wrapAwsError(err, "resolve Ubuntu AMI");
    }
  }
  throw new Error("Could not find a suitable Ubuntu AMI in this region");
}

async function waitForPublicIp(
  ec2: import("@aws-sdk/client-ec2").EC2Client,
  DescribeInstancesCommand: typeof import("@aws-sdk/client-ec2").DescribeInstancesCommand,
  instanceId: string,
  log: (line: string) => Promise<void> | void,
  opts: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? 180_000;
  const intervalMs = opts.intervalMs ?? 5_000;

  const { value } = await pollUntil<string>({
    intervalMs,
    timeoutMs,
    check: async () => {
      let state: string | undefined;
      let ip: string | undefined;
      try {
        const desc = await ec2.send(new DescribeInstancesCommand({ InstanceIds: [instanceId] }));
        const instance = desc.Reservations?.[0]?.Instances?.[0];
        state = instance?.State?.Name;
        ip = instance?.PublicIpAddress;
      } catch (err) {
        // A transient describe failure shouldn't abort the whole poll.
        await log(`Waiting for instance... (${getErrMsg(err)})`);
        return null;
      }

      if (state === "running" && ip) return ip;
      // A terminal state means the launch failed — fail fast (the throw
      // propagates out of pollUntil) rather than polling until the timeout.
      if (state === "terminated" || state === "shutting-down") {
        throw new Error(`Instance ${instanceId} entered state "${state}" before becoming reachable`);
      }
      return null;
    },
  });

  if (value) return value;
  throw new Error(`Instance ${instanceId} did not report a public IP within ${Math.round(timeoutMs / 1000)}s`);
}

/** True if the AWS error indicates the resource already exists. */
function isDuplicateError(err: unknown): boolean {
  const name = (err as { name?: string })?.name ?? "";
  return name === "InvalidKeyPair.Duplicate"
    || name === "InvalidGroup.Duplicate"
    || name === "InvalidPermission.Duplicate";
}

/** Turn opaque AWS SDK errors into actionable, user-facing messages. */
function wrapAwsError(err: unknown, action: string): Error {
  const name = (err as { name?: string })?.name ?? "";
  const message = getErrMsg(err);

  if (name === "AuthFailure" || name === "UnauthorizedOperation" || name === "AccessDenied") {
    return new Error(`Failed to ${action}: the AWS credentials for this provider are invalid or lack permission (${name}). Check the provider's access key, secret, and IAM policy.`);
  }
  if (name === "InvalidClientTokenId" || name === "SignatureDoesNotMatch") {
    return new Error(`Failed to ${action}: the AWS credentials for this provider are invalid (${name}).`);
  }
  if (/no default subnet for availability zone/i.test(message)) {
    return new Error(
      `Failed to ${action}: ${message} This AWS account's default VPC has no default subnet in the Availability Zones ` +
      "that offer this instance type. Recreate them with " +
      "`aws ec2 create-default-subnet --availability-zone <az>` (one per zone), or grant the provider's credentials " +
      "ec2:DescribeSubnets and ec2:DescribeInstanceTypeOfferings so Dockier can pick a zone that works.",
    );
  }
  if (name.includes("LimitExceeded") || name.includes("InsufficientInstanceCapacity") || name === "VcpuLimitExceeded") {
    return new Error(`Failed to ${action}: the AWS account hit a capacity or quota limit (${name}). Try a different instance type or region, or request a limit increase.`);
  }
  return new Error(`Failed to ${action}: ${message}`);
}

// ─── Teardown ────────────────────────────────────────────────────

/**
 * Whether an EC2 instance is still alive (pending/running/stopping/stopped —
 * i.e. NOT terminated and not missing).
 *
 * Used before reusing a mapped server: the Dokploy server record can outlive the
 * VM (e.g. a teardown that terminated the instance but failed to remove the
 * record), and reusing that mapping points the whole deploy at a machine that no
 * longer exists. Returns false when the instance is gone or its state cannot be
 * determined, so the caller re-provisions rather than failing deep in the deploy.
 */
export async function ec2InstanceIsAlive(
  credentials: Ec2Credentials,
  instanceId: string,
): Promise<boolean> {
  if (!instanceId) return false;

  const { EC2Client, DescribeInstancesCommand } = await getEc2();
  const ec2 = new EC2Client({
    region: credentials.region,
    credentials: {
      accessKeyId: credentials.accessKeyId,
      secretAccessKey: credentials.secretAccessKey,
    },
  });

  try {
    const result = await ec2.send(new DescribeInstancesCommand({ InstanceIds: [instanceId] }));
    const state = result.Reservations?.[0]?.Instances?.[0]?.State?.Name;
    return Boolean(state) && state !== "terminated" && state !== "shutting-down";
  } catch {
    // InvalidInstanceID.NotFound, permissions, transient API error — treat as
    // "cannot confirm alive". Re-provisioning is safe; reusing a dead box is not.
    return false;
  }
}

/**
 * Terminate an EC2 instance. Idempotent: a missing instance is treated as
 * already-terminated (success). Used by project teardown.
 */
export async function terminateEc2Instance(
  credentials: Ec2Credentials,
  instanceId: string,
): Promise<void> {
  const { EC2Client, TerminateInstancesCommand } = await getEc2();

  const ec2 = new EC2Client({
    region: credentials.region,
    credentials: {
      accessKeyId: credentials.accessKeyId,
      secretAccessKey: credentials.secretAccessKey,
    },
  });

  try {
    await ec2.send(new TerminateInstancesCommand({ InstanceIds: [instanceId] }));
  } catch (err) {
    const name = (err as { name?: string })?.name ?? "";
    // Already gone — nothing to do.
    if (name === "InvalidInstanceID.NotFound") return;
    throw wrapAwsError(err, "terminate EC2 instance");
  }
}
