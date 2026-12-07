/**
 * Deployment domain types — single source of truth.
 *
 * Backend Zod schemas: backend/src/services/deploy/schemas.ts
 */

export type DeploymentStatus =
  | "pending"
  | "building"
  | "deploying"
  | "success"
  | "failed"
  | "destroyed"
  | "cancelled";

export type DeployStrategy = "vps" | "managed" | "static";

/**
 * What started a deployment. Stored on `deployments.triggered_by`; an unknown
 * value from an older row reads as "manual".
 */
export type DeployTrigger = "manual" | "push" | "hook";

export interface Deployment {
  id: string;
  providerId: string;
  projectId: string;
  projectName: string;
  repo: string;
  branch: string;
  status: DeploymentStatus;
  logs: string;
  appUrl: string;
  commitHash: string;
  dockerImage: string;
  deployStrategy: DeployStrategy;
  /**
   * Cloud region the deployment runs in, e.g. "us-east-1". Empty when unknown:
   * a project whose server predates migration 0096 ran in the provider's
   * default region, and nothing records which that was at the time.
   */
  region?: string;
  /** What started it: "manual" (UI/API), "push" (git push), "hook" (deploy hook call). */
  triggeredBy?: DeployTrigger;
  createdAt: string;
  updatedAt?: string;
}
