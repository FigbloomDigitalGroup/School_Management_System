import { useCallback, useEffect, useState } from "react";
import { ScrollView, View } from "react-native";
import { fetchOrganizationAccessLog, type OrganizationAccessLog } from "@figbloom/shared";
import { ScreenHeader } from "../../components/ScreenHeader";
import type { OrgSession } from "../../lib/outsideSession";
import { accentFor } from "../../theme";
import { CardList, type CardRow } from "../../ui/CardList";
import { ErrorState } from "../../ui/StateView";
import { useTheme } from "../../ui/ThemeContext";
import { OrgSwitcherBar, shortDateTime } from "../console/consoleBadges";

/** Organization audit trail screen (FIG-1904 M4). */
export function OrgAudit({ session }: { session: OrgSession }) {
  const { s } = useTheme();
  const a = accentFor(session.accent);
  const [orgId, setOrgId] = useState(session.organizations[0]?.id ?? "");
  const [events, setEvents] = useState<OrganizationAccessLog[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!orgId) { setEvents([]); setLoading(false); return; }
    setLoading(true);
    setError(null);
    try {
      const rows = await fetchOrganizationAccessLog(orgId);
      setEvents(rows);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Could not load the audit log.");
    } finally {
      setLoading(false);
    }
  }, [orgId]);

  useEffect(() => {
    void load();
  }, [load]);

  const rows: CardRow[] = events.map((ev) => ({
    key: ev.id,
    title: ev.action,
    subtitle: ev.school_name ?? "Organization",
    meta: [shortDateTime(ev.accessed_at)],
  }));

  return (
    <View style={s.screen}>
      <ScreenHeader title="Audit log" sub="Recent actions across your organization" color={a.deep} back />
      <ScrollView contentContainerStyle={{ padding: 16, gap: 12 }}>
        <OrgSwitcherBar organizations={session.organizations} selectedId={orgId} onSelect={setOrgId} tint={a.deep} />
        {error ? (
          <ErrorState title="Couldn't load audit log" body={error} onRetry={() => void load()} />
        ) : (
          <CardList
            rows={rows}
            loading={loading}
            emptyTitle="No audit events yet"
            emptyBody="Recorded organization activity appears here."
          />
        )}
      </ScrollView>
    </View>
  );
}
