import { useCallback, useEffect, useState } from "react";
import { ScrollView, View } from "react-native";
import { AUDIT_PAGE_SIZE, fetchAuditEvents, type AuditEvent } from "@figbloom/shared";
import { ScreenHeader } from "../../components/ScreenHeader";
import type { StaffSession } from "../../lib/staffSession";
import { accentFor } from "../../theme";
import { Button } from "../../ui/Button";
import { CardList, type CardRow } from "../../ui/CardList";
import { Field } from "../../ui/Field";
import { ErrorState } from "../../ui/StateView";
import { useTheme } from "../../ui/ThemeContext";
import { StatusPill, shortDateTime } from "../console/consoleBadges";

/**
 * School admin audit log screen (FIG-1904 M4): reads recorded school business events newest-first
 * with keyword search and Load more paging.
 */
export function AdminAudit({ session }: { session: Pick<StaffSession, "accent" | "tenantId"> }) {
  const { s } = useTheme();
  const a = accentFor(session.accent);
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (offset = 0) => {
    if (offset === 0) setLoading(true);
    else setLoadingMore(true);
    setError(null);
    try {
      const page = await fetchAuditEvents(session.tenantId, { search: search.trim() || undefined }, offset);
      setHasMore(page.length >= AUDIT_PAGE_SIZE);
      setEvents((prev) => (offset === 0 ? page : [...prev, ...page]));
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Could not load audit log.");
    } finally {
      setLoading(false);
      setLoadingMore(false);
    }
  }, [session.tenantId, search]);

  useEffect(() => {
    if (!search.trim()) {
      void load(0);
      return;
    }
    const timer = setTimeout(() => { void load(0); }, 250);
    return () => clearTimeout(timer);
  }, [load, search]);

  const rows: CardRow[] = events.map((ev) => ({
    key: ev.id,
    title: ev.event,
    subtitle: ev.actor_label,
    meta: [shortDateTime(ev.created_at)],
    trailing: <StatusPill label={ev.category} tone="info" />,
  }));

  return (
    <View style={s.screen}>
      <ScreenHeader title="Audit log" sub="Recorded school activity" color={a.deep} back />
      <ScrollView contentContainerStyle={{ padding: 16, gap: 12 }}>
        <Field label="Search audit log" value={search} onChangeText={setSearch} placeholder="Event or person" />
        {error ? (
          <ErrorState title="Couldn't load audit log" body={error} onRetry={() => void load(0)} />
        ) : (
          <CardList
            rows={rows}
            loading={loading}
            emptyTitle={search.trim() ? "No matching events" : "No audit events yet"}
            emptyBody={search.trim() ? "Try another keyword." : "School business events appear here."}
            footer={
              hasMore ? (
                <Button variant="secondary" label="Load more" loading={loadingMore} onPress={() => void load(events.length)} />
              ) : undefined
            }
          />
        )}
      </ScrollView>
    </View>
  );
}
