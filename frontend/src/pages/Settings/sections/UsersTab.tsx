import { useState, useId } from "react";
import { usersApi, rolesApi } from "@/services/api";
import Modal from "@/components/Modal";
import ConfirmModal from "@/components/ConfirmModal";
import SettingsModalFooter from "@/components/SettingsModalFooter";
import { SettingsField, SettingsTextField } from "@/components/SettingsField";
import { Combobox } from "@/components/ui/Combobox";
import { settingsBadgeCls, settingsCardCls, settingsCardGridCls, settingsCardInteractiveCls, typeCardDateCls } from "@/utils/styles";
import Button from "@/components/ui/Button";
import { formatCardDateTime } from "@/utils/formatCardDate";
import PageError, { EmptyMessage } from "@/components/ui/PageError";
import Alert from "@/components/ui/Alert";
import { getErrorMessage } from "@/utils/errors";
import { useToast } from "@/context/useToast";
import { useAuth } from "@/context/AuthContext";
import { usePermissions } from "@/context/PermissionsContext";
import { useAsyncData } from "@/hooks/useAsyncData";
import { UserRoundPlusIcon } from "lucide-react";
import { clickableProps } from "@/utils/a11y";
import { SettingsCardGridSkeleton } from "../components/SettingsSkeletons";

const LANGUAGE_OPTIONS = [
  { value: "en", label: "English" },
  { value: "es", label: "Spanish" },
  { value: "it", label: "Italian" },
];

interface UserItem {
  id: string;
  email: string;
  name: string;
  roleId: string;
  roleName: string;
  isOwner: boolean;
  createdAt: string;
}

interface RoleItem {
  id: string;
  name: string;
  description: string;
  systemKey: string | null;
  isSystem: boolean;
  isEditable: boolean;
  isDeletable: boolean;
  permissions: string[];
}

const tzToCountry: Record<string, string> = {
  "UTC": "", "America/New_York": "US", "America/Chicago": "US", "America/Denver": "US",
  "America/Los_Angeles": "US", "America/Sao_Paulo": "BR", "America/Mexico_City": "MX",
  "America/Toronto": "CA", "America/Vancouver": "CA", "America/Buenos_Aires": "AR",
  "America/Santiago": "CL", "America/Bogota": "CO", "America/Lima": "PE",
  "Europe/London": "GB", "Europe/Paris": "FR", "Europe/Berlin": "DE", "Europe/Rome": "IT",
  "Europe/Madrid": "ES", "Europe/Moscow": "RU", "Europe/Amsterdam": "NL",
  "Europe/Stockholm": "SE", "Europe/Oslo": "NO", "Europe/Copenhagen": "DK",
  "Europe/Helsinki": "FI", "Europe/Warsaw": "PL", "Europe/Lisbon": "PT",
  "Europe/Istanbul": "TR", "Europe/Zurich": "CH", "Europe/Vienna": "AT",
  "Europe/Brussels": "BE", "Europe/Dublin": "IE", "Europe/Prague": "CZ",
  "Europe/Bucharest": "RO", "Europe/Athens": "GR", "Europe/Budapest": "HU",
  "Asia/Dubai": "AE", "Asia/Kolkata": "IN", "Asia/Shanghai": "CN",
  "Asia/Tokyo": "JP", "Asia/Seoul": "KR", "Asia/Singapore": "SG",
  "Asia/Hong_Kong": "HK", "Asia/Taipei": "TW", "Asia/Bangkok": "TH",
  "Asia/Jakarta": "ID", "Asia/Manila": "PH", "Asia/Tel_Aviv": "IL",
  "Australia/Sydney": "AU", "Australia/Melbourne": "AU", "Australia/Perth": "AU",
  "Pacific/Auckland": "NZ", "Africa/Johannesburg": "ZA", "Africa/Lagos": "NG",
  "Africa/Cairo": "EG",
};

const timezoneOptions = Object.keys(tzToCountry)
  .filter((tz) => tz !== "UTC")
  .concat(["UTC"])
  .sort((a, b) => a.localeCompare(b))
  .map((tz) => ({ value: tz, label: tz.replace(/_/g, " ") }));

// Passwords are credentials: CSPRNG, not Math.random. Modulo bias is ~1e-8 for n < 64.

export default function UsersTab() {
  const fid = useId();
  const { userId } = useAuth();
  const toast = useToast();
  const { has, refresh: refreshPermissions } = usePermissions();
  const canManage = has("user:manage");
  const { data, loading, error: loadError, reload: fetchData } = useAsyncData(async () => {
    const [usersRes, rolesRes] = await Promise.all([usersApi.list(), rolesApi.list()]);
    return { users: usersRes.users as UserItem[], roles: rolesRes.roles as RoleItem[] };
  }, []);
  const users = data?.users ?? [];
  const roles = data?.roles ?? [];
  const [showInvite, setShowInvite] = useState(false);
  const [inviteForm, setInviteForm] = useState({ email: "", name: "", language: "en", timezone: "", roleId: "" });
  const [inviting, setInviting] = useState(false);
  const [inviteError, setInviteError] = useState("");
  const [editUser, setEditUser] = useState<UserItem | null>(null);
  const [editRoleId, setEditRoleId] = useState("");
  const [editName, setEditName] = useState("");
  const [editLanguage, setEditLanguage] = useState("en");
  const [editTimezone, setEditTimezone] = useState("UTC");
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const handleInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inviteForm.roleId) { setInviteError("Role is required"); return; }
    if (!inviteForm.timezone) { setInviteError("Timezone is required"); return; }
    setInviting(true); setInviteError("");
    try {
      const country = tzToCountry[inviteForm.timezone] || "";
      await usersApi.create({
        email: inviteForm.email,
        name: inviteForm.name,
        country: country || undefined,
        language: inviteForm.language || undefined,
        timezone: inviteForm.timezone || undefined,
        roleId: inviteForm.roleId,
      });
      setShowInvite(false);
      setInviteForm({ email: "", name: "", language: "en", timezone: "", roleId: "" });
      fetchData();
    } catch (err) {
      setInviteError(getErrorMessage(err, "Failed to create user"));
    } finally { setInviting(false); }
  };

  const handleEditSave = async () => {
    if (!editUser) return;
    setSaving(true);
    try {
      await usersApi.update(editUser.id, {
        name: editName,
        roleId: editRoleId || undefined,
        language: editLanguage,
        timezone: editTimezone,
        country: tzToCountry[editTimezone] || undefined,
      });
      // If the edited user is the current user, refresh permissions
      if (editUser.id === userId) refreshPermissions();
      setEditUser(null);
      fetchData();
    } catch (err) {
      toast.error(getErrorMessage(err, "Failed to update user"));
    }
    finally { setSaving(false); }
  };

  const handleDelete = async () => {
    if (!editUser) return;
    try {
      await usersApi.delete(editUser.id);
      setEditUser(null);
      fetchData();
    } catch (err) {
      toast.error(getErrorMessage(err, "Failed to remove user"));
    }
    setConfirmDelete(false);
  };

  const openEdit = async (u: UserItem) => {
    try {
      const full = await usersApi.get(u.id);
      setEditRoleId(u.roleId || "");
      setEditName(u.name || "");
      setEditLanguage(full.language || "en");
      setEditTimezone(full.timezone || "UTC");
      setEditUser(u);
    } catch (err) {
      // Opening with fallback defaults would overwrite the user's real language/timezone on save.
      toast.error(getErrorMessage(err, "Failed to load user"));
    }
  };

  return (
    <div>
      <div className="flex items-center justify-between mb-4">
        <div>
          <h2 className="text-base font-semibold text-text">Users</h2>
          <p className="text-sm text-text-muted mt-0.5">Manage team members and their roles.</p>
        </div>
        {canManage && (
          <Button onClick={() => setShowInvite(true)} iconLeft={<UserRoundPlusIcon className="size-4" />}>
            Add User
          </Button>
        )}
      </div>

      {loading ? (
        <SettingsCardGridSkeleton />
      ) : loadError ? (
        <PageError message={loadError} onRetry={fetchData} />
      ) : (
        <div className={settingsCardGridCls}>
          {users.map((u) => {
            const editable = canManage && !u.isOwner;
            return (
              <div
                key={u.id}
                {...clickableProps(() => openEdit(u), editable)}
                className={editable ? settingsCardInteractiveCls : settingsCardCls}
              >
                <div className="flex items-start gap-3 mb-4">
                  <div className="size-9 rounded-full bg-primary-100 text-primary-600 flex items-center justify-center text-sm font-semibold shrink-0">
                    {(u.name || u.email).charAt(0).toUpperCase()}
                  </div>
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-text truncate">{u.name || "—"}</p>
                    <p className="text-xs text-text-muted truncate">{u.email}</p>
                  </div>
                </div>
                <div className="grid grid-cols-2 items-center gap-2">
                  <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                    {u.roleName ? (
                      <span className={settingsBadgeCls.primary}>{u.roleName}</span>
                    ) : (
                      <span className="text-xs text-text-muted">No role</span>
                    )}
                    {u.isOwner && (
                      <span className={settingsBadgeCls.warning}>Owner</span>
                    )}
                  </div>
                  <span className={`${typeCardDateCls} text-xs text-text-muted text-right`}>
                    Joined {formatCardDateTime(u.createdAt)}
                  </span>
                </div>
              </div>
            );
          })}
          {users.length === 0 && (
            <div className="col-span-full">
              <EmptyMessage>No users yet</EmptyMessage>
            </div>
          )}
        </div>
      )}

      {/* Invite User Modal */}
      <Modal open={showInvite} onClose={() => setShowInvite(false)} title="Add User">
        <form onSubmit={handleInvite} className="space-y-4">
          <SettingsTextField id="invite-email" label="Email" requiredMark required type="email" value={inviteForm.email} onChange={e => setInviteForm(f => ({ ...f, email: e.target.value }))} placeholder="user@example.com" />
          <SettingsTextField id="invite-name" label="Name" requiredMark required type="text" value={inviteForm.name} onChange={e => setInviteForm(f => ({ ...f, name: e.target.value }))} placeholder="John Doe" />
          {/* No password field: credentials live in Neon Auth, which this route
              never touches. An administrator setting one here produced a password
              that could not sign in anywhere. */}
          <p className="text-xs text-text-muted">
            They sign in from the login page with a code sent to this address. No password is set here.
          </p>
          <SettingsField id={`${fid}-invite-role`} label="Role" requiredMark>
            <Combobox
              id={`${fid}-invite-role`}
              value={inviteForm.roleId}
              onValueChange={v => setInviteForm(f => ({ ...f, roleId: v }))}
              options={roles.map(r => ({ value: r.id, label: r.name }))}
              placeholder="Select role…"
              searchPlaceholder="Search roles…"
            />
          </SettingsField>
          <SettingsField id={`${fid}-invite-language`} label="Language" requiredMark>
            <Combobox
              id={`${fid}-invite-language`}
              value={inviteForm.language}
              onValueChange={v => setInviteForm(f => ({ ...f, language: v }))}
              options={LANGUAGE_OPTIONS}
              placeholder="Select language…"
              searchPlaceholder="Search languages…"
            />
          </SettingsField>
          <SettingsField id={`${fid}-invite-timezone`} label="Timezone" requiredMark>
            <Combobox
              id={`${fid}-invite-timezone`}
              value={inviteForm.timezone}
              onValueChange={v => setInviteForm(f => ({ ...f, timezone: v }))}
              options={timezoneOptions}
              placeholder="Select timezone…"
              searchPlaceholder="Search timezones…"
            />
          </SettingsField>
          {inviteError && <Alert variant="error">{inviteError}</Alert>}
          <div className="flex justify-end">
            <Button type="submit" disabled={inviting || !inviteForm.roleId || !inviteForm.timezone} loading={inviting}>{inviting ? "Creating…" : "Add User"}</Button>
          </div>
        </form>
      </Modal>

      {/* Edit User Modal */}
      <Modal open={!!editUser} onClose={() => setEditUser(null)} title={`Edit ${editUser?.name || "User"}`}>
        <div className="space-y-4">
          <SettingsTextField id="edit-email" label="Email" type="text" value={editUser?.email || ""} readOnly className="bg-secondary-50 text-text-muted cursor-default" />
          <SettingsTextField id="edit-name" label="Name" requiredMark type="text" value={editName} onChange={e => setEditName(e.target.value)} />
          <SettingsField id={`${fid}-edit-role`} label="Role" requiredMark>
            <Combobox
              id={`${fid}-edit-role`}
              value={editRoleId}
              onValueChange={v => setEditRoleId(v)}
              options={roles.map(r => ({ value: r.id, label: r.name }))}
              placeholder="Select role…"
              searchPlaceholder="Search roles…"
            />
            {editRoleId && (() => {
              const role = roles.find(r => r.id === editRoleId);
              if (!role || !role.permissions.length) return null;
              return (
                <div className="mt-2 flex flex-wrap gap-1">
                  {role.permissions.map(p => (
                    <span key={p} className="px-1.5 py-0.5 bg-secondary-50 text-text-muted rounded text-xs">{p}</span>
                  ))}
                </div>
              );
            })()}
          </SettingsField>
          <SettingsField id={`${fid}-edit-language`} label="Language" requiredMark>
            <Combobox
              id={`${fid}-edit-language`}
              value={editLanguage}
              onValueChange={v => setEditLanguage(v)}
              options={LANGUAGE_OPTIONS}
              placeholder="Select language…"
              searchPlaceholder="Search languages…"
            />
          </SettingsField>
          <SettingsField id={`${fid}-edit-timezone`} label="Timezone" requiredMark>
            <Combobox
              id={`${fid}-edit-timezone`}
              value={editTimezone}
              onValueChange={v => setEditTimezone(v)}
              options={timezoneOptions}
              placeholder="Select timezone…"
              searchPlaceholder="Search timezones…"
            />
          </SettingsField>
          <SettingsModalFooter
            onDelete={editUser && canManage && !editUser.isOwner ? () => setConfirmDelete(true) : undefined}
            deleteAriaLabel={`Remove ${editUser?.name || editUser?.email || "user"}`}
          >            
            <Button onClick={handleEditSave} disabled={saving || !editRoleId || !editTimezone} loading={saving}>{saving ? "Saving…" : "Save"}</Button>
          </SettingsModalFooter>
        </div>
      </Modal>

      <ConfirmModal
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        onConfirm={handleDelete}
        message="Are you sure you want to remove this user? This action cannot be undone."
      />
    </div>
  );
}
