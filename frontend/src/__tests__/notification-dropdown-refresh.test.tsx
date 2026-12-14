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
vi.mock("@/services/api", () => ({ notificationsApi: { list } }));
vi.mock("../services/api", () => ({ notificationsApi: { list } }));
// The badge's own request would otherwise land in the same spy.
vi.mock("../hooks/useInAppNotificationsEnabled", () => ({
  useInAppNotificationsEnabled: () => ({ enabled: false, loading: false }),
}));
// Rendered closed by the dropdown, but its body still calls useToast, which
// throws without a provider. Not what these assert.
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
});
