import { useCallback, useEffect, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import {
  INVENTORY_CATEGORY_LABEL,
  ISSUE_STATUS_LABEL,
  ITEM_CONDITION_LABEL,
  closeInventoryIssue,
  fetchInventory,
  fetchInventoryIssues,
  fetchInventoryPeople,
  issueInventoryItem,
  saveInventoryItem,
  setItemRetired,
  type InventoryCategory,
  type InventoryIssueRow,
  type InventoryItemRow,
  type InventoryPeople,
  type InventoryTracking,
  type IssueStatus,
  type ItemCondition,
} from "@figbloom/shared";
import { ScreenHeader } from "../../components/ScreenHeader";
import type { StaffSession } from "../../lib/staffSession";
import { accentFor } from "../../theme";
import { Button } from "../../ui/Button";
import { CardList, type CardRow } from "../../ui/CardList";
import { Field } from "../../ui/Field";
import { SearchableSelect } from "../../ui/SearchableSelect";
import { SegmentedControl } from "../../ui/SegmentedControl";
import { Sheet } from "../../ui/Sheet";
import { ErrorState } from "../../ui/StateView";
import { useTheme } from "../../ui/ThemeContext";
import { StatusPill, type BadgeTone } from "../console/consoleBadges";

type InvTab = "items" | "issues";
type CloseStatus = Exclude<IssueStatus, "out">;
type HolderKind = "learner" | "staff";

const CATEGORY_OPTIONS = (Object.entries(INVENTORY_CATEGORY_LABEL) as [InventoryCategory, string][]).map(
  ([value, label]) => ({ value, label }),
);

function issueTone(status: IssueStatus): BadgeTone {
  if (status === "out") return "info";
  if (status === "returned") return "ok";
  return "warn";
}

/**
 * School admin inventory & issued items screen (FIG-1904 M4, FIG-1915): manages stock items
 * (add, edit, retire/restore, issue to learner or staff) and settles open issues.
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

  const [selectedItem, setSelectedItem] = useState<InventoryItemRow | null>(null);
  const [itemFormOpen, setItemFormOpen] = useState(false);
  const [editingItem, setEditingItem] = useState<InventoryItemRow | null>(null);
  const [itemName, setItemName] = useState("");
  const [itemCategory, setItemCategory] = useState<InventoryCategory>("other");
  const [itemTracking, setItemTracking] = useState<InventoryTracking>("stock");
  const [itemQty, setItemQty] = useState("1");
  const [itemLocation, setItemLocation] = useState("");
  const [itemAssetTag, setItemAssetTag] = useState("");

  const [issueOpen, setIssueOpen] = useState(false);
  const [people, setPeople] = useState<InventoryPeople | null>(null);
  const [holderKind, setHolderKind] = useState<HolderKind>("learner");
  const [holderId, setHolderId] = useState<string | null>(null);
  const [issueQty, setIssueQty] = useState("1");
  const [issueDueOn, setIssueDueOn] = useState("");
  const [issueNote, setIssueNote] = useState("");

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

  function openAddItem() {
    setEditingItem(null);
    setItemName("");
    setItemCategory("other");
    setItemTracking("stock");
    setItemQty("1");
    setItemLocation("");
    setItemAssetTag("");
    setSheetError(null);
    setItemFormOpen(true);
  }

  function openEditItem(item: InventoryItemRow) {
    setSelectedItem(null);
    setEditingItem(item);
    setItemName(item.name);
    setItemCategory(item.category);
    setItemTracking(item.tracking);
    setItemQty(String(item.quantity));
    setItemLocation(item.location ?? "");
    setItemAssetTag(item.asset_tag ?? "");
    setSheetError(null);
    setItemFormOpen(true);
  }

  function openIssueForItem(item: InventoryItemRow) {
    setSelectedItem(item);
    setHolderKind("learner");
    setHolderId(null);
    setIssueQty("1");
    setIssueDueOn("");
    setIssueNote("");
    setSheetError(null);
    setIssueOpen(true);
    if (!people) {
      fetchInventoryPeople(session.tenantId)
        .then((p) => setPeople(p))
        .catch(() => {});
    }
  }

  async function submitItemForm() {
    const cleanName = itemName.trim();
    const qtyNum = Number(itemQty.trim());
    if (!cleanName) {
      setSheetError("Enter an item name.");
      return;
    }
    if (!Number.isInteger(qtyNum) || qtyNum < 1) {
      setSheetError("Quantity must be a whole number of at least 1.");
      return;
    }
    setBusy(true);
    setSheetError(null);
    try {
      await saveInventoryItem(
        session.tenantId,
        {
          name: cleanName,
          category: itemCategory,
          tracking: itemTracking,
          quantity: itemTracking === "asset" ? 1 : qtyNum,
          asset_tag: itemAssetTag.trim() || null,
          condition: editingItem?.condition ?? "good",
          location: itemLocation.trim() || null,
          purchased_on: editingItem?.purchased_on ?? null,
          unit_cost_cents: editingItem?.unit_cost_cents ?? null,
          notes: editingItem?.notes ?? null,
          unit: editingItem?.unit ?? null,
          consumable: editingItem?.consumable ?? false,
          reorder_level: editingItem?.reorder_level ?? null,
        },
        editingItem?.id,
      );
      setItemFormOpen(false);
      await load();
    } catch (err: unknown) {
      setSheetError(err instanceof Error ? err.message : "Could not save item.");
    } finally {
      setBusy(false);
    }
  }

  async function submitIssueItem() {
    if (!selectedItem || !holderId) {
      setSheetError("Choose a learner or staff member.");
      return;
    }
    const qtyNum = Number(issueQty.trim());
    if (!Number.isInteger(qtyNum) || qtyNum < 1) {
      setSheetError("Quantity must be a whole number of at least 1.");
      return;
    }
    setBusy(true);
    setSheetError(null);
    try {
      await issueInventoryItem({
        tenantId: session.tenantId,
        itemId: selectedItem.id,
        holder: holderKind === "learner" ? { kind: "learner", studentId: holderId } : { kind: "staff", profileId: holderId },
        quantity: qtyNum,
        dueOn: issueDueOn.trim() || null,
        note: issueNote.trim(),
      });
      setIssueOpen(false);
      setSelectedItem(null);
      await load();
    } catch (err: unknown) {
      setSheetError(err instanceof Error ? err.message : "Could not issue item.");
    } finally {
      setBusy(false);
    }
  }

  async function toggleRetire(item: InventoryItemRow) {
    setBusy(true);
    setSheetError(null);
    try {
      await setItemRetired(item.id, !item.retired_at);
      setSelectedItem(null);
      await load();
    } catch (err: unknown) {
      setSheetError(err instanceof Error ? err.message : "Could not update item status.");
    } finally {
      setBusy(false);
    }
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
    onPress: () => {
      setSheetError(null);
      setSelectedItem(item);
    },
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

  const holderOptions =
    holderKind === "learner"
      ? (people?.learners ?? []).map((l) => ({ value: l.id, label: l.full_name, hint: l.admission_no }))
      : (people?.staff ?? []).map((st) => ({ value: st.id, label: st.full_name, hint: st.staff_title ?? st.role }));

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
        {tab === "items" && <Button label="+ Add item" tint={a.deep} onPress={openAddItem} />}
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
        visible={!!selectedItem && !issueOpen}
        title={selectedItem?.name ?? "Item"}
        dismissable={!busy}
        onClose={() => setSelectedItem(null)}
        footer={<Button variant="secondary" label="Close" disabled={busy} onPress={() => setSelectedItem(null)} />}
      >
        {selectedItem && (
          <View style={{ gap: 10 }}>
            <Text style={s.small}>{INVENTORY_CATEGORY_LABEL[selectedItem.category]} · {selectedItem.available} available of {selectedItem.quantity}</Text>
            {!!selectedItem.location && <Text style={s.small}>Location: {selectedItem.location}</Text>}
            {!!sheetError && <Text accessibilityRole="alert" style={[s.small, { color: t.status.warnInk }]}>{sheetError}</Text>}
            {!selectedItem.retired_at && selectedItem.available > 0 && (
              <Button label="Issue item" tint={a.deep} disabled={busy} onPress={() => openIssueForItem(selectedItem)} />
            )}
            <Button variant="secondary" label="Edit item" disabled={busy} onPress={() => openEditItem(selectedItem)} />
            <Button
              variant="quiet"
              label={selectedItem.retired_at ? "Restore item" : "Retire item"}
              loading={busy}
              onPress={() => void toggleRetire(selectedItem)}
            />
          </View>
        )}
      </Sheet>

      <Sheet
        visible={itemFormOpen}
        title={editingItem ? `Edit ${editingItem.name}` : "Add inventory item"}
        dismissable={!busy}
        onClose={() => setItemFormOpen(false)}
        footer={
          <View style={{ gap: 8 }}>
            {!!sheetError && <Text accessibilityRole="alert" style={[s.small, { color: t.status.warnInk }]}>{sheetError}</Text>}
            <View style={{ flexDirection: "row", gap: 8 }}>
              <View style={{ flex: 1 }}>
                <Button variant="secondary" label="Cancel" disabled={busy} onPress={() => setItemFormOpen(false)} />
              </View>
              <View style={{ flex: 1 }}>
                <Button label="Save item" tint={a.deep} loading={busy} onPress={() => void submitItemForm()} />
              </View>
            </View>
          </View>
        }
      >
        <View style={{ gap: 12 }}>
          <Field label="Item name" value={itemName} onChangeText={setItemName} placeholder="e.g. Microscope" />
          <SearchableSelect
            label="Category"
            options={CATEGORY_OPTIONS}
            value={itemCategory}
            onChange={(v) => { if (v) setItemCategory(v as InventoryCategory); }}
            tint={a.deep}
          />
          <SegmentedControl
            label="Tracking"
            tint={a.deep}
            value={itemTracking}
            onChange={setItemTracking}
            options={[
              { value: "stock", label: "Stock line" },
              { value: "asset", label: "Single asset" },
            ]}
          />
          {itemTracking === "stock" && (
            <Field label="Quantity" value={itemQty} onChangeText={setItemQty} keyboardType="number-pad" placeholder="e.g. 20" />
          )}
          <Field label="Location (optional)" value={itemLocation} onChangeText={setItemLocation} placeholder="e.g. Lab store" />
          <Field label="Asset tag (optional)" value={itemAssetTag} onChangeText={setItemAssetTag} placeholder="e.g. LAB-04" />
        </View>
      </Sheet>

      <Sheet
        visible={issueOpen}
        title={`Issue ${selectedItem?.name ?? "item"}`}
        dismissable={!busy}
        onClose={() => setIssueOpen(false)}
        footer={
          <View style={{ gap: 8 }}>
            {!!sheetError && <Text accessibilityRole="alert" style={[s.small, { color: t.status.warnInk }]}>{sheetError}</Text>}
            <View style={{ flexDirection: "row", gap: 8 }}>
              <View style={{ flex: 1 }}>
                <Button variant="secondary" label="Cancel" disabled={busy} onPress={() => setIssueOpen(false)} />
              </View>
              <View style={{ flex: 1 }}>
                <Button label="Confirm issue" tint={a.deep} loading={busy} onPress={() => void submitIssueItem()} />
              </View>
            </View>
          </View>
        }
      >
        <View style={{ gap: 12 }}>
          <SegmentedControl
            label="Issue to"
            tint={a.deep}
            value={holderKind}
            onChange={(k) => { setHolderKind(k); setHolderId(null); }}
            options={[
              { value: "learner", label: "Learner" },
              { value: "staff", label: "Staff" },
            ]}
          />
          <SearchableSelect
            label={holderKind === "learner" ? "Learner" : "Staff member"}
            options={holderOptions}
            value={holderId}
            onChange={setHolderId}
            tint={a.deep}
            placeholder={holderKind === "learner" ? "Choose learner" : "Choose staff"}
          />
          <Field label="Quantity" value={issueQty} onChangeText={setIssueQty} keyboardType="number-pad" placeholder="1" />
          <Field label="Due back (optional YYYY-MM-DD)" value={issueDueOn} onChangeText={setIssueDueOn} placeholder="2027-03-01" />
          <Field label="Note (optional)" value={issueNote} onChangeText={setIssueNote} placeholder="Condition or purpose" />
        </View>
      </Sheet>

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
