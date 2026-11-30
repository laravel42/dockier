import { describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";

/**
 * The badge counts unread notifications, and `GET /notifications` is paginated —
 * 30 rows by default, 100 at most. Counting the returned array therefore stopped
 * at one page: 142 unread showed as 30, and no amount of reading moved it until
 * the backlog dropped below a page.
 */
const list = vi.hoisted(() => vi.fn());
vi.mock("@/services/api", () => ({ notificationsApi: { list } }));
vi.mock("../services/api", () => ({ notificationsApi: { list } }));
vi.mock("../hooks/useInAppNotificationsEnabled", () => ({
  useInAppNotificationsEnabled: () => ({ enabled: true, loading: false }),
}));

const { useUnreadNotificationCount } = await import("../hooks/useUnreadNotificationCount");

describe("useUnreadNotificationCount", () => {
  it("reports the total, not the length of the page it was given", async () => {
    list.mockResolvedValue({
      notifications: [{ id: "1" }],
      pagination: { total: 142, limit: 1, offset: 0 },
    });

    const { result } = renderHook(() => useUnreadNotificationCount());

    await waitFor(() => expect(result.current).toBe(142));
    // Only the count is wanted, so the request must not drag a page of rows along.
    expect(list).toHaveBeenCalledWith({ unreadOnly: true, limit: 1 });
  });

  it("falls back to zero when the fetch fails", async () => {
    list.mockRejectedValue(new Error("offline"));
    const { result } = renderHook(() => useUnreadNotificationCount());
    await waitFor(() => expect(list).toHaveBeenCalled());
    expect(result.current).toBe(0);
  });
});
