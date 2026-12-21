/**
 * Project domain types — single source of truth.
 *
 * Backend Zod schemas (backend/src/services/projects/schemas.ts) validate
 * these shapes at runtime; this module defines them for cross-package use.
 */

export type ProjectSourceType = "repository" | "template";

/**
 * Project-level infrastructure lifecycle state.
 *
 * - `none`      — never deployed, or infrastructure never provisioned
 * - `live`      — infrastructure is currently provisioned
 * - `torn_down` — infrastructure was fully torn down; project + history retained
 */
export type InfraState = "none" | "live" | "torn_down";

/** Blocks shown on the project overview page. */
export interface ProjectConfig {
  overviewBlocks?: Record<string, unknown>[];
}

/** User-configurable project settings stored in the `settings` JSONB column. */
export interface ProjectSettings {
  /** UI color theme for the project card/header. */
  color?: string;
  /** Custom avatar URL or emoji identifier. */
  avatar?: string;
  /** Freeform project notes visible on the overview tab. */
  notes?: string;
  /** Detected or manually set framework version (e.g. "18.2", "5.x"). */
  frameworkVersion?: string;
  /** Subdirectory containing the application source (monorepo support). */
  rootDirectory?: string;
  /** Subdirectory for static web assets (e.g. "public", "dist"). */
  webDirectory?: string;
  /** Custom deploy/build script override. */
  deployScript?: string;
  /** Whether to ping a URL after deployment to verify availability. */
  healthCheckEnabled?: boolean;
  /** URL to ping after deployment completes. */
  healthCheckUrl?: string;
  /**
   * Docker Compose deploy configuration. The pipeline reads the stack's file
   * and public service from here rather than from the deploy request, so the
   * choices survive a redeploy and a rollback.
   */
  compose?: {
    path: string;
    entryService?: string;
    entryPort?: number;
  };
  /** What the deploy wizard was set to on the last deploy. */
  deploy?: SavedDeployChoices;
  /**
   * Per-project notification preferences over the organization's channels.
   *
   * Channels belong to the organization and the fan-out notifies every enabled
   * one, so a project can only subtract: `mutedChannels` holds the exceptions
   * and an absent key means every channel notifies this project.
   */
  notifications?: {
    /** Ids of the organization's channels this project does not notify. */
    mutedChannels?: string[];
    /** Extra recipient for this project's deploy failures. "" clears it. */
    failureEmail?: string;
  };
  /** Extensible — additional settings added by integrations or plugins. */
  [key: string]: unknown;
}

/**
 * The deploy wizard's choices from the last deploy, re-selected on the next
 * run so a redeploy does not ask the same questions again.
 *
 * Written by the wizard, read only by the wizard: the pipeline takes these
 * values from the deployment row (strategy, build method, region, instance)
 * and from `settings.compose`, never from here. So a stale or dropped field
 * costs a preselection, never a wrong deploy.
 *
 * `planTier` rather than an instance type or the plan's index: the index
 * shifts when the plan list is filtered (WordPress staging drops the smallest)
 * and the instance differs per environment, while the tier is what the user
 * actually picked. `serviceModes` holds only the services the user overrode —
 * the rest stay detected, so a repo that changed its env vars gets the new
 * answer instead of a pinned old one.
 */
export interface SavedDeployChoices {
  /** Provider slug (`aws` / `gcp`), kept so a stored region can be validated against it. */
  provider?: string;
  providerId?: string;
  strategy?: "vps" | "static" | "compose";
  environment?: "staging" | "production";
  region?: string;
  planTier?: "value" | "balanced" | "performance" | "standard";
  useRepoDockerfile?: boolean;
  serviceModes?: Record<string, "vps" | "external">;
}

export interface Workspace {
  id: string;
  name: string;
  slug: string;
  /** The workspace a project lands in when the client sends no active workspace. */
  isDefault: boolean;
  createdAt: string;
}

export interface Project {
  id: string;
  /** The workspace that holds the project. Empty for a legacy project the 0098 backfill could not place. */
  workspaceId?: string;
  name: string;
  repository: string;
  branch: string;
  connectionId: string;
  platform?: string;
  sourceType?: ProjectSourceType;
  template?: string;
  config?: ProjectConfig;
  settings?: ProjectSettings;
  /** Infrastructure lifecycle state. Defaults to "none" server-side. */
  infraState?: InfraState;
  lastCommitHash?: string;
  createdAt: string;
}

export interface ProjectTemplate {
  id: string;
  name: string;
  description: string;
  icon: string;
  defaultRepo: string;
  defaultBranch: string;
}
