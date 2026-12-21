/**
 * The IAM policy the tenant's AWS credentials need, shown where the user pastes
 * them — they have to attach it in IAM *before* the access key is any use here,
 * and they cannot read docs/operations/aws-static-hosting-iam.md, which carries
 * the same JSON plus the reasoning behind each permission. Keep the two in sync.
 *
 * It pastes into IAM unedited: the ACM statement wildcards the account id rather
 * than carrying a <placeholder> that makes the ARN invalid.
 */
export const AWS_IAM_POLICY = JSON.stringify(
  {
    Version: "2012-10-17",
    Statement: [
      { Sid: "STSIdentity", Effect: "Allow", Action: "sts:GetCallerIdentity", Resource: "*" },
      {
        Sid: "DokployServerProvisioning",
        Effect: "Allow",
        Action: [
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
          "ec2:TerminateInstances",
        ],
        Resource: "*",
      },
      {
        Sid: "CloudFormationStacks",
        Effect: "Allow",
        Action: [
          "cloudformation:CreateStack",
          "cloudformation:UpdateStack",
          "cloudformation:DeleteStack",
          "cloudformation:DescribeStacks",
          "cloudformation:DescribeStackEvents",
        ],
        Resource: "*",
      },
      {
        Sid: "S3TemplatesAndStaticSites",
        Effect: "Allow",
        Action: [
          "s3:CreateBucket",
          "s3:DeleteBucket",
          "s3:ListBucket",
          "s3:GetBucketLocation",
          "s3:PutObject",
          "s3:GetObject",
          "s3:DeleteObject",
          "s3:PutBucketPolicy",
          "s3:GetBucketPolicy",
          "s3:PutBucketPublicAccessBlock",
        ],
        Resource: ["arn:aws:s3:::dockier-*", "arn:aws:s3:::dockier-*/*"],
      },
      {
        Sid: "CloudFrontStaticSites",
        Effect: "Allow",
        Action: [
          "cloudfront:CreateDistribution",
          "cloudfront:UpdateDistribution",
          "cloudfront:DeleteDistribution",
          "cloudfront:GetDistribution",
          "cloudfront:GetDistributionConfig",
          "cloudfront:CreateInvalidation",
          "cloudfront:CreateOriginAccessControl",
          "cloudfront:GetOriginAccessControl",
          "cloudfront:UpdateOriginAccessControl",
          "cloudfront:DeleteOriginAccessControl",
          "cloudfront:TagResource",
          "cloudfront:ListTagsForResource",
          "cloudfront:CreateFunction",
          "cloudfront:PublishFunction",
          "cloudfront:UpdateFunction",
          "cloudfront:DescribeFunction",
          "cloudfront:GetFunction",
          "cloudfront:DeleteFunction",
        ],
        Resource: "*",
      },
      {
        Sid: "ACMCertificates",
        Effect: "Allow",
        Action: [
          "acm:RequestCertificate",
          "acm:DescribeCertificate",
          "acm:DeleteCertificate",
          "acm:AddTagsToCertificate",
          "acm:ListTagsForCertificate",
        ],
        Resource: "*",
      },
      { Sid: "ACMCertificateDiscovery", Effect: "Allow", Action: "acm:ListCertificates", Resource: "*" },
    ],
  },
  null,
  2,
);
