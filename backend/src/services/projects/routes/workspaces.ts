/**
 * Workspace Routes
 *
 * A workspace divides a tenant's projects. Reading the list needs `project:view`
 * (the switcher is on every page); creating, renaming and deleting need
 * `workspace:manage`, which the Admin template holds and Member does not.
 *
 * NOT `organization:manage`: that one is owner-only by design (it is in
 * OWNER_ONLY_PERMISSIONS and no role can hold it), so gating on it left every
 * Admin unable to create a workspace, with the buttons simply absent.
 *
 * Registered from the `projects` service rather than as a service of its own:
 * workspaces exist to group projects, and a new entry in SERVICE_NAMES would
 * also be a new deployable unit, which this does not need.
 */
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { getAuth } from "../../../shared/auth/auth.js";
import { PERMISSIONS } from "../../../shared/permissions/constants.js";
import { successResponseSchema } from "../../../shared/schemas/responses.js";
import { workspaceSchema } from "../schemas.js";
import {
  createWorkspace,
  deleteWorkspace,
  listWorkspaces,
  renameWorkspace,
} from "../domain/workspaces.js";

export async function registerWorkspaceRoutes(app: FastifyInstance) {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    "/workspaces",
    {
      preHandler: app.requirePermission(PERMISSIONS.PROJECT_VIEW),
      schema: {
        tags: ["projects"],
        summary: "List workspaces",
        response: { 200: z.object({ workspaces: z.array(workspaceSchema) }) },
      },
    },
    async (request) => {
      const auth = getAuth(request);
      return { workspaces: await listWorkspaces(auth.tenantId) };
    },
  );

  typed.post(
    "/workspaces",
    {
      preHandler: app.requirePermission(PERMISSIONS.WORKSPACE_MANAGE),
      schema: {
        tags: ["projects"],
        summary: "Create workspace",
        body: z.object({ name: z.string().min(1).max(100) }),
        response: { 200: workspaceSchema },
      },
    },
    async (request) => {
      const auth = getAuth(request);
      return createWorkspace({ tenantId: auth.tenantId, userId: auth.userId, name: request.body.name });
    },
  );

  typed.put(
    "/workspaces/:workspaceId",
    {
      preHandler: app.requirePermission(PERMISSIONS.WORKSPACE_MANAGE),
      schema: {
        tags: ["projects"],
        summary: "Rename workspace",
        params: z.object({ workspaceId: z.uuid() }),
        body: z.object({ name: z.string().min(1).max(100) }),
        response: { 200: workspaceSchema },
      },
    },
    async (request) => {
      const auth = getAuth(request);
      return renameWorkspace({
        tenantId: auth.tenantId,
        workspaceId: request.params.workspaceId,
        name: request.body.name,
      });
    },
  );

  typed.delete(
    "/workspaces/:workspaceId",
    {
      preHandler: app.requirePermission(PERMISSIONS.WORKSPACE_MANAGE),
      schema: {
        tags: ["projects"],
        summary: "Delete workspace",
        params: z.object({ workspaceId: z.uuid() }),
        response: { 200: successResponseSchema },
      },
    },
    async (request) => {
      const auth = getAuth(request);
      await deleteWorkspace({ tenantId: auth.tenantId, workspaceId: request.params.workspaceId });
      return { success: true as const };
    },
  );
}
