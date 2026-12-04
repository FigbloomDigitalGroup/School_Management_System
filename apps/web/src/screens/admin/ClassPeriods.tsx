import { useState, type FormEvent } from "react";
import {
  WEEKDAYS,
  addClassPeriod,
  archiveClassPeriod,
  fetchClassPeriods,
  fetchPublishedTimetable,
  publishClassTimetable,
  timetableIsPublished,
  updateClassPeriod,
  type ClassPeriod,
  type Weekday,
} from "@figbloom/shared";
import { Button } from "../../components/ui/Button";
import { Modal } from "../../components/ui/Modal";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useToast } from "../../components/ui/Toast";
import { useAsync } from "../../lib/useAsync";

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const FULL_DAY: Record<Weekday, string> = { Mon: "Monday", Tue: "Tuesday", Wed: "Wednesday", Thu: "Thursday", Fri: "Friday" };

/** Digits only, colon inserted after HH, capped at HH:MM: typing "0815" or "08:15" both land on "08:15". */
function formatTimeInput(raw: string): string {
  const digits = raw.replace(/\D/g, "").slice(0, 4);
  return digits.length > 2 ? `${digits.slice(0, 2)}:${digits.slice(2)}` : digits;
}

/**
 * A class's timetable on the new system: lists active periods Monday–Friday, with add, inline edit (`PATCH`), and
 * archive (`POST .../archive`) controls. Each period is linked to a subject and (when assigned) its teaching assignment.
 * Learners and parents see only a PUBLISHED snapshot of the periods, so the window also says what they see and publishes.
 */
export function ClassPeriods({ classId, className, subjects, onClose }: {
  classId: string; className: string; subjects: { id: string; name: string }[]; onClose: () => void;
}) {
  const toast = useToast();
  const [reloadKey, setReloadKey] = useState(0);
  const { data: periods, error } = useAsync(() => fetchClassPeriods(classId), [classId, reloadKey]);
  const [publishKey, setPublishKey] = useState(0);
  // Live: a remembered copy of what families see would say "published" for a timetable that was changed since.
  const { data: published, error: publishedError, loading: publishedLoading } = useAsync(() => fetchPublishedTimetable(classId), [classId, publishKey], { cache: false });
  const [publishing, setPublishing] = useState(false);
  const [day, setDay] = useState<Weekday>("Mon");
  const [startsAt, setStartsAt] = useState("");
  const [endsAt, setEndsAt] = useState("");
  const [subjectId, setSubjectId] = useState(subjects[0]?.id ?? "");
  const [room, setRoom] = useState("");
  const [saving, setSaving] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDay, setEditDay] = useState<Weekday>("Mon");
  const [editStartsAt, setEditStartsAt] = useState("");
  const [editEndsAt, setEditEndsAt] = useState("");
  const [editSubjectId, setEditSubjectId] = useState("");
  const [editRoom, setEditRoom] = useState("");
  const [updating, setUpdating] = useState(false);

  const [archivingId, setArchivingId] = useState<string | null>(null);
  const [archiving, setArchiving] = useState(false);

  function startEdit(p: ClassPeriod) {
    setArchivingId(null);
    setEditingId(p.id);
    setEditDay(p.day);
    setEditStartsAt(p.startsAt);
    setEditEndsAt(p.endsAt);
    setEditSubjectId(p.subjectId);
    setEditRoom(p.room ?? "");
  }

  async function saveEdit(e?: FormEvent) {
    e?.preventDefault();
    if (!editingId) return;
    if (!editSubjectId) { toast("Choose a subject for the period.", "error"); return; }
    if (!TIME_RE.test(editStartsAt) || !TIME_RE.test(editEndsAt)) { toast("Enter the start and end as HH:MM, e.g. 08:00.", "error"); return; }
    if (editEndsAt <= editStartsAt) { toast("The period must end after it starts.", "error"); return; }
    setUpdating(true);
    try {
      await updateClassPeriod(editingId, {
        classId,
        day: editDay,
        startsAt: editStartsAt,
        endsAt: editEndsAt,
        subjectId: editSubjectId,
        room: editRoom.trim() || null,
      });
      toast(`Period updated for ${className}.`);
      setEditingId(null);
      setReloadKey((k) => k + 1);
    } catch (err) {
      toast(err instanceof Error ? `Could not update the period: ${err.message}` : "Could not update the period.", "error");
    } finally {
      setUpdating(false);
    }
  }

  async function confirmArchive(slotId: string) {
    setArchiving(true);
    try {
      await archiveClassPeriod(slotId);
      toast(`Period archived from ${className}.`);
      setArchivingId(null);
      if (editingId === slotId) setEditingId(null);
      setReloadKey((k) => k + 1);
    } catch (err) {
      toast(err instanceof Error ? `Could not archive the period: ${err.message}` : "Could not archive the period.", "error");
    } finally {
      setArchiving(false);
    }
  }

  async function publish() {
    setPublishing(true);
    try {
      await publishClassTimetable(classId);
      toast(`Timetable published for ${className}. Its learners and parents now see it.`);
      setPublishKey((k) => k + 1);
    } catch (err) {
      toast(err instanceof Error ? `Could not publish the timetable: ${err.message}` : "Could not publish the timetable.", "error");
    } finally {
      setPublishing(false);
    }
  }

  async function add(e?: FormEvent) {
    e?.preventDefault();
    if (!subjectId) { toast("Choose a subject for the period.", "error"); return; }
    if (!TIME_RE.test(startsAt) || !TIME_RE.test(endsAt)) { toast("Enter the start and end as HH:MM, e.g. 08:00.", "error"); return; }
    if (endsAt <= startsAt) { toast("The period must end after it starts.", "error"); return; }
    setSaving(true);
    try {
      await addClassPeriod({ classId, day, startsAt, endsAt, subjectId, room: room.trim() || null });
      toast(`Period added to ${className}.`);
      setStartsAt(""); setEndsAt(""); setRoom("");
      setReloadKey((k) => k + 1);
    } catch (err) {
      toast(err instanceof Error ? `Could not add the period: ${err.message}` : "Could not add the period.", "error");
    } finally {
      setSaving(false);
    }
  }

  const byDay = (d: Weekday): ClassPeriod[] => (periods ?? []).filter((p) => p.day === d);

  // What the class's learners and parents see against what is listed here (null while either is loading).
  const upToDate = periods && !publishedLoading && !publishedError ? timetableIsPublished(periods, published) : null;
  const publishedOn = published ? new Date(published.publishedAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "";

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Timetable"
      title={`Timetable · ${className}`}
      blurb="A period is a subject at a time on a day. You can add, edit, or archive periods here. Learners and parents see the timetable once you publish it."
      width={720}
      actions={<Button onClick={onClose}>Close</Button>}
    >
      <div className="grid gap-4">
        {publishedError ? (
          <p className="text-[12.5px] text-warn-ink">Could not check what learners and parents see: {publishedError.message}</p>
        ) : upToDate === null ? null : upToDate && (periods?.length ?? 0) === 0 ? null : (
          <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-page px-3.5 py-2.5">
            <div className="min-w-0 text-[12.5px]">
              <p className="font-semibold">
                {upToDate ? "Published" : published ? "Changes not published yet" : "Not published yet"}
              </p>
              <p className="mt-0.5 text-ink-muted">
                {upToDate
                  ? `Learners and parents see these periods (published ${publishedOn}).`
                  : published
                    ? `Learners and parents still see the timetable published on ${publishedOn}. Publish to show them these periods.`
                    : "Learners and parents cannot see this timetable until you publish it."}
              </p>
            </div>
            {!upToDate && (
              <Button variant="accent" disabled={publishing} onClick={() => void publish()}>
                {publishing ? "Publishing…" : published ? "Publish changes" : "Publish timetable"}
              </Button>
            )}
          </div>
        )}
        {error ? (
          <p className="text-[12.5px] text-warn-ink">Could not load the timetable: {error.message}</p>
        ) : !periods ? (
          <TableSkeleton rows={4} />
        ) : periods.length === 0 ? (
          <p className="text-[12.5px] text-ink-faint">No periods yet. Add the first one below.</p>
        ) : (
          <div className="grid gap-3">
            {WEEKDAYS.filter((d) => byDay(d).length > 0).map((d) => (
              <section key={d} aria-label={FULL_DAY[d]}>
                <h3 className="mb-1.5 text-[11.5px] font-semibold uppercase tracking-wide text-ink-faint">{FULL_DAY[d]}</h3>
                <div className="overflow-hidden rounded-lg border border-line">
                  {byDay(d).map((p) => (
                    <div key={p.id} className="border-b border-line-soft last:border-0">
                      {editingId === p.id ? (
                        <form onSubmit={(e) => void saveEdit(e)} className="grid gap-2.5 bg-page px-3.5 py-3">
                          <div className="grid gap-2.5" style={{ gridTemplateColumns: "1fr 1fr 1fr" }}>
                            <label className="block">
                              <span className="mb-1 block text-[11.5px] font-semibold">Day</span>
                              <select value={editDay} onChange={(e) => setEditDay(e.target.value as Weekday)} className="w-full rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-[12.5px]">
                                {WEEKDAYS.map((wd) => <option key={wd} value={wd}>{FULL_DAY[wd]}</option>)}
                              </select>
                            </label>
                            <label className="block">
                              <span className="mb-1 block text-[11.5px] font-semibold">Starts</span>
                              <input value={editStartsAt} onChange={(e) => setEditStartsAt(formatTimeInput(e.target.value))} placeholder="08:00" inputMode="numeric" maxLength={5}
                                className="w-full rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 font-mono text-[12.5px] outline-none" />
                            </label>
                            <label className="block">
                              <span className="mb-1 block text-[11.5px] font-semibold">Ends</span>
                              <input value={editEndsAt} onChange={(e) => setEditEndsAt(formatTimeInput(e.target.value))} placeholder="08:40" inputMode="numeric" maxLength={5}
                                className="w-full rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 font-mono text-[12.5px] outline-none" />
                            </label>
                          </div>
                          <div className="grid gap-2.5" style={{ gridTemplateColumns: "1.4fr 1fr" }}>
                            <label className="block">
                              <span className="mb-1 block text-[11.5px] font-semibold">Subject</span>
                              <select value={editSubjectId} onChange={(e) => setEditSubjectId(e.target.value)} className="w-full rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-[12.5px]">
                                {!subjects.some((s) => s.id === editSubjectId) && (
                                  <option value={editSubjectId}>{p.subjectName}</option>
                                )}
                                {subjects.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                              </select>
                            </label>
                            <label className="block">
                              <span className="mb-1 block text-[11.5px] font-semibold">Room (optional)</span>
                              <input value={editRoom} onChange={(e) => setEditRoom(e.target.value)} placeholder="e.g. Lab 1" maxLength={64}
                                className="w-full rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-[12.5px] outline-none" />
                            </label>
                          </div>
                          <div className="flex items-center gap-2">
                            <Button type="submit" variant="accent" className="!px-2.5 !py-1" disabled={updating}>{updating ? "Saving…" : "Save"}</Button>
                            <Button type="button" className="!px-2.5 !py-1" onClick={() => setEditingId(null)} disabled={updating}>Cancel</Button>
                          </div>
                        </form>
                      ) : (
                        <div className="flex items-center gap-3 px-3.5 py-2 text-[13px]">
                          <span className="w-28 shrink-0 font-mono text-[12px] text-ink-muted">{p.startsAt}–{p.endsAt}</span>
                          <span className="min-w-0 flex-1 font-medium">{p.subjectName}</span>
                          <span className="shrink-0 text-[12px] text-ink-faint">
                            {[p.room, p.teacherName].filter(Boolean).join(" · ") || "—"}
                          </span>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <Button className="!px-2.5 !py-1" onClick={() => startEdit(p)}>Edit</Button>
                            <Button className="!px-2.5 !py-1" onClick={() => { setEditingId(null); setArchivingId(p.id); }}>Archive</Button>
                          </div>
                        </div>
                      )}
                      {archivingId === p.id && (
                        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line-soft bg-page px-3.5 py-2 text-[12px]">
                          <span className="text-ink-muted">
                            Archive this period? It leaves the active timetable and frees its time slot; archived periods are kept in history and cannot be restored here.
                          </span>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <Button className="!px-2.5 !py-1" variant="danger" disabled={archiving} onClick={() => void confirmArchive(p.id)}>
                              {archiving ? "Archiving…" : "Confirm archive"}
                            </Button>
                            <Button className="!px-2.5 !py-1" disabled={archiving} onClick={() => setArchivingId(null)}>Cancel</Button>
                          </div>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </section>
            ))}
          </div>
        )}

        <form onSubmit={(e) => void add(e)} className="grid gap-3 rounded-lg border border-line bg-page p-3.5">
          <h3 className="text-[12.5px] font-semibold">Add a period</h3>
          {subjects.length === 0 ? (
            <p className="text-[12.5px] text-ink-muted">Add a subject first (Subjects page), then its periods can be put here.</p>
          ) : (
            <>
              <div className="grid gap-3" style={{ gridTemplateColumns: "1fr 1fr 1fr" }}>
                <label className="block">
                  <span className="mb-1.5 block text-[12.5px] font-semibold">Day</span>
                  <select value={day} onChange={(e) => setDay(e.target.value as Weekday)} className="w-full rounded-md border border-[#D3DAD5] bg-white px-3 py-2 text-[13px]">
                    {WEEKDAYS.map((d) => <option key={d} value={d}>{FULL_DAY[d]}</option>)}
                  </select>
                </label>
                <label className="block">
                  <span className="mb-1.5 block text-[12.5px] font-semibold">Starts</span>
                  <input value={startsAt} onChange={(e) => setStartsAt(formatTimeInput(e.target.value))} placeholder="08:00" inputMode="numeric" maxLength={5}
                    className="w-full rounded-md border border-[#D3DAD5] px-3 py-2 font-mono text-[13px] outline-none" />
                </label>
                <label className="block">
                  <span className="mb-1.5 block text-[12.5px] font-semibold">Ends</span>
                  <input value={endsAt} onChange={(e) => setEndsAt(formatTimeInput(e.target.value))} placeholder="08:40" inputMode="numeric" maxLength={5}
                    className="w-full rounded-md border border-[#D3DAD5] px-3 py-2 font-mono text-[13px] outline-none" />
                </label>
              </div>
              <div className="grid gap-3" style={{ gridTemplateColumns: "1.4fr 1fr" }}>
                <label className="block">
                  <span className="mb-1.5 block text-[12.5px] font-semibold">Subject</span>
                  <select value={subjectId} onChange={(e) => setSubjectId(e.target.value)} className="w-full rounded-md border border-[#D3DAD5] bg-white px-3 py-2 text-[13px]">
                    {subjects.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </label>
                <label className="block">
                  <span className="mb-1.5 block text-[12.5px] font-semibold">Room (optional)</span>
                  <input value={room} onChange={(e) => setRoom(e.target.value)} placeholder="e.g. Lab 1" maxLength={64}
                    className="w-full rounded-md border border-[#D3DAD5] px-3 py-2 text-[13px] outline-none" />
                </label>
              </div>
              <div>
                <Button type="submit" variant="accent" disabled={saving}>{saving ? "Adding…" : "Add period"}</Button>
              </div>
            </>
          )}
        </form>
      </div>
    </Modal>
  );
}
