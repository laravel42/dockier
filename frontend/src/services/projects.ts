import { request } from "./request";
import { buildQuery } from "./query";
import type { Project, ProjectConfig, PaginationMeta } from "../types";

export interface ListProjectsParams {
  limit?: number;
  offset?: number;
  search?: string;
}

export const projectsApi = {
  list: (params?: ListProjectsParams) =>
    request<{ projects: Project[]; pagination: PaginationMeta }>(
      `/projects${buildQuery(params)}`,
    ),

  get: (projectId: string) =>
    request<Project>(`/projects/${projectId}`),

  create: (data: { name: string; repository: string; branch: string; connectionId: string; platform?: string; sourceType?: string; template?: string; config?: ProjectConfig }) =>
    request<Project>("/projects", { method: "POST", body: JSON.stringify(data) }),

  update: (projectId: string, data: { name?: string; workspaceId?: string; repository?: string; branch?: string; connectionId?: string; platform?: string; sourceType?: string; template?: string; config?: ProjectConfig; settings?: Record<string, unknown> }) =>
    request<Project>(`/projects/${projectId}`, { method: "PUT", body: JSON.stringify({ projectId, ...data }) }),

  delete: (projectId: string) =>
    request<{ success: true }>(`/projects/${projectId}`, { method: "DELETE" }),

  /**
   * Tear down all cloud infrastructure for a project (keeps the project +
   * deployment history). Reversible: a subsequent deploy recreates resources.
   *
   * Runs synchronously on the backend and takes minutes, not seconds: it deletes
   * the Dokploy resource, verifies the delete took effect, removes the server and
   * terminates the cloud VM — or runs `pulumi destroy` / a CloudFormation stack
   * delete on the native path. The shared 30s default aborted the request while
   * the backend went on to finish, so the UI reported a failure for work that
   * had actually succeeded. The ceiling is generous rather than absent so a
   * genuinely wedged request still ends.
   */
  teardownInfrastructure: (projectId: string) =>
    request<{
      status: "torn_down" | "partial" | "nothing_to_tear_down";
      message: string;
      perStack: Array<{ stackName: string; success: boolean; message: string; errors: string[] }>;
    }>(`/projects/${projectId}/infrastructure/teardown`, { method: "POST", timeout: 10 * 60_000 }),

  /**
   * Push-to-deploy setup. Not a plain settings write: enabling registers a
   * webhook on the git provider, so the response reports whether that worked
   * and which URL the user still has to add by hand when it did not.
   */
  getPushToDeploy: (projectId: string) =>
    request<PushToDeploySetup>(`/projects/${projectId}/deploy/push-to-deploy`),
  enablePushToDeploy: (projectId: string, rotate = false) =>
    request<PushToDeploySetup>(`/projects/${projectId}/deploy/push-to-deploy`, {
      method: "POST",
      body: JSON.stringify({ rotate }),
      // Registering a hook is a round-trip to GitHub/GitLab.
      timeout: 60_000,
    }),
  disablePushToDeploy: (projectId: string) =>
    request<{ pushToDeploy: false; removedWebhook: boolean; reason?: string }>(
      `/projects/${projectId}/deploy/push-to-deploy`,
      { method: "DELETE", timeout: 60_000 },
    ),
};

export interface PushToDeploySetup {
  pushToDeploy: boolean;
  /**
   * Absolute when the backend knows its public URL (`API_PUBLIC_URL`), a bare
   * path otherwise — see `displayHookUrl` in the Deploy settings section.
   */
  hookUrl: string;
  registration: {
    status: "registered" | "manual" | "unsupported" | "failed";
    provider?: string;
    reason?: string;
  };
  /** False when the project has never deployed, so a push would do nothing yet. */
  canDeploy: boolean;
}
