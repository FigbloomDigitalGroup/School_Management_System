import { useCallback, useEffect, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import {
  INVENTORY_CATEGORY_LABEL,
  ISSUE_STATUS_LABEL,
  ITEM_CONDITION_LABEL,
  closeInventoryIssue,
  fetchInventory,
  fetchInventoryIssues,
  type InventoryIssueRow,
  type InventoryItemRow,
  type IssueStatus,
  type ItemCondition,
} from "@figbloom/shared";
import { ScreenHeader } from "../../components/ScreenHeader";
import type { StaffSession } from "../../lib/staffSession";
import { accentFor } from "../../theme";
import { Button } from "../../ui/Button";
import { CardList, type CardRow } from "../../ui/CardList";
import { Field } from "../../ui/Field";
import { SegmentedControl } from "../../ui/SegmentedControl";
import { Sheet } from "../../ui/Sheet";
import { ErrorState } from "../../ui/StateView";
import { useTheme } from "../../ui/ThemeContext";
import { StatusPill, type BadgeTone } from "../console/consoleBadges";

type InvTab = "items" | "issues";
type CloseStatus = Exclude<IssueStatus, "out">;

function issueTone(status: IssueStatus): BadgeTone {
  if (status === "out") return "info";
  if (status === "returned") return "ok";
  return "warn";
}

/**
 * School admin inventory & issued items screen (FIG-1904 M4): shows stock availability and lets
 * staff settle open issues as returned, damaged, or lost.
 */
export function AdminInventory({ session }: { session: Pick<StaffSession, "accent" | "tenantId"> }) {
  const { s, t } = useTheme();
  const a = accentFor(session.accent);
  const [tab, setTab] = useState<InvTab>("items");
  const [items, setItems] = useState<InventoryItemRow[]>([]);
  const [issues, setIssues] = useState<InventoryIssueRow[]>([]);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [settling, setSettling] = useState<InventoryIssueRow | null>(null);
  const [closeStatus, setCloseStatus] = useState<CloseStatus>("returned");
  const [condition, setCondition] = useState<ItemCondition>("good");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [sheetError, setSheetError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [itemRows, issueRows] = await Promise.all([
        fetchInventory(session.tenantId),
        fetchInventoryIssues(session.tenantId),
      ]);
      setItems(itemRows);
      setIssues(issueRows);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Could not load inventory.");
    } finally {
      setLoading(false);
    }
  }, [session.tenantId]);

  useEffect(() => {
    void load();
  }, [load]);

  function openIssue(row: InventoryIssueRow) {
    setSettling(row);
    setCloseStatus("returned");
    setCondition("good");
    setNote("");
    setSheetError(null);
  }

  async function submitClose() {
    if (!settling) return;
    setBusy(true);
    setSheetError(null);
    try {
      await closeInventoryIssue(settling.id, closeStatus, closeStatus === "lost" ? null : condition, note.trim());
      setSettling(null);
      await load();
    } catch (err: unknown) {
      setSheetError(err instanceof Error ? err.message : "Could not update issued item.");
    } finally {
      setBusy(false);
    }
  }

  const needle = query.trim().toLowerCase();
  const filteredItems = needle
    ? items.filter((i) => i.name.toLowerCase().includes(needle) || (i.asset_tag ?? "").toLowerCase().includes(needle))
    : items;
  const filteredIssues = needle
    ? issues.filter((i) => i.itemName.toLowerCase().includes(needle) || i.holderName.toLowerCase().includes(needle))
    : issues;

  const itemRows: CardRow[] = filteredItems.map((item) => ({
    key: item.id,
    title: item.name,
    subtitle: `${INVENTORY_CATEGORY_LABEL[item.category]}${item.asset_tag ? ` · ${item.asset_tag}` : ""}`,
    meta: [
      item.consumable
        ? `${item.quantity} ${item.unit ?? "units"}`
        : `${item.available} available of ${item.quantity} (${item.out} out)`,
      ...(item.location ? [`Location: ${item.location}`] : []),
    ],
    trailing: (
      <StatusPill
        label={item.retired_at ? "Retired" : item.reorder_level !== null && item.available <= item.reorder_level ? "Low stock" : ITEM_CONDITION_LABEL[item.condition]}
        tone={item.retired_at ? "muted" : item.reorder_level !== null && item.available <= item.reorder_level ? "warn" : "ok"}
      />
    ),
  }));

  const issueRows: CardRow[] = filteredIssues.map((iss) => ({
    key: iss.id,
    title: iss.itemName,
    subtitle: `${iss.holderName}${iss.holderDetail ? ` (${iss.holderDetail})` : ""}`,
    meta: [
      `Qty ${iss.quantity}${iss.due_on ? ` · Due ${iss.due_on}` : ""}`,
    ],
    trailing: <StatusPill label={ISSUE_STATUS_LABEL[iss.status]} tone={issueTone(iss.status)} />,
    onPress: iss.status === "out" ? () => openIssue(iss) : undefined,
  }));

  const outCount = issues.filter((i) => i.status === "out").length;

  return (
    <View style={s.screen}>
      <ScreenHeader title="Inventory" sub={`${items.length} items · ${outCount} out`} color={a.deep} back />
      <ScrollView contentContainerStyle={{ padding: 16, gap: 12 }}>
        <SegmentedControl
          label="Inventory section"
          tint={a.deep}
          value={tab}
          onChange={setTab}
          options={[
            { value: "items", label: `Stock (${items.length})` },
            { value: "issues", label: `Issued (${issues.length})` },
          ]}
        />
        <Field label="Search inventory" value={query} onChangeText={setQuery} placeholder="Item, tag or holder" />

        {error ? (
          <ErrorState title="Couldn't load inventory" body={error} onRetry={() => void load()} />
        ) : tab === "issues" ? (
          <CardList
            rows={issueRows}
            loading={loading}
            emptyTitle="No issued items"
            emptyBody="Items handed out to learners or staff appear here."
          />
        ) : (
          <CardList
            rows={itemRows}
            loading={loading}
            emptyTitle="No inventory items"
            emptyBody="Tracked school assets and stock lines appear here."
          />
        )}
      </ScrollView>

      <Sheet
        visible={!!settling}
        title={settling?.itemName ?? "Settle issued item"}
        dismissable={!busy}
        onClose={() => setSettling(null)}
        footer={
          <View style={{ gap: 8 }}>
            {!!sheetError && <Text accessibilityRole="alert" style={[s.small, { color: t.status.warnInk }]}>{sheetError}</Text>}
            <View style={{ flexDirection: "row", gap: 8 }}>
              <View style={{ flex: 1 }}>
                <Button variant="secondary" label="Cancel" disabled={busy} onPress={() => setSettling(null)} />
              </View>
              <View style={{ flex: 1 }}>
                <Button label="Save" tint={a.deep} loading={busy} onPress={() => void submitClose()} />
              </View>
            </View>
          </View>
        }
      >
        {settling && (
          <View style={{ gap: 12 }}>
            <Text style={s.small}>Held by {settling.holderName} · Qty {settling.quantity}</Text>
            <SegmentedControl
              label="Outcome"
              tint={a.deep}
              value={closeStatus}
              onChange={setCloseStatus}
              options={[
                { value: "returned", label: "Returned" },
                { value: "damaged", label: "Damaged" },
                { value: "lost", label: "Lost" },
              ]}
            />
            {closeStatus !== "lost" && (
              <SegmentedControl
                label="Condition"
                tint={a.deep}
                value={condition}
                onChange={setCondition}
                options={[
                  { value: "good", label: "Good" },
                  { value: "fair", label: "Fair" },
                  { value: "poor", label: "Poor" },
                  { value: "broken", label: "Broken" },
                ]}
              />
            )}
            <Field label="Note (optional)" value={note} onChangeText={setNote} placeholder="Condition details" />
          </View>
        )}
      </Sheet>
    </View>
  );
}
