import { useState, type FormEvent } from "react";
import { addSectionMeeting, archiveSectionMeeting, fetchSectionMeetings, updateSectionMeeting, type SectionMeeting } from "@figbloom/shared";
import { Button } from "../../components/ui/Button";
import { Modal } from "../../components/ui/Modal";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useToast } from "../../components/ui/Toast";
import { useAsync } from "../../lib/useAsync";

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
/** Weekdays 1 to 7, as the API numbers them: evening and Saturday classes are allowed for a higher-education section. */
const DAYS: { n: number; name: string }[] = [
  { n: 1, name: "Monday" }, { n: 2, name: "Tuesday" }, { n: 3, name: "Wednesday" }, { n: 4, name: "Thursday" },
  { n: 5, name: "Friday" }, { n: 6, name: "Saturday" }, { n: 7, name: "Sunday" },
];

/** Digits only, colon inserted after HH, capped at HH:MM: typing "0815" or "08:15" both land on "08:15". */
function formatTimeInput(raw: string): string {
  const digits = raw.replace(/\D/g, "").slice(0, 4);
  return digits.length > 2 ? `${digits.slice(0, 2)}:${digits.slice(2)}` : digits;
}

/**
 * A higher-education section's weekly schedule on the API build: lists the active meetings by weekday, with add, inline edit
 * (`PATCH`) and archive (`POST .../archive`). Each meeting has a start and an end time, so the API's no-overlap rule (409) can be
 * applied; the Supabase week grid, which has a start time only, is not used here.
 */
export function SectionMeetings({ sectionId, title, onClose }: { sectionId: string; title: string; onClose: () => void }) {
  const toast = useToast();
  const [reloadKey, setReloadKey] = useState(0);
  const { data: meetings, error } = useAsync(() => fetchSectionMeetings(sectionId), [sectionId, reloadKey]);

  const [day, setDay] = useState(1);
  const [startsAt, setStartsAt] = useState("");
  const [endsAt, setEndsAt] = useState("");
  const [label, setLabel] = useState("");
  const [room, setRoom] = useState("");
  const [saving, setSaving] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDay, setEditDay] = useState(1);
  const [editStartsAt, setEditStartsAt] = useState("");
  const [editEndsAt, setEditEndsAt] = useState("");
  const [editLabel, setEditLabel] = useState("");
  const [editRoom, setEditRoom] = useState("");
  const [updating, setUpdating] = useState(false);

  const [archivingId, setArchivingId] = useState<string | null>(null);
  const [archiving, setArchiving] = useState(false);

  function startEdit(m: SectionMeeting) {
    setArchivingId(null);
    setEditingId(m.id);
    setEditDay(m.dayOfWeek);
    setEditStartsAt(m.startsAt);
    setEditEndsAt(m.endsAt);
    setEditLabel(m.label ?? "");
    setEditRoom(m.room ?? "");
  }

  function timesProblem(starts: string, ends: string): string | null {
    if (!TIME_RE.test(starts) || !TIME_RE.test(ends)) return "Enter the start and end as HH:MM, e.g. 08:00.";
    if (ends <= starts) return "The meeting must end after it starts.";
    return null;
  }

  async function add(e?: FormEvent) {
    e?.preventDefault();
    const problem = timesProblem(startsAt, endsAt);
    if (problem) { toast(problem, "error"); return; }
    setSaving(true);
    try {
      await addSectionMeeting(sectionId, { dayOfWeek: day, startsAt, endsAt, label, room });
      toast(`Meeting added to ${title}.`);
      setStartsAt(""); setEndsAt(""); setLabel(""); setRoom("");
      setReloadKey((k) => k + 1);
    } catch (err) {
      toast(err instanceof Error ? `Could not add the meeting: ${err.message}` : "Could not add the meeting.", "error");
    } finally {
      setSaving(false);
    }
  }

  async function saveEdit(e?: FormEvent) {
    e?.preventDefault();
    if (!editingId) return;
    const problem = timesProblem(editStartsAt, editEndsAt);
    if (problem) { toast(problem, "error"); return; }
    setUpdating(true);
    try {
      await updateSectionMeeting(editingId, { dayOfWeek: editDay, startsAt: editStartsAt, endsAt: editEndsAt, label: editLabel, room: editRoom });
      toast(`Meeting updated for ${title}.`);
      setEditingId(null);
      setReloadKey((k) => k + 1);
    } catch (err) {
      toast(err instanceof Error ? `Could not update the meeting: ${err.message}` : "Could not update the meeting.", "error");
    } finally {
      setUpdating(false);
    }
  }

  async function confirmArchive(meetingId: string) {
    setArchiving(true);
    try {
      await archiveSectionMeeting(meetingId);
      toast(`Meeting archived from ${title}.`);
      setArchivingId(null);
      if (editingId === meetingId) setEditingId(null);
      setReloadKey((k) => k + 1);
    } catch (err) {
      toast(err instanceof Error ? `Could not archive the meeting: ${err.message}` : "Could not archive the meeting.", "error");
    } finally {
      setArchiving(false);
    }
  }

  const byDay = (n: number): SectionMeeting[] => (meetings ?? []).filter((m) => m.dayOfWeek === n);

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Schedule"
      title={`Schedule · ${title}`}
      blurb="A meeting is a weekday and a time window, such as a lecture or a lab. Two meetings of one section cannot overlap on the same day."
      width={720}
      actions={<Button onClick={onClose}>Close</Button>}
    >
      <div className="grid gap-4">
        {error ? (
          <p className="text-[12.5px] text-warn-ink">Could not load the schedule: {error.message}</p>
        ) : !meetings ? (
          <TableSkeleton rows={3} />
        ) : meetings.length === 0 ? (
          <p className="text-[12.5px] text-ink-faint">No meetings yet. Add the first one below.</p>
        ) : (
          <div className="grid gap-3">
            {DAYS.filter((d) => byDay(d.n).length > 0).map((d) => (
              <section key={d.n} aria-label={d.name}>
                <h3 className="mb-1.5 text-[11.5px] font-semibold uppercase tracking-wide text-ink-faint">{d.name}</h3>
                <div className="overflow-hidden rounded-lg border border-line">
                  {byDay(d.n).map((m) => (
                    <div key={m.id} className="border-b border-line-soft last:border-0">
                      {editingId === m.id ? (
                        <form onSubmit={(e) => void saveEdit(e)} className="grid gap-2.5 bg-page px-3.5 py-3">
                          <div className="grid gap-2.5" style={{ gridTemplateColumns: "1fr 1fr 1fr" }}>
                            <label className="block">
                              <span className="mb-1 block text-[11.5px] font-semibold">Day</span>
                              <select value={editDay} onChange={(e) => setEditDay(Number(e.target.value))} className="w-full rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-[12.5px]">
                                {DAYS.map((wd) => <option key={wd.n} value={wd.n}>{wd.name}</option>)}
                              </select>
                            </label>
                            <label className="block">
                              <span className="mb-1 block text-[11.5px] font-semibold">Starts</span>
                              <input value={editStartsAt} onChange={(e) => setEditStartsAt(formatTimeInput(e.target.value))} placeholder="08:00" inputMode="numeric" maxLength={5}
                                className="w-full rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 font-mono text-[12.5px] outline-none" />
                            </label>
                            <label className="block">
                              <span className="mb-1 block text-[11.5px] font-semibold">Ends</span>
                              <input value={editEndsAt} onChange={(e) => setEditEndsAt(formatTimeInput(e.target.value))} placeholder="09:40" inputMode="numeric" maxLength={5}
                                className="w-full rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 font-mono text-[12.5px] outline-none" />
                            </label>
                          </div>
                          <div className="grid gap-2.5" style={{ gridTemplateColumns: "1fr 1fr" }}>
                            <label className="block">
                              <span className="mb-1 block text-[11.5px] font-semibold">Kind (optional)</span>
                              <input value={editLabel} onChange={(e) => setEditLabel(e.target.value)} placeholder="e.g. Lecture" maxLength={64}
                                className="w-full rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-[12.5px] outline-none" />
                            </label>
                            <label className="block">
                              <span className="mb-1 block text-[11.5px] font-semibold">Room (optional)</span>
                              <input value={editRoom} onChange={(e) => setEditRoom(e.target.value)} placeholder="e.g. LH 3" maxLength={64}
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
                          <span className="w-28 shrink-0 font-mono text-[12px] text-ink-muted">{m.startsAt}–{m.endsAt}</span>
                          <span className="min-w-0 flex-1 font-medium">{m.label ?? "Meeting"}</span>
                          <span className="shrink-0 text-[12px] text-ink-faint">{m.room ?? "—"}</span>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <Button className="!px-2.5 !py-1" onClick={() => startEdit(m)}>Edit</Button>
                            <Button className="!px-2.5 !py-1" onClick={() => { setEditingId(null); setArchivingId(m.id); }}>Archive</Button>
                          </div>
                        </div>
                      )}
                      {archivingId === m.id && (
                        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line-soft bg-page px-3.5 py-2 text-[12px]">
                          <span className="text-ink-muted">
                            Archive this meeting? It leaves the schedule and frees its time; archived meetings are kept in history and cannot be restored here.
                          </span>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <Button className="!px-2.5 !py-1" variant="danger" disabled={archiving} onClick={() => void confirmArchive(m.id)}>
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
          <h3 className="text-[12.5px] font-semibold">Add a meeting</h3>
          <div className="grid gap-3" style={{ gridTemplateColumns: "1fr 1fr 1fr" }}>
            <label className="block">
              <span className="mb-1.5 block text-[12.5px] font-semibold">Day</span>
              <select value={day} onChange={(e) => setDay(Number(e.target.value))} className="w-full rounded-md border border-[#D3DAD5] bg-white px-3 py-2 text-[13px]">
                {DAYS.map((d) => <option key={d.n} value={d.n}>{d.name}</option>)}
              </select>
            </label>
            <label className="block">
              <span className="mb-1.5 block text-[12.5px] font-semibold">Starts</span>
              <input value={startsAt} onChange={(e) => setStartsAt(formatTimeInput(e.target.value))} placeholder="08:00" inputMode="numeric" maxLength={5}
                className="w-full rounded-md border border-[#D3DAD5] px-3 py-2 font-mono text-[13px] outline-none" />
            </label>
            <label className="block">
              <span className="mb-1.5 block text-[12.5px] font-semibold">Ends</span>
              <input value={endsAt} onChange={(e) => setEndsAt(formatTimeInput(e.target.value))} placeholder="09:40" inputMode="numeric" maxLength={5}
                className="w-full rounded-md border border-[#D3DAD5] px-3 py-2 font-mono text-[13px] outline-none" />
            </label>
          </div>
          <div className="grid gap-3" style={{ gridTemplateColumns: "1fr 1fr" }}>
            <label className="block">
              <span className="mb-1.5 block text-[12.5px] font-semibold">Kind (optional)</span>
              <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. Lecture, Lab" maxLength={64}
                className="w-full rounded-md border border-[#D3DAD5] px-3 py-2 text-[13px] outline-none" />
            </label>
            <label className="block">
              <span className="mb-1.5 block text-[12.5px] font-semibold">Room (optional)</span>
              <input value={room} onChange={(e) => setRoom(e.target.value)} placeholder="e.g. LH 3" maxLength={64}
                className="w-full rounded-md border border-[#D3DAD5] px-3 py-2 text-[13px] outline-none" />
            </label>
          </div>
          <div>
            <Button type="submit" variant="accent" disabled={saving}>{saving ? "Adding…" : "Add meeting"}</Button>
          </div>
        </form>
      </div>
    </Modal>
  );
}
