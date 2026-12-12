import { useEffect, useState } from "react";
import { fetchUnreadMedicalNotices, startPolling } from "@figbloom/shared";
import { PHONE_POLL_MS, recheckMs } from "./pollEnv";

const POLL_MS = 60_000;

const readListeners = new Set<() => void>();

/** Called once the Health screen has marked a child's notices read, so the Home badge clears at once. */
export function notifyMedicalRead(): void {
  readListeners.forEach((l) => l());
}

/**
 * A guardian's unread sick bay notices across their children: the Health
 * card's badge. Polled (paused while the app is in the background, and asked once
 * more when it comes back to the foreground: src/lib/pollEnv.ts) and refreshed
 * when a Health screen has read some.
 */
export function useMedicalUnread(profileId: string): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    let alive = true;
    const load = () => {
      fetchUnreadMedicalNotices(profileId)
        .then((n) => { if (alive) setCount(n); })
        .catch(() => {});
    };
    load();
    const stopPolling = startPolling(load, { intervalMs: recheckMs(POLL_MS, PHONE_POLL_MS.badge) });
    readListeners.add(load);
    return () => { alive = false; stopPolling(); readListeners.delete(load); };
  }, [profileId]);
  return count;
}
