import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { workspacesApi } from "../services/workspaces";
import { getWorkspaceId, setWorkspaceId } from "../services/session";
import { useAuth } from "./AuthContext";
import type { Workspace } from "../types";

interface WorkspaceContextValue {
  workspaces: Workspace[];
  /** The workspace every request is scoped to, or null before the list has loaded. */
  activeId: string | null;
  active: Workspace | null;
  loading: boolean;
  /** Switch workspace: re-scopes the API and remounts the routed pages. */
  switchTo: (workspaceId: string) => void;
  /** Re-read the list after a create, rename or delete. */
  reload: () => void;
  /**
   * Bumped only by a switch. `Layout` uses it as a `key`, so the pages remount
   * and refetch under the new workspace — see the comment on `applyWorkspace`.
   */
  epoch: number;
}

const WorkspaceContext = createContext<WorkspaceContextValue>({
  workspaces: [],
  activeId: null,
  active: null,
  loading: true,
  switchTo: () => {},
  reload: () => {},
  epoch: 0,
});

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const { token } = useAuth();
  const navigate = useNavigate();
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [activeId, setActiveId] = useState<string | null>(getWorkspaceId());
  const [loading, setLoading] = useState(true);
  const [epoch, setEpoch] = useState(0);

  /**
   * Point the app at a workspace.
   *
   * The id goes to localStorage FIRST and synchronously, because
   * `services/request.ts` reads it there when it builds each request — so by the
   * time the remount below refires the pages' fetches, they already carry the new
   * `X-Workspace-Id`.
   *
   * The epoch is what makes a switch work without reloading the document. The
   * pages hold their data in component state (`useAsyncData`), and none of them
   * list the workspace in their deps, so changing it would otherwise leave every
   * open list showing the previous workspace's rows. Keying the routed subtree on
   * the epoch remounts them, which drops that state and refetches — the same
   * effect a reload had, without re-downloading the app.
   */
  const applyWorkspace = useCallback((workspaceId: string) => {
    setWorkspaceId(workspaceId);
    setActiveId(workspaceId);
    setEpoch((n) => n + 1);
  }, []);

  const load = useCallback(async () => {
    if (!token) {
      setWorkspaces([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const list = await workspacesApi.list();
      setWorkspaces(list);
      const stored = getWorkspaceId();
      const resolved = list.find((w) => w.id === stored) ?? list.find((w) => w.isDefault) ?? list[0];
      if (!resolved) return;
      if (resolved.id === stored) {
        setActiveId(resolved.id);
        return;
      }
      // Either nothing was stored (first sign-in — the backend was already
      // falling back to this same default workspace), or the stored workspace is
      // gone: deleted, or belonging to a tenant the user switched away from, in
      // which case every project request answers "Workspace not found" until the
      // id is replaced. Both need the pages to refetch, so go through the epoch.
      applyWorkspace(resolved.id);
    } catch {
      // A failed list leaves the stored id in place: the backend still scopes by
      // it, so the app keeps working and the switcher simply does not render.
      setWorkspaces([]);
    } finally {
      setLoading(false);
    }
  }, [token, applyWorkspace]);

  useEffect(() => {
    void load();
  }, [load]);

  const switchTo = useCallback(
    (workspaceId: string) => {
      if (workspaceId === activeId) return;
      applyWorkspace(workspaceId);
      // A project detail page open on a project of the previous workspace is no
      // longer in the list the user is looking at, so leave it rather than
      // refetch it under a workspace it does not belong to.
      navigate("/projects");
    },
    [activeId, applyWorkspace, navigate],
  );

  const value = useMemo<WorkspaceContextValue>(
    () => ({
      workspaces,
      activeId,
      active: workspaces.find((w) => w.id === activeId) ?? null,
      loading,
      switchTo,
      reload: () => void load(),
      epoch,
    }),
    [workspaces, activeId, loading, switchTo, load, epoch],
  );

  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

export function useWorkspaces(): WorkspaceContextValue {
  return useContext(WorkspaceContext);
}
