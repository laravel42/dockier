import { useMemo } from "react";
import { panelId, tabId } from "@/hooks/useTabListKeyboard";
import { useUrlSection } from "@/hooks/useUrlSection";
import { usePermissions } from "@/context/PermissionsContext";
import PageHeader from "@/components/ui/PageHeader";
import SlidingTabs from "@/components/ui/SlidingTabs";
import { SettingsTabsSkeleton, SettingsFormCardsSkeleton } from "./components/SettingsSkeletons";
import ProfileTab from "./sections/ProfileTab";
import UsersTab from "./sections/UsersTab";
import WorkspacesTab from "./sections/WorkspacesTab";
import RolesTab from "./sections/RolesTab";
import ProvidersTab from "./sections/ProvidersTab";
import SshKeysTab from "./sections/SshKeysTab";
import SourceControlTab from "./sections/SourceControlTab";
import NotificationChannelsTab from "./sections/NotificationChannelsTab";
import IntegrationsTab from "./sections/IntegrationsTab";
import SecurityRulesTab from "./sections/SecurityRulesTab";

type Tab = "profile" | "workspaces" | "users" | "roles" | "providers" | "ssh-keys" | "source-control" | "channels" | "integrations" | "security-rules";

export default function Settings() {
  const { has, loading } = usePermissions();

  const tabs: Array<{ key: Tab; label: string; visible: boolean }> = useMemo(
    () => [
      { key: "profile", label: "Profile", visible: true },
      { key: "workspaces", label: "Workspaces", visible: has("project:view") },
      { key: "users", label: "Users", visible: has("user:view") || has("user:manage") },
      { key: "roles", label: "Roles", visible: has("role:view") || has("role:manage") },
      { key: "providers", label: "Providers", visible: has("credential:view") || has("credential:manage") },
      { key: "ssh-keys", label: "SSH Keys", visible: has("credential:view") || has("credential:manage") },
      { key: "source-control", label: "Source Control", visible: has("credential:view") || has("credential:manage") },
      { key: "channels", label: "Notification Channels", visible: has("notification:view") || has("notification:manage") },
      { key: "integrations", label: "Integrations", visible: false },
      { key: "security-rules", label: "Security Tools", visible: has("scan:manage") },
    ],
    [has],
  );

  const visibleTabs = useMemo(() => tabs.filter((t) => t.visible), [tabs]);
  const visibleTabKeys = useMemo(() => visibleTabs.map((t) => t.key), [visibleTabs]);
  // In the URL, not component state: a settings section is then an address you can
  // link to (`/settings?tab=workspaces`) — which is what "Manage workspaces" in the
  // workspace switcher needs. The hook falls back to the first visible tab and
  // corrects the URL when the value is unknown or the tab is hidden by permissions.
  // Keyboard traversal lives inside SlidingTabs.
  const [activeTab, setTab] = useUrlSection<Tab>(visibleTabKeys, "tab");

  if (loading) {
    return (
      <div>
        <PageHeader title="Settings" description="Account, team, and workspace." />
        <SettingsTabsSkeleton />
        <SettingsFormCardsSkeleton />
      </div>
    );
  }

  return (
    <div>
      <PageHeader title="Settings" description="Account, team, and workspace." />
      <SlidingTabs
        tabs={visibleTabs.map((t) => ({ key: t.key, label: t.label }))}
        activeKey={activeTab}
        onChange={setTab}
        ariaLabel="Settings sections"
        className="mb-6"
      />
      <div role="tabpanel" id={panelId(activeTab)} aria-labelledby={tabId(activeTab)}>
        {activeTab === "profile" && <ProfileTab />}
        {activeTab === "workspaces" && <WorkspacesTab />}
        {activeTab === "users" && <UsersTab />}
        {activeTab === "roles" && <RolesTab />}
        {activeTab === "providers" && <ProvidersTab />}
        {activeTab === "ssh-keys" && <SshKeysTab />}
        {activeTab === "source-control" && <SourceControlTab />}
        {activeTab === "channels" && <NotificationChannelsTab />}
        {activeTab === "integrations" && <IntegrationsTab />}
        {activeTab === "security-rules" && <SecurityRulesTab />}
      </div>
    </div>
  );
}
