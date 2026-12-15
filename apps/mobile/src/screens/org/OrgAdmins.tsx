import { useCallback, useEffect, useState } from "react";
import { ScrollView, View } from "react-native";
import { fetchOrgAdminsForOwnOrg, type OrgAdminSummary } from "@figbloom/shared";
import { ScreenHeader } from "../../components/ScreenHeader";
import type { OrgSession } from "../../lib/outsideSession";
import { accentFor } from "../../theme";
import { CardList, type CardRow } from "../../ui/CardList";
import { ErrorState } from "../../ui/StateView";
import { useTheme } from "../../ui/ThemeContext";
import { OrgSwitcherBar, StatusPill, shortDateTime } from "../console/consoleBadges";

type AdminItem = OrgAdminSummary & { status?: string; since?: string };

/** Organization administrators directory (FIG-1904 M4). */
export function OrgAdmins({ session }: { session: OrgSession }) {
  const { s } = useTheme();
  const a = accentFor(session.accent);
  const [orgId, setOrgId] = useState(session.organizations[0]?.id ?? "");
  const [admins, setAdmins] = useState<AdminItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!orgId) { setAdmins([]); setLoading(false); return; }
    setLoading(true);
    setError(null);
    try {
      const list = await fetchOrgAdminsForOwnOrg(orgId);
      setAdmins(list);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Could not load organization administrators.");
    } finally {
      setLoading(false);
    }
  }, [orgId]);

  useEffect(() => {
    void load();
  }, [load]);

  const rows: CardRow[] = admins.map((admin) => ({
    key: admin.id,
    title: admin.is_you ? `${admin.full_name} (You)` : admin.full_name,
    subtitle: admin.email ?? undefined,
    meta: admin.since ? [`Added ${shortDateTime(admin.since)}`] : undefined,
    trailing: admin.status ? <StatusPill label={admin.status} /> : undefined,
  }));

  return (
    <View style={s.screen}>
      <ScreenHeader title="Admins" sub="Who administers this organization" color={a.deep} back />
      <ScrollView contentContainerStyle={{ padding: 16, gap: 12 }}>
        <OrgSwitcherBar organizations={session.organizations} selectedId={orgId} onSelect={setOrgId} tint={a.deep} />
        {error ? (
          <ErrorState title="Couldn't load admins" body={error} onRetry={() => void load()} />
        ) : (
          <CardList
            rows={rows}
            loading={loading}
            emptyTitle="No administrators listed"
            emptyBody="Organization administrators appear here."
          />
        )}
      </ScrollView>
    </View>
  );
}
