import type { SchoolLearningArea, Subject } from "@figbloom/shared";

/** The choice that makes a learning area from the subject itself (its code, name, level and core flag) and links it. */
export const MAKE_AREA_FROM_SUBJECT = "make-from-subject";

type SubjectForArea = Pick<Subject, "name" | "code" | "learning_area_id">;

/** Offered unless an area already has the subject's code (the API refuses a second area with the same code). */
export function canMakeAreaFromSubject(subject: SubjectForArea, areas: SchoolLearningArea[]): boolean {
  const code = subject.code.trim().toUpperCase();
  return !areas.some((a) => a.code.trim().toUpperCase() === code);
}

/**
 * The "Learning area" choice on a subject in the Subjects list (API build, `setupCapabilities().subjectLearningArea`). A subject has to be
 * linked to one of the school's learning areas before the CBE gradebook can find its strands. `value` is "" for not linked, an area's id,
 * or MAKE_AREA_FROM_SUBJECT; the parent does the saving.
 */
export function SubjectLearningAreaView({ subject, areas, busy, onChoose }: {
  subject: SubjectForArea;
  areas: SchoolLearningArea[];
  busy: boolean;
  onChoose: (value: string) => void;
}) {
  const linked = subject.learning_area_id ?? "";
  // A link to an area this list does not hold (made by someone else a moment ago, say) still shows as linked.
  const listed = areas.some((a) => a.id === linked);
  return (
    <label className="flex items-center gap-1 text-[11.5px] text-ink-muted" title="The KICD learning area this subject belongs to. The CBE gradebook finds a subject's strands through it.">
      <span>Learning area</span>
      <select
        value={linked}
        disabled={busy}
        onChange={(e) => onChoose(e.target.value)}
        aria-label={`Learning area of ${subject.name}`}
        className={`max-w-[190px] rounded-md border bg-white px-1.5 py-1 text-[11.5px] ${linked ? "border-[#D3DAD5]" : "border-warn-ink/40"}`}
      >
        <option value="">Not linked</option>
        {linked && !listed && <option value={linked}>Linked (not in this list)</option>}
        {areas.map((a) => <option key={a.id} value={a.id}>{a.name} ({a.code})</option>)}
        {canMakeAreaFromSubject(subject, areas) && <option value={MAKE_AREA_FROM_SUBJECT}>+ Make {subject.name} a learning area</option>}
      </select>
    </label>
  );
}
