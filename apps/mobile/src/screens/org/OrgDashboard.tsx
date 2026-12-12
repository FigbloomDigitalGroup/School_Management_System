import { useCallback, useEffect, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import {
  fetchAllMyOrganizationTenantSummaries,
  fetchMyOrganizations,
  orgCapabilities,
  type Organization,
  type OrganizationTenantSummary,
} from "@figbloom/shared";
import { ScreenHeader } from "../../components/ScreenHeader";
import type { OrgSession } from "../../lib/outsideSession";
import { accentFor } from "../../theme";
import { CardList, type CardRow } from "../../ui/CardList";
import { ErrorState } from "../../ui/StateView";
import { useTheme } from "../../ui/ThemeContext";
import { StatTile, StatusPill, kesFromCents } from "../console/consoleBadges";

/**
 * Organization console overview (FIG-1904 M4): shows the organizations this administrator runs,
 * school status totals, and (only when `orgCapabilities().schoolFigures` is enabled) aggregate figures.
 */
export function OrgDashboard({ session }: { session: OrgSession }) {
  const { s } = useTheme();
  const a = accentFor(session.accent);
  const caps = orgCapabilities();
  const [orgs, setOrgs] = useState<Organization[]>([]);
  const [schools, setSchools] = useState<OrganizationTenantSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [orgRows, schoolRows] = await Promise.all([
        fetchMyOrganizations(session.profileId),
        fetchAllMyOrganizationTenantSummaries(),
      ]);
      setOrgs(orgRows);
      setSchools(schoolRows);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Could not load your organizations.");
    } finally {
      setLoading(false);
    }
  }, [session.profileId]);

  useEffect(() => {
    void load();
  }, [load]);

  const activeSchools = schools.filter((sc) => sc.status === "active").length;
  const attentionSchools = schools.filter((sc) => sc.status !== "active" && sc.status !== "trial").length;
  const totalLearners = schools.reduce((sum, sc) => sum + sc.active_students, 0);
  const totalCollected = schools.reduce((sum, sc) => sum + sc.fees_collected_cents, 0);

  const orgRows: CardRow[] = orgs.map((org) => ({
    key: org.id,
    title: org.name,
    subtitle: `${org.kind} · /${org.slug}`,
    trailing: <StatusPill label={org.status} />,
  }));

  return (
    <View style={s.screen}>
      <ScreenHeader title="Overview" sub="Organizations and member schools" color={a.deep} back />
      <ScrollView contentContainerStyle={{ padding: 16, gap: 16 }}>
        {error ? (
          <ErrorState title="Couldn't load overview" body={error} onRetry={() => void load()} />
        ) : (
          <>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
              <StatTile label="Organizations" value={orgs.length} />
              <StatTile label="Member schools" value={schools.length} />
              <StatTile label="Active schools" value={activeSchools} />
              {attentionSchools > 0 && <StatTile label="Need attention" value={attentionSchools} />}
              {caps.schoolFigures && <StatTile label="Active learners" value={totalLearners.toLocaleString()} />}
              {caps.schoolFigures && <StatTile label="Fees collected" value={kesFromCents(totalCollected)} />}
            </View>

            <View style={{ gap: 8 }}>
              <Text accessibilityRole="header" style={s.h2}>Your organizations</Text>
              <CardList
                rows={orgRows}
                loading={loading}
                emptyTitle="No organizations yet"
                emptyBody="Organizations assigned to your account appear here."
              />
            </View>
          </>
        )}
      </ScrollView>
    </View>
  );
}
