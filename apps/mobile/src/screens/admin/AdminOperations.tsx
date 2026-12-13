import { useCallback, useEffect, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import {
  apiCreateExeat,
  apiListBoardingAllocations,
  apiListBoardingHouses,
  apiListExeats,
  apiListLibraryBooks,
  apiListLibraryLoans,
  apiReturnLibraryLoan,
  apiTransitionExeat,
  apiVacateBoardingAllocation,
  fetchActiveLearnerOptions,
  type ActiveLearnerOption,
  type BoardingAllocation,
  type BoardingHouse,
  type ExeatStatus,
  type LearnerExeat,
  type LibraryBook,
  type LibraryLoan,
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
import { StatusPill, shortDateTime } from "../console/consoleBadges";

type Tab = "exeats" | "library" | "boarding";

const NEXT_EXEAT: Partial<Record<ExeatStatus, { label: string; next: Exclude<ExeatStatus, "requested">; variant?: "primary" | "secondary" }[]>> = {
  requested: [
    { label: "Approve", next: "approved", variant: "primary" },
    { label: "Reject", next: "rejected", variant: "secondary" },
  ],
  approved: [{ label: "Mark out", next: "out", variant: "primary" }],
  out: [{ label: "Mark returned", next: "returned", variant: "primary" }],
};

/**
 * School operations screen (API build): manages student exeats, library loans
 * & catalog, and boarding house bed allocations.
 */
export function AdminOperations({ session }: { session: Pick<StaffSession, "accent" | "tenantId"> }) {
  const { s, t } = useTheme();
  const a = accentFor(session.accent);
  const [tab, setTab] = useState<Tab>("exeats");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [exeats, setExeats] = useState<LearnerExeat[]>([]);
  const [books, setBooks] = useState<LibraryBook[]>([]);
  const [loans, setLoans] = useState<LibraryLoan[]>([]);
  const [houses, setHouses] = useState<BoardingHouse[]>([]);
  const [allocations, setAllocations] = useState<BoardingAllocation[]>([]);

  const [selectedExeat, setSelectedExeat] = useState<LearnerExeat | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [learners, setLearners] = useState<ActiveLearnerOption[]>([]);
  const [learnerId, setLearnerId] = useState<string | null>(null);
  const [destination, setDestination] = useState("");
  const [reason, setReason] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [sheetError, setSheetError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [ex, bk, ln, hs, al] = await Promise.all([
        apiListExeats(session.tenantId),
        apiListLibraryBooks(session.tenantId),
        apiListLibraryLoans(session.tenantId),
        apiListBoardingHouses(session.tenantId),
        apiListBoardingAllocations(session.tenantId),
      ]);
      setExeats(ex);
      setBooks(bk);
      setLoans(ln);
      setHouses(hs);
      setAllocations(al);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Could not load school operations.");
    } finally {
      setLoading(false);
    }
  }, [session.tenantId]);

  useEffect(() => {
    void load();
  }, [load]);

  function openAddExeat() {
    setSheetError(null);
    setDestination("");
    setReason("");
    setAddOpen(true);
    if (!learners.length) {
      fetchActiveLearnerOptions(session.tenantId)
        .then((opts) => {
          setLearners(opts);
          setLearnerId((cur) => cur ?? opts[0]?.id ?? null);
        })
        .catch(() => {});
    }
  }

  async function submitExeat() {
    if (!learnerId || !destination.trim() || !reason.trim()) {
      setSheetError("Choose a learner and enter destination and reason.");
      return;
    }
    setBusyId("create-exeat");
    setSheetError(null);
    try {
      const now = new Date();
      const later = new Date(now.getTime() + 24 * 3600_000);
      await apiCreateExeat(session.tenantId, {
        learner_id: learnerId,
        destination: destination.trim(),
        reason: reason.trim(),
        departure_at: now.toISOString(),
        expected_return_at: later.toISOString(),
      });
      setAddOpen(false);
      await load();
    } catch (err: unknown) {
      setSheetError(err instanceof Error ? err.message : "Could not save exeat.");
    } finally {
      setBusyId(null);
    }
  }

  async function moveExeat(ex: LearnerExeat, status: Exclude<ExeatStatus, "requested">) {
    setBusyId(ex.id);
    setSheetError(null);
    try {
      await apiTransitionExeat(session.tenantId, ex.id, { status });
      setSelectedExeat(null);
      await load();
    } catch (err: unknown) {
      setSheetError(err instanceof Error ? err.message : "Could not update exeat.");
    } finally {
      setBusyId(null);
    }
  }

  async function returnLoan(loan: LibraryLoan) {
    setBusyId(loan.id);
    setError(null);
    try {
      await apiReturnLibraryLoan(session.tenantId, loan.id, { outcome: "returned" });
      await load();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Could not mark loan returned.");
    } finally {
      setBusyId(null);
    }
  }

  async function vacateBed(alloc: BoardingAllocation) {
    setBusyId(alloc.id);
    setError(null);
    try {
      await apiVacateBoardingAllocation(session.tenantId, alloc.id);
      await load();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Could not vacate allocation.");
    } finally {
      setBusyId(null);
    }
  }

  const exeatRows: CardRow[] = exeats.map((ex) => ({
    key: ex.id,
    title: ex.learner_name || ex.destination,
    subtitle: `${ex.destination} · ${ex.reason}`,
    meta: [`Leaves ${shortDateTime(ex.departure_at)} · Back ${shortDateTime(ex.expected_return_at)}`],
    trailing: <StatusPill label={ex.status} />,
    onPress: () => { setSheetError(null); setSelectedExeat(ex); },
  }));

  const activeLoans = loans.filter((l) => l.status === "borrowed");

  return (
    <View style={s.screen}>
      <ScreenHeader title="School operations" sub="Exeats, library & boarding" color={a.deep} back />
      <ScrollView contentContainerStyle={{ padding: 16, gap: 12 }}>
        <SegmentedControl
          label="Module"
          tint={a.deep}
          value={tab}
          onChange={setTab}
          options={[
            { value: "exeats", label: `Exeats (${exeats.length})` },
            { value: "library", label: `Library (${activeLoans.length})` },
            { value: "boarding", label: `Boarding (${houses.length})` },
          ]}
        />

        {error ? (
          <ErrorState title="Couldn't load operations" body={error} onRetry={() => void load()} />
        ) : tab === "exeats" ? (
          <View style={{ gap: 12 }}>
            <Button label="New exeat" tint={a.deep} onPress={openAddExeat} />
            <CardList rows={exeatRows} loading={loading} emptyTitle="No exeats" emptyBody="Learner exeat requests appear here." />
          </View>
        ) : tab === "library" ? (
          <View style={{ gap: 12 }}>
            <Text style={s.eyebrow}>ACTIVE LOANS · {activeLoans.length}</Text>
            {activeLoans.length === 0 ? (
              <Text style={s.small}>No books currently checked out.</Text>
            ) : (
              activeLoans.map((l) => (
                <View key={l.id} style={[s.card, { gap: 8 }]}>
                  <Text style={{ fontSize: 14.5, fontWeight: "600", color: t.appSurface.ink }}>{l.book_title ?? l.accession_code ?? "Library book"}</Text>
                  <Text style={s.faint}>Due {shortDateTime(l.due_at)}</Text>
                  <Button
                    variant="secondary"
                    label="Mark returned"
                    loading={busyId === l.id}
                    disabled={busyId !== null}
                    onPress={() => void returnLoan(l)}
                  />
                </View>
              ))
            )}
            <Text style={[s.eyebrow, { marginTop: 8 }]}>CATALOG · {books.length}</Text>
            <CardList
              rows={books.map((b) => ({
                key: b.id,
                title: b.title,
                subtitle: `${b.author ?? b.accession_code}`,
                meta: [`${b.copies_available} of ${b.copies_total} available`],
              }))}
              loading={loading}
              emptyTitle="No books catalogued"
            />
          </View>
        ) : (
          <View style={{ gap: 12 }}>
            <Text style={s.eyebrow}>HOUSES · {houses.length}</Text>
            <CardList
              rows={houses.map((h) => ({
                key: h.id,
                title: h.name,
                subtitle: `${h.gender} · ${h.occupied}/${h.capacity} occupied`,
                trailing: <StatusPill label={h.active ? "Active" : "Closed"} tone={h.active ? "ok" : "muted"} />,
              }))}
              loading={loading}
              emptyTitle="No boarding houses"
            />
            <Text style={[s.eyebrow, { marginTop: 8 }]}>ALLOCATIONS · {allocations.filter((x) => x.status === "active").length}</Text>
            {allocations.filter((x) => x.status === "active").map((al) => (
              <View key={al.id} style={[s.card, { gap: 8 }]}>
                <Text style={{ fontSize: 14.5, fontWeight: "600", color: t.appSurface.ink }}>{al.learner_name ?? "Boarder"}</Text>
                <Text style={s.faint}>{[al.house_name, al.bed_label].filter(Boolean).join(" · ")}</Text>
                <Button
                  variant="secondary"
                  label="Vacate bed"
                  loading={busyId === al.id}
                  disabled={busyId !== null}
                  onPress={() => void vacateBed(al)}
                />
              </View>
            ))}
          </View>
        )}
      </ScrollView>

      <Sheet
        visible={!!selectedExeat}
        title={selectedExeat?.learner_name ?? "Exeat"}
        onClose={() => setSelectedExeat(null)}
        dismissable={busyId === null}
        footer={<Button variant="secondary" label="Close" disabled={busyId !== null} onPress={() => setSelectedExeat(null)} />}
      >
        {selectedExeat && (
          <View style={{ gap: 10 }}>
            <Text style={s.small}>Destination: {selectedExeat.destination}</Text>
            <Text style={s.small}>Reason: {selectedExeat.reason}</Text>
            <Text style={s.faint}>Departs {shortDateTime(selectedExeat.departure_at)} · Expected {shortDateTime(selectedExeat.expected_return_at)}</Text>
            {!!sheetError && <Text style={{ fontSize: 12.5, color: t.status.warnInk }}>{sheetError}</Text>}
            <View style={{ gap: 8, marginTop: 6 }}>
              {(NEXT_EXEAT[selectedExeat.status] ?? []).map((act) => (
                <Button
                  key={act.next}
                  variant={act.variant}
                  tint={a.deep}
                  label={act.label}
                  loading={busyId === selectedExeat.id}
                  disabled={busyId !== null}
                  onPress={() => void moveExeat(selectedExeat, act.next)}
                />
              ))}
            </View>
          </View>
        )}
      </Sheet>

      <Sheet
        visible={addOpen}
        title="New exeat"
        onClose={() => setAddOpen(false)}
        dismissable={busyId === null}
        footer={
          <View style={{ flexDirection: "row", gap: 10 }}>
            <Button variant="secondary" label="Cancel" disabled={busyId !== null} onPress={() => setAddOpen(false)} style={{ flex: 1 }} />
            <Button label="Create" tint={a.deep} loading={busyId === "create-exeat"} onPress={() => void submitExeat()} style={{ flex: 1 }} />
          </View>
        }
      >
        <View style={{ gap: 12 }}>
          <SearchableSelect
            label="Learner"
            tint={a.deep}
            options={learners.map((l) => ({ value: l.id, label: l.full_name, hint: l.admission_no }))}
            value={learnerId}
            onChange={setLearnerId}
          />
          <Field label="Destination" value={destination} onChangeText={setDestination} placeholder="e.g. Nairobi Hospital" editable={busyId === null} />
          <Field label="Reason" value={reason} onChangeText={setReason} placeholder="e.g. Medical checkup" multiline editable={busyId === null} />
          {!!sheetError && <Text style={{ fontSize: 12.5, color: t.status.warnInk }}>{sheetError}</Text>}
        </View>
      </Sheet>
    </View>
  );
}
