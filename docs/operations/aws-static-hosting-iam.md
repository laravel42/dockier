# AWS IAM policy for static site hosting

Static deploys (`deployStrategy: "static"`) run through `AwsS3Adapter`, which uses
the **tenant's own AWS credentials** from their configured server provider. Those
credentials need permissions beyond a VPS/ECS deploy, because the adapter creates
an S3 bucket and a CloudFront distribution directly.

Derived from `backend/src/services/deploy/domain/adapters/aws-s3.ts`, the
`s3.yml` CloudFormation template, and `infra/aws-helpers.ts`. If any of those
change, update this document.

> **The same JSON is in the product UI**, in `frontend/src/data/awsIamPolicy.ts`,
> rendered by `pages/Settings/components/AwsIamPolicyHint.tsx` in the AWS
> credential form. Two copies by necessity: a tenant pastes the policy into IAM
> before their access key is any use, and cannot read this repository. **Change
> both together.** This file is the one that explains *why* each permission is
> there; the UI copy is the policy and nothing else, with the bucket and object
> statements merged into one. `frontend/src/__tests__/aws-iam-policy-sync.test.ts`
> parses the JSON block below and fails if the two grant different actions, so
> the statement grouping may differ but the permission set may not.

Two scopes are covered, because one set of credentials serves both:

- **Static deploys and their custom domains** — S3, CloudFormation, CloudFront, ACM.
- **Provisioning the Dokploy server** — EC2 only. Everything else about a Dokploy
  deploy (build, containers, databases, compose, domains, commands) goes through
  the Dokploy API or SSH and touches no AWS API.

Deliberately **not** covered: the legacy native container pipeline
(`DEPLOY_PROVIDER=native` with `vps` / `managed`). It additionally needs ECR, ECS,
CodeBuild, SNS, SSM, CloudWatch Logs, Elastic Load Balancing, Application Auto
Scaling, IAM role creation, and S3 under the `image-builder-*` namespace rather
than `dockier-*`. If a project deployed that way is still alive, its teardown
needs those too.

## Resource namespace

Every bucket Dockier creates is `dockier-<account-id>-…`:

| Resource | Name |
|---|---|
| Built site | `dockier-<account-id>-<repo>-static` |
| CloudFormation template staging | `dockier-<account-id>-templates` |

Both are produced by `staticSiteBucketName()` / `templateBucketName()` in the
adapter — the naming rule lives there and nowhere else. `s3.yml` receives the
bucket name through its required `SourceBucket` parameter rather than deriving it,
so the two cannot drift.

Two reasons for this shape. S3 bucket names are **globally unique across all of
AWS**, so the account id is what stops a generic repo name colliding with a
stranger's bucket. And it lets the policy below scope S3 to
`arn:aws:s3:::dockier-*` instead of a pattern like `*-static-site`, which would
grant access to any similarly-named bucket in any account.

The site bucket name is deliberately **stable across deploys** — derived from the
account and repo only. `destroy()` recomputes it to delete the bucket and the
CloudFront origin points at it, so folding anything per-deploy into the name
would create a new bucket each deploy, orphan the previous one, and leave
teardown deleting the wrong thing.

> **Note:** CloudFormation **stack** names are still `image-builder-app-<name>`
> via `stackNameFor()` in `lib/naming.ts`, and stacks are tagged
> `ManagedBy=image-builder`. The prefix is legacy, but **this adapter is what
> keeps it alive** — not the EC2/ECS adapters it is nominally shared with, which
> have never created a stack here. Renaming it today orphans the live static
> stacks, because `provisionInfrastructure()` and `destroy()` both recompute the
> name instead of reading the `stackName` persisted on the deployment. See the
> namespace-migration task in `.kiro/specs/static-deploy-targets/tasks.md`.

## What the adapter does, and what each step needs

| Step | Code | Permission |
|---|---|---|
| Resolve account id | `getAwsAccountId()` | `sts:GetCallerIdentity` |
| Check / create the site bucket | `ensureS3Bucket()` → `HeadBucket`, `CreateBucket` | `s3:ListBucket`, `s3:CreateBucket` |
| Allow CloudFront OAC to read | `PutPublicAccessBlockCommand` | `s3:PutBucketPublicAccessBlock` |
| Upload the built site | `syncFilesToS3()` | `s3:PutObject` |
| Stage the CFN template | `ensureS3Bucket` + `PutObject` on the templates bucket | `s3:CreateBucket`, `s3:PutObject` |
| Create / update the stack | `createOrUpdateStack()`, `pollStackStatus()` | `cloudformation:CreateStack`, `UpdateStack`, `DescribeStacks` |
| Bucket policy for the distribution | `AWS::S3::BucketPolicy` in `s3.yml` | `s3:PutBucketPolicy`, `s3:GetBucketPolicy` |
| CDN + origin access | `AWS::CloudFront::Distribution`, `AWS::CloudFront::OriginAccessControl` | `cloudfront:*Distribution*`, `cloudfront:*OriginAccessControl*` |
| Clean-URL rewriting | `AWS::CloudFront::Function` in `s3.yml` | `cloudfront:CreateFunction`, `PublishFunction`, `UpdateFunction`, `DescribeFunction`, `GetFunction`, `DeleteFunction` |
| Make the upload visible | `runPostDeploy()` → `CreateInvalidation` on `/*` | `cloudfront:CreateInvalidation` |
| Teardown | `destroy()` | `s3:DeleteObject`, `s3:DeleteBucket`, `cloudformation:DeleteStack`, `cloudfront:DeleteDistribution` |
| Request a custom-domain certificate | `ensureCertificateForDomains()` in `domains/domain/static/aws.ts` | `acm:RequestCertificate`, `acm:AddTagsToCertificate` |
| Read certificate status + validation record | `describeCertificateWithRetry()` | `acm:DescribeCertificate` |
| Adopt an existing certificate | the adoption scan in `domains/domain/static/aws.ts` | `acm:ListCertificates`, `acm:ListTagsForCertificate` |
| Attach the alias + certificate to the CDN | `updateStackDomainParameters()` | `cloudformation:UpdateStack` plus the CloudFront distribution-update actions already granted above |
| Reap a project's orphaned certificates | `reapOrphanedCertificates()` | `acm:ListCertificates`, `acm:ListTagsForCertificate`, `acm:DeleteCertificate` |

## What provisioning a Dokploy server needs

`provisionEc2Instance()` / `terminateEc2Instance()` in
`deploy/domain/dokploy/provisioning/aws-ec2.ts`, reached from
`stages/provision-server.ts` when a project asks for a new AWS server. One EC2
instance, one security group, one imported key pair — no IAM role, no instance
profile, no Elastic IP, no CloudFormation.

| Step | Code | Permission |
|---|---|---|
| Register Dokploy's SSH key | `ImportKeyPair`, `DescribeKeyPairs` on a duplicate | `ec2:ImportKeyPair`, `ec2:DescribeKeyPairs` |
| Find or create the shared security group (22/80/443 from anywhere) | `ensureSecurityGroup()` | `ec2:DescribeSecurityGroups`, `ec2:CreateSecurityGroup`, `ec2:AuthorizeSecurityGroupIngress` |
| Resolve the newest Canonical Ubuntu AMI | `resolveUbuntuAmi()` | `ec2:DescribeImages` |
| Pick a subnet in an AZ that offers the instance type | `resolveSubnetForType()` | `ec2:DescribeInstanceTypeOfferings`, `ec2:DescribeSubnets` |
| Launch the instance, tagged `Name` + `ManagedBy=dockier` | `RunInstances` | `ec2:RunInstances`, `ec2:CreateTags` |
| Wait for a public IP; later liveness checks | `waitForPublicIp()`, `ec2InstanceIsAlive()` | `ec2:DescribeInstances` |
| Teardown | `terminateEc2Instance()` | `ec2:TerminateInstances` |

`ec2:CreateTags` is not optional: tag-on-create is authorized separately, so
without it `RunInstances` is denied outright.

The security group is created with no `VpcId`, so this assumes the account has
a **default VPC** in the region. Observed, not inferred: in a region whose
default VPC had been deleted, `CreateSecurityGroup` fails with
`VPCIdNotSpecified` / "No default VPC for this user". The fix is one call,
`aws ec2 create-default-vpc --region <region>`, or VPC → Actions → Create
default VPC in the console.

The launch does pass a `SubnetId`, chosen from the default subnets. Not every
AZ offers every instance type — `us-east-1e` has no Nitro hardware, so no
`t3.*` — and EC2's own random pick of a default subnet lands there often
enough to fail roughly one launch in six. The two describe permissions above
are what let that choice happen before the launch instead. They are
best-effort: denied, the code falls back to letting EC2 choose and, if the
launch then fails on the AZ, retries in one of the AZs AWS names in the error.
So a narrower policy still works, just noisily.

Without a CloudFormation service role, CloudFormation performs its operations
using the permissions of the **calling identity**. That is why the caller needs
the CloudFront and bucket-policy permissions even though CloudFormation makes
those calls. Introducing a dedicated service role later would move those
permissions onto the role and require only `iam:PassRole` here — a worthwhile
tightening, but out of scope for now.

## Policy

CloudFormation actions are limited to the five the code actually invokes:
`CreateStack`, `UpdateStack`, `DescribeStacks`, `DeleteStack`, and
`DescribeStackEvents`.

`DescribeStackEvents` is what makes a failed deploy diagnosable. A rolled-back
stack reports an empty `StackStatusReason`, so without events the log can only
say "UPDATE_ROLLBACK_COMPLETE" and the user has no idea which resource broke.
Diagnosis is best-effort — if the permission is missing, the deploy still fails
with the status alone plus a warning, rather than failing differently.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AccountIdentity",
      "Effect": "Allow",
      "Action": "sts:GetCallerIdentity",
      "Resource": "*"
    },
    {
      "Sid": "DokployServerProvisioning",
      "Effect": "Allow",
      "Action": [
        "ec2:ImportKeyPair",
        "ec2:DescribeKeyPairs",
        "ec2:CreateSecurityGroup",
        "ec2:DescribeSecurityGroups",
        "ec2:AuthorizeSecurityGroupIngress",
        "ec2:DescribeImages",
        "ec2:DescribeInstanceTypeOfferings",
        "ec2:DescribeSubnets",
        "ec2:RunInstances",
        "ec2:CreateTags",
        "ec2:DescribeInstances",
        "ec2:TerminateInstances"
      ],
      "Resource": "*"
    },
    {
      "Sid": "DockierBuckets",
      "Effect": "Allow",
      "Action": [
        "s3:CreateBucket",
        "s3:ListBucket",
        "s3:GetBucketLocation",
        "s3:PutBucketPublicAccessBlock",
        "s3:GetBucketPolicy",
        "s3:PutBucketPolicy",
        "s3:DeleteBucket"
      ],
      "Resource": "arn:aws:s3:::dockier-*"
    },
    {
      "Sid": "DockierBucketObjects",
      "Effect": "Allow",
      "Action": [
        "s3:PutObject",
        "s3:GetObject",
        "s3:DeleteObject"
      ],
      "Resource": "arn:aws:s3:::dockier-*/*"
    },
    {
      "Sid": "StackManagement",
      "Effect": "Allow",
      "Action": [
        "cloudformation:CreateStack",
        "cloudformation:UpdateStack",
        "cloudformation:DescribeStacks",
        "cloudformation:DescribeStackEvents",
        "cloudformation:DeleteStack"
      ],
      "Resource": "*"
    },
    {
      "Sid": "CdnDistribution",
      "Effect": "Allow",
      "Action": [
        "cloudfront:CreateDistribution",
        "cloudfront:GetDistribution",
        "cloudfront:GetDistributionConfig",
        "cloudfront:UpdateDistribution",
        "cloudfront:DeleteDistribution",
        "cloudfront:CreateInvalidation",
        "cloudfront:TagResource",
        "cloudfront:CreateOriginAccessControl",
        "cloudfront:GetOriginAccessControl",
        "cloudfront:UpdateOriginAccessControl",
        "cloudfront:DeleteOriginAccessControl",
        "cloudfront:CreateFunction",
        "cloudfront:PublishFunction",
        "cloudfront:UpdateFunction",
        "cloudfront:DescribeFunction",
        "cloudfront:GetFunction",
        "cloudfront:DeleteFunction",
        "cloudfront:ListTagsForResource"
      ],
      "Resource": "*"
    },
    {
      "Sid": "StaticDomainCertificates",
      "Effect": "Allow",
      "Action": [
        "acm:RequestCertificate",
        "acm:AddTagsToCertificate",
        "acm:DescribeCertificate",
        "acm:ListTagsForCertificate",
        "acm:DeleteCertificate"
      ],
      "Resource": "arn:aws:acm:us-east-1:*:certificate/*"
    },
    {
      "Sid": "StaticDomainCertificateDiscovery",
      "Effect": "Allow",
      "Action": "acm:ListCertificates",
      "Resource": "*"
    }
  ]
}
```

CloudFront does not support resource-level permissions for these actions, hence
`"Resource": "*"` there.

`acm:ListCertificates` is a list operation with no certificate in scope, so it
does not support resource-level permissions either and must be `"*"`. The other
five ACM actions are pinned to `us-east-1`, which is the only region Dockier
requests a certificate in. The account field is a `*` so the policy pastes into
IAM unedited; replacing it with the account id changes nothing operationally,
since an identity policy grants no cross-account access either way. What the
region pin does buy is a bound on `acm:DeleteCertificate`: certificates outside
`us-east-1` — an ALB's, say — are out of reach. Inside the region it still
reaches every certificate; only the code restricts deletion to the ones tagged
`dockier:managed` + `dockier:projectId`.

`cloudfront:CreateInvalidation` is the one action Dockier calls against
CloudFront directly rather than through CloudFormation — `runPostDeploy` in
`adapters/aws-s3.ts` purges the distribution after every upload. **A policy
attached before this existed does not have it**, and the symptom is mild enough
to miss: the deploy still succeeds and the log carries one line saying the cache
was not invalidated. Add it to an existing policy; nothing else changes.

## Notes

- **`s3:ListBucket` covers `HeadBucket`.** There is no `s3:HeadBucket` action —
  the existence check in `ensureS3Bucket` is authorized by `s3:ListBucket`. A
  missing bucket surfaces as a 404 and the adapter creates it; a *permissions*
  failure surfaces as a 403 and is rethrown.
- **Every deploy invalidates `/*`.** The distribution uses CloudFront's
  CachingOptimized policy (`658327ea-f89d-4fab-a63d-7e88639e58f6`), whose default
  TTL is 24 h, so without a purge a finished deploy reached each edge only as
  that TTL expired — per object, in no order, with nothing in the log to explain
  it. One `/*` path per deploy also keeps this inside CloudFront's free monthly
  allowance of 1 000 paths, which a per-file list would not.
  The upload's own `Cache-Control` still matters, because an invalidation
  reaches CloudFront and never a visitor's browser: `cacheControlFor()` sends
  HTML as `no-cache`, a build's hashed assets as `immutable`, and everything
  whose name survives the next deploy (`logo.png`, `style.css`, `robots.txt`) as
  `max-age=0, must-revalidate`. Those used to go out as `immutable` for a year
  too, which no purge could undo.
- **First distribution is slow.** CloudFront takes 15–20 minutes to provision and
  about as long to delete. A deploy sitting in `deploying` is usually normal.
- **`us-east-1` is special.** `CreateBucket` omits `LocationConstraint` there and
  sets it everywhere else; handled in `lib/aws.ts`.
- **`cloudfront:ListTagsForResource` is required even though no Dockier code
  calls it.** CloudFormation's *read* handler for CloudFront resources looks up
  tags, and a `Fn::GetAtt` against a resource triggers that read. Without it,
  `!GetAtt UriRewriteFunction.FunctionMetadata.FunctionARN` fails with
  `Access denied for operation 'AWS::CloudFront::Function'` **after** the function
  has been created successfully, and the whole stack update rolls back. Using the
  alternative `FunctionARN` attribute does not avoid it — both go through the same
  read handler. This is the one permission that cannot be derived from the
  adapter's own SDK calls.
  If a future template change *removes* a tag rather than changing its value,
  `cloudfront:UntagResource` will be needed too; changing a value only needs
  `TagResource`, which is already granted.
- **Clean URLs need the CloudFront Function.** OAC requires an S3 *REST* origin,
  which resolves a request path to an object key verbatim — no `.html` suffixing
  and no directory index resolution beyond `DefaultRootObject` for `/`. Without
  the `UriRewriteFunction` in `s3.yml`, a site built to `editor.html` is
  unreachable at `/editor`: S3 answers no-such-key and the request falls through
  to `CustomErrorResponses`. If the new `cloudfront:*Function*` permissions are
  missing, stack creation fails outright rather than degrading.
- **Error responses are per-site-shape.** `ErrorPagePath` / `ErrorResponseCode`
  are set by the adapter from the build's object keys (`notFoundBehaviourFor()`):
  an SPA gets `/index.html` with 200 so its router can handle the route, a
  multi-page site gets `/404.html` with 404. The template previously hardcoded
  the SPA behaviour for everything, which made every sub-page of a multi-page
  site render the homepage with a success status.
- **`acm:AddTagsToCertificate` is inferred, not observed.** `RequestCertificate`
  is called with inline `Tags`, and AWS authorizes tag-on-create as a separate
  action for most services — but this is derived from the ACM API contract rather
  than from a distinct SDK call in the code. Dropping it is survivable: watch for
  an `AddTagsToCertificate` denial on the first attach. It is scoped to the same
  single ARN pattern as the other three, so including it costs nothing
  meaningful. Do not drop `RequestCertificate`.

## Custom domains

Attaching a custom domain to a static site is covered by the policy above. Four
things are worth knowing before debugging a failure.

**ACM is the only new service.** The CloudFormation and CloudFront actions the
domain flow uses are a strict subset of what a static deploy already exercises —
the alias and certificate are attached by an `UpdateStack` against the existing
stack, not by calling CloudFront directly. If a tenant can deploy a static site,
the only grant they are missing is ACM.

**Certificates are always requested in `us-east-1`.** `ACM_REGION` in
`domains/domain/static/aws.ts` pins it, and CloudFront accepts a certificate from
no other region whatever region the stack lives in. So the two ACM statements can
be region-pinned, while the `StackManagement` statement cannot: a project's stack
can live in any region, and pinning it would break the first project deployed
outside `us-east-1`.

**No Route 53 permission is required.** DNS verification is public resolution
through `node:dns`, including the ALIAS-flattening fallback for apex domains.
There is no AWS call anywhere in that path, and Dockier never writes to a
tenant's DNS — the user publishes the routing record and the ACM validation
record at their own provider.

**Superseded certificates are reaped, by tag.** Changing a project's domain set
requests a new certificate (ACM certificates are immutable in their name list),
so each change leaves the previous one detached and unused. Those used to
accumulate in `us-east-1` until the account hit its ACM quota — an earlier
version of this document recorded that as a known leak and said nothing calls
`acm:DeleteCertificate`. It does now: `reapOrphanedCertificates()` in
`domains/domain/static/aws.ts` lists `ISSUED` and `PENDING_VALIDATION`
certificates, keeps the one currently in use, and deletes the rest that carry
**both** `dockier:managed = static-domains` and this project's
`dockier:projectId`. A `ResourceInUseException` while CloudFront is still
detaching is expected and left to the next reconcile. Hence
`acm:DeleteCertificate` in the policy; without it the reap logs a warning and
the leak comes back.
