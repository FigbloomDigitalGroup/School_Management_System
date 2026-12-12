import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, ScrollView, Text, View } from "react-native";
import { fetchAllTenants, fetchSchoolAdmins, type SchoolAdmin, type Tenant } from "@figbloom/shared";
import { ScreenHeader } from "../../components/ScreenHeader";
import type { PlatformSession } from "../../lib/outsideSession";
import { accentFor } from "../../theme";
import { Button } from "../../ui/Button";
import { CardList, type CardRow } from "../../ui/CardList";
import { Field } from "../../ui/Field";
import { Sheet } from "../../ui/Sheet";
import { ErrorState } from "../../ui/StateView";
import { useTheme } from "../../ui/ThemeContext";
import { StatusPill } from "../console/consoleBadges";

/** Platform schools directory (FIG-1904 M4): searchable school list with admin detail sheet. */
export function PlatformTenants({ session }: { session: PlatformSession }) {
  const { s, t, accentInk } = useTheme();
  const a = accentFor(session.accent);
  const [tenants, setTenants] = useState<Tenant[]>([]);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selected, setSelected] = useState<Tenant | null>(null);
  const [admins, setAdmins] = useState<SchoolAdmin[] | null>(null);
  const [adminsLoading, setAdminsLoading] = useState(false);
  const [adminsError, setAdminsError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setTenants(await fetchAllTenants());
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Could not load schools.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function openSchool(tenant: Tenant) {
    setSelected(tenant);
    setAdmins(null);
    setAdminsError(null);
    setAdminsLoading(true);
    try {
      setAdmins(await fetchSchoolAdmins(tenant.id));
    } catch (err: unknown) {
      setAdminsError(err instanceof Error ? err.message : "Could not load school administrators.");
    } finally {
      setAdminsLoading(false);
    }
  }

  const needle = query.trim().toLowerCase();
  const filtered = needle
    ? tenants.filter((sc) => sc.name.toLowerCase().includes(needle) || sc.slug.toLowerCase().includes(needle))
    : tenants;

  const rows: CardRow[] = filtered.map((sc) => ({
    key: sc.id,
    title: sc.name,
    subtitle: `/${sc.slug} · ${sc.plan}`,
    meta: [sc.county ? `${sc.county}, ${sc.country}` : sc.country],
    trailing: <StatusPill label={sc.status} />,
    onPress: () => void openSchool(sc),
  }));

  return (
    <View style={s.screen}>
      <ScreenHeader title="Schools" sub={`${tenants.length} school${tenants.length === 1 ? "" : "s"}`} color={a.deep} back />
      <ScrollView contentContainerStyle={{ padding: 16, gap: 12 }}>
        <Field label="Find a school" value={query} onChangeText={setQuery} placeholder="Search by name or slug" />
        {error ? (
          <ErrorState title="Couldn't load schools" body={error} onRetry={() => void load()} />
        ) : (
          <CardList
            rows={rows}
            loading={loading}
            emptyTitle={needle ? "No matching schools" : "No schools yet"}
            emptyBody={needle ? "Try another name or slug." : "Provisioned schools appear here."}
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
          <View style={{ gap: 10 }}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
              <Text style={[s.mono, { color: t.appSurface.inkFaint }]}>/{selected.slug}</Text>
              <StatusPill label={selected.status} />
            </View>
            <Text style={s.small}>
              Plan: {selected.plan} · {selected.institution_type === "higher_ed" ? "Higher education" : "K-12"}
            </Text>
            <Text style={s.small}>Country: {selected.country}{selected.county ? ` (${selected.county})` : ""}</Text>

            <Text accessibilityRole="header" style={[s.h2, { marginTop: 6 }]}>School administrators</Text>
            {adminsLoading ? (
              <ActivityIndicator color={accentInk(a.deep)} />
            ) : adminsError ? (
              <Text accessibilityRole="alert" style={[s.small, { color: t.status.warnInk }]}>{adminsError}</Text>
            ) : admins && admins.length === 0 ? (
              <Text style={s.small}>No school administrators found.</Text>
            ) : (
              admins?.map((admin) => (
                <View key={admin.id} style={[s.card, { padding: 12, gap: 2 }]}>
                  <Text style={{ fontSize: 14, fontWeight: "600", color: t.appSurface.ink }}>{admin.full_name}</Text>
                  {!!admin.email && <Text style={s.small}>{admin.email}</Text>}
                  {!!admin.staff_title && <Text style={s.faint}>{admin.staff_title}</Text>}
                </View>
              ))
            )}
          </View>
        )}
      </Sheet>
    </View>
  );
}
