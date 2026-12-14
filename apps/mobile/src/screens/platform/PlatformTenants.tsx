import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, ScrollView, Text, View } from "react-native";
import {
  apiProvisionSchool,
  fetchAllTenants,
  fetchSchoolAdmins,
  onApi,
  type ProvisionSchoolResult,
  type SchoolAdmin,
  type Tenant,
} from "@figbloom/shared";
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

function suggestSlug(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/** Platform schools directory (FIG-1904 M4, FIG-1930): searchable school list, admin detail sheet, and onboarding. */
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

  const [onboardOpen, setOnboardOpen] = useState(false);
  const [schoolName, setSchoolName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [adminEmail, setAdminEmail] = useState("");
  const [adminName, setAdminName] = useState("");
  const [orgName, setOrgName] = useState("");
  const [provisioning, setProvisioning] = useState(false);
  const [provisionError, setProvisionError] = useState<string | null>(null);
  const [provisioned, setProvisioned] = useState<ProvisionSchoolResult | null>(null);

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

  function openOnboard() {
    setSchoolName("");
    setSlug("");
    setSlugTouched(false);
    setAdminEmail("");
    setAdminName("");
    setOrgName("");
    setProvisionError(null);
    setProvisioned(null);
    setOnboardOpen(true);
  }

  async function submitOnboard() {
    const cleanSchool = schoolName.trim();
    const cleanSlug = (slugTouched ? slug : suggestSlug(schoolName)).trim().toLowerCase();
    const cleanEmail = adminEmail.trim();
    if (!cleanSchool || !cleanSlug || !cleanEmail) {
      setProvisionError("Enter the school name, URL slug, and first administrator e-mail.");
      return;
    }
    setProvisioning(true);
    setProvisionError(null);
    try {
      const res = await apiProvisionSchool({
        schoolName: cleanSchool,
        slug: cleanSlug,
        adminEmail: cleanEmail,
        adminName: adminName.trim() || undefined,
        organizationName: orgName.trim() || undefined,
      });
      setProvisioned(res);
      await load();
    } catch (err: unknown) {
      setProvisionError(err instanceof Error ? err.message : "Could not onboard school.");
    } finally {
      setProvisioning(false);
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
        {onApi() && <Button label="+ Onboard school" tint={a.deep} onPress={openOnboard} />}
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

      <Sheet
        visible={onboardOpen}
        title="Onboard a school"
        dismissable={!provisioning}
        onClose={() => setOnboardOpen(false)}
        footer={
          <View style={{ gap: 8 }}>
            {!!provisionError && <Text accessibilityRole="alert" style={[s.small, { color: t.status.warnInk }]}>{provisionError}</Text>}
            <View style={{ flexDirection: "row", gap: 8 }}>
              <View style={{ flex: 1 }}>
                <Button variant="secondary" label="Close" disabled={provisioning} onPress={() => setOnboardOpen(false)} />
              </View>
              {!provisioned && (
                <View style={{ flex: 1 }}>
                  <Button label="Provision school" tint={a.deep} loading={provisioning} onPress={() => void submitOnboard()} />
                </View>
              )}
            </View>
          </View>
        }
      >
        {provisioned ? (
          <View style={{ gap: 8 }}>
            <Text style={[s.body, { fontWeight: "600", color: t.status.okInk }]}>
              School provisioned cleanly.
            </Text>
            <Text style={s.small}>
              Invitation delivery: {provisioned.invitation.delivery === "sent" ? "E-mail sent to first administrator." : "E-mail delivery is not configured yet."}
            </Text>
            {!!provisioned.invitation.token && (
              <Text selectable style={[s.mono, { padding: 10, borderRadius: 8, backgroundColor: t.appSurface.shell }]}>
                Setup token: {provisioned.invitation.token}
              </Text>
            )}
          </View>
        ) : (
          <View style={{ gap: 12 }}>
            <Field
              label="School name"
              value={schoolName}
              onChangeText={(v) => {
                setSchoolName(v);
                if (!slugTouched) setSlug(suggestSlug(v));
              }}
              placeholder="e.g. Karibu Girls High School"
            />
            <Field
              label="Slug"
              value={slug}
              onChangeText={(v) => { setSlug(v); setSlugTouched(true); }}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder="karibu-girls-high-school"
            />
            <Field
              label="First administrator e-mail"
              value={adminEmail}
              onChangeText={setAdminEmail}
              keyboardType="email-address"
              autoCapitalize="none"
              autoCorrect={false}
              placeholder="principal@school.ac.ke"
            />
            <Field
              label="First administrator name (optional)"
              value={adminName}
              onChangeText={setAdminName}
              placeholder="e.g. Jane Wanjiku"
            />
            <Field
              label="Organization name (optional)"
              value={orgName}
              onChangeText={setOrgName}
              placeholder="Defaults to school name"
            />
          </View>
        )}
      </Sheet>
    </View>
  );
}
