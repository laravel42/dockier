import { request } from "./request";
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
