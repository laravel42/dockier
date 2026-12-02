/**
 * Push-to-Deploy Setup Routes
 *
 * Enabling push-to-deploy registers a webhook on the project's git provider,
 * so these are not a plain `PUT /projects/:id` settings write: the response
 * has to say whether registration worked, and the toggle has to stay on with
 * the manual URL when it did not.
 *
 * Gated on `project:manage`, the same permission that may read the hook token.
 */
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { getAuth } from "../../../shared/auth/auth.js";
import { PERMISSIONS } from "../../../shared/permissions/constants.js";
import { safeRecordActivity } from "../../../shared/service-clients/activity.js";
import {
  disablePushToDeploy,
  enablePushToDeploy,
  getPushToDeployStatus,
} from "../domain/push-to-deploy-setup.js";

const setupResponseSchema = z.object({
  pushToDeploy: z.boolean(),
  hookUrl: z.string(),
  registration: z.object({
    status: z.enum(["registered", "manual", "unsupported", "failed"]),
    provider: z.string().optional(),
    reason: z.string().optional(),
  }),
  canDeploy: z.boolean(),
});

export async function registerPushToDeployRoutes(app: FastifyInstance) {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    "/projects/:projectId/deploy/push-to-deploy",
    {
      preHandler: app.requireProjectPermission(PERMISSIONS.PROJECT_MANAGE),
      schema: {
        tags: ["projects"],
        summary: "Push-to-deploy state, hook URL and provider registration",
        params: z.object({ projectId: z.uuid() }),
        response: { 200: setupResponseSchema },
      },
    },
    async (request) => {
      const auth = getAuth(request);
      return await getPushToDeployStatus(request.params.projectId, auth.tenantId);
    },
  );

  typed.post(
    "/projects/:projectId/deploy/push-to-deploy",
    {
      preHandler: app.requireProjectPermission(PERMISSIONS.PROJECT_MANAGE),
      schema: {
        tags: ["projects"],
        summary: "Enable push-to-deploy and register the provider webhook",
        params: z.object({ projectId: z.uuid() }),
        body: z
          .object({
            /** Issue a fresh token and signing secret, invalidating the old hook URL. */
            rotate: z.boolean().optional(),
          })
          .optional(),
        response: { 200: setupResponseSchema },
      },
    },
    async (request) => {
      const auth = getAuth(request);
      const result = await enablePushToDeploy({
        projectId: request.params.projectId,
        tenantId: auth.tenantId,
        rotate: request.body?.rotate ?? false,
      });
      safeRecordActivity({
        tenantId: auth.tenantId,
        projectId: request.params.projectId,
        userId: auth.userId,
        eventType: "settings_updated",
        description:
          result.registration.status === "registered"
            ? `Push-to-deploy enabled — webhook registered on ${result.registration.provider}`
            : "Push-to-deploy enabled — webhook must be added manually",
      });
      return result;
    },
  );

  typed.delete(
    "/projects/:projectId/deploy/push-to-deploy",
    {
      preHandler: app.requireProjectPermission(PERMISSIONS.PROJECT_MANAGE),
      schema: {
        tags: ["projects"],
        summary: "Disable push-to-deploy and remove the provider webhook",
        params: z.object({ projectId: z.uuid() }),
        response: {
          200: z.object({
            pushToDeploy: z.literal(false),
            removedWebhook: z.boolean(),
            reason: z.string().optional(),
          }),
        },
      },
    },
    async (request) => {
      const auth = getAuth(request);
      const result = await disablePushToDeploy({
        projectId: request.params.projectId,
        tenantId: auth.tenantId,
      });
      safeRecordActivity({
        tenantId: auth.tenantId,
        projectId: request.params.projectId,
        userId: auth.userId,
        eventType: "settings_updated",
        description: "Push-to-deploy disabled",
      });
      return result;
    },
  );
}
