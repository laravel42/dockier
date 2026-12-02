/**
 * Git Push Webhook Route
 *
 * Receives push events from GitHub, GitLab, and Bitbucket.
 * Matches the push to projects with Push-to-Deploy enabled
 * and triggers new deployments automatically.
 *
 * Authentication: HMAC signature verification (same as AWS pipeline webhook)
 * OR a project-specific deploy token for simpler setups.
 */

import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { requireWebhookSignature } from "../../../shared/http/security.js";
import { rateLimit } from "../../../shared/http/rate-limit.js";
import { handleGitPushEvent, triggerDeployForProject } from "../domain/push-to-deploy.js";
import { classifyPushDelivery, parseGitPushEvent } from "../domain/push-delivery.js";
import {
  getProjectForDeployHook,
  readStoredDeployHook,
  readStoredDeployHookToken,
  verifyDeployHookToken,
  verifyProviderSignature,
} from "../domain/deploy-hook.js";
import { logger } from "../../../shared/logger.js";
import { safeRecordActivity } from "../../../shared/service-clients/activity.js";

export async function registerGitPushWebhookRoutes(app: FastifyInstance) {
  // Encapsulated so the form-urlencoded parser below applies to these two
  // webhook routes only, and not to every JSON API route in the app.
  await app.register(async (scope) => {
  const typed = scope.withTypeProvider<ZodTypeProvider>();

  /**
   * GitHub's webhook form defaults to `application/x-www-form-urlencoded`, with
   * the JSON in a `payload` field. Fastify ships parsers for JSON and text
   * only, so that default answered 415 before reaching the handler — a red
   * delivery in GitHub and nothing at all in Dockier. Accept it here rather
   * than relying on the user picking "application/json".
   */
  scope.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string", bodyLimit: scope.initialConfig.bodyLimit },
    (_request, body, done) => {
      try {
        const params = new URLSearchParams(body as string);
        const payload = params.get("payload");
        done(null, payload ? JSON.parse(payload) : Object.fromEntries(params));
      } catch (err) {
        done(err as Error, undefined);
      }
    },
  );

  /**
   * GitHub-style push webhook.
   *
   * GitHub sends: { ref: "refs/heads/main", repository: { full_name: "owner/repo" }, after: "sha" }
   * GitLab sends: { ref: "refs/heads/main", project: { path_with_namespace: "owner/repo" }, after: "sha" }
   * Bitbucket sends: { push: { changes: [{ new: { name: "main" } }] }, repository: { full_name: "owner/repo" } }
   *
   * This endpoint normalizes all three formats.
   */
  typed.post(
    "/deploy/webhook/git-push",
    {
      preHandler: requireWebhookSignature,
      schema: {
        tags: ["deploy"],
        summary: "Receive git push events for auto-deploy",
        body: z.object({}).passthrough(),
        response: { 200: z.object({ success: z.boolean(), triggered: z.number() }) },
      },
    },
    async (request) => {
      const body = request.body as Record<string, unknown>;

      const event = parseGitPushEvent(body);
      if (!event) {
        logger.debug({ body: Object.keys(body) }, "[git-push-webhook] Could not parse push event — ignoring");
        return { success: true, triggered: 0 };
      }

      const result = await handleGitPushEvent(event);
      return { success: true, triggered: result.triggered };
    },
  );

  /**
   * Project-specific deploy hook (token-based, no HMAC required).
   *
   * Simpler alternative for setups where configuring HMAC secrets on the
   * Git provider is cumbersome. The token is the strong random value stored at
   * `settings.deployHookToken` when push-to-deploy is enabled; the legacy
   * project-id prefix stays accepted so already-configured hook URLs keep
   * working. See ../domain/deploy-hook.ts.
   *
   * Rate limited per IP because the token is the only credential.
   */
  typed.post(
    "/projects/:projectId/deploy/hook",
    {
      preHandler: rateLimit({ max: 5, windowMs: 60_000, prefix: "deploy-hook" }),
      schema: {
        tags: ["deploy"],
        summary: "Trigger deploy via project-specific hook URL",
        params: z.object({ projectId: z.uuid() }),
        // Optional: an auto-registered provider hook authenticates by
        // signature instead, so its URL carries no token.
        querystring: z.object({ token: z.string().min(1).optional() }),
        response: { 200: z.object({ success: z.boolean(), message: z.string() }) },
      },
    },
    async (request) => {
      const { projectId } = request.params;
      const { token } = request.query;

      // Fetch project first: it carries both the repo/branch info and the
      // stored credentials the request is verified against.
      const { project, error } = await getProjectForDeployHook(projectId);
      if (error || !project) {
        return { success: false, message: "Project not found" };
      }

      const settings = project.settings as Record<string, unknown> | null;

      // Either credential is enough, and both are checked. A hook Dockier
      // registered on the provider carries no token in its URL and proves
      // itself by signature; a hook URL pasted in by hand carries the token.
      const storedHook = readStoredDeployHook(settings);
      const signatureOk = storedHook
        ? verifyProviderSignature({ headers: request.headers, rawBody: request.rawBody, secret: storedHook.secret })
        : false;
      const tokenOk = token
        ? verifyDeployHookToken({ projectId, provided: token, storedToken: readStoredDeployHookToken(settings) })
        : false;
      if (!signatureOk && !tokenOk) {
        return { success: false, message: "Invalid deploy token" };
      }

      // Check pushToDeploy is enabled
      if (!settings?.pushToDeploy) {
        return { success: false, message: "Push to deploy is not enabled for this project" };
      }

      // The body decides WHAT this delivery is. Without this the hook deployed
      // the configured branch for any POST at all, so a tag push and GitHub's
      // hook-creation ping both shipped to production.
      const delivery = classifyPushDelivery(request.body);
      if (delivery.kind === "ping") {
        return { success: true, message: "Webhook is reachable" };
      }
      // A discarded delivery leaves a trace: a push that deploys nothing is
      // exactly the case where the user needs to see that it arrived.
      const ignore = (reason: string) => {
        if (project.organization_id) {
          safeRecordActivity({
            tenantId: project.organization_id,
            projectId: project.id,
            eventType: "push_ignored",
            description: reason,
          });
        }
        return { success: false, message: reason };
      };

      if (delivery.kind === "ignored") {
        return ignore(delivery.reason);
      }
      if (delivery.kind === "push" && delivery.event.branch !== project.branch) {
        return ignore(`Push was to ${delivery.event.branch}; this project deploys ${project.branch}`);
      }

      // Only THIS project. This used to run handleGitPushEvent on repository + branch,
      // which deploys every project with that pair in every tenant: a tenant could
      // create a project naming a victim's repository, enable push-to-deploy, and
      // trigger the victim's deploys with its own token.
      const triggered = await triggerDeployForProject(
        project,
        { repository: project.repository, branch: project.branch, commitSha: delivery.kind === "push" ? delivery.event.commitSha : undefined },
        delivery.kind === "push" ? "push" : "hook",
      );
      return {
        success: triggered,
        message: triggered ? "Deploy triggered" : "No deployment configuration found",
      };
    },
  );
  });
}
