import { join, extname } from "node:path";
import { existsSync } from "node:fs";
import { readdir, stat, readFile } from "node:fs/promises";
import type { S3Client } from "@aws-sdk/client-s3";
import { getS3, getCfn, getCloudFront } from "../../../../lib/aws-sdk.js";
import type {
  DeployAdapter,
  AdapterContext,
  PushImageResult,
  ProvisionResult,
  DestroyContext,
  DestroyResult,
} from "./types.js";
import {
  cleanupStuckStack,
  createOrUpdateStack,
  pollStackStatus,
  readCfnTemplate,
  destroyCfnStack,
} from "../infra/aws-helpers.js";
import { getAwsAccountId, ensureS3Bucket, type AwsCredentials } from "../../../../lib/aws.js";
import { toAwsCredentials } from "../../../../lib/provider-credentials.js";
import { NATIVE_STAGE, stageMarker } from "../../../../lib/logging.js";
import { installDeps, buildSite, findOutputDir, ensureIndexHtml, getStaticDeployBlockReason, hasPayloadCms, MIME_TYPES, SKIP_DIRS } from "../planning/static-site-builder.js";
import { getErrMsg } from "../../../../shared/utils/error-message.js";

/**
 * Every bucket Dockier creates is namespaced `dockier-<account-id>-…`.
 *
 * Two reasons. S3 bucket names are globally unique across all of AWS, so an
 * unqualified name like `my-site-static` collides with whoever registered it
 * first — the account id makes it ours. And it lets the tenant's IAM policy
 * scope S3 access to `arn:aws:s3:::dockier-*` instead of a wildcard that would
 * match unrelated buckets in their account. See
 * docs/operations/aws-static-hosting-iam.md.
 */
const BUCKET_PREFIX = "dockier";

/** Max length of an S3 bucket name. */
const MAX_BUCKET_NAME = 63;

/**
 * Sanitize a fragment for use inside an S3 bucket name.
 * S3 naming rules: lowercase letters, numbers and hyphens only, 3–63 characters
 * total, must start and end alphanumeric, no hyphens adjacent to periods.
 */
function sanitizeBucketFragment(name: string, maxLength: number): string {
  let sanitized = name
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")  // Replace invalid chars (underscores, dots, etc.) with hyphens
    .replace(/-{2,}/g, "-")        // Collapse consecutive hyphens
    .replace(/^-+|-+$/g, "");      // Trim leading/trailing hyphens

  if (sanitized.length < 1) sanitized = "app";
  if (sanitized.length > maxLength) {
    sanitized = sanitized.slice(0, maxLength).replace(/-+$/, "");
  }
  return sanitized;
}

/**
 * Bucket holding the built site.
 *
 * Derived from the account id and the repo name — deliberately stable across
 * deploys. `destroy()` recomputes this name to delete the bucket, and the
 * CloudFormation stack's origin points at it, so folding anything per-deploy
 * (a deployment id, a commit) into the name would create a fresh bucket on every
 * deploy, orphan the previous one, and leave teardown deleting the wrong thing.
 *
 * `generation` is the one thing that does change it, and it changes only when a
 * teardown releases the infrastructure (`projects.settings.infraGeneration`).
 * S3 bucket names are global and are NOT immediately reusable after a delete:
 * recreating one answers `OperationAborted` — "a conflicting conditional
 * operation is currently in progress" — for minutes, so a teardown followed by
 * a redeploy failed on the name it had just released. A per-teardown counter
 * sidesteps that while staying stable for retries and ordinary redeploys, which
 * is what keeps teardown able to find the bucket. Generation 1 (and an absent
 * one) keeps the original name, so existing sites are untouched.
 */
export function staticSiteBucketName(accountId: string, repoName: string, generation = 1): string {
  const suffix = generation > 1 ? `-g${generation}` : "";
  const fixed = `${BUCKET_PREFIX}-${accountId}--static${suffix}`.length;
  const repo = sanitizeBucketFragment(repoName, MAX_BUCKET_NAME - fixed);
  return `${BUCKET_PREFIX}-${accountId}-${repo}-static${suffix}`;
}

/** Bucket used to stage CloudFormation templates. One per account. */
export function templateBucketName(accountId: string): string {
  return `${BUCKET_PREFIX}-${accountId}-templates`;
}

/** How CloudFront should answer a request with no object behind it. */
export interface NotFoundBehaviour {
  /** Object to return. */
  pagePath: string;
  /** HTTP status to return with it. */
  responseCode: string;
}

/**
 * Decide how to handle a request for a path that does not exist, based on what
 * the build actually produced.
 *
 * A single-page app serves its shell for every unknown path with a 200 so the
 * client-side router can take over. A multi-page site must not: doing so makes
 * every sub-page render the homepage with a success status, which looks exactly
 * like broken navigation and hides real 404s. This was the original behaviour
 * for every static site and it broke multi-page builds.
 *
 * Decided from the uploaded object keys rather than the detected framework —
 * the framework label is unreliable (an Astro repo was detected as "spa"),
 * whereas the file layout is ground truth.
 */
export function looksLikeSpa(objectKeys: string[]): boolean {
  const htmlKeys = objectKeys.filter((k) => k.toLowerCase().endsWith(".html"));
  // A dedicated 404 page is something only a multi-page generator emits.
  const has404 = htmlKeys.some((k) => k.toLowerCase() === "404.html");
  if (has404) return false;
  // One HTML file and nothing else to route to: an SPA shell.
  return htmlKeys.length <= 1;
}

/** Resolve the CloudFront error behaviour for a build's object keys. */
export function notFoundBehaviourFor(objectKeys: string[]): NotFoundBehaviour {
  if (looksLikeSpa(objectKeys)) {
    return { pagePath: "/index.html", responseCode: "200" };
  }
  const has404 = objectKeys.some((k) => k.toLowerCase() === "404.html");
  // Multi-page: return a real not-found status. Prefer the generator's own 404
  // page; fall back to the homepage body, but still with a 404 status so the
  // response is at least honest.
  return { pagePath: has404 ? "/404.html" : "/index.html", responseCode: "404" };
}

/**
 * Directories a generator fills exclusively with content-hashed files — Vite and
 * Astro, Next, Nuxt, SvelteKit. Every one of these frameworks copies a project's
 * own `public/` to the ROOT of the output, so nothing hand-named lands here.
 *
 * This is the reliable half of the test below. Vite's hash is 8 base64url
 * characters and about a fifth of them carry no digit at all
 * (`assets/index-DdfsWXQS.css` is a real one), so judging those by name alone
 * would hand two assets of the same build two different policies.
 */
const HASHED_OUTPUT_DIRS = ["assets/", "_astro/", "_next/static/", "_nuxt/", "_app/immutable/"];

/**
 * May this object be cached forever — i.e. will its NAME change when its content
 * does?
 *
 * The two mistakes are not symmetric. A false positive promises a year of
 * immutability for a name that gets reused, and no CDN invalidation can take
 * that promise back out of a visitor's browser; a false negative costs one
 * conditional request. So outside the directories above the name has to look
 * unmistakably generated — an 8+ character final segment mixing letters with
 * digits, which covers `main.1a2b3c4d.js` at a custom path while leaving
 * `hero-illustration.svg` (no digit) and `photo-2024.jpg` (too short) to
 * revalidate.
 */
function isImmutableAsset(objectKey: string): boolean {
  if (HASHED_OUTPUT_DIRS.some((dir) => `/${objectKey}`.includes(`/${dir}`))) return true;

  const name = objectKey.slice(objectKey.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return false;
  const stem = name.slice(0, dot);
  const segment = stem.slice(Math.max(stem.lastIndexOf("."), stem.lastIndexOf("-")) + 1);
  return (
    segment.length >= 8 &&
    /^[A-Za-z0-9_]+$/.test(segment) &&
    /\d/.test(segment) &&
    /[A-Za-z]/.test(segment)
  );
}

/**
 * `Cache-Control` for one uploaded object.
 *
 * HTML always revalidates: it is the document that names every hashed asset, so
 * it is what makes a deploy visible. Everything else used to be sent as
 * `immutable` for a year regardless of its name, which is right for a build's
 * fingerprinted assets and wrong for `logo.png`, `style.css` or `robots.txt` —
 * those keep their name across deploys, so the header told every browser to
 * never ask for them again.
 */
export function cacheControlFor(objectKey: string): string {
  if (objectKey.toLowerCase().endsWith(".html")) return "no-cache";
  return isImmutableAsset(objectKey)
    ? "public, max-age=31536000, immutable"
    : "public, max-age=0, must-revalidate";
}

/**
 * AWS S3 + CloudFront adapter.
 *
 * Handles static site deployments to AWS S3 with CloudFront CDN.
 * No Docker image is needed — the adapter builds the static site locally,
 * uploads the output files to an S3 bucket, and provisions a CloudFront
 * distribution using the s3.yml CloudFormation template.
 */
export class AwsS3Adapter implements DeployAdapter {
  readonly id = "aws-s3";

  supports(provider: string, deployStrategy: string): boolean {
    return provider === "aws" && deployStrategy === "static";
  }

  /**
   * No Docker image needed for static sites.
   */
  async pushImage(_ctx: AdapterContext, _localImage: string): Promise<PushImageResult> {
    return { skipped: true, remoteImageUri: "" };
  }

  /**
   * No-op for static sites — there is no container to inject env vars into.
   */
  async injectEnvVars(
    _ctx: AdapterContext,
    _envVars: Array<{ name: string; value: string }>,
  ): Promise<void> {
    // Static sites have no runtime container, so env var injection is a no-op.
  }

  /**
   * Build static site, upload to S3, and provision CloudFront via CloudFormation.
   *
   * Steps:
   * 1. Get AWS account ID via STS
   * 2. Build the static site locally using the detected package manager
   * 3. Identify the output directory (dist, build, out, .output/public, etc.)
   * 4. Create S3 bucket if it doesn't exist
   * 5. Sync static files to S3 with correct content types and cache headers
   * 6. Read the s3.yml CloudFormation template
   * 7. Upload template to S3
   * 8. Create or update CloudFormation stack with parameters
   * 9. Handle ROLLBACK_COMPLETE state
   * 10. Poll stack status
   * 11. Extract AppUrl (CloudFront domain) from stack outputs
   */
  async provisionInfrastructure(
    ctx: AdapterContext,
    _imageUri: string,
  ): Promise<ProvisionResult> {
    const { deploymentId, repoName, repoDir, region, credential, appendLog } =
      ctx;

    const credentials: AwsCredentials = toAwsCredentials(credential);
    if (!credentials.accessKeyId || !credentials.secretAccessKey) {
      throw new Error("AWS credentials not configured on provider.");
    }

    // Where the application actually lives inside the clone. Everything that
    // reads the repository — install, build, output detection — works from here,
    // while `repoDir` stays the clone root for log paths. Already normalized by
    // the service client, so it cannot climb out of the clone.
    const appDir = ctx.rootDirectory ? join(repoDir, ctx.rootDirectory) : repoDir;

    // 1. Get AWS account ID via STS
    await appendLog("── AWS S3 Static Site Deploy ──────");
    const accountId = await getAwsAccountId(region, credentials);
    if (!accountId) {
      throw new Error("Could not determine AWS account ID from credentials");
    }
    await appendLog("ℹ Static site — skipping Docker build");

    // 2. Build the static site locally
    await appendLog(`${stageMarker(NATIVE_STAGE.BUILD_SITE)} ── Build Static Site ──────────────`);
    if (appDir !== repoDir) {
      await appendLog(`ℹ Building from ${ctx.rootDirectory}/ inside the repository`);
    }
    const blockReason = getStaticDeployBlockReason({
      detectedStack: ctx.detectedStack,
      techStack: ctx.event.techStack || [],
      hasPayload: hasPayloadCms(appDir),
    });
    if (blockReason) {
      throw new Error(blockReason);
    }

    const packageManager = ("packageManager" in ctx.detectedStack ? ctx.detectedStack.packageManager : null) || "npm";
    // Install where the manifest is, build where the app is. A workspace
    // monorepo keeps its lockfile at the repository root and `pnpm install`
    // from a package inside it refuses to run; a repository that only carries a
    // package.json inside the subdirectory has to install there instead.
    // Installing at the root also keeps `handOverBuildDir` chowning the whole
    // clone to the unprivileged build account, as it does for every other repo.
    const installDir = appDir !== repoDir && !existsSync(join(repoDir, "package.json")) ? appDir : repoDir;
    await installDeps({ repoDir: installDir, packageManager, runCmd: ctx.runCmd, appendLog });
    const buildOk = await buildSite({ repoDir: appDir, techStack: ctx.event.techStack || [], runCmd: ctx.runCmd, appendLog, packageManager });
    if (!buildOk) {
      throw new Error("Static site build failed. Fix build errors before deploying to S3.");
    }

    // 3. Identify the output directory
    const uploadDir = findOutputDir(appDir);
    await appendLog(`ℹ Build output: ${uploadDir.replace(repoDir, ".")}`);

    const hasIndex = await ensureIndexHtml(uploadDir, appendLog);
    if (!hasIndex) {
      throw new Error(
        "No index.html in build output. Static S3 hosting requires exported HTML (e.g. Next.js output: 'export', Vite dist/, or Nuxt generate).",
      );
    }
    // 4. Create S3 bucket if it doesn't exist.
    //
    // Reuse the bucket a previous deploy of this project created. The derived
    // name depends on the repo name, so after a repo rename a fresh derivation
    // uploads the site to a new bucket while the CloudFront origin still points
    // at the old one — the deploy reports success and serves stale content.
    const websiteBucket = ctx.priorStaticBucket || staticSiteBucketName(accountId, repoName, ctx.infraGeneration);
    await appendLog(`${stageMarker(NATIVE_STAGE.UPLOAD)} ── Upload to S3 ───────────────────`);
    await appendLog(`ℹ Bucket: ${websiteBucket}`);

    const { S3Client, PutObjectCommand, PutPublicAccessBlockCommand } = await getS3();
    const s3 = new S3Client({ region, credentials });

    await ensureS3Bucket(region, credentials, websiteBucket);

    // Allow CloudFormation to attach a bucket policy for CloudFront OAC access.
    // We keep BlockPublicAcls and IgnorePublicAcls true (no public ACLs), but
    // allow bucket policies so CloudFront can read via OAC.
    await s3.send(new PutPublicAccessBlockCommand({
      Bucket: websiteBucket,
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        IgnorePublicAcls: true,
        BlockPublicPolicy: false,
        RestrictPublicBuckets: false,
      },
    }));

    // 5. Sync static files to S3 with correct content types and cache headers
    const objectKeys = await this.syncFilesToS3(s3, websiteBucket, uploadDir, appendLog);

    // Decide how CloudFront answers unknown paths, from what the build produced.
    const notFound = notFoundBehaviourFor(objectKeys);
    await appendLog(
      looksLikeSpa(objectKeys)
        ? "ℹ Single-page app detected — unknown paths will serve index.html (client-side routing)"
        : `ℹ Multi-page site detected — unknown paths will return ${notFound.responseCode} from ${notFound.pagePath}`,
    );

    // 6. Read the s3.yml CloudFormation template
    await appendLog(`${stageMarker(NATIVE_STAGE.CDN)} ── CloudFormation Deploy ──────────`);
    const templateBody = readCfnTemplate("s3.yml");

    // 7. Upload template to S3
    const templateBucket = templateBucketName(accountId);
    const templateKey = "s3.yml";

    await ensureS3Bucket(region, credentials, templateBucket);
    await s3.send(
      new PutObjectCommand({
        Bucket: templateBucket,
        Key: templateKey,
        Body: templateBody,
        ContentType: "text/yaml",
      }),
    );
    const templateUrl = `https://${templateBucket}.s3.amazonaws.com/${templateKey}`;
    await appendLog("✓ Template uploaded to S3");

    // 8. Build CloudFormation parameters.
    //
    // SourceBucket is authoritative: the template references it for the bucket
    // policy and the CloudFront origin rather than re-deriving the name, so the
    // naming rule lives in one place (staticSiteBucketName) instead of being
    // duplicated in YAML. AppName is only used for human-facing labels — the
    // OAC name, the distribution comment, and tags.
    const stackName = ctx.stackName;
    const params = [
      { ParameterKey: "AppName", ParameterValue: sanitizeBucketFragment(repoName, 40) },
      { ParameterKey: "SourceBucket", ParameterValue: websiteBucket },
      { ParameterKey: "BuildId", ParameterValue: deploymentId },
      { ParameterKey: "ErrorPagePath", ParameterValue: notFound.pagePath },
      { ParameterKey: "ErrorResponseCode", ParameterValue: notFound.responseCode },
    ];

    // Carry the project's existing custom domains through the deploy. Passing
    // empty values would make CloudFormation strip the aliases and certificate
    // off the distribution, taking a working domain offline on an unrelated push.
    //
    // Both are only sent together: CloudFront rejects a distribution that has
    // aliases but the default certificate, so if the certificate is not issued
    // yet the aliases wait for the domains applier to attach them.
    // projectId is optional on the pipeline event; with no project there are no
    // domains to preserve and both parameters stay empty.
    //
    // Lazily imported: the service client pulls in the Supabase admin client,
    // which reads validated config at module load. A static import here would
    // put that in the module graph of anything importing this adapter — the
    // naming unit tests import it without booting config.
    const domainProjectId = ctx.event.projectId;
    let domainNames: string[] = [];
    let certificateArn: string | null = null;
    if (domainProjectId) {
      const { listProjectDomainNames, findIssuedAcmArnForDomains } = await import(
        "../../../../shared/service-clients/domains.js"
      );
      domainNames = await listProjectDomainNames(domainProjectId);
      certificateArn = await findIssuedAcmArnForDomains(domainProjectId, domainNames);
    }
    const aliasesToApply = certificateArn ? domainNames : [];

    params.push(
      { ParameterKey: "DomainAliases", ParameterValue: aliasesToApply.join(",") },
      { ParameterKey: "CertificateArn", ParameterValue: certificateArn ?? "" },
    );

    if (domainNames.length > 0 && !certificateArn) {
      await appendLog(
        `  Custom domains are configured but no certificate is issued yet — they will be attached once validation completes.`,
      );
    } else if (aliasesToApply.length > 0) {
      await appendLog(`✓ Preserving ${aliasesToApply.length} custom domain(s) on the distribution`);
    }

    // The template gained DomainAliases/CertificateArn, so the first deploy
    // after this change runs a real CloudFront distribution update even when
    // both are empty. Resolved behaviour is identical; it just takes longer.
    await appendLog("  Note: CloudFront distribution updates take 5-20 minutes.");

    // 9. Create or update CloudFormation stack
    const { CloudFormationClient } = await getCfn();
    const cfn = new CloudFormationClient({ region, credentials });

    await cleanupStuckStack(cfn, stackName, appendLog);

    const { isUpdate, noUpdatesResult } = await createOrUpdateStack({
      cfn,
      stackName,
      templateUrl,
      params,
      deploymentId,
      appendLog,
    });

    if (noUpdatesResult) return noUpdatesResult;

    // 10. Poll stack status
    return await pollStackStatus({ cfn, stackName, isUpdate, appendLog });
  }

  /**
   * Purge the CDN so visitors get the files this deploy just uploaded.
   *
   * The files land in S3 during `provisionInfrastructure`, but CloudFront keeps
   * serving whatever each edge already cached until its TTL expires — the
   * managed CachingOptimized policy defaults to 24 h, per object and in no
   * particular order, so a successful deploy was invisible for up to a day with
   * nothing in the log to explain it.
   *
   * The call returns when CloudFront accepts the invalidation, not when every
   * edge has dropped its copy — the deploy deliberately does not wait for that.
   * One `/*` path per deploy, which is also one unit against CloudFront's free
   * monthly allowance of 1 000, where a per-file list would be hundreds.
   */
  async runPostDeploy(ctx: AdapterContext, provision: ProvisionResult): Promise<void> {
    // Present on a create as well as an update, so a first deploy invalidates an
    // empty cache. Not worth branching on: the cost is one path, and the id is
    // missing only when the stack outputs could not be read at all.
    const distributionId = provision.outputs.DistributionId;
    if (!distributionId) return;

    try {
      const { CloudFrontClient, CreateInvalidationCommand } = await getCloudFront();
      const cloudfront = new CloudFrontClient({
        region: "us-east-1",
        credentials: toAwsCredentials(ctx.credential),
      });
      await cloudfront.send(
        new CreateInvalidationCommand({
          DistributionId: distributionId,
          InvalidationBatch: {
            // Must be unique per distribution, and the deployment id alone is
            // not: a retried job re-runs this with the same id, and CloudFront
            // answers a repeated reference by returning the FIRST invalidation
            // without purging anything. The retry re-clones the branch, so its
            // upload can differ from the one that was already purged.
            CallerReference: `${ctx.deploymentId}-${Date.now()}`,
            Paths: { Quantity: 1, Items: ["/*"] },
          },
        }),
      );
      await ctx.appendLog("✓ CloudFront cache invalidated — the new files reach visitors within a few minutes");
    } catch (e: unknown) {
      // Never fail a finished deploy over the purge. The site IS uploaded, and
      // every tenant policy issued before this existed lacks the action — which
      // is why the message names it instead of printing a bare AccessDenied.
      const message = getErrMsg(e);
      await ctx.appendLog(
        /AccessDenied|not authorized/i.test(message)
          ? "⚠ Cache not invalidated: these credentials lack cloudfront:CreateInvalidation. Until it is added, visitors keep the previous files until each CloudFront edge expires them (up to 24h). Settings → Providers shows the current policy."
          : `⚠ Cache not invalidated: ${message}`,
      );
    }
  }

  // ── Private helpers ──────────────────────────────────────────────

  /**
   * Sync files from a local directory to an S3 bucket.
   * Uploads with the right MIME type and `Cache-Control` (see `cacheControlFor`).
   */
  private async syncFilesToS3(
    s3: S3Client,
    bucket: string,
    uploadDir: string,
    appendLog: (line: string) => Promise<void>,
  ): Promise<string[]> {
    const { PutObjectCommand } = await getS3();

    let fileCount = 0;
    const filesToUpload: Array<{ fullPath: string; objectKey: string }> = [];

    const collectFiles = async (dir: string, prefix: string): Promise<void> => {
      const entries = await readdir(dir);
      for (const entry of entries) {
        if (SKIP_DIRS.has(entry)) continue;

        const fullPath = join(dir, entry);
        const objectKey = prefix ? `${prefix}/${entry}` : entry;
        const stats = await stat(fullPath);

        if (stats.isDirectory()) {
          await collectFiles(fullPath, objectKey);
        } else {
          filesToUpload.push({ fullPath, objectKey });
        }
      }
    };

    await collectFiles(uploadDir, "");

    const uploadFile = async (file: { fullPath: string; objectKey: string }) => {
      const content = await readFile(file.fullPath);
      const ext = extname(file.fullPath).toLowerCase();
      const contentType = MIME_TYPES[ext] || "application/octet-stream";

      const cacheControl = cacheControlFor(file.objectKey);

      await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: file.objectKey,
          Body: content,
          ContentType: contentType,
          CacheControl: cacheControl,
        }),
      );
      fileCount++;
    };

    const concurrencyLimit = 10;
    for (let i = 0; i < filesToUpload.length; i += concurrencyLimit) {
      const batch = filesToUpload.slice(i, i + concurrencyLimit);
      await Promise.all(batch.map(uploadFile));
    }
    await appendLog(`✓ ${fileCount} files uploaded to s3://${bucket}`);
    return filesToUpload.map((f) => f.objectKey);
  }

  async destroy(ctx: DestroyContext): Promise<DestroyResult> {
    const errors: string[] = [];
    const credentials: AwsCredentials = toAwsCredentials(ctx.credential);
    const stackName = ctx.stackName;

    await ctx.appendLog("── Destroy AWS S3 Resources ───────");

    // Delete CloudFormation stack (fire and forget — CloudFront distributions take 15-20 min to delete)
    await destroyCfnStack(stackName, ctx.region, credentials, ctx.appendLog, errors);

    // Delete S3 static site bucket (empty objects first, do this before stack finishes deleting).
    //
    // Prefer the bucket the deployment recorded. Re-deriving it is only a
    // fallback for rows that predate `infra.staticBucket`, and it is wrong
    // whenever the repo was renamed after the deploy — it would compute a name
    // that was never created and leave the real bucket paid for. The derivation
    // is account-scoped and DestroyContext carries no account id, so it costs an
    // STS call; with a persisted name we skip that too.
    try {
      let bucketName = ctx.staticBucket;
      if (!bucketName) {
        const accountId = await getAwsAccountId(ctx.region, credentials);
        if (!accountId) {
          errors.push("Could not determine AWS account ID — static site bucket not deleted");
          return {
            success: false,
            message: `Destroyed stack ${stackName}; bucket left in place: ${errors.join("; ")}`,
            errors,
          };
        }
        // The project's CURRENT generation, so a bucket created after a previous
        // teardown is still found when its deployment never recorded the name
        // (a deploy that failed before success writes no infra).
        bucketName = staticSiteBucketName(accountId, ctx.appName, ctx.infraGeneration);
      }
      const { S3Client, ListObjectsV2Command, DeleteObjectsCommand, DeleteBucketCommand } = await getS3();
      const s3 = new S3Client({ region: ctx.region, credentials });
      let continuationToken: string | undefined;
      do {
        const listed = await s3.send(new ListObjectsV2Command({ Bucket: bucketName, ContinuationToken: continuationToken }));
        if (listed.Contents && listed.Contents.length > 0) {
          await s3.send(new DeleteObjectsCommand({ Bucket: bucketName, Delete: { Objects: listed.Contents.map(o => ({ Key: o.Key! })) } }));
        }
        continuationToken = listed.IsTruncated ? listed.NextContinuationToken : undefined;
      } while (continuationToken);
      await s3.send(new DeleteBucketCommand({ Bucket: bucketName }));
      await ctx.appendLog(`✓ S3 bucket ${bucketName} deleted`);
    } catch (e: unknown) {
      // An already-absent bucket is a success, not a failure. Anything else
      // leaves a bucket the tenant keeps paying for, so surface it instead of
      // swallowing it (this used to be an empty catch).
      const message = getErrMsg(e);
      if (/NoSuchBucket|NotFound/i.test(message)) {
        await ctx.appendLog("ℹ Static site bucket already gone");
      } else {
        errors.push(`Bucket delete: ${message}`);
        await ctx.appendLog(`⚠ Could not delete the static site bucket: ${message}`);
      }
    }

    return {
      success: errors.length === 0,
      message: errors.length > 0 ? `Partially destroyed: ${errors.join("; ")}` : `Destroyed stack ${stackName}, S3 bucket`,
      errors,
    };
  }
}
