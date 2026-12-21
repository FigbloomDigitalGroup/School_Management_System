import { useCallback, useEffect, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { apiFetchPlatformInvoices, apiFetchPlatformSubscriptions, apiMarkPlatformInvoicePaid, type PlatformBillingInvoice, type PlatformPlanPrice, type PlatformSubscriptionItem, type PlatformSubscriptionRow } from "@figbloom/shared";
import { ScreenHeader } from "../../components/ScreenHeader";
import type { PlatformSession } from "../../lib/outsideSession";
import { accentFor } from "../../theme";
import { Button } from "../../ui/Button";
import { CardList, type CardRow } from "../../ui/CardList";
import { Sheet } from "../../ui/Sheet";
import { ErrorState } from "../../ui/StateView";
import { useTheme } from "../../ui/ThemeContext";
import { StatTile, StatusPill, kesFromCents, shortDateTime } from "../console/consoleBadges";

/** Platform subscriptions & plan pricing list (FIG-1904 M4). */
export function PlatformSubscriptions({ session }: { session: PlatformSession }) {
  const { s } = useTheme();
  const a = accentFor(session.accent);
  const [apiItems, setApiItems] = useState<PlatformSubscriptionItem[]>([]);
  const [pricing, setPricing] = useState<PlatformPlanPrice[]>([]);
  const [legacyItems, setLegacyItems] = useState<PlatformSubscriptionRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetchPlatformSubscriptions();
      setApiItems(res.items);
      setPricing(res.pricing);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Could not load subscriptions.");
    } finally {
      setLoading(false);
    }
  }, [true]);

  useEffect(() => {
    void load();
  }, [load]);

  const rows: CardRow[] = apiItems.map((item) => ({
        key: item.tenantId,
        title: item.name,
        subtitle: `/${item.slug} · ${item.plan} · ${kesFromCents(item.priceCents)}`,
        meta: [
          ...(item.renewsOn ? [`Renews ${item.renewsOn}`] : []),
          ...(item.trialEndsAt ? [`Trial ends ${shortDateTime(item.trialEndsAt)}`] : []),
        ],
        trailing: <StatusPill label={item.status} />,
      }));

  return (
    <View style={s.screen}>
      <ScreenHeader title="Subscriptions" sub="Plans and school renewals" color={a.deep} back />
      <ScrollView contentContainerStyle={{ padding: 16, gap: 12 }}>
        {error ? (
          <ErrorState title="Couldn't load subscriptions" body={error} onRetry={() => void load()} />
        ) : (
          <>
            {pricing.length > 0 && (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
                {pricing.map((p) => (
                  <StatTile key={p.plan} label={`${p.plan} plan`} value={kesFromCents(p.priceCents)} />
                ))}
              </View>
            )}
            <Text accessibilityRole="header" style={s.h2}>Schools</Text>
            <CardList
              rows={rows}
              loading={loading}
              emptyTitle="No subscriptions yet"
              emptyBody="School plans and renewals appear here."
            />
          </>
        )}
      </ScrollView>
    </View>
  );
}

type NormalizedInvoice = {
  id: string;
  tenantName: string;
  amountCents: number;
  dueDate: string;
  status: "due" | "paid";
  paidAt: string | null;
};

function normalizeApiInvoice(inv: PlatformBillingInvoice): NormalizedInvoice {
  return {
    id: inv.invoiceId,
    tenantName: inv.tenantName,
    amountCents: inv.amountCents,
    dueDate: inv.dueDate,
    status: inv.status,
    paidAt: inv.paidAt,
  };
}

/** Platform billing invoices with mark-paid confirmation sheet (FIG-1904 M4). */
export function PlatformInvoices({ session }: { session: PlatformSession }) {
  const { s, t } = useTheme();
  const a = accentFor(session.accent);
  const [invoices, setInvoices] = useState<NormalizedInvoice[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<NormalizedInvoice | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setInvoices((await apiFetchPlatformInvoices()).map(normalizeApiInvoice));
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Could not load invoices.");
    } finally {
      setLoading(false);
    }
  }, [true]);

  useEffect(() => {
    void load();
  }, [load]);

  async function confirmMarkPaid() {
    if (!selected) return;
    setBusy(true);
    setActionError(null);
    try {
      await apiMarkPlatformInvoicePaid(selected.id);
      setSelected(null);
      await load();
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : "Could not mark invoice paid.");
    } finally {
      setBusy(false);
    }
  }

  const dueCount = invoices.filter((i) => i.status === "due").length;

  const rows: CardRow[] = invoices.map((inv) => ({
    key: inv.id,
    title: inv.tenantName,
    subtitle: `${kesFromCents(inv.amountCents)} · Due ${inv.dueDate}`,
    meta: inv.paidAt ? [`Paid ${shortDateTime(inv.paidAt)}`] : undefined,
    trailing: <StatusPill label={inv.status} />,
    onPress: inv.status === "due" ? () => { setActionError(null); setSelected(inv); } : undefined,
  }));

  return (
    <View style={s.screen}>
      <ScreenHeader title="Invoices" sub={`${dueCount} due`} color={a.deep} back />
      <ScrollView contentContainerStyle={{ padding: 16, gap: 12 }}>
        {error ? (
          <ErrorState title="Couldn't load invoices" body={error} onRetry={() => void load()} />
        ) : (
          <CardList
            rows={rows}
            loading={loading}
            emptyTitle="No invoices yet"
            emptyBody="School billing invoices appear here."
          />
        )}
      </ScrollView>

      <Sheet
        visible={!!selected}
        title="Mark invoice paid"
        dismissable={!busy}
        onClose={() => setSelected(null)}
        footer={
          <View style={{ gap: 8 }}>
            {!!actionError && <Text accessibilityRole="alert" style={[s.small, { color: t.status.warnInk }]}>{actionError}</Text>}
            <View style={{ flexDirection: "row", gap: 8 }}>
              <View style={{ flex: 1 }}>
                <Button variant="secondary" label="Cancel" disabled={busy} onPress={() => setSelected(null)} />
              </View>
              <View style={{ flex: 1 }}>
                <Button label="Mark paid" tint={a.deep} loading={busy} onPress={() => void confirmMarkPaid()} />
              </View>
            </View>
          </View>
        }
      >
        {selected && (
          <View style={{ gap: 8 }}>
            <Text style={{ fontSize: 16, fontWeight: "600", color: t.appSurface.ink }}>{selected.tenantName}</Text>
            <Text style={s.small}>Amount: {kesFromCents(selected.amountCents)}</Text>
            <Text style={s.small}>Due date: {selected.dueDate}</Text>
            <Text style={s.small}>Record this manually reconciled invoice as paid now?</Text>
          </View>
        )}
      </Sheet>
    </View>
  );
}
