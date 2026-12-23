import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { POLL_MS, apiCountUnreadAlerts, startPolling } from "@figbloom/shared";

/**
 * The unread-alerts count behind the parent menu's "Alerts" badge (`GET .../notifications/unread-count`).
 *
 * Read once when the console mounts and then every minute (a badge poll: it does not count as the person being active, and it pauses
 * while the page is hidden or idle, see poll.ts). The Alerts page tells the badge the moment a person opens an alert or marks them
 * all read (`oneRead`, `allRead`), so it drops at once instead of at the next read. A failed read leaves the badge as it was.
 */
export interface AlertsUnread {
  unread: number;
  /** One alert was opened: one fewer. */
  oneRead: () => void;
  /** Every alert was marked read. */
  allRead: () => void;
}

const NONE: AlertsUnread = { unread: 0, oneRead: () => {}, allRead: () => {} };
const Ctx = createContext<AlertsUnread>(NONE);

/** What the Alerts page reads and tells: outside the parent console (a test, say) it counts nothing and ignores what it is told. */
export function useAlertsUnread(): AlertsUnread {
  return useContext(Ctx);
}

export function useApiAlertsUnread(tenantId: string): AlertsUnread {
  const [unread, setUnread] = useState(0);
  useEffect(() => {
    let alive = true;
    const load = (signal?: AbortSignal) =>
      apiCountUnreadAlerts(tenantId, { signal, poll: signal !== undefined })
        .then((n) => { if (alive) setUnread(n); })
        .catch(() => {});
    void load();
    const stop = startPolling((signal) => load(signal), { intervalMs: POLL_MS.badge });
    return () => { alive = false; stop(); };
  }, [tenantId]);
  const oneRead = useCallback(() => setUnread((n) => (n > 0 ? n - 1 : n)), []);
  const allRead = useCallback(() => setUnread(0), []);
  return useMemo(() => ({ unread, oneRead, allRead }), [unread, oneRead, allRead]);
}

export function AlertsUnreadProvider({ value, children }: { value: AlertsUnread; children: ReactNode }) {
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
