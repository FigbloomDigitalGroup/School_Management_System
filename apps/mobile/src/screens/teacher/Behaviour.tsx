import { useCallback, useEffect, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import {
  BEHAVIOUR_KIND_LABEL,
  fetchBehaviourCategories,
  fetchBehaviourClasses,
  fetchBehaviourEntriesPage,
  fetchClassLearners,
  recordBehaviour,
  today,
  type BehaviourCategory,
  type BehaviourEntryRow,
  type BehaviourKind,
  type BehaviourLearner,
} from "@figbloom/shared";
import { ScreenHeader } from "../../components/ScreenHeader";
import { PillPicker } from "../../components/PillPicker";
import type { TeacherSession } from "../../teacherNavigation";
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

const KINDS: { value: BehaviourKind; label: string }[] = [
  { value: "merit", label: "Merit" },
  { value: "demerit", label: "Demerit" },
  { value: "incident", label: "Incident" },
];

function toneFor(entry: BehaviourEntryRow): BadgeTone {
  if (entry.voided_at) return "muted";
  if (entry.kind === "merit") return "ok";
  if (entry.kind === "incident" || entry.severity === "serious") return "warn";
  return "info";
}

/**
 * Teacher behaviour screen: filters entries by class and records new merits,
 * demerits or incidents for learners in classes the teacher teaches.
 */
export function TeacherBehaviour({ session }: { session: TeacherSession }) {
  const { s, t } = useTheme();
  const a = accentFor(session.accent);

  const [classes, setClasses] = useState<{ id: string; name: string }[]>([]);
  const [classId, setClassId] = useState<string>("");
  const [rows, setRows] = useState<BehaviourEntryRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [sheetOpen, setSheetOpen] = useState(false);
  const [categories, setCategories] = useState<BehaviourCategory[]>([]);
  const [formClassId, setFormClassId] = useState<string | null>(null);
  const [learners, setLearners] = useState<BehaviourLearner[]>([]);
  const [learnerId, setLearnerId] = useState<string | null>(null);
  const [kind, setKind] = useState<BehaviourKind>("merit");
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const load = useCallback(async (selectedClassId: string) => {
    setLoading(true);
    setError(null);
    try {
      const [clsList, page] = await Promise.all([
        fetchBehaviourClasses(session.tenantId),
        fetchBehaviourEntriesPage(session.tenantId, { classId: selectedClassId || null }, 0, 50),
      ]);
      setClasses(clsList);
      setRows(page.rows);
      setFormClassId((cur) => cur ?? clsList[0]?.id ?? null);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Could not load behaviour records.");
    } finally {
      setLoading(false);
    }
  }, [session.tenantId]);

  useEffect(() => {
    void load(classId);
  }, [load, classId]);

  useEffect(() => {
    if (!sheetOpen) return;
    fetchBehaviourCategories(session.tenantId)
      .then((cats) => setCategories(cats.filter((c) => !c.archived_at)))
      .catch(() => setCategories([]));
  }, [sheetOpen, session.tenantId]);

  useEffect(() => {
    if (!sheetOpen || !formClassId) {
      setLearners((cur) => (cur.length ? [] : cur));
      return;
    }
    fetchClassLearners(formClassId)
      .then((list) => {
        setLearners(list);
        setLearnerId((cur) => (list.some((l) => l.id === cur) ? cur : list[0]?.id ?? null));
      })
      .catch(() => setLearners([]));
  }, [sheetOpen, formClassId]);

  function openSheet() {
    setFormClassId(classId || classes[0]?.id || null);
    setKind("merit");
    setCategoryId(null);
    setNote("");
    setFormError(null);
    setSheetOpen(true);
  }

  async function submit() {
    if (!learnerId) { setFormError("Choose a learner."); return; }
    setSaving(true);
    setFormError(null);
    try {
      const cat = categories.find((c) => c.id === categoryId && c.kind === kind) ?? null;
      await recordBehaviour({
        studentIds: [learnerId],
        kind,
        categoryId: cat?.id ?? null,
        points: cat?.points ?? 1,
        note: note.trim(),
        staffNote: "",
        occurredOn: today(session.timezone ?? "Africa/Nairobi"),
      });
      setSheetOpen(false);
      await load(classId);
    } catch (err: unknown) {
      setFormError(err instanceof Error ? err.message : "Could not save entry.");
    } finally {
      setSaving(false);
    }
  }

  const cardRows: CardRow[] = rows.map((r) => ({
    key: r.id,
    title: r.studentName || "Learner",
    subtitle: `${r.categoryName || BEHAVIOUR_KIND_LABEL[r.kind]} · ${r.occurred_on}`,
    meta: [
      ...(r.className ? [r.className] : []),
      ...(r.note ? [r.note] : []),
    ],
    trailing: <StatusPill label={BEHAVIOUR_KIND_LABEL[r.kind]} tone={toneFor(r)} />,
  }));

  const kindCategories = categories.filter((c) => c.kind === kind);

  return (
    <View style={s.screen}>
      <ScreenHeader title="Behaviour" sub="Record merits, demerits and incidents" color={a.deep} back />
      <ScrollView contentContainerStyle={{ padding: 16, gap: 12 }}>
        <Button label="Record entry" tint={a.deep} onPress={openSheet} />

        {classes.length > 0 && (
          <PillPicker
            items={[{ id: "", name: "All classes" }, ...classes]}
            selectedId={classId}
            onPick={(id) => setClassId(id)}
            accent={session.accent}
          />
        )}

        {error ? (
          <ErrorState title="Couldn't load behaviour" body={error} onRetry={() => void load(classId)} />
        ) : (
          <CardList
            rows={cardRows}
            loading={loading}
            emptyTitle="No behaviour entries yet"
            emptyBody="Merits, demerits and incidents for your classes appear here."
          />
        )}
      </ScrollView>

      <Sheet
        visible={sheetOpen}
        title="Record behaviour"
        onClose={() => setSheetOpen(false)}
        dismissable={!saving}
        footer={
          <View style={{ flexDirection: "row", gap: 10 }}>
            <Button variant="secondary" label="Cancel" disabled={saving} onPress={() => setSheetOpen(false)} style={{ flex: 1 }} />
            <Button label="Save entry" tint={a.deep} loading={saving} onPress={() => void submit()} style={{ flex: 1 }} />
          </View>
        }
      >
        <View style={{ gap: 12 }}>
          <SegmentedControl label="Kind" tint={a.deep} value={kind} onChange={(k) => { setKind(k); setCategoryId(null); }} options={KINDS} />
          <SearchableSelect
            label="Class"
            tint={a.deep}
            options={classes.map((c) => ({ value: c.id, label: c.name }))}
            value={formClassId}
            onChange={setFormClassId}
            placeholder="Pick a class"
          />
          <SearchableSelect
            label="Learner"
            tint={a.deep}
            options={learners.map((l) => ({ value: l.id, label: l.full_name, hint: l.admission_no ?? undefined }))}
            value={learnerId}
            onChange={setLearnerId}
            placeholder="Pick a learner"
          />
          {kindCategories.length > 0 && (
            <SearchableSelect
              label="Category"
              tint={a.deep}
              options={kindCategories.map((c) => ({ value: c.id, label: c.name, hint: `${c.points} pts` }))}
              value={categoryId}
              onChange={setCategoryId}
              clearLabel="General"
              placeholder="Optional category"
            />
          )}
          <Field label="Note" value={note} onChangeText={setNote} placeholder="What happened?" multiline editable={!saving} />
          {!!formError && <Text style={{ fontSize: 12.5, color: t.status.warnInk }}>{formError}</Text>}
        </View>
      </Sheet>
    </View>
  );
}
