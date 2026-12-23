import { useEffect, useState } from "react";
import { apiCountUnreadAlerts, startPolling } from "@figbloom/shared";
import { PHONE_POLL_MS } from "./pollEnv";

const changeListeners = new Set<() => void>();

/** Called once the Alerts screen has marked some read, so the Home card's count follows at once. */
export function notifyAlertsRead(): void {
  changeListeners.forEach((l) => l());
}

/**
 * A parent's unread alerts (the notification engine's in-app list): the Alerts card's badge on Home. Polled as a badge
 * (paused while the app is in the background, asked once more when it comes back to the front: src/lib/pollEnv.ts, and the ask
 * says it is a poll so it does not keep the session alive) and read again when the Alerts screen has marked some read.
 * A failed read leaves the count as it was.
 */
export function useAlertsUnread(tenantId: string): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    let alive = true;
    const load = (signal?: AbortSignal) =>
      apiCountUnreadAlerts(tenantId, { signal, poll: signal !== undefined })
        .then((n) => { if (alive) setCount(n); })
        .catch(() => {});
    void load();
    const stopPolling = startPolling((signal) => load(signal), { intervalMs: PHONE_POLL_MS.badge });
    const again = () => { void load(); };
    changeListeners.add(again);
    return () => { alive = false; stopPolling(); changeListeners.delete(again); };
  }, [tenantId]);
  return count;
}
