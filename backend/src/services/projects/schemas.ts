import { z } from "zod";

export const projectConfigSchema = z.object({
  /**
   * Legacy and inert: nothing reads or writes it. The project overview was
   * editable once and stored BlockNote blocks here; it is view-only now and
   * renders the repository README, so the frontend reader was removed. Kept
   * only because dropping it would leave an empty schema on `config`, which is
   * part of the project response shape. 0 of 16 production projects have it.
   */
  overviewBlocks: z.array(z.record(z.string(), z.unknown())).optional(),
});

export const projectSettingsSchema = z.object({
  color: z.string().max(50).optional(),
  avatar: z.string().max(500).optional(),
  notes: z.string().max(5000).optional(),
  frameworkVersion: z.string().max(50).optional(),
  rootDirectory: z.string().max(500).optional(),
  webDirectory: z.string().max(500).optional(),
  deployScript: z.string().max(50_000).optional(),
  pushToDeploy: z.boolean().optional(),
  healthCheckEnabled: z.boolean().optional(),
  healthCheckUrl: z.string().url().max(500).optional(),
  /**
   * Which of the organization's notification channels this project silences,
   * plus an address that only this project's deploy failures reach.
   *
   * Stored as exceptions, never as the full list: the fan-out in
   * `notifications/domain/notifications.ts` notifies every enabled channel of
   * the tenant, so an absent key means "everything on" and a channel added to
   * the organization later starts notifying every project — which is what
   * someone adding a channel expects. An inclusion list would do the opposite
   * and would also have to be rewritten on every project when a channel is
   * created.
   *
   * Channel ids, not types: a tenant can hold several Slack webhooks. A deleted
   * and recreated channel gets a new id and therefore notifies again, which is
   * the safe direction to fail.
   */
  notifications: z.object({
    mutedChannels: z.array(z.uuid()).max(100).optional(),
    // The empty string is how the form clears it; `undefined` means untouched.
    failureEmail: z.union([z.email().max(254), z.literal("")]).optional(),
  }).optional(),
  /**
   * Docker Compose deploy configuration.
   *
   * The USER'S CHOICES live here, not in dokploy_composes: they must survive a
   * redeploy, a rollback and a teardown, and be editable from project settings
   * without running a deploy. Same class of value as `rootDirectory` above.
   * The Dokploy resource ids are reconcilable state and live in the mapping
   * table instead.
   *
   * `entryService` is the service a domain routes to and `entryPort` the
   * container port it listens on. Both are optional because the analyzer
   * resolves a default for most repos, and a wrong guess here is a silent Bad
   * Gateway — so the deploy asks rather than inventing one.
   */
  compose: z.object({
    path: z.string().max(500),
    entryService: z.string().max(200).optional(),
    entryPort: z.number().int().min(1).max(65535).optional(),
  }).optional(),
  /**
   * What the deploy wizard was set to on the last deploy, so a redeploy opens
   * on the same answers instead of the defaults.
   *
   * Presentation state only: nothing on the server reads it. The pipeline takes
   * the strategy, build method, region and instance from the deployment row and
   * the compose choices from `compose` above, so a stale value here costs a
   * preselection and never a wrong deploy. Validated anyway because it is
   * client-supplied and ends up in a response.
   */
  deploy: z.object({
    provider: z.string().max(50).optional(),
    providerId: z.string().max(100).optional(),
    strategy: z.enum(["vps", "static", "compose"]).optional(),
    environment: z.enum(["staging", "production"]).optional(),
    region: z.string().max(100).optional(),
    planTier: z.enum(["value", "balanced", "performance", "standard"]).optional(),
    useRepoDockerfile: z.boolean().optional(),
    serviceModes: z.record(z.string().max(100), z.enum(["vps", "external"])).optional(),
  }).optional(),
}).passthrough();

export const infraStateSchema = z.enum(["none", "live", "torn_down"]);

export const workspaceSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  slug: z.string(),
  isDefault: z.boolean(),
  createdAt: z.string(),
});

export const projectSchema = z.object({
  id: z.uuid(),
  /** Empty only for a legacy project whose organization had no workspace at backfill time. */
  workspaceId: z.string(),
  name: z.string(),
  repository: z.string(),
  branch: z.string(),
  connectionId: z.string(),
  platform: z.string(),
  sourceType: z.string(),
  template: z.string(),
  config: projectConfigSchema,
  settings: projectSettingsSchema,
  infraState: infraStateSchema.default("none"),
  lastCommitHash: z.string(),
  createdAt: z.string(),
});

// ─── Tags ──────────────────────────────────────────────────────────

export const tagResponseSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  color: z.string(),
  createdAt: z.string(),
});
