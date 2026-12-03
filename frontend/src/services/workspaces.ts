import { request } from "./request";
import { setWorkspaceId } from "./session";
import type { Workspace } from "../types";

export const workspacesApi = {
  list: () => request<{ workspaces: Workspace[] }>("/workspaces").then((r) => r.workspaces),
  create: (name: string) =>
    request<Workspace>("/workspaces", { method: "POST", body: JSON.stringify({ name }) }),
  rename: (workspaceId: string, name: string) =>
    request<Workspace>(`/workspaces/${workspaceId}`, { method: "PUT", body: JSON.stringify({ name }) }),
  delete: (workspaceId: string) =>
    request<{ success: true }>(`/workspaces/${workspaceId}`, { method: "DELETE" }),
};

/**
 * Switch the active workspace and land on the project list.
 *
 * A full document navigation rather than a React state change, deliberately:
 * the workspace travels as a request header, so every already-fetched list,
 * detail page and cached hook result in the app belongs to the previous
 * workspace. Reloading drops all of it at once instead of threading an
 * invalidation through each of them, and it is what the user expects from
 * changing context. Costs one page load per switch.
 */
export function switchWorkspace(workspaceId: string): void {
  setWorkspaceId(workspaceId);
  window.location.assign("/projects");
}
