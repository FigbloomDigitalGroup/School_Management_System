import { useCallback, useEffect, useState } from "react";
import { ScrollView, View } from "react-native";
import { fetchPlatformAudit, type PlatformAuditRow } from "@figbloom/shared";
import { ScreenHeader } from "../../components/ScreenHeader";
import type { PlatformSession } from "../../lib/outsideSession";
import { accentFor } from "../../theme";
import { CardList, type CardRow } from "../../ui/CardList";
import { Field } from "../../ui/Field";
import { ErrorState } from "../../ui/StateView";
import { useTheme } from "../../ui/ThemeContext";
import { StatusPill, shortDateTime } from "../console/consoleBadges";

/** Platform-wide audit trail with local search filtering (FIG-1904 M4). */
export function PlatformAudit({ session }: { session: PlatformSession }) {
  const { s } = useTheme();
  const a = accentFor(session.accent);
  const [events, setEvents] = useState<PlatformAuditRow[]>([]);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setEvents(await fetchPlatformAudit());
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Could not load audit trail.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const needle = query.trim().toLowerCase();
  const filtered = needle
    ? events.filter((ev) =>
        ev.event.toLowerCase().includes(needle)
        || ev.actor_label.toLowerCase().includes(needle)
        || (ev.tenant_name ?? "").toLowerCase().includes(needle))
    : events;

  const rows: CardRow[] = filtered.map((ev) => ({
    key: ev.id,
    title: ev.event,
    subtitle: `${ev.actor_label}${ev.tenant_name ? ` · ${ev.tenant_name}` : ""}`,
    meta: [shortDateTime(ev.created_at)],
    trailing: <StatusPill label={ev.category} tone="info" />,
  }));

  return (
    <View style={s.screen}>
      <ScreenHeader title="Audit trail" sub="Recent platform activity" color={a.deep} back />
      <ScrollView contentContainerStyle={{ padding: 16, gap: 12 }}>
        <Field label="Filter events" value={query} onChangeText={setQuery} placeholder="Event, actor or school" />
        {error ? (
          <ErrorState title="Couldn't load audit trail" body={error} onRetry={() => void load()} />
        ) : (
          <CardList
            rows={rows}
            loading={loading}
            emptyTitle={needle ? "No matching events" : "No audit events yet"}
            emptyBody={needle ? "Try another search term." : "Platform activity appears here."}
          />
        )}
      </ScrollView>
    </View>
  );
}
