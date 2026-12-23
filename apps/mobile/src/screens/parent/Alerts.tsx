import { useCallback, useEffect, useRef, useState } from "react";
import { FlatList, RefreshControl, Text, View } from "react-native";
import { alertCategoryLabel, alertUnread, alertWhen, apiFetchAlertsPage, apiMarkAlertRead, apiMarkAllAlertsRead, userMessage, type InAppAlert } from "@figbloom/shared";
import { Skeleton } from "../../components/Skeleton";
import { ScreenHeader } from "../../components/ScreenHeader";
import { useChild, useTenantId } from "../../data";
import { notifyAlertsRead } from "../../lib/alertsUnread";
import { accentFor, fontSize } from "../../theme";
import { Button } from "../../ui/Button";
import { LoadMore } from "../../ui/LoadMore";
import { EmptyState, ErrorState } from "../../ui/StateView";
import { Tap } from "../../ui/Tap";
import { useTheme } from "../../ui/ThemeContext";

export const ALERTS_EMPTY_TITLE = "No alerts yet";
export const ALERTS_EMPTY_BODY = "You'll see absence notices from the school here.";

/**
 * Alerts: what the school's system has told this parent (a child marked absent, a bus update, a fee invoice), newest first, from the
 * notification engine's in-app list. Reached from the Alerts card on Home, and by tapping an absence push. Tapping an unread alert
 * marks it read; "Mark all as read" clears the lot. Pull down to refresh; older ones load a page at a time.
 */
export function ParentAlerts() {
  const { t, s, accentInk } = useTheme();
  const { accent, index } = useChild();
  const tenantId = useTenantId();
  const a = accentFor(accent);
  const tint = index === 0 ? a.deep : a.hex;

  const [alerts, setAlerts] = useState<InAppAlert[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  /** Why the first page (or a refresh) failed. The list stays on screen when it had loaded. */
  const [error, setError] = useState<string | null>(null);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [marking, setMarking] = useState(false);
  const [markError, setMarkError] = useState<string | null>(null);
  // Which read is the latest, so an answer that arrives late (after a refresh, or after leaving) is dropped.
  const latest = useRef(0);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const load = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const page = await apiFetchAlertsPage({ tenantId });
      if (!mounted.current || latest.current !== mine) return;
      setAlerts(page.alerts);
      setNext(page.nextCursor);
      setError(null);
      setMoreError(null);
    } catch (err) {
      if (mounted.current && latest.current === mine) setError(userMessage(err));
    }
  }, [tenantId]);

  useEffect(() => { void load(); return () => { latest.current += 1; }; }, [load]);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    await load();
    if (mounted.current) setRefreshing(false);
  }, [load]);

  const loadMore = useCallback(async () => {
    if (!next) return;
    const mine = latest.current;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const page = await apiFetchAlertsPage({ tenantId, cursor: next });
      if (!mounted.current || latest.current !== mine) return;
      setAlerts((now) => [...(now ?? []), ...page.alerts]);
      setNext(page.nextCursor);
    } catch (err) {
      if (mounted.current && latest.current === mine) setMoreError(userMessage(err));
    } finally {
      if (mounted.current) setLoadingMore(false);
    }
  }, [tenantId, next]);

  const open = useCallback((alert: InAppAlert) => {
    if (!alertUnread(alert)) return;
    const readAt = new Date().toISOString();
    setAlerts((now) => now && now.map((x) => (x.id === alert.id ? { ...x, readAt } : x)));
    // Best effort: the read is idempotent, and one that did not save shows unread again at the next refresh.
    void apiMarkAlertRead(alert.id, tenantId).then(notifyAlertsRead, () => {});
  }, [tenantId]);

  const markAll = useCallback(async () => {
    setMarking(true);
    setMarkError(null);
    try {
      await apiMarkAllAlertsRead(tenantId);
      if (!mounted.current) return;
      const readAt = new Date().toISOString();
      setAlerts((now) => now && now.map((x) => (alertUnread(x) ? { ...x, readAt } : x)));
      notifyAlertsRead();
    } catch (err) {
      if (mounted.current) setMarkError(userMessage(err));
    } finally {
      if (mounted.current) setMarking(false);
    }
  }, [tenantId]);

  const unread = (alerts ?? []).filter(alertUnread).length;
  const tone = {
    attendance: { bg: t.status.warnBg, ink: t.status.warnInk },
    other: { bg: t.status.mutedBg, ink: t.status.mutedInk },
  };

  function row(alert: InAppAlert) {
    const isUnread = alertUnread(alert);
    const kind = alertCategoryLabel(alert.category);
    const when = alertWhen(alert.createdAt);
    const pill = alert.category === "attendance" ? tone.attendance : tone.other;
    const content = (
      <View style={{ flexDirection: "row", gap: 10 }}>
        <View style={{ width: 8, height: 8, borderRadius: 4, marginTop: 6, backgroundColor: isUnread ? t.brand.orange : "transparent" }} />
        <View style={{ flex: 1 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <View style={[s.pill, { backgroundColor: pill.bg }]}><Text style={[s.pillLabel, { color: pill.ink }]}>{kind}</Text></View>
            <Text style={s.faint}>{when}</Text>
          </View>
          <Text style={{ color: t.appSurface.ink, fontSize: fontSize.body, fontWeight: isUnread ? "700" : "500", marginTop: 6 }}>{alert.title}</Text>
          {!!alert.body && <Text style={[s.small, { marginTop: 3, lineHeight: 19 }]}>{alert.body}</Text>}
        </View>
      </View>
    );
    const label = `${isUnread ? "Unread. " : ""}${kind}, ${when}. ${alert.title}. ${alert.body}`;
    // An unread alert is the button that marks it read; one already read has nothing left to do.
    return isUnread ? (
      <Tap accessibilityLabel={label} accessibilityHint="Marks it as read" onPress={() => open(alert)} style={[s.card, { marginBottom: 8, padding: 14 }]}>
        {content}
      </Tap>
    ) : (
      <View accessible accessibilityLabel={label} style={[s.card, { marginBottom: 8, padding: 14 }]}>{content}</View>
    );
  }

  const first = alerts === null;
  return (
    <View style={s.screen}>
      <ScreenHeader title="Alerts" sub="From the school's system: absences, bus updates and invoices" color={tint} back />
      {error && first ? (
        <ErrorState title="Couldn't load your alerts" body={error} onRetry={() => { setError(null); void load(); }} />
      ) : (
        <FlatList
          data={alerts ?? []}
          keyExtractor={(x) => x.id}
          contentContainerStyle={{ padding: 16, flexGrow: 1 }}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} />}
          ListHeaderComponent={
            alerts && alerts.length > 0 ? (
              <View style={{ marginBottom: 12, gap: 8 }}>
                <View style={[s.row, { justifyContent: "space-between" }]}>
                  <Text accessibilityLiveRegion="polite" style={s.small}>{unread > 0 ? `${unread} unread` : "You're up to date."}</Text>
                  {unread > 0 && <Button variant="quiet" tint={accentInk(tint)} label="Mark all as read" loading={marking} onPress={() => void markAll()} />}
                </View>
                {!!markError && <Text accessibilityRole="alert" style={{ color: t.status.warnInk, fontSize: fontSize.small }}>Couldn't mark them as read: {markError}</Text>}
                {!!error && <Text accessibilityRole="alert" style={{ color: t.status.warnInk, fontSize: fontSize.small }}>Couldn't refresh: {error}</Text>}
              </View>
            ) : null
          }
          ListEmptyComponent={
            first ? (
              <View style={{ gap: 8 }}>
                {[0, 1, 2].map((i) => (
                  <View key={i} style={[s.card, { padding: 14, gap: 8 }]}>
                    <Skeleton width="30%" height={11} />
                    <Skeleton width="65%" height={14} />
                    <Skeleton width="90%" height={11} />
                  </View>
                ))}
              </View>
            ) : (
              <EmptyState title={ALERTS_EMPTY_TITLE} body={ALERTS_EMPTY_BODY} />
            )
          }
          ListFooterComponent={alerts && alerts.length > 0 ? <LoadMore hasMore={next !== null} loading={loadingMore} error={moreError ? "Couldn't load more." : null} onLoadMore={() => void loadMore()} /> : null}
          renderItem={({ item }) => row(item)}
        />
      )}
    </View>
  );
}
