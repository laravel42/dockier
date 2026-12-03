import { useState } from "react";
import { PlusIcon, LayersIcon } from "lucide-react";
import { workspacesApi, switchWorkspace } from "@/services/workspaces";
import { getWorkspaceId } from "@/services/session";
import Modal from "@/components/Modal";
import ConfirmModal from "@/components/ConfirmModal";
import Button from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import Alert from "@/components/ui/Alert";
import PageError, { EmptyMessage } from "@/components/ui/PageError";
import { useAsyncData } from "@/hooks/useAsyncData";
import { usePermissions } from "@/context/PermissionsContext";
import { getErrorMessage } from "@/utils/errors";
import { labelCls, settingsBadgeCls, typePanelDesc, typePanelTitle, settingsCardGridCls, settingsCardInteractiveCls } from "@/utils/styles";
import { SettingsCardGridSkeleton } from "../components/SettingsSkeletons";
import type { Workspace } from "@/types";

export default function WorkspacesTab() {
  const { has } = usePermissions();
  const canManage = has("workspace:manage");
  const { data, loading, error: loadError, reload } = useAsyncData(() => workspacesApi.list(), []);
  const workspaces = data ?? [];
  const activeId = getWorkspaceId() ?? workspaces.find((w) => w.isDefault)?.id ?? workspaces[0]?.id;

  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState("");
  const [editing, setEditing] = useState<Workspace | null>(null);
  const [formError, setFormError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [removing, setRemoving] = useState<Workspace | null>(null);

  const closeForm = () => {
    setShowForm(false);
    setEditing(null);
    setName("");
    setFormError("");
    setSubmitting(false);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError("");
    setSubmitting(true);
    try {
      if (editing) await workspacesApi.rename(editing.id, name);
      else await workspacesApi.create(name);
      closeForm();
      reload();
    } catch (err) {
      setFormError(getErrorMessage(err, editing ? "Failed to rename workspace" : "Failed to create workspace"));
    } finally {
      setSubmitting(false);
    }
  };

  // Throws on failure on purpose: ConfirmModal stays open and shows the message,
  // which is how the "still holds N projects" refusal reaches the user.
  const remove = async () => {
    if (!removing) return;
    await workspacesApi.delete(removing.id);
    // Deleting the workspace you are in would leave every project request naming
    // one that no longer exists, so move to the default before anything refetches.
    if (removing.id === activeId) {
      const fallback = workspaces.find((w) => w.isDefault) ?? workspaces.find((w) => w.id !== removing.id);
      if (fallback) {
        switchWorkspace(fallback.id);
        return;
      }
    }
    reload();
  };

  if (loading) return <SettingsCardGridSkeleton />;
  if (loadError) return <PageError message={loadError} onRetry={reload} />;

  return (
    <div>
      <div className="flex items-center justify-between gap-3 mb-4">
        <div>
          <h2 className={typePanelTitle}>Workspaces</h2>
          <p className={`${typePanelDesc} mt-0.5`}>
            Workspaces divide this organization's projects. Everyone in the organization can see every workspace.
          </p>
        </div>
        {canManage && (
          <Button onClick={() => { setEditing(null); setName(""); setShowForm(true); }} iconLeft={<PlusIcon className="size-4" />}>
            New Workspace
          </Button>
        )}
      </div>

      {workspaces.length === 0 ? (
        <EmptyMessage>No workspaces yet.</EmptyMessage>
      ) : (
        <div className={settingsCardGridCls}>
          {workspaces.map((workspace) => (
            <div key={workspace.id} className={settingsCardInteractiveCls}>
              <div className="flex items-start justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <LayersIcon className="size-4 shrink-0 text-text-muted" />
                  <span className="truncate text-sm font-medium text-text">{workspace.name}</span>
                </div>
                <div className="flex shrink-0 gap-1">
                  {workspace.isDefault && <span className={settingsBadgeCls.muted}>Default</span>}
                  {workspace.id === activeId && <span className={settingsBadgeCls.primary}>Active</span>}
                </div>
              </div>
              {canManage && (
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button
                    variant="secondary"
                    onClick={() => { setEditing(workspace); setName(workspace.name); setShowForm(true); }}
                  >
                    Rename
                  </Button>
                  {workspace.id !== activeId && (
                    <Button variant="secondary" onClick={() => switchWorkspace(workspace.id)}>
                      Switch to
                    </Button>
                  )}
                  {!workspace.isDefault && (
                    <Button variant="outline-danger" onClick={() => setRemoving(workspace)}>
                      Delete
                    </Button>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      <Modal open={showForm} onClose={closeForm} title={editing ? "Rename Workspace" : "New Workspace"}>
        <form onSubmit={submit} className="space-y-4">
          <div>
            <label htmlFor="workspace-name" className={`${labelCls} mb-1.5`}>Name</label>
            <Input
              id="workspace-name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Client projects"
              required
            />
          </div>
          {formError && <Alert variant="error">{formError}</Alert>}
          <div className="flex justify-end">
            <Button type="submit" disabled={submitting} loading={submitting}>
              {editing ? "Save" : "Create"}
            </Button>
          </div>
        </form>
      </Modal>

      <ConfirmModal
        open={!!removing}
        title="Delete workspace"
        message={`Delete "${removing?.name}"? A workspace that still holds projects cannot be deleted — move or delete them first.`}
        confirmLabel="Delete"
        destructive
        onConfirm={remove}
        onClose={() => setRemoving(null)}
      />
    </div>
  );
}
