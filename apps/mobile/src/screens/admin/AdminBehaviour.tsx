import { useCallback, useEffect, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import {
  BEHAVIOUR_KIND_LABEL,
  INCIDENT_ACTION_LABEL,
  SEVERITY_LABEL,
  fetchBehaviourEntriesPage,
  setBehaviourIncident,
  voidBehaviourEntry,
  type BehaviourEntryRow,
  type BehaviourKind,
  type IncidentAction,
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

type KindFilter = "all" | BehaviourKind;
const PAGE_SIZE = 50;

function kindTone(entry: BehaviourEntryRow): BadgeTone {
  if (entry.voided_at) return "muted";
  if (entry.kind === "merit") return "ok";
  if (entry.kind === "incident" || entry.severity === "serious") return "warn";
  return "info";
}

const ACTION_OPTIONS = (Object.keys(INCIDENT_ACTION_LABEL) as IncidentAction[]).map((k) => ({
  value: k,
  label: INCIDENT_ACTION_LABEL[k],
}));

/**
 * School admin behaviour & discipline log (FIG-1904 M4): lists merits, demerits and serious
 * incidents, filters by kind, and allows resolving open incidents or voiding an entry.
 */
export function AdminBehaviour({ session }: { session: Pick<StaffSession, "accent" | "tenantId"> }) {
  const { s, t } = useTheme();
  const a = accentFor(session.accent);
  const [filter, setFilter] = useState<KindFilter>("all");
  const [rows, setRows] = useState<BehaviourEntryRow[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [selected, setSelected] = useState<BehaviourEntryRow | null>(null);
  const [actionTaken, setActionTaken] = useState<IncidentAction | null>(null);
  const [voidReason, setVoidReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [sheetError, setSheetError] = useState<string | null>(null);

  const load = useCallback(async (offset = 0) => {
    if (offset === 0) setLoading(true);
    else setLoadingMore(true);
    setError(null);
    try {
      const page = await fetchBehaviourEntriesPage(
        session.tenantId,
        { kind: filter === "all" ? null : filter },
        offset,
        PAGE_SIZE,
      );
      setTotal(page.total);
      setRows((prev) => (offset === 0 ? page.rows : [...prev, ...page.rows]));
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Could not load behaviour log.");
    } finally {
      setLoading(false);
      setLoadingMore(false);
    }
  }, [session.tenantId, filter]);

  useEffect(() => {
    void load(0);
  }, [load]);

  function openEntry(entry: BehaviourEntryRow) {
    setSelected(entry);
    setActionTaken(entry.action_taken ?? "warning");
    setVoidReason("");
    setSheetError(null);
  }

  async function handleResolve() {
    if (!selected) return;
    setBusy(true);
    setSheetError(null);
    try {
      await setBehaviourIncident(selected.id, actionTaken, "resolved", Boolean(selected.parent_notified_at));
      setSelected(null);
      await load(0);
    } catch (err: unknown) {
      setSheetError(err instanceof Error ? err.message : "Could not update incident.");
    } finally {
      setBusy(false);
    }
  }

  async function handleVoid() {
    if (!selected) return;
    const reason = voidReason.trim();
    if (reason.length < 3) { setSheetError("Enter a reason (at least 3 characters) to void."); return; }
    setBusy(true);
    setSheetError(null);
    try {
      await voidBehaviourEntry(selected.id, reason);
      setSelected(null);
      await load(0);
    } catch (err: unknown) {
      setSheetError(err instanceof Error ? err.message : "Could not void entry.");
    } finally {
      setBusy(false);
    }
  }

  const cardRows: CardRow[] = rows.map((entry) => {
    const kindLabel = BEHAVIOUR_KIND_LABEL[entry.kind];
    const pts = entry.points !== 0 ? ` (${entry.points > 0 ? `+${entry.points}` : entry.points} pts)` : "";
    return {
      key: entry.id,
      title: entry.studentName,
      subtitle: `${entry.categoryName ?? kindLabel}${pts}`,
      meta: [
        `${entry.occurred_on}${entry.className ? ` · ${entry.className}` : ""}`,
        ...(entry.note ? [entry.note] : []),
      ],
      trailing: (
        <StatusPill
          label={entry.voided_at ? "Voided" : entry.follow_up_status === "open" ? "Open" : entry.severity ? SEVERITY_LABEL[entry.severity] : kindLabel}
          tone={kindTone(entry)}
        />
      ),
      onPress: () => openEntry(entry),
    };
  });

  return (
    <View style={s.screen}>
      <ScreenHeader title="Behaviour" sub={`${total} entr${total === 1 ? "y" : "ies"}`} color={a.deep} back />
      <ScrollView contentContainerStyle={{ padding: 16, gap: 12 }}>
        <SegmentedControl
          label="Entry kind"
          tint={a.deep}
          value={filter}
          onChange={setFilter}
          options={[
            { value: "all", label: "All" },
            { value: "merit", label: "Merits" },
            { value: "demerit", label: "Demerits" },
            { value: "incident", label: "Incidents" },
          ]}
        />

        {error ? (
          <ErrorState title="Couldn't load behaviour log" body={error} onRetry={() => void load(0)} />
        ) : (
          <CardList
            rows={cardRows}
            loading={loading}
            emptyTitle="No behaviour entries"
            emptyBody="Merits, demerits and discipline incidents appear here."
            footer={
              rows.length < total ? (
                <Button variant="secondary" label="Load more" loading={loadingMore} onPress={() => void load(rows.length)} />
              ) : undefined
            }
          />
        )}
      </ScrollView>

      <Sheet
        visible={!!selected}
        title={selected?.studentName ?? "Behaviour entry"}
        dismissable={!busy}
        onClose={() => setSelected(null)}
        footer={
          <View style={{ gap: 8 }}>
            {!!sheetError && <Text accessibilityRole="alert" style={[s.small, { color: t.status.warnInk }]}>{sheetError}</Text>}
            {selected && !selected.voided_at ? (
              <View style={{ flexDirection: "row", gap: 8 }}>
                {selected.follow_up_status === "open" && (
                  <View style={{ flex: 1 }}>
                    <Button label="Resolve incident" tint={a.deep} loading={busy} onPress={() => void handleResolve()} />
                  </View>
                )}
                <View style={{ flex: 1 }}>
                  <Button variant="secondary" label="Void entry" disabled={busy} onPress={() => void handleVoid()} />
                </View>
              </View>
            ) : (
              <Button variant="secondary" label="Close" onPress={() => setSelected(null)} />
            )}
          </View>
        }
      >
        {selected && (
          <View style={{ gap: 10 }}>
            <Text style={s.small}>
              {BEHAVIOUR_KIND_LABEL[selected.kind]} · {selected.categoryName ?? "General"} · {selected.occurred_on}
            </Text>
            {!!selected.note && <Text style={s.body}>{selected.note}</Text>}
            {!!selected.staffNote && <Text style={s.faint}>Staff note: {selected.staffNote}</Text>}
            {!!selected.recorderName && <Text style={s.faint}>Recorded by {selected.recorderName}</Text>}

            {!selected.voided_at && (
              <>
                {selected.follow_up_status === "open" && (
                  <SearchableSelect
                    label="Action taken"
                    tint={a.deep}
                    value={actionTaken}
                    onChange={(v) => setActionTaken((v as IncidentAction | null) ?? "warning")}
                    options={ACTION_OPTIONS}
                  />
                )}
                <Field
                  label="Void reason (if voiding)"
                  value={voidReason}
                  onChangeText={setVoidReason}
                  placeholder="Recorded in error..."
                />
              </>
            )}
          </View>
        )}
      </Sheet>
    </View>
  );
}
