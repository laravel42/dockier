import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";

/**
 * The bell badge and the panel's list are two different requests: the badge polls
 * every 60 s, the list used to be fetched on mount and then only on a route
 * change. So a notification arriving while the user stayed on one page showed up
 * in the badge and was absent from the panel until a navigation or a reload.
 */
const list = vi.hoisted(() => vi.fn());
const markRead = vi.hoisted(() => vi.fn());
vi.mock("@/services/api", () => ({ notificationsApi: { list, markRead } }));
vi.mock("../services/api", () => ({ notificationsApi: { list, markRead } }));
// The badge's own request would otherwise land in the same spy.
vi.mock("../hooks/useInAppNotificationsEnabled", () => ({
  useInAppNotificationsEnabled: () => ({ enabled: false, loading: false }),
}));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), info: vi.fn() }));
vi.mock("@/context/useToast", () => ({ useToast: () => toast }));
vi.mock("../context/useToast", () => ({ useToast: () => toast }));
// Always rendered by the dropdown, just closed. Radix and a second list fetch are
// not what these assert.
vi.mock("../components/NotificationDrawer", () => ({ default: () => null }));

const NotificationDropdown = (await import("../components/NotificationDropdown")).default;

function page(...titles: string[]) {
  return {
    notifications: titles.map((title, i) => ({
      id: String(i),
      title,
      message: "",
      read: false,
      createdAt: "2026-12-10T22:07:00.000Z",
      metadata: {},
    })),
    pagination: { total: titles.length, limit: 5, offset: 0 },
  };
}

describe("NotificationDropdown", () => {
  beforeEach(() => list.mockReset());

  it("stays in the bar but inert while the channel is unknown", async () => {
    // The bell used to be absent until two round trips answered, then shove the
    // rest of the navbar sideways as it appeared.
    list.mockResolvedValue(page());
    render(<MemoryRouter><NotificationDropdown disabled /></MemoryRouter>);

    const bell = screen.getByRole("button", { name: "Notifications" });
    expect(bell).toBeDisabled();

    await userEvent.click(bell);
    expect(screen.queryByText("Notifications")).not.toBeInTheDocument();
    expect(list).not.toHaveBeenCalled();
  });

  it("fetches nothing until the panel is opened", async () => {
    list.mockResolvedValue(page());
    render(<MemoryRouter><NotificationDropdown /></MemoryRouter>);

    expect(list).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Notifications" }));
    await waitFor(() => expect(list).toHaveBeenCalledWith({ limit: 5 }));
  });

  it("refetches on every open, so a notification that arrived meanwhile is there", async () => {
    list.mockResolvedValue(page("Infrastructure torn down"));
    const user = userEvent.setup();
    render(<MemoryRouter><NotificationDropdown /></MemoryRouter>);
    const bell = screen.getByRole("button", { name: "Notifications" });

    await user.click(bell);
    expect(await screen.findByText("Infrastructure torn down")).toBeInTheDocument();

    // Arrives while the panel is closed and the user never leaves the page.
    await user.click(bell);
    list.mockResolvedValue(page("Deployment succeeded", "Infrastructure torn down"));
    await user.click(bell);

    expect(await screen.findByText("Deployment succeeded")).toBeInTheDocument();
  });

  it("tells the badge to recount only once the write has landed", async () => {
    // Both used to go out together, so a count computed before the PUT committed
    // still counted this notification as unread and the badge stayed stale for a
    // whole 60 s poll.
    list.mockResolvedValue(page("Infrastructure torn down"));
    let land = () => {};
    markRead.mockImplementation(() => new Promise<void>((resolve) => { land = resolve; }));
    const recounts: string[] = [];
    const onRecount = () => recounts.push("asked");
    window.addEventListener("dockier:notifications-read", onRecount);
    const user = userEvent.setup();

    try {
      render(<MemoryRouter><NotificationDropdown /></MemoryRouter>);
      await user.click(screen.getByRole("button", { name: "Notifications" }));
      await user.click(await screen.findByText("Infrastructure torn down"));

      await waitFor(() => expect(markRead).toHaveBeenCalledWith("0"));
      expect(recounts).toHaveLength(0);

      land();
      await waitFor(() => expect(recounts).toHaveLength(1));
    } finally {
      window.removeEventListener("dockier:notifications-read", onRecount);
    }
  });

  it("refreshes the row it just read when there is nowhere to navigate", async () => {
    // Teardown and heartbeat notifications carry no metadata, so they have no
    // detail page: the panel stays open and the row kept its unread dot — and
    // stayed clickable, firing a second write — until the next open.
    list.mockResolvedValue(page("Infrastructure torn down"));
    markRead.mockResolvedValue(undefined);
    const user = userEvent.setup();

    render(<MemoryRouter><NotificationDropdown /></MemoryRouter>);
    await user.click(screen.getByRole("button", { name: "Notifications" }));
    await user.click(await screen.findByText("Infrastructure torn down"));

    // The open fetched once; marking read fetches again, and the panel is still open.
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    expect(screen.getByText("Infrastructure torn down")).toBeInTheDocument();
  });
});
