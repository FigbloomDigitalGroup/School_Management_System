import { useCallback, useEffect, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import {
  apiFetchPlatformUsage,
  fetchPlatformUsage,
  onApi,
  type PlatformUsageRow,
  type PlatformUsageSummary,
} from "@figbloom/shared";
import { ScreenHeader } from "../../components/ScreenHeader";
import type { PlatformSession } from "../../lib/outsideSession";
import { accentFor } from "../../theme";
import { CardList, type CardRow } from "../../ui/CardList";
import { ErrorState } from "../../ui/StateView";
import { useTheme } from "../../ui/ThemeContext";
import { StatTile, StatusPill } from "../console/consoleBadges";

/** Platform usage and active seat counts across schools (FIG-1904 M4). */
export function PlatformUsage({ session }: { session: PlatformSession }) {
  const { s } = useTheme();
  const a = accentFor(session.accent);
  const apiMode = onApi();
  const [apiUsage, setApiUsage] = useState<PlatformUsageSummary | null>(null);
  const [legacyRows, setLegacyRows] = useState<PlatformUsageRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      if (apiMode) {
        setApiUsage(await apiFetchPlatformUsage());
      } else {
        setLegacyRows(await fetchPlatformUsage());
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Could not load usage.");
    } finally {
      setLoading(false);
    }
  }, [apiMode]);

  useEffect(() => {
    void load();
  }, [load]);

  const rows: CardRow[] = apiMode
    ? (apiUsage?.items ?? []).map((item) => ({
        key: item.tenantId,
        title: item.name,
        subtitle: `/${item.slug}`,
        meta: [
          `${item.activeLearners} learners · ${item.activeStaff} staff · ${item.activeGuardianLinks} guardian links`,
        ],
        trailing: <StatusPill label={item.status} />,
      }))
    : legacyRows.map((row) => ({
        key: row.tenant.id,
        title: row.tenant.name,
        subtitle: `/${row.tenant.slug}`,
        meta: [`${row.inUse} / ${row.tenant.licensed_seats} licensed seats in use`],
        trailing: <StatusPill label={row.tenant.status} />,
      }));

  return (
    <View style={s.screen}>
      <ScreenHeader title="Usage" sub="Active seats across schools" color={a.deep} back />
      <ScrollView contentContainerStyle={{ padding: 16, gap: 12 }}>
        {error ? (
          <ErrorState title="Couldn't load usage" body={error} onRetry={() => void load()} />
        ) : (
          <>
            {apiMode && apiUsage && (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
                <StatTile label="Schools" value={apiUsage.totals.schools} />
                <StatTile label="Active learners" value={apiUsage.totals.activeLearners.toLocaleString()} />
                <StatTile label="Active staff" value={apiUsage.totals.activeStaff.toLocaleString()} />
                <StatTile label="Guardian links" value={apiUsage.totals.activeGuardianLinks.toLocaleString()} />
              </View>
            )}
            <Text accessibilityRole="header" style={s.h2}>By school</Text>
            <CardList
              rows={rows}
              loading={loading}
              emptyTitle="No usage data yet"
              emptyBody="Active school seat totals appear here."
            />
          </>
        )}
      </ScrollView>
    </View>
  );
}
