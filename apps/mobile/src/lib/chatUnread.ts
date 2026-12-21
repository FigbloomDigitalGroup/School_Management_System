import { useEffect, useState } from "react";
import { fetchChatUnreadCount, startPolling, subscribeChatMessages } from "@figbloom/shared";
import { PHONE_POLL_MS } from "./pollEnv";

const readListeners = new Set<() => void>();

/** Called after a thread has been marked read, so every badge drops at once. */
export function notifyChatRead(): void {
  readListeners.forEach((l) => l());
}

/**
 * Unread chat messages for a badge. Live over Realtime, and polled as well
 * (paused while the app is in the background, and asked once more when it comes
 * back to the foreground: src/lib/pollEnv.ts), so a dropped socket or a thread
 * read elsewhere still settles the count.
 */
export function useChatUnread(tenantId: string | null): number {
  const [unread, setUnread] = useState(0);
  useEffect(() => {
    if (!tenantId) return;
    let alive = true;
    const load = () => {
      fetchChatUnreadCount()
        .then((n) => { if (alive) setUnread(n); })
        .catch(() => {});
    };
    load();
    const stopPolling = startPolling(load, { intervalMs: PHONE_POLL_MS.badge });
    const unsubscribe = subscribeChatMessages({ tenantId }, load);
    readListeners.add(load);
    return () => { alive = false; stopPolling(); unsubscribe(); readListeners.delete(load); };
  }, [tenantId]);
  return unread;
}
