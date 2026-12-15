import { useState, type FormEvent } from "react";
import { LEVELS, PATHWAY_LABEL, apiFetchNextYearSetup, createClass, createClasses, defaultLevelForTenant, defaultYearChoice, deleteClass, fetchClassTimetableSlots, fetchClassesOverview, headingYearsLabel, levelHeading, levelHeadings, levelsForTenant, onApi, pickableLevels, saveClassTimetable, setClassRoom, setClassTeacher, setupCapabilities, timetableCapabilities, yearChoicesFor, yearLabel } from "@figbloom/shared";
import type { ClassGroup, ClassLevel, Pathway } from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { Button } from "../../components/ui/Button";
import { Cell, DataTable, Mono } from "../../components/ui/DataTable";
import { Modal } from "../../components/ui/Modal";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useToast, type ToastFn } from "../../components/ui/Toast";
import { useTenantSession } from "../../lib/sessionContext";
import { useAsync } from "../../lib/useAsync";
import { ClassPeriods } from "./ClassPeriods";
import { TimetableEditor } from "./TimetableEditor";
import { SubjectsEditor } from "./SubjectsEditor";
import { PromoteClass } from "./PromoteClass";
import { SetUpNextYear } from "./SetUpNextYear";
import { confirmDialog } from "../../components/ui/Confirm";

interface TeacherOption { id: string; full_name: string }

// A class's level (FIG-356, CBE) decides its valid years and what a year is
// called — PP1, Grade 7, Form 3 — all from packages/shared/src/levels.ts.
// Playgroup is a level of its own in storage but is listed under Pre-primary, as the year before PP1 (levelHeading), so the Level list below holds
// HEADINGS and the Year list holds the (level, year) pairs under the chosen heading.
const levelOptionLabel = (l: ClassLevel) => LEVELS[levelHeading(l)].short;

/** Heading plus the years it covers, e.g. "Junior school (Grade 7–9)" or "Pre-primary (Playgroup, PP1–PP2)". */
function headingOptionText(heading: ClassLevel, offered: ClassLevel[]): string {
  return `${LEVELS[heading].label} (${headingYearsLabel(heading, offered)})`;
}

/** The heading a form starts on: the school kind's usual level, or the first one listed when that is not on offer. */
function startHeading(tenantLevel: Parameters<typeof defaultLevelForTenant>[0], offered: ClassLevel[]): ClassLevel {
  const headings = levelHeadings(offered);
  const usual = levelHeading(defaultLevelForTenant(tenantLevel));
  return headings.includes(usual) ? usual : headings[0] ?? usual;
}

function LevelSelect({ value, offered, onChange }: { value: ClassLevel; offered: ClassLevel[]; onChange: (heading: ClassLevel) => void }) {
  const { tenant } = useTenantSession();
  return (
    <label className="block">
      <span className="mb-1.5 block text-[12.5px] font-semibold">Level</span>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value as ClassLevel)}
        className="w-full rounded-md border border-[#D3DAD5] bg-white px-3 py-2 text-[13px]"
      >
        {levelHeadings(offered).map((h) => <option key={h} value={h}>{headingOptionText(h, offered)}</option>)}
      </select>
      {tenant.level_known === false && (
        <span className="mt-1.5 block text-[11.5px] text-ink-faint">
          Every level is listed because this school's type isn't set (or isn't visible to your account).
          {setupCapabilities().schoolLevel && " A school administrator can set it under School settings."}
        </span>
      )}
    </label>
  );
}

function PathwaySelect({ value, onChange }: { value: Pathway | ""; onChange: (p: Pathway | "") => void }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-[12.5px] font-semibold">Pathway (optional)</span>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value as Pathway | "")}
        className="w-full rounded-md border border-[#D3DAD5] bg-white px-3 py-2 text-[13px]"
      >
        <option value="">Not set</option>
        {(Object.keys(PATHWAY_LABEL) as Pathway[]).map((p) => <option key={p} value={p}>{PATHWAY_LABEL[p]}</option>)}
      </select>
    </label>
  );
}

/**
 * The list every other class-teacher assignment shortcut (TermSetup's
 * checklist, Gradebook, Attendance) assumes already exists — creating,
 * renaming, and retiring a class lives here, not scattered across term setup.
 */
export function AdminClasses() {
  const toast = useToast();
  const { profile, tenant } = useTenantSession();
  // What the backend can do (capabilities.ts). On the new API a class's teacher and room can be changed, and "Delete" is an archive: the
  // class leaves the list, nothing is lost, and it cannot be brought back. Promotion is one call that moves learners into a class of a later academic year (W2.15); the week-grid timetable editor is not there.
  const caps = setupCapabilities();
  const archives = onApi();
  const timetableCaps = timetableCapabilities();
  const [reloadKey, setReloadKey] = useState(0);
  const { data, loading, error } = useAsync(() => fetchClassesOverview(tenant.id), [tenant.id, reloadKey]);
  // A reloadKey refetch keeps what's already on screen; switching to a different school's
  // data must not show the previous one's meanwhile — skeleton for those only.
  const [loadedFor, setLoadedFor] = useState(tenant.id);
  if (!loading && loadedFor !== tenant.id) setLoadedFor(tenant.id);
  const pending = loading && (!data || loadedFor !== tenant.id);
  const [creating, setCreating] = useState(false);
  const [bulkCreating, setBulkCreating] = useState(false);
  const [editingTimetableFor, setEditingTimetableFor] = useState<ClassGroup | null>(null);
  const [editingSubjectsFor, setEditingSubjectsFor] = useState<ClassGroup | null>(null);
  const [promotingFrom, setPromotingFrom] = useState<ClassGroup | null>(null);
  const [settingUpNextYear, setSettingUpNextYear] = useState(false);
  // The note beside "Set up next year" ("2027: 4 classes ready"). It reads the school's academic years and the classes of this year and of next year
  // (three requests) when the page opens and after next year is set up, not on every reload of the list; a failed read just leaves the note out.
  const [nextYearKey, setNextYearKey] = useState(0);
  const nextYear = useAsync(
    () => (caps.nextYearClasses ? apiFetchNextYearSetup(tenant.id, levelsForTenant(tenant.level)) : Promise.resolve(null)),
    [tenant.id, tenant.level, nextYearKey, caps.nextYearClasses],
    { cache: false },
  );
  const nextYearReady = nextYear.data?.target && nextYear.data.madeCount > 0 ? { label: nextYear.data.target.label, count: nextYear.data.madeCount } : null;
  const reload = () => setReloadKey((k) => k + 1);
  // Only worth a Level column once classes actually differ — a secondary
  // school's list stays "Form 1 East … Form 4 West" until it adds CBE years. Playgroup and PP1 are both "Pre-primary" here, so they do not count as two.
  const multiLevel = tenant.level === "combined" || new Set((data?.classes ?? []).map((c) => levelHeading(c.level))).size > 1;

  async function changeClassTeacher(classId: string, teacherId: string) {
    try {
      await setClassTeacher(classId, teacherId || null);
    } catch (err) {
      toast(`Could not update the class teacher: ${err instanceof Error ? err.message : String(err)}`, "error");
      return;
    }
    reload();
  }

  async function removeClass(c: ClassGroup) {
    const count = data?.studentCountByClass.get(c.id) ?? 0;
    const learners = `${count} learner${count === 1 ? "" : "s"}`;
    if (count > 0) {
      toast(archives ? `${c.name} still has ${learners}. Move them to another class first, then archive it.` : `${c.name} has ${learners} on it — move them first.`, "error");
      return;
    }
    const confirmed = archives
      ? await confirmDialog({
        title: `Archive ${c.name}?`,
        body: "The class leaves this list and its teachers are taken off it. Its timetable and history are kept, but it cannot be brought back yet. A class that still has learners cannot be archived: move them to another class first.",
        confirmLabel: "Archive", danger: true,
      })
      : await confirmDialog({ title: `Delete ${c.name}?`, body: "This cannot be undone.", confirmLabel: "Delete", danger: true });
    if (!confirmed) return;
    try {
      await deleteClass(c.id);
    } catch (err) {
      toast(`Could not ${archives ? "archive" : "delete"} ${c.name}: ${err instanceof Error ? err.message : String(err)}`, "error");
      return;
    }
    toast(`${c.name} ${archives ? "archived" : "deleted"}.`);
    reload();
  }

  return (
    <>
      <PageHead
        eyebrow="School · classes"
        title="Classes"
        blurb={data ? `${data.classes.length} classes.` : "Loading classes…"}
        actions={
          <>
            {nextYearReady && (
              <span className="self-center text-[12px] text-ink-muted">{nextYearReady.label}: {nextYearReady.count} class{nextYearReady.count === 1 ? "" : "es"} ready</span>
            )}
            {caps.nextYearClasses && <Button onClick={() => setSettingUpNextYear(true)}>Set up next year</Button>}
            <Button onClick={() => setBulkCreating(true)}>Bulk add</Button>
            <Button variant="accent" onClick={() => setCreating(true)}>Add class</Button>
          </>
        }
      />

      <div className="px-7 py-6">
        {error ? (
          <p className="flex items-center gap-1.5 rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3 py-2.5 text-[12.5px] text-warn-ink">
            <span aria-hidden>✕</span>Could not load classes: {error.message}
          </p>
        ) : pending || !data ? (
          <TableSkeleton rows={8} />
        ) : (
          <DataTable
            columns={[
              { key: "name", header: "Class", width: "1.4fr", render: (c: ClassGroup) => <Cell sub={c.stream ?? undefined}>{c.name}</Cell> },
              ...(multiLevel
                ? [{ key: "level", header: "Level", render: (c: ClassGroup) => <Cell sub={c.pathway ? PATHWAY_LABEL[c.pathway] : undefined}>{levelOptionLabel(c.level)}</Cell> }]
                : []),
              { key: "form", header: "Year", render: (c: ClassGroup) => <Mono>{yearLabel(c.level, c.form_level)}</Mono> },
              ...(caps.classRoom ? [{
                key: "room", header: "Room",
                render: (c: ClassGroup) => caps.editClassRoom
                  ? <RoomField key={`${c.id}:${c.room ?? ""}`} cls={c} onSaved={reload} toast={toast} />
                  : <span className="text-[13px]">{c.room ?? "—"}</span>,
              }] : []),
              {
                key: "teacher", header: "Class teacher", width: "1.4fr",
                render: (c: ClassGroup) => !caps.changeClassTeacher ? (
                  <span className="text-[13px]">{(data.teachers ?? []).find((t) => t.id === c.class_teacher_id)?.full_name ?? "—"}</span>
                ) : (
                  <select
                    value={c.class_teacher_id ?? ""}
                    onChange={(e) => void changeClassTeacher(c.id, e.target.value)}
                    aria-label={`Class teacher for ${c.name}`}
                    className="rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-small"
                  >
                    <option value="">Unassigned</option>
                    {(data.teachers ?? []).map((t) => <option key={t.id} value={t.id}>{t.full_name}</option>)}
                  </select>
                ),
              },
              {
                key: "learners", header: "Learners", align: "right",
                render: (c: ClassGroup) => <Mono>{data.studentCountByClass.get(c.id) ?? 0}</Mono>,
              },
              {
                key: "actions", header: "", align: "right", width: "2fr",
                render: (c: ClassGroup) => (
                  <div className="flex justify-end gap-3">
                    {caps.promoteClass && (
                    <button
                      type="button"
                      onClick={() => setPromotingFrom(c)}
                      className="text-[12px] font-semibold text-leaf hover:underline"
                    >
                      Promote
                    </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setEditingSubjectsFor(c)}
                      className="text-[12px] font-semibold text-leaf hover:underline"
                    >
                      Subjects
                    </button>
                    {(caps.classTimetable || timetableCaps.classPeriods) && (
                    <button
                      type="button"
                      onClick={() => setEditingTimetableFor(c)}
                      className="text-[12px] font-semibold text-leaf hover:underline"
                    >
                      Timetable
                    </button>
                    )}
                    {caps.deleteClass && (
                    <button
                      type="button"
                      onClick={() => void removeClass(c)}
                      className="text-[12px] font-semibold text-warn-ink hover:underline"
                    >
                      {archives ? "Archive" : "Delete"}
                    </button>
                    )}
                  </div>
                ),
              },
            ]}
            rows={data.classes}
            rowKey={(c) => c.id}
            minWidth="980px"
            empty={{
              title: "No classes yet",
              body: "Add the school's first class to start assigning learners and teachers.",
              action: <Button variant="primary" onClick={() => setCreating(true)}>Add class</Button>,
            }}
          />
        )}
      </div>

      {creating && (
        <CreateClassModal
          teachers={data?.teachers ?? []}
          onClose={() => setCreating(false)}
          onCreated={() => { setCreating(false); reload(); }}
          toast={toast}
        />
      )}

      {bulkCreating && (
        <BulkCreateClassesModal
          existingNames={new Set((data?.classes ?? []).map((c) => c.name.trim().toLowerCase()))}
          onClose={() => setBulkCreating(false)}
          onCreated={(count) => { setBulkCreating(false); reload(); toast(`${count} class${count === 1 ? "" : "es"} created.`); }}
          toast={toast}
        />
      )}

      {editingTimetableFor && timetableCaps.classPeriods && (
        <ClassPeriods
          classId={editingTimetableFor.id}
          className={editingTimetableFor.name}
          subjects={data?.subjects ?? []}
          onClose={() => setEditingTimetableFor(null)}
        />
      )}

      {editingTimetableFor && !timetableCaps.classPeriods && caps.classTimetable && (
        <TimetableEditor
          entityId={editingTimetableFor.id}
          title={editingTimetableFor.name}
          subjects={data?.subjects ?? []}
          fetchSlots={fetchClassTimetableSlots}
          saveSlots={(id, slots) => saveClassTimetable(tenant.id, id, slots)}
          onClose={() => setEditingTimetableFor(null)}
        />
      )}

      {editingSubjectsFor && (
        <SubjectsEditor
          classId={editingSubjectsFor.id}
          className={editingSubjectsFor.name}
          tenantId={tenant.id}
          classLevel={editingSubjectsFor.level}
          formLevel={editingSubjectsFor.form_level}
          teachers={data?.teachers ?? []}
          onClose={() => setEditingSubjectsFor(null)}
        />
      )}

      {settingUpNextYear && caps.nextYearClasses && (
        <SetUpNextYear
          tenantId={tenant.id}
          tenantLevel={tenant.level}
          onClose={() => setSettingUpNextYear(false)}
          onDone={() => setNextYearKey((k) => k + 1)}
        />
      )}

      {promotingFrom && data && (
        <PromoteClass
          sourceClass={promotingFrom}
          allClasses={data.classes}
          tenantId={tenant.id}
          authorId={profile.id}
          onClose={() => setPromotingFrom(null)}
          onDone={() => { setPromotingFrom(null); reload(); }}
        />
      )}
    </>
  );
}

/** A class's room, edited where it is shown: saved when the field loses focus or Enter is pressed, and only if it changed (a blank clears it). */
function RoomField({ cls, onSaved, toast }: { cls: ClassGroup; onSaved: () => void; toast: ToastFn }) {
  const [value, setValue] = useState(cls.room ?? "");
  const [saving, setSaving] = useState(false);

  async function save() {
    const next = value.trim();
    if (next === (cls.room ?? "")) { setValue(cls.room ?? ""); return; }
    setSaving(true);
    try {
      await setClassRoom(cls.id, next || null);
      onSaved();
    } catch (err) {
      setValue(cls.room ?? "");
      toast(`Could not change the room for ${cls.name}: ${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <input
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => void save()}
      onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
      disabled={saving}
      maxLength={64}
      placeholder="—"
      aria-label={`Room for ${cls.name}`}
      className="w-28 rounded-md border border-transparent px-1.5 py-1 text-[13px] outline-none hover:border-[#D3DAD5] focus:border-[#D3DAD5]"
    />
  );
}

/**
 * The single-class form doesn't scale past a couple of classes — a school
 * with four form levels times two streams each means typing "Form 1 North"
 * through "Form 4 South" by hand, eight times. This generates the whole
 * cross-product of form levels × stream names in one go, with a checklist
 * to drop any combination not actually needed before creating them.
 */
function BulkCreateClassesModal({ existingNames, onClose, onCreated, toast }: {
  existingNames: Set<string>;
  onClose: () => void;
  onCreated: (count: number) => void;
  toast: ToastFn;
}) {
  const { tenant } = useTenantSession();
  const offered = pickableLevels(tenant);
  const [heading, setHeading] = useState<ClassLevel>(startHeading(tenant.level, offered));
  const [pathway, setPathway] = useState<Pathway | "">("");
  const choices = yearChoicesFor(heading, offered);
  // Every year is ticked to start with, except an optional one (Playgroup): most schools do not run it, so Bulk add never makes it by accident.
  const tickedAtStart = (h: ClassLevel) => new Set(yearChoicesFor(h, offered).filter((c) => !c.optional).map((c) => c.key));
  const [selected, setSelected] = useState<Set<string>>(tickedAtStart(heading));
  const [streamsText, setStreamsText] = useState("");
  // A row's checked state is its default (checked, unless it already
  // exists) flipped once for every name in here — so an already-existing
  // class starts unticked without needing to seed that into state up front,
  // and toggling it back on (a genuine "yes, make a duplicate anyway") still works.
  const [toggled, setToggled] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);

  function changeHeading(next: ClassLevel) {
    setHeading(next);
    setSelected(tickedAtStart(next));
    if (next !== "senior_school") setPathway("");
    setToggled(new Set());
  }

  function toggleChoice(key: string) {
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  }

  const streams = [...new Set(streamsText.split(/[,\n]/).map((s) => s.trim()).filter(Boolean))];

  const rows = choices
    .filter((c) => selected.has(c.key))
    .flatMap((c) => (streams.length ? streams : [null]).map((stream) => {
      const name = `${yearLabel(c.level, c.year)}${stream ? ` ${stream}` : ""}`;
      const already = existingNames.has(name.toLowerCase());
      const checked = toggled.has(name) ? already : !already;
      return { level: c.level, formLevel: c.year, stream, name, already, checked };
    }));

  const toCreate = rows.filter((r) => r.checked);

  async function createAll() {
    if (toCreate.length === 0) { toast("Pick at least one class to create.", "error"); return; }
    setSaving(true);
    try {
      await createClasses(
        tenant.id,
        toCreate.map((r) => ({
          name: r.name,
          level: r.level,
          formLevel: r.formLevel,
          pathway: pathway || null,
          stream: r.stream,
          room: null,
          classTeacherId: null,
        })),
      );
      onCreated(toCreate.length);
    } catch (err) {
      toast(err instanceof Error ? `Could not create those classes: ${err.message}` : "Could not create those classes.", "error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Classes"
      title="Bulk add classes"
      blurb="Every year crossed with every stream you list — untick anything you don't actually need."
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="accent" onClick={() => void createAll()} disabled={saving || toCreate.length === 0}>
            {saving ? "Creating…" : `Create ${toCreate.length} class${toCreate.length === 1 ? "" : "es"}`}
          </Button>
        </>
      }
    >
      <div className="grid gap-3">
        <LevelSelect value={heading} offered={offered} onChange={changeHeading} />
        {heading === "senior_school" && <PathwaySelect value={pathway} onChange={setPathway} />}

        <div>
          <span className="mb-1.5 block text-[12.5px] font-semibold">Years</span>
          <div className="flex flex-wrap gap-1.5">
            {choices.map((c) => (
              <button
                key={c.key}
                type="button"
                onClick={() => toggleChoice(c.key)}
                className="rounded-full border px-3 py-1.5 text-small"
                style={selected.has(c.key)
                  ? { borderColor: "var(--accent)", background: "var(--accent)", color: "#fff", fontWeight: 600 }
                  : { borderColor: "#D3DAD5", background: "#fff", color: "#5F6B62" }}
              >
                {yearLabel(c.level, c.year)}
              </button>
            ))}
          </div>
        </div>

        <label className="block">
          <span className="mb-1.5 block text-[12.5px] font-semibold">Streams (optional)</span>
          <input
            value={streamsText}
            onChange={(e) => setStreamsText(e.target.value)}
            placeholder="e.g. North, South"
            className="w-full rounded-md border border-[#D3DAD5] px-3 py-2 text-[13px] outline-none"
          />
          <span className="mt-1.5 block text-[11.5px] text-ink-faint">
            Comma-separated. One class per year for each stream — leave blank for one class per year, no stream.
          </span>
        </label>

        {rows.length > 0 && (
          <div className="rounded-lg border border-line-soft">
            <div className="max-h-[220px] overflow-y-auto">
              {rows.map((r) => (
                <label key={r.name} className="flex items-center gap-2.5 border-b border-line-soft px-3 py-2 last:border-0">
                  <input
                    type="checkbox"
                    checked={r.checked}
                    onChange={() => setToggled((s) => {
                      const next = new Set(s);
                      if (next.has(r.name)) next.delete(r.name); else next.add(r.name);
                      return next;
                    })}
                    style={{ accentColor: "#17402A" }}
                  />
                  <span className="flex-1 text-[13px]">{r.name}</span>
                  {r.already && <span className="text-[11px] text-ink-faint">already exists</span>}
                </label>
              ))}
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}

function CreateClassModal({ teachers, onClose, onCreated, toast }: {
  teachers: TeacherOption[];
  onClose: () => void;
  onCreated: () => void;
  toast: ToastFn;
}) {
  const { tenant } = useTenantSession();
  const offered = pickableLevels(tenant);
  // Pre-selected from the school's kind (levels.ts); every school now runs
  // more than one level — a primary school has Playgroup, PP and junior years, a
  // secondary school junior/senior CBE alongside its last 8-4-4 Forms.
  const [heading, setHeading] = useState<ClassLevel>(startHeading(tenant.level, offered));
  const [pathway, setPathway] = useState<Pathway | "">("");
  const [name, setName] = useState("");
  const choices = yearChoicesFor(heading, offered);
  // The year starts on the first one that is not optional: PP1 under Pre-primary, never Playgroup.
  const [choiceKey, setChoiceKey] = useState<string>(defaultYearChoice(choices)?.key ?? "");
  const choice = choices.find((c) => c.key === choiceKey) ?? defaultYearChoice(choices)!;
  const level = choice.level;
  const formLevel = choice.year;
  const [stream, setStream] = useState("");
  const [room, setRoom] = useState("");
  const [classTeacherId, setClassTeacherId] = useState("");
  const [saving, setSaving] = useState(false);

  function changeHeading(next: ClassLevel) {
    setHeading(next);
    setChoiceKey(defaultYearChoice(yearChoicesFor(next, offered))?.key ?? "");
    if (next !== "senior_school") setPathway("");
  }

  async function addClass() {
    if (!name.trim()) { toast("Give the class a name.", "error"); return; }
    setSaving(true);
    try {
      await createClass(tenant.id, {
        name: name.trim(),
        level,
        formLevel,
        pathway: pathway || null,
        stream: stream.trim() || null,
        room: room.trim() || null,
        classTeacherId: classTeacherId || null,
      });
      toast(`${name.trim()} created.`);
      onCreated();
    } catch (err) {
      toast(err instanceof Error ? `Could not create the class: ${err.message}` : "Could not create the class.", "error");
    } finally {
      setSaving(false);
    }
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    void addClass();
  }

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Classes"
      title="Add a class"
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="accent" onClick={() => void addClass()} disabled={saving}>
            {saving ? "Creating…" : "Create class"}
          </Button>
        </>
      }
    >
      <form onSubmit={handleSubmit} className="grid gap-3">
        <label className="block">
          <span className="mb-1.5 block text-[12.5px] font-semibold">Name</span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={`e.g. ${yearLabel(level, formLevel)} East`}
            autoFocus
            className="w-full rounded-md border border-[#D3DAD5] px-3 py-2 text-[13px] outline-none"
          />
        </label>
        <LevelSelect value={heading} offered={offered} onChange={changeHeading} />
        {heading === "senior_school" && <PathwaySelect value={pathway} onChange={setPathway} />}
        <div className="grid gap-3" style={{ gridTemplateColumns: "1fr 1fr" }}>
          <label className="block">
            <span className="mb-1.5 block text-[12.5px] font-semibold">Year</span>
            <select
              value={choice.key}
              onChange={(e) => setChoiceKey(e.target.value)}
              className="w-full rounded-md border border-[#D3DAD5] bg-white px-3 py-2 text-[13px]"
            >
              {choices.map((c) => <option key={c.key} value={c.key}>{yearLabel(c.level, c.year)}</option>)}
            </select>
          </label>
          <label className="block">
            <span className="mb-1.5 block text-[12.5px] font-semibold">Stream (optional)</span>
            <input
              value={stream}
              onChange={(e) => setStream(e.target.value)}
              placeholder="e.g. East"
              className="w-full rounded-md border border-[#D3DAD5] px-3 py-2 text-[13px] outline-none"
            />
          </label>
        </div>
        <div className="grid gap-3" style={{ gridTemplateColumns: "1fr 1fr" }}>
          {setupCapabilities().classRoom && (
          <label className="block">
            <span className="mb-1.5 block text-[12.5px] font-semibold">Room (optional)</span>
            <input
              value={room}
              onChange={(e) => setRoom(e.target.value)}
              placeholder="e.g. Block C-2"
              className="w-full rounded-md border border-[#D3DAD5] px-3 py-2 text-[13px] outline-none"
            />
          </label>
          )}
          <label className="block">
            <span className="mb-1.5 block text-[12.5px] font-semibold">Class teacher (optional)</span>
            <select
              value={classTeacherId}
              onChange={(e) => setClassTeacherId(e.target.value)}
              className="w-full rounded-md border border-[#D3DAD5] bg-white px-3 py-2 text-[13px]"
            >
              <option value="">Unassigned</option>
              {teachers.map((t) => <option key={t.id} value={t.id}>{t.full_name}</option>)}
            </select>
          </label>
        </div>
      </form>
    </Modal>
  );
}
