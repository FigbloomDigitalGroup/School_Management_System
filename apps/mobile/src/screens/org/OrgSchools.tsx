import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, ScrollView, Text, View } from "react-native";
import {
  apiFetchOrgSchoolAdmins,
  apiSetActiveSchool,
  fetchOrganizationTenantSummaries,
  onApi,
  orgCapabilities,
  type OrgSchoolAdminItem,
  type OrganizationTenantSummary,
} from "@figbloom/shared";
import { ScreenHeader } from "../../components/ScreenHeader";
import type { OrgSession } from "../../lib/outsideSession";
import { accentFor } from "../../theme";
import { Button } from "../../ui/Button";
import { CardList, type CardRow } from "../../ui/CardList";
import { Field } from "../../ui/Field";
import { Sheet } from "../../ui/Sheet";
import { ErrorState } from "../../ui/StateView";
import { useTheme } from "../../ui/ThemeContext";
import { OrgSwitcherBar, StatusPill, kesFromCents, shortDateTime } from "../console/consoleBadges";

export interface ActingSchoolTarget {
  orgId: string;
  orgName: string;
  schoolId: string;
  schoolName: string;
}

/**
 * Organization member schools list (FIG-1904 M4): lists schools under the chosen organization
 * and opens a detail sheet showing status, kind (when allowed), and active school administrators.
 */
export function OrgSchools({
  session,
  actingSchoolId = null,
  onActInsideSchool,
}: {
  session: OrgSession;
  actingSchoolId?: string | null;
  onActInsideSchool?: (target: ActingSchoolTarget) => void;
}) {
  const { s, t, accentInk } = useTheme();
  const a = accentFor(session.accent);
  const caps = orgCapabilities();
  const [orgId, setOrgId] = useState(session.organizations[0]?.id ?? "");
  const [schools, setSchools] = useState<OrganizationTenantSummary[]>([]);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selected, setSelected] = useState<OrganizationTenantSummary | null>(null);
  const [admins, setAdmins] = useState<OrgSchoolAdminItem[] | null>(null);
  const [adminsError, setAdminsError] = useState<string | null>(null);
  const [adminsLoading, setAdminsLoading] = useState(false);

  const load = useCallback(async () => {
    if (!orgId) { setSchools([]); setLoading(false); return; }
    setLoading(true);
    setError(null);
    try {
      const rows = await fetchOrganizationTenantSummaries(orgId);
      setSchools(rows);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Could not load member schools.");
    } finally {
      setLoading(false);
    }
  }, [orgId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function openSchool(school: OrganizationTenantSummary) {
    setSelected(school);
    setAdmins(null);
    setAdminsError(null);
    if (!onApi() || !caps.schoolAdmins || !orgId) return;
    setAdminsLoading(true);
    try {
      const list = await apiFetchOrgSchoolAdmins(orgId, school.tenant_id);
      setAdmins(list);
    } catch (err: unknown) {
      setAdminsError(err instanceof Error ? err.message : "Could not load school administrators.");
    } finally {
      setAdminsLoading(false);
    }
  }

  function actInside(school: OrganizationTenantSummary) {
    if (!onActInsideSchool || !orgId) return;
    if (onApi()) apiSetActiveSchool(school.tenant_id, "org_admin");
    const org = session.organizations.find((o) => o.id === orgId);
    onActInsideSchool({
      orgId,
      orgName: org?.name ?? "Organization",
      schoolId: school.tenant_id,
      schoolName: school.name,
    });
    setSelected(null);
  }

  const needle = query.trim().toLowerCase();
  const filtered = needle
    ? schools.filter((sc) => sc.name.toLowerCase().includes(needle) || (sc.slug ?? "").toLowerCase().includes(needle))
    : schools;

  const rows: CardRow[] = filtered.map((sc) => {
    const slugLabel = sc.slug ?? "—";
    return {
      key: sc.tenant_id,
      title: sc.name,
      subtitle: caps.schoolKind ? `${slugLabel} · ${sc.institution_type === "higher_ed" ? "Higher-ed" : "K-12"}` : slugLabel,
      meta: [
        ...(caps.schoolFigures ? [`${sc.active_students} learners · ${kesFromCents(sc.fees_collected_cents)} collected`] : []),
        ...(caps.schoolUpdated ? [`Updated ${shortDateTime(sc.updated_at)}`] : []),
      ],
      trailing: <StatusPill label={sc.status} />,
      onPress: () => void openSchool(sc),
    };
  });

  return (
    <View style={s.screen}>
      <ScreenHeader title="Schools" sub="Member schools and administrators" color={a.deep} back />
      <ScrollView contentContainerStyle={{ padding: 16, gap: 12 }}>
        <OrgSwitcherBar organizations={session.organizations} selectedId={orgId} onSelect={setOrgId} tint={a.deep} />
        <Field label="Find a school" value={query} onChangeText={setQuery} placeholder="Search by name or slug" />

        {error ? (
          <ErrorState title="Couldn't load schools" body={error} onRetry={() => void load()} />
        ) : (
          <CardList
            rows={rows}
            loading={loading}
            emptyTitle={needle ? "No matching schools" : "No schools in this organization"}
            emptyBody={needle ? "Try a different school name or slug." : "Schools linked to this organization appear here."}
          />
        )}
      </ScrollView>

      <Sheet
        visible={!!selected}
        title={selected?.name ?? "School"}
        onClose={() => setSelected(null)}
        footer={<Button variant="secondary" label="Close" onPress={() => setSelected(null)} />}
      >
        {selected && (
          <View style={{ gap: 12 }}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
              <Text style={[s.mono, { color: t.appSurface.inkFaint }]}>/{selected.slug ?? "—"}</Text>
              <StatusPill label={selected.status} />
            </View>
            {caps.schoolKind && (
              <Text style={s.small}>Type: {selected.institution_type === "higher_ed" ? "Higher education" : "K-12"}</Text>
            )}
            {caps.schoolUpdated && <Text style={s.small}>Updated: {shortDateTime(selected.updated_at)}</Text>}
            {caps.schoolFigures && (
              <Text style={s.small}>
                {selected.active_students} learners · {kesFromCents(selected.fees_collected_cents)} / {kesFromCents(selected.fees_billed_cents)}
              </Text>
            )}

            {selected.status === "active" && onActInsideSchool && (
              <Button
                variant="primary"
                label={actingSchoolId === selected.tenant_id ? "Currently acting in this school" : "Act inside school"}
                disabled={actingSchoolId === selected.tenant_id}
                onPress={() => actInside(selected)}
              />
            )}

            {caps.schoolAdmins && onApi() && (
              <View style={{ gap: 8, marginTop: 4 }}>
                <Text accessibilityRole="header" style={s.h2}>School administrators</Text>
                {adminsLoading ? (
                  <ActivityIndicator color={accentInk(a.deep)} />
                ) : adminsError ? (
                  <Text accessibilityRole="alert" style={[s.small, { color: t.status.warnInk }]}>{adminsError}</Text>
                ) : admins && admins.length === 0 ? (
                  <Text style={s.small}>No active school administrators.</Text>
                ) : (
                  admins?.map((admin) => (
                    <View key={admin.userId} style={[s.card, { padding: 12, gap: 2 }]}>
                      <Text style={{ fontSize: 14, fontWeight: "600", color: t.appSurface.ink }}>{admin.fullName}</Text>
                      {!!admin.email && <Text style={s.small}>{admin.email}</Text>}
                      <Text style={s.faint}>{admin.status} · since {shortDateTime(admin.since)}</Text>
                    </View>
                  ))
                )}
              </View>
            )}
          </View>
        )}
      </Sheet>
    </View>
  );
}
