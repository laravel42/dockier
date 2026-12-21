import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

/**
 * The project's notification rows.
 *
 * Channels belong to the organization and the backend notifies every enabled
 * one about every project, so this section stores exceptions: a toggle turned
 * off adds the channel to `settings.notifications.mutedChannels`. Before this
 * the same card held five hardcoded vendor toggles — Slack, Discord, Telegram —
 * that were `useState` and saved nothing, two of them naming channel types the
 * backend does not have.
 */
const net = vi.hoisted(() => ({
  listChannels: vi.fn(),
  update: vi.fn(),
}));
vi.mock("@/services/notifications", () => ({ notificationsApi: { listChannels: net.listChannels } }));
vi.mock("@/services/projects", () => ({ projectsApi: { update: net.update } }));

const NotificationsSection = (await import("../pages/ProjectDetail/settings/NotificationsSection")).default;

const CHANNELS = {
  channels: [
    { id: "slack-1", type: "slack", config: { webhookUrl: "https://hooks.slack.com/•••" }, enabled: true, createdAt: "x" },
    { id: "mail-1", type: "email", config: { email: "ops@acme.test" }, enabled: true, createdAt: "x" },
    { id: "hook-1", type: "webhook", config: { url: "https://ci.acme.test/•••" }, enabled: false, createdAt: "x" },
  ],
};

function project(notifications?: { mutedChannels?: string[]; failureEmail?: string }) {
  return { id: "p1", settings: notifications ? { notifications } : {} } as never;
}

describe("project notification channels", () => {
  beforeEach(() => vi.clearAllMocks());

  it("lists the organization's real channels, on for a project that muted none", async () => {
    net.listChannels.mockResolvedValue(CHANNELS);
    render(<NotificationsSection project={project()} canManage />);

    const slack = await screen.findByRole("switch", { name: /Slack/i });
    expect(slack).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("switch", { name: /ops@acme.test/i })).toHaveAttribute("aria-checked", "true");
    // Nothing to save until something changes.
    expect(screen.queryByRole("button", { name: /save/i })).toBeNull();
  });

  it("shows a muted channel as off and a channel disabled org-wide as untouchable", async () => {
    net.listChannels.mockResolvedValue(CHANNELS);
    render(<NotificationsSection project={project({ mutedChannels: ["slack-1"] })} canManage />);

    const slack = await screen.findByRole("switch", { name: /Slack/i });
    expect(slack).toHaveAttribute("aria-checked", "false");

    const orgDisabled = screen.getByRole("switch", { name: /Webhook/i });
    expect(orgDisabled).toHaveAttribute("aria-checked", "false");
    expect(orgDisabled).toBeDisabled();
  });

  it("saves the channel it was told to silence, keeping the others", async () => {
    net.listChannels.mockResolvedValue(CHANNELS);
    net.update.mockResolvedValue({ id: "p1", settings: {} });
    const user = userEvent.setup();
    render(<NotificationsSection project={project()} canManage />);

    await user.click(await screen.findByRole("switch", { name: /Slack/i }));
    await user.click(screen.getByRole("button", { name: /save/i }));

    await waitFor(() => expect(net.update).toHaveBeenCalledTimes(1));
    expect(net.update).toHaveBeenCalledWith("p1", {
      settings: { notifications: { mutedChannels: ["slack-1"], failureEmail: "" } },
    });
  });

  it("saves the per-project failure address", async () => {
    net.listChannels.mockResolvedValue({ channels: [] });
    net.update.mockResolvedValue({ id: "p1", settings: {} });
    const user = userEvent.setup();
    render(<NotificationsSection project={project()} canManage />);

    await user.type(screen.getByPlaceholderText("you@example.com"), "owner@acme.test");
    await user.click(await screen.findByRole("button", { name: /save/i }));

    await waitFor(() => expect(net.update).toHaveBeenCalledTimes(1));
    expect(net.update).toHaveBeenCalledWith("p1", {
      settings: { notifications: { mutedChannels: [], failureEmail: "owner@acme.test" } },
    });
  });

  it("offers nothing to change without project:manage", async () => {
    net.listChannels.mockResolvedValue(CHANNELS);
    render(<NotificationsSection project={project()} canManage={false} />);

    expect(await screen.findByRole("switch", { name: /Slack/i })).toBeDisabled();
    expect(screen.getByPlaceholderText("you@example.com")).toBeDisabled();
  });
});
