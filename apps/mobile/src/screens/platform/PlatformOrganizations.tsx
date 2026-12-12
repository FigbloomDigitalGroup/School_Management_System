import { useCallback, useEffect, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import {
  ORG_SIGNUP_STATUS_LABEL,
  apiApprovePlatformOrgSignup,
  apiFetchPlatformOrgSignups,
  apiFetchPlatformOrganizations,
  apiRejectPlatformOrgSignup,
  fetchOrganizations,
  onApi,
  type Organization,
  type PlatformOrgSignup,
  type PlatformOrganizationItem,
} from "@figbloom/shared";
import { ScreenHeader } from "../../components/ScreenHeader";
import type { PlatformSession } from "../../lib/outsideSession";
import { accentFor } from "../../theme";
import { Button } from "../../ui/Button";
import { CardList, type CardRow } from "../../ui/CardList";
import { Field } from "../../ui/Field";
import { SegmentedControl } from "../../ui/SegmentedControl";
import { Sheet } from "../../ui/Sheet";
import { ErrorState } from "../../ui/StateView";
import { useTheme } from "../../ui/ThemeContext";
import { StatusPill, shortDateTime } from "../console/consoleBadges";

type OrgTab = "orgs" | "signups";

/** Platform organizations directory & pending self-signup review queue (FIG-1904 M4). */
export function PlatformOrganizations({ session }: { session: PlatformSession }) {
  const { s, t } = useTheme();
  const a = accentFor(session.accent);
  const apiMode = onApi();
  const [tab, setTab] = useState<OrgTab>("orgs");
  const [orgs, setOrgs] = useState<(Organization | PlatformOrganizationItem)[]>([]);
  const [signups, setSignups] = useState<PlatformOrgSignup[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [reviewing, setReviewing] = useState<PlatformOrgSignup | null>(null);
  const [slugInput, setSlugInput] = useState("");
  const [rejectReason, setRejectReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [setupNotice, setSetupNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      if (apiMode) {
        const [orgList, signupList] = await Promise.all([
          apiFetchPlatformOrganizations(),
          apiFetchPlatformOrgSignups(),
        ]);
        setOrgs(orgList);
        setSignups(signupList);
      } else {
        setOrgs(await fetchOrganizations());
        setSignups([]);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Could not load organizations.");
    } finally {
      setLoading(false);
    }
  }, [apiMode]);

  useEffect(() => {
    void load();
  }, [load]);

  function openSignup(item: PlatformOrgSignup) {
    setReviewing(item);
    setSlugInput("");
    setRejectReason("");
    setActionError(null);
  }

  async function handleApprove() {
    if (!reviewing) return;
    setBusy(true);
    setActionError(null);
    try {
      const res = await apiApprovePlatformOrgSignup(reviewing.id, slugInput.trim() || undefined);
      setReviewing(null);
      setSetupNotice(
        res.setup.delivery === "not_configured" && res.setup.token
          ? `${res.organization.slug} approved. Mail is off — share setup token: ${res.setup.token}`
          : `${res.organization.slug} approved and setup link sent.`,
      );
      await load();
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : "Could not approve sign-up.");
    } finally {
      setBusy(false);
    }
  }

  async function handleReject() {
    if (!reviewing) return;
    setBusy(true);
    setActionError(null);
    try {
      await apiRejectPlatformOrgSignup(reviewing.id, rejectReason.trim() || undefined);
      setReviewing(null);
      await load();
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : "Could not reject sign-up.");
    } finally {
      setBusy(false);
    }
  }

  const orgRows: CardRow[] = orgs.map((o) => {
    const count = "schoolCount" in o ? o.schoolCount : undefined;
    return {
      key: o.id,
      title: o.name,
      subtitle: `${o.kind} · /${o.slug}`,
      meta: count !== undefined ? [`${count} school${count === 1 ? "" : "s"}`] : undefined,
      trailing: <StatusPill label={o.status} />,
    };
  });

  const signupRows: CardRow[] = signups.map((item) => ({
    key: item.id,
    title: item.name,
    subtitle: `${item.adminFullName} · ${item.adminEmail}`,
    meta: [
      ORG_SIGNUP_STATUS_LABEL[item.status],
      `Requested ${shortDateTime(item.createdAt)}`,
    ],
    trailing: <StatusPill label={item.status} />,
    onPress: () => openSignup(item),
  }));

  const pendingReview = signups.filter((sRow) => sRow.status === "pending_review").length;

  return (
    <View style={s.screen}>
      <ScreenHeader
        title="Organizations"
        sub={apiMode && pendingReview > 0 ? `${orgs.length} organizations · ${pendingReview} awaiting review` : `${orgs.length} organizations`}
        color={a.deep}
        back
      />
      <ScrollView contentContainerStyle={{ padding: 16, gap: 12 }}>
        {apiMode && (
          <SegmentedControl
            label="View"
            tint={a.deep}
            value={tab}
            onChange={setTab}
            options={[
              { value: "orgs", label: `Organizations (${orgs.length})` },
              { value: "signups", label: `Sign-ups (${signups.length})` },
            ]}
          />
        )}

        {!!setupNotice && (
          <View style={s.banner} accessibilityRole="alert">
            <Text style={s.bannerText}>{setupNotice}</Text>
          </View>
        )}

        {error ? (
          <ErrorState title="Couldn't load organizations" body={error} onRetry={() => void load()} />
        ) : tab === "signups" && apiMode ? (
          <CardList
            rows={signupRows}
            loading={loading}
            emptyTitle="No organization sign-ups"
            emptyBody="New self-service organization requests appear here."
          />
        ) : (
          <CardList
            rows={orgRows}
            loading={loading}
            emptyTitle="No organizations yet"
            emptyBody="Organizations appear here once created or approved."
          />
        )}
      </ScrollView>

      <Sheet
        visible={!!reviewing}
        title={reviewing?.name ?? "Sign-up request"}
        dismissable={!busy}
        onClose={() => setReviewing(null)}
        footer={
          <View style={{ gap: 8 }}>
            {!!actionError && <Text accessibilityRole="alert" style={[s.small, { color: t.status.warnInk }]}>{actionError}</Text>}
            {reviewing?.status === "pending_review" ? (
              <View style={{ flexDirection: "row", gap: 8 }}>
                <View style={{ flex: 1 }}>
                  <Button variant="secondary" label="Reject" disabled={busy} onPress={() => void handleReject()} />
                </View>
                <View style={{ flex: 1 }}>
                  <Button label="Approve" tint={a.deep} loading={busy} onPress={() => void handleApprove()} />
                </View>
              </View>
            ) : (
              <Button variant="secondary" label="Close" onPress={() => setReviewing(null)} />
            )}
          </View>
        }
      >
        {reviewing && (
          <View style={{ gap: 10 }}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
              <Text style={s.small}>{reviewing.kind}</Text>
              <StatusPill label={reviewing.status} />
            </View>
            <Text style={s.small}>Administrator: {reviewing.adminFullName} ({reviewing.adminEmail})</Text>
            {!!reviewing.county && <Text style={s.small}>County: {reviewing.county}</Text>}
            {!!reviewing.organizationSlug && <Text style={s.small}>Slug: /{reviewing.organizationSlug}</Text>}
            {!!reviewing.decisionReason && <Text style={s.small}>Reason: {reviewing.decisionReason}</Text>}

            {reviewing.status === "pending_review" && (
              <>
                <Field
                  label="Custom slug (optional)"
                  value={slugInput}
                  onChangeText={setSlugInput}
                  autoCapitalize="none"
                  placeholder="Leave blank to derive from name"
                />
                <Field
                  label="Rejection reason (optional)"
                  value={rejectReason}
                  onChangeText={setRejectReason}
                  placeholder="Only used if rejecting"
                />
              </>
            )}
          </View>
        )}
      </Sheet>
    </View>
  );
}
