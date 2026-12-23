import { useCallback, useEffect, useRef, useState } from "react";
import { alertUnread, apiFetchAlertsPage, apiMarkAlertRead, apiMarkAllAlertsRead, userMessage, type InAppAlert } from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { useAlertsUnread } from "../../lib/alertsUnread";
import { useTenantSession } from "../../lib/sessionContext";
import { AlertsView } from "./AlertsView";

interface Feed {
  alerts: InAppAlert[];
  next: string | null;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
}

const FRESH: Feed = { alerts: [], next: null, loading: true, loadingMore: false, error: null };

/**
 * "Alerts" (parent/alerts): what the school's system has told this parent, newest first, from the notification engine's in-app list
 * (a child marked absent, a bus update, a fee invoice), paged with "Load more". Opening an unread one marks it read, and so does
 * "Mark all as read"; the menu badge follows (lib/alertsUnread.tsx). The engine writes these for parents only, so only the parent
 * console has the page.
 */
export function ParentAlerts() {
  const { tenant } = useTenantSession();
  const badge = useAlertsUnread();
  const [feed, setFeed] = useState<Feed>(FRESH);
  const [reload, setReload] = useState(0);
  const [marking, setMarking] = useState(false);
  const [markError, setMarkError] = useState<string | null>(null);
  // A reply that comes back after the page was left, or reloaded, is not put on screen.
  const generation = useRef(0);

  useEffect(() => {
    const mine = ++generation.current;
    setFeed(FRESH);
    apiFetchAlertsPage({ tenantId: tenant.id })
      .then((page) => { if (generation.current === mine) setFeed({ alerts: page.alerts, next: page.nextCursor, loading: false, loadingMore: false, error: null }); })
      .catch((err: unknown) => { if (generation.current === mine) setFeed({ ...FRESH, loading: false, error: userMessage(err) }); });
    return () => { generation.current += 1; };
  }, [tenant.id, reload]);

  const loadMore = useCallback(() => {
    const mine = generation.current;
    setFeed((f) => ({ ...f, loadingMore: true, error: null }));
    apiFetchAlertsPage({ tenantId: tenant.id, cursor: feed.next })
      .then((page) => { if (generation.current === mine) setFeed((f) => ({ ...f, alerts: [...f.alerts, ...page.alerts], next: page.nextCursor, loadingMore: false })); })
      .catch((err: unknown) => { if (generation.current === mine) setFeed((f) => ({ ...f, loadingMore: false, error: userMessage(err) })); });
  }, [tenant.id, feed.next]);

  const open = useCallback((alert: InAppAlert) => {
    if (!alertUnread(alert)) return;
    const readAt = new Date().toISOString();
    setFeed((f) => ({ ...f, alerts: f.alerts.map((a) => (a.id === alert.id ? { ...a, readAt } : a)) }));
    badge.oneRead();
    // Best effort, like opening a message in the Inbox: the read is idempotent, and an alert that did not save shows unread again next time.
    void apiMarkAlertRead(alert.id, tenant.id).catch(() => {});
  }, [tenant.id, badge]);

  const markAll = useCallback(() => {
    setMarking(true);
    setMarkError(null);
    apiMarkAllAlertsRead(tenant.id)
      .then(() => {
        const readAt = new Date().toISOString();
        setFeed((f) => ({ ...f, alerts: f.alerts.map((a) => (alertUnread(a) ? { ...a, readAt } : a)) }));
        badge.allRead();
      })
      .catch((err: unknown) => setMarkError(userMessage(err)))
      .finally(() => setMarking(false));
  }, [tenant.id, badge]);

  // The API's count when the console has it (it can be more than the pages read so far), else what is on screen.
  const unreadShown = Math.max(feed.alerts.filter(alertUnread).length, badge.unread);

  return (
    <>
      <PageHead eyebrow="Communication · Alerts" title="Alerts" blurb="What the school's system has told you, such as a child marked absent, a bus update or a fee invoice." />
      <AlertsView
        alerts={feed.alerts}
        loading={feed.loading}
        error={feed.error}
        loadingMore={feed.loadingMore}
        hasMore={feed.next !== null}
        unread={unreadShown}
        marking={marking}
        markError={markError}
        onOpen={open}
        onMarkAll={markAll}
        onLoadMore={loadMore}
        onRetry={() => setReload((n) => n + 1)}
      />
    </>
  );
}
