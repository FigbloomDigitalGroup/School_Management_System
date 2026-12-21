import type { CSSProperties } from "react";
import type { PaperMode } from "@figbloom/shared";
import { SelectField, TextField } from "../../components/ui/Field";

/**
 * The parts of the exam paper editor that came with read-only papers, a window, a time allowed and the exam link
 * (W2.12): the "how learners take it" switch, the opening, closing and time-allowed fields, and "Counts towards". They are plain
 * components so their words and their locked states can be checked without the whole editor (PaperFields.test.ts).
 */

/**
 * Columns for a row of the editor: stacked on a phone-sized screen, so three fields do not squeeze into 390 px.
 */
export function colsProps(template: string): { className: string; style: CSSProperties } {
  return { className: "grid grid-cols-1 gap-3.5 sm:[grid-template-columns:var(--ep-cols)]", style: { ["--ep-cols" as string]: template } };
}

/** What the lock on "how learners take it" means, in words, for a saved paper (the API refuses a switch after the first attempt: 409). */
export function modeLockNote(p: { saved: boolean; published: boolean; locked: boolean }): string {
  if (p.locked) return "A learner has already started this paper, so it can't be switched between sat online and read only.";
  if (!p.saved) return "You can switch this later, until a learner starts the paper. After that it is fixed.";
  return `You can switch this until a learner starts the paper. After that it is fixed.${p.published ? " This paper is published, so a learner may already have started it. If one has, the switch will be refused when you save." : ""}`;
}

const MODE_TEXT: Record<PaperMode, { title: string; body: string }> = {
  online: { title: "Sit it online", body: "Questions in the app, against the clock if you set a time. Multiple choice is marked for you." },
  read: { title: "Read only", body: "Learners read the paper you type in on screen and answer on paper, in class or at home." },
};

export function ModeSwitch({ mode, onChange, locked, note }: {
  mode: PaperMode;
  onChange: (m: PaperMode) => void;
  locked: boolean;
  /** Why the switch is locked, or how long it can be changed. */
  note?: string;
}) {
  return (
    <div>
      <div id="ep-mode-label" className="mb-1.5 text-small font-semibold">How learners take it</div>
      <div role="group" aria-labelledby="ep-mode-label" aria-describedby={note ? "ep-mode-note" : undefined} className="flex flex-col gap-2 sm:flex-row">
        {(["online", "read"] as PaperMode[]).map((m) => (
          <button
            key={m}
            type="button"
            disabled={locked}
            aria-pressed={mode === m}
            onClick={() => onChange(m)}
            className="flex-1 rounded-lg border px-3.5 py-2.5 text-left disabled:cursor-not-allowed disabled:opacity-60"
            style={mode === m ? { borderColor: "#17402A", background: "#F1F6F2" } : { borderColor: "#D3DAD5" }}
          >
            <div className="text-[13px] font-semibold">{MODE_TEXT[m].title}</div>
            <div className="mt-0.5 text-[11.5px] text-ink-faint">{MODE_TEXT[m].body}</div>
          </button>
        ))}
      </div>
      {note && <p id="ep-mode-note" className="mt-1.5 text-[11.5px] leading-snug text-ink-faint">{note}</p>}
    </div>
  );
}

export function ScheduleFields({ mode, opensAt, closesAt, duration, onOpens, onCloses, onDuration }: {
  mode: PaperMode;
  opensAt: string;
  closesAt: string;
  duration: string;
  onOpens: (v: string) => void;
  onCloses: (v: string) => void;
  onDuration: (v: string) => void;
}) {
  const cols = colsProps(mode === "online" ? "1fr 1fr 0.7fr" : "1fr 1fr");
  return (
    <div className={cols.className} style={cols.style}>
      <TextField
        id="ep-opens" label="Opens (optional)" type="datetime-local" value={opensAt} onChange={(e) => onOpens(e.target.value)}
        hint="Leave empty to open as soon as you publish."
      />
      <TextField id="ep-closes" label="Closes (optional)" type="datetime-local" value={closesAt} onChange={(e) => onCloses(e.target.value)} hint="Leave empty to keep it open." />
      {mode === "online" && (
        <TextField
          id="ep-duration" label="Time allowed (min)" type="number" min={1} max={600} step={1} value={duration} onChange={(e) => onDuration(e.target.value)}
          hint="1 to 600. Empty for no limit. The clock starts when the learner does, and stops at the closing time."
        />
      )}
    </div>
  );
}

export interface LinkExam { id: string; name: string; outOf: number }

/** The "Counts towards" choices: nothing, the exams offered, and the paper's saved exam if it is no longer on offer. */
export function linkOptions(exams: readonly LinkExam[] | undefined, examId: string): { value: string; label: string }[] {
  const base = [
    { value: "", label: "Nothing: practice only" },
    ...(exams ?? []).map((x) => ({ value: x.id, label: `${x.name} (out of ${x.outOf})` })),
  ];
  if (examId && !(exams ?? []).some((x) => x.id === examId)) {
    return [base[0]!, { value: examId, label: "The exam it counts towards now (no longer open for new links)" }, ...base.slice(1)];
  }
  return base;
}

export function linkHint(p: { offered: number }): string {
  return p.offered === 0
    ? "No exam of this class and subject is open for new marks this term, or your login can't see them. Add one under Grades first. Sending a paper's scores to the Gradebook isn't on the new system yet; the link is only recorded."
    : "A draft exam of this class and subject from the current term. Sending a paper's scores to the Gradebook isn't on the new system yet; the link is only recorded.";
}

export function LinkField({ examId, onChange, exams, loading = false }: {
  examId: string;
  onChange: (id: string) => void;
  exams: readonly LinkExam[] | undefined;
  loading?: boolean;
}) {
  return (
    <SelectField
      id="ep-exam" label="Counts towards" value={examId} onChange={(e) => onChange(e.target.value)} disabled={loading}
      options={linkOptions(exams, examId)}
      hint={linkHint({ offered: exams?.length ?? 0 })}
    />
  );
}
