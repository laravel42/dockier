import { useMemo, useState } from "react";
import type { Project } from "@/types";
import { notificationsApi } from "@/services/notifications";
import { projectsApi } from "@/services/projects";
import { useAsyncData } from "@/hooks/useAsyncData";
import { Input } from "@/components/ui/Input";
import Button from "@/components/ui/Button";
import Skeleton from "@/components/ui/Skeleton";
import { SectionTitle, SettingsRow } from "./shared";
import SettingsCard from "./SettingsCard";
import ToggleSwitch from "@/components/ui/ToggleSwitch";

interface Props {
  project: Project;
  canManage: boolean;
  onProjectUpdate?: (project: Project) => void;
}

/** What a channel is called in this list. Channels carry no name, only a type and a masked config. */
function channelLabel(channel: { type: string; config: Record<string, string> }): string {
  const { type, config } = channel;
  if (type === "in_app") return "In-app (notification bell)";
  if (type === "email") return `Email — ${config.email ?? "no address"}`;
  if (type === "slack") return `Slack — ${config.webhookUrl ?? "no webhook"}`;
  if (type === "webhook") return `Webhook — ${config.url ?? "no URL"}`;
  return type;
}

/**
 * Which of the organization's notification channels this project uses.
 *
 * The fan-out is organization-wide — every enabled channel is notified about
 * every project — so what a project stores is the exceptions
 * (`settings.notifications.mutedChannels`). That is also why the rows are built
 * from the channels that actually exist instead of a fixed list of vendors: the
 * backend knows email, Slack, webhook and in-app, a tenant can hold several of
 * each, and a toggle for a product nobody configured would be another control
 * that saves nothing.
 */
export default function NotificationsSection({ project, canManage, onProjectUpdate }: Props) {
  const stored = project.settings?.notifications;
  const [muted, setMuted] = useState<string[]>(stored?.mutedChannels ?? []);
  const [failureEmail, setFailureEmail] = useState(stored?.failureEmail ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { data, loading } = useAsyncData(() => notificationsApi.listChannels(), []);
  const channels = data?.channels ?? [];

  const storedMuted = useMemo(() => stored?.mutedChannels ?? [], [stored]);
  const dirty =
    failureEmail !== (stored?.failureEmail ?? "") ||
    muted.length !== storedMuted.length ||
    muted.some((id) => !storedMuted.includes(id));

  const toggle = (channelId: string, notifies: boolean) => {
    setMuted((current) => (notifies ? current.filter((id) => id !== channelId) : [...current, channelId]));
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const updated = await projectsApi.update(project.id, {
        settings: { notifications: { mutedChannels: muted, failureEmail } },
      });
      onProjectUpdate?.(updated);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Could not save the notification settings");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <SectionTitle
        title="Notifications"
        description="Choose which of your organization's channels hear about this project."
      />

      <SettingsCard>
        <SettingsRow
          stackOnMobile
          label="Deployment failure emails"
          description="An extra address, for this project only, mailed whenever a deploy fails."
        >
          <Input
            type="email"
            value={failureEmail}
            onChange={(e) => setFailureEmail(e.target.value)}
            disabled={!canManage}
            className="w-48 h-8 text-xs"
            placeholder="you@example.com"
          />
        </SettingsRow>

        {loading ? (
          <SettingsRow label="Channels" description="Loading the organization's channels…" border={false}>
            <Skeleton className="h-5 w-9 rounded-full" />
          </SettingsRow>
        ) : channels.length === 0 ? (
          <SettingsRow
            label="Channels"
            description="No channels yet. Add Slack, email or a webhook in Settings → Notification Channels and they will appear here."
            border={false}
          >
            <span />
          </SettingsRow>
        ) : (
          channels.map((channel, index) => (
            <SettingsRow
              key={channel.id}
              label={channelLabel(channel)}
              description={
                channel.enabled
                  ? "Notify this channel about this project's deploys, scans and teardowns."
                  : "Disabled for the whole organization in Settings → Notification Channels."
              }
              border={index < channels.length - 1}
            >
              <ToggleSwitch
                checked={channel.enabled && !muted.includes(channel.id)}
                onChange={(notifies) => toggle(channel.id, notifies)}
                disabled={!canManage || !channel.enabled}
                // The row's label is not associated with the switch, so without
                // this the control has no accessible name at all.
                ariaLabel={channelLabel(channel)}
              />
            </SettingsRow>
          ))
        )}
      </SettingsCard>

      {canManage && dirty && (
        <div className="flex items-center gap-3">
          <Button onClick={() => void save()} loading={saving}>
            Save changes
          </Button>
          {error && <span className="text-xs text-destructive">{error}</span>}
        </div>
      )}
    </div>
  );
}
