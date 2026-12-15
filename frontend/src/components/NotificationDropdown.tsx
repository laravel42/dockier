import { useState, useEffect, useRef } from "react";
import { useNavigate } from "react-router-dom";
import { notificationsApi } from "../services/api";
import type { Notification } from "../types";
import { BellIcon } from "lucide-react";
import { getNotificationDetailPath } from "../utils/notificationContent";
import NotificationDrawer from "./NotificationDrawer";
import NotificationListSkeleton from "./NotificationListSkeleton";
import { useUnreadNotificationCount, notifyNotificationsRead } from "../hooks/useUnreadNotificationCount";
import { useAsyncData } from "../hooks/useAsyncData";
import { useToast } from "../context/useToast";
import { getErrorMessage } from "../utils/errors";
import { clickableProps } from "../utils/a11y";
import Button from "./ui/Button";

type NotificationDropdownItemProps = {
  notification: Notification;
  onNavigate: () => void;
  onRead: () => Promise<unknown>;
};

function NotificationDropdownItem({
  notification,
  onNavigate,
  onRead,
}: NotificationDropdownItemProps) {
  const navigate = useNavigate();
  const toast = useToast();
  const to = getNotificationDetailPath(notification);

  /**
   * Ordered, where this used to be fire-and-forget. `notifyNotificationsRead`
   * makes the badge refetch its count immediately, so firing it alongside an
   * unawaited PUT raced the write: a count computed first still counts this
   * notification as unread, and nothing corrects the badge until the 60 s poll.
   * Deliberately NOT awaited before navigating, though — that would put a round
   * trip in front of the user's click.
   */
  const markReadThenRefresh = async () => {
    try {
      await notificationsApi.markRead(notification.id);
      notifyNotificationsRead();
      // Only when the panel stays open. A notification with no detail path is the
      // common case, not a corner one (teardown and heartbeat are emitted without
      // metadata, so they never have one), and its row would otherwise keep the
      // unread dot — and stay clickable, firing a second PUT — until the next open.
      if (!to) await onRead();
    } catch (err) {
      toast.error(getErrorMessage(err, "Failed to mark the notification as read"));
    }
  };

  const handleClick = () => {
    if (!notification.read) void markReadThenRefresh();
    if (to) {
      navigate(to);
      onNavigate();
    }
  };

  return (
    <div
      {...clickableProps(handleClick, Boolean(to) || !notification.read)}
      className={`border-b border-border/40 px-3.5 py-2.5 transition-colors hover:bg-muted/40 ${to ? "cursor-pointer" : ""} ${!notification.read ? "bg-primary/5" : ""}`}
    >
      <div className="flex min-w-0 items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {!notification.read && (
            <span className="mt-0.5 size-1.5 shrink-0 rounded-full bg-primary" />
          )}
          <span className={`min-w-0 flex-1 truncate text-xs/snug font-medium ${!notification.read ? "text-text" : "text-text-muted"}`}>
            {notification.title}
          </span>
        </div>
        <time className="shrink-0 text-[11px] leading-snug whitespace-nowrap text-text-muted">
          {new Date(notification.createdAt).toLocaleString(undefined, {
            month: "short",
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
          })}
        </time>
      </div>
      {notification.message && (
        <p className="mt-1 text-xs text-text-muted line-clamp-2">{notification.message}</p>
      )}
    </div>
  );
}

/** `disabled` keeps the bell in the bar while the notification channel is still unknown. */
export default function NotificationDropdown({ disabled = false }: { disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  // Fetched when the panel opens, the same way the drawer does it. It used to be
  // fetched on mount and then only on a route change, while the badge beside it
  // polls every 60 s from a different request — so a notification that arrived
  // while the user stayed on one page incremented the badge and was missing from
  // this list until a navigation or a reload. The old trigger also paid for a
  // list on every navigation that nobody was looking at.
  const { data, error, reload } = useAsyncData(
    () => notificationsApi.list({ limit: 5 }),
    [],
    { enabled: open },
  );
  const visibleNotifications: Notification[] = data?.notifications ?? [];

  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, []);

  const unreadCount = useUnreadNotificationCount();

  const handleViewAll = () => {
    setOpen(false);
    setDrawerOpen(true);
  };

  return (
    <>
      <div className="relative" ref={ref}>
        <button
          onClick={() => setOpen(!open)}
          disabled={disabled}
          className="relative flex size-9 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-card hover:text-text disabled:opacity-50 disabled:hover:bg-transparent"
          aria-label="Notifications"
          aria-expanded={open}
        >
          <BellIcon className="size-5" />
          {unreadCount > 0 && (
            <span className="absolute top-1 right-1 flex size-4 items-center justify-center rounded-full bg-danger-700 text-xs font-bold text-white">
              {unreadCount > 9 ? "9+" : unreadCount}
            </span>
          )}
        </button>

        {open && (
          <div className="absolute right-0 top-full z-50 mt-2 w-88 overflow-hidden rounded-lg border border-border/80 bg-card shadow-(--shadow-overlay)">
            <div className="flex items-center justify-between border-b border-border/60 px-3.5 py-2">
              <span className="text-xs font-semibold text-text">Notifications</span>
              <Button
                variant="link"
                size="sm"
                onClick={handleViewAll}
              >
                View all
              </Button>
            </div>
            <div className="max-h-120 overflow-x-hidden overflow-y-auto">
              {error ? (
                // Previously the fetch error was swallowed and the empty list read
                // as "No new notifications", which is a different statement.
                <span className="block py-5 text-center text-xs text-danger-500">{error}</span>
              ) : !data ? (
                // Only before the first answer: a reopen keeps the rows it already
                // has while it refetches, so this never replaces a populated list.
                <NotificationListSkeleton rows={5} />
              ) : visibleNotifications.length === 0 ? (
                <span className="block py-5 text-center text-xs text-text-muted">No new notifications</span>
              ) : (
                visibleNotifications.map((n) => (
                  <NotificationDropdownItem
                    key={n.id}
                    notification={n}
                    onNavigate={() => setOpen(false)}
                    onRead={reload}
                  />
                ))
              )}
            </div>
          </div>
        )}
      </div>

      <NotificationDrawer open={drawerOpen} onOpenChange={setDrawerOpen} />
    </>
  );
}
