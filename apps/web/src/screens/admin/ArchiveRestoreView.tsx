import { LEVELS, yearLabel, type ClassGroup, type Subject, type Term } from "@figbloom/shared";
import { Button } from "../../components/ui/Button";
import type { ConfirmOptions } from "../../components/ui/Confirm";

/**
 * Archive a term, archive a subject, restore a class (migration 192). The words a person reads before and after, and the three lists
 * the controls live in. Pure: the screens own the loading, the confirmation and the calls (ArchiveRestoreSections.tsx).
 */

/** What archiving a class says it does, and the way back. */
export const ARCHIVE_CLASS_BODY =
  "The class leaves this list and its teachers are taken off it. Its timetable and history are kept, and you can bring it back from “Archived classes” below. Its teachers and learners are not put back when it returns. A class that still has learners cannot be archived: move them to another class first.";

export function archiveSubjectConfirm(name: string): ConfirmOptions {
  return {
    title: `Archive ${name}?`,
    body:
      "It stops being taught: its teachers are taken off it in every class and its timetable periods are removed. Exams, marks, homework, materials and report cards that name it are kept and still show its name. Its code stays taken. This cannot be undone.",
    confirmLabel: "Archive",
    danger: true,
  };
}

export function archiveTermConfirm(name: string): ConfirmOptions {
  return {
    title: `Archive ${name}?`,
    body:
      "Use this for a term made by mistake. It leaves the term lists and its number can be used again. A term that is the current one, or that has fees, marks, registers, homework or other records, cannot be archived. This cannot be undone.",
    confirmLabel: "Archive",
    danger: true,
  };
}

export function restoreClassConfirm(name: string): ConfirmOptions {
  return {
    title: `Restore ${name}?`,
    body:
      "The class comes back on the Classes list. Its teachers and learners are not put back: give the teachers the class again under Subjects, and place the learners in it again.",
    confirmLabel: "Restore",
  };
}

export const RESTORED_CLASS_NOTE = "Give its teachers the class again and place its learners in it.";

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The toggle's label: "Archived classes" with how many once they are known. */
export function archivedClassesLabel(count: number | null): string {
  return count === null ? "Archived classes" : `Archived classes (${count})`;
}

export function archivedSubjectsLabel(count: number | null): string {
  return count === null ? "Archived subjects" : `Archived subjects (${count})`;
}

/** The current year's archived classes, with a Restore control on each. */
export function ArchivedClassesView({ classes, busyId, onRestore }: { classes: ClassGroup[]; busyId: string | null; onRestore: (c: ClassGroup) => void }) {
  if (classes.length === 0) return <p className="text-[12.5px] text-ink-muted">No archived classes this year.</p>;
  return (
    <ul className="grid gap-1.5" aria-label="Archived classes">
      {classes.map((c) => (
        <li key={c.id} className="flex flex-wrap items-center gap-3 rounded-lg border border-line-soft bg-white px-3 py-2">
          <span className="min-w-0 flex-1 text-[13px] font-medium">{c.name}</span>
          <span className="text-[11.5px] text-ink-faint">{yearLabel(c.level, c.form_level)} · {LEVELS[c.level].label}</span>
          <Button onClick={() => onRestore(c)} disabled={busyId !== null} aria-label={`Restore ${c.name}`}>
            {busyId === c.id ? "Restoring…" : "Restore"}
          </Button>
        </li>
      ))}
    </ul>
  );
}

/** The archived subjects: read-only, and says why a code is still taken. */
export function ArchivedSubjectsView({ subjects }: { subjects: Subject[] }) {
  if (subjects.length === 0) return <p className="text-[12.5px] text-ink-muted">No archived subjects.</p>;
  return (
    <>
      <p className="mb-2 text-[12px] text-ink-muted">
        Archived subjects are no longer taught, but the exams, marks, homework and report cards that name them are kept. Their codes stay taken.
      </p>
      <ul className="grid gap-1.5" aria-label="Archived subjects">
        {subjects.map((s) => (
          <li key={s.id} className="flex items-center gap-2.5 rounded-lg border border-line-soft bg-white px-3 py-2">
            <span className="min-w-0 flex-1 text-[13px] font-medium text-ink-muted">{s.name}</span>
            <span className="font-mono text-[11px] text-ink-faint">{s.code}</span>
          </li>
        ))}
      </ul>
    </>
  );
}

const fmtDate = (d: string) => new Date(`${d}T00:00:00`).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });

/** The terms of the current year, each with an Archive control except the current one (which the API refuses). */
export function TermsOfYearView({ terms, busyId, onArchive }: { terms: Term[]; busyId: string | null; onArchive: (t: Term) => void }) {
  if (terms.length === 0) return null;
  return (
    <div className="grid gap-1.5">
      <h3 className="text-[12px] font-semibold">{plural(terms.length, "term", "terms")} this year</h3>
      <ul className="grid gap-1.5" aria-label="Terms this year">
        {terms.map((t) => (
          <li key={t.id} className="flex flex-wrap items-center gap-3 rounded-lg border border-line-soft bg-white px-3 py-2">
            <span className="min-w-0 flex-1 text-[13px] font-medium">{t.name}</span>
            <span className="text-[11.5px] text-ink-faint">{fmtDate(t.starts_on)} – {fmtDate(t.ends_on)}</span>
            {t.is_current ? (
              <span className="text-[11.5px] font-semibold text-leaf">Current</span>
            ) : (
              <button
                type="button"
                onClick={() => onArchive(t)}
                disabled={busyId !== null}
                aria-label={`Archive ${t.name}`}
                className="text-[12px] font-semibold text-warn-ink hover:underline disabled:opacity-50"
              >
                {busyId === t.id ? "Archiving…" : "Archive"}
              </button>
            )}
          </li>
        ))}
      </ul>
      <p className="text-[11.5px] text-ink-faint">
        Archiving is for a term made by mistake: it is refused for the current term and for a term that has fees, marks, registers or homework.
      </p>
    </div>
  );
}
