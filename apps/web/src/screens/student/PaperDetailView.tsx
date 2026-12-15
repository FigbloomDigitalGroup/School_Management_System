import {
  COUNTING_LABEL, PAPER_KIND_LABEL, attemptTimeUp, canStartPaper, paperResitWaiting, paperWindow, scoreLabel, studentCapabilities, studentNow,
  studentWindow, windowLabel,
  type StudentPaper,
} from "@figbloom/shared";
import { Button } from "../../components/ui/Button";
import { confirmDialog } from "../../components/ui/Confirm";

const fmtTime = (iso: string) =>
  new Date(iso).toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

/**
 * The minutes a learner really has if they start now: the time allowed, or less when the paper closes sooner (the API's deadline is the
 * earlier of the two). API build only: on Supabase the closing time takes the learner's extra minutes too, and its screen says the plain time allowed.
 */
export function minutesIfStartedNow(view: Pick<StudentPaper, "paper" | "state" | "apiRules">, minutes: number | null, nowMs: number): number | null {
  if (!view.apiRules || !minutes) return minutes;
  const closes = view.state?.terms.closesAt;
  if (!closes) return minutes;
  const untilClose = Math.ceil((Date.parse(closes) - studentNow(view, nowMs)) / 60_000);
  return Math.max(1, Math.min(minutes, untilClose));
}

/** Whether the paper has opened for this learner (their own window where they have one), by the clock the server would use. */
export const paperIsOpen = (view: StudentPaper, nowMs: number): boolean => paperWindow(studentWindow(view), studentNow(view, nowMs)) !== "upcoming";

/**
 * One paper on the learner's Exams page, with what they can do about it now: start it, carry on, read it, or be told why they can't.
 * The paper's text (a read-only paper) is fetched by the page and passed in, so this is a plain view.
 */
export function PaperDetailView({ view, now, text, textLoading = false, textError = null, onOpenFile, onSit, onReview }: {
  view: StudentPaper;
  now: number;
  /** A read-only paper's typed text, once it has opened. */
  text: string | null;
  textLoading?: boolean;
  textError?: string | null;
  onOpenFile: () => void;
  onSit: () => void;
  onReview: () => void;
}) {
  const { paper, state, result, total } = view;
  const api = !!view.apiRules;
  const clock = studentNow(view, now);
  const win = studentWindow(view);
  const w = paperWindow(win, clock);
  const ownWindow = win.opensAt !== paper.opensAt || win.closesAt !== paper.closesAt;
  const extra = state?.terms.extraMinutes ?? 0;
  const minutes = paper.durationMinutes ? paper.durationMinutes + extra : null;
  const startable = canStartPaper(view, now);
  const resit = (state?.attemptsUsed ?? 0) > 0;
  const isOpen = paperIsOpen(view, now);
  const limit = minutesIfStartedNow(view, minutes, now);
  const deadline = state?.deadline ?? null;

  return (
    <>
      <h2 className="text-[16px] font-semibold leading-snug tracking-tight">{paper.title}</h2>
      <div className="mt-1 text-[12.5px] text-ink-faint">{PAPER_KIND_LABEL[paper.kind]} · {paper.subjectName}</div>

      <div className={`mt-4 flex gap-4 rounded-lg border border-line-soft bg-page px-3.5 py-3${api ? " flex-wrap" : ""}`}>
        <div className={api ? "min-w-[140px] flex-1" : "flex-1"}>
          <div className="font-mono text-micro tracking-[0.1em] text-ink-faint">WHEN</div>
          <div className="mt-1 text-[12.5px] font-semibold">{windowLabel(win, clock)}</div>
          {ownWindow && <div className="mt-0.5 text-[11.5px] text-ink-faint">Your own time, set by your teacher</div>}
        </div>
        <div className={api ? "min-w-[140px] flex-1" : "flex-1"}>
          <div className="font-mono text-micro tracking-[0.1em] text-ink-faint">{paper.mode === "online" ? "TIME ALLOWED" : "HOW"}</div>
          <div className="mt-1 text-[12.5px] font-semibold">
            {paper.mode === "online"
              ? (minutes ? `${minutes} minutes${extra ? ` (${extra} extra)` : ""}` : extra ? `No time limit, ${extra} extra minutes after closing` : "No time limit")
              : "Read it, answer on paper"}
          </div>
        </div>
      </div>

      {paper.instructions && (api ? (
        <div className="mt-4 rounded-lg border border-line-soft px-3.5 py-3">
          <div className="font-mono text-micro tracking-[0.1em] text-ink-faint">INSTRUCTIONS</div>
          <p className="mt-1 whitespace-pre-line text-[13.5px] leading-relaxed text-ink">{paper.instructions}</p>
        </div>
      ) : (
        <p className="mt-4 whitespace-pre-line text-[13.5px] leading-relaxed text-ink">{paper.instructions}</p>
      ))}

      {result && !startable && state?.status !== "in_progress" ? (
        <div className="mt-5 rounded-lg bg-ok-bg px-3.5 py-3">
          <div className="font-mono text-micro tracking-[0.1em] text-ok-ink">YOUR SCORE</div>
          <div className="mt-1 text-[18px] font-bold text-ok-ink">{scoreLabel(result.finalScore, total ?? 0)}</div>
          {result.feedback && <p className="mt-1.5 whitespace-pre-line text-small leading-relaxed text-ok-ink">{result.feedback}</p>}
          <Button block variant="secondary" className="mt-3" onClick={onReview}>See your marked paper</Button>
        </div>
      ) : paper.mode === "read" ? (
        !isOpen ? (
          <p className="mt-5 text-small text-ink-faint">The paper opens here at the time above.</p>
        ) : (
          <>
            {paper.filePath && <Button block variant="accent" className="mt-5" onClick={onOpenFile}>Open the paper</Button>}
            {textError ? (
              <p className="mt-4 flex items-start gap-1.5 text-[12.5px] leading-snug text-warn-ink"><span aria-hidden>✕</span>Could not open the paper: {textError}</p>
            ) : textLoading && !text ? (
              <p className="mt-4 text-small text-ink-faint" aria-live="polite">Opening the paper…</p>
            ) : text ? (
              <div
                role="region" aria-label="The paper" tabIndex={0}
                className="mt-4 max-h-[420px] overflow-auto whitespace-pre-line rounded-lg border border-line-soft px-3.5 py-3 text-[13.5px] leading-relaxed"
              >
                {text}
              </div>
            ) : null}
            {api && text && <p className="mt-3 text-small text-ink-muted">Answer on paper. There is nothing to hand in here.</p>}
          </>
        )
      ) : attemptTimeUp(view, now) ? (
        <p role="status" className="mt-5 rounded-lg bg-page px-3.5 py-3 text-small leading-relaxed text-ink-muted">
          Time ran out on this paper. The answers you saved before the time ran out are kept, but nothing more can be saved. If you think something is missing, tell your teacher.
        </p>
      ) : state?.status === "in_progress" ? (
        <>
          {api && deadline && <p className="mt-4 text-small text-ink-muted">Hand it in by {fmtTime(deadline)}. Your saved answers are waiting for you.</p>}
          <Button block variant="accent" className="mt-5" onClick={onSit}>Carry on</Button>
        </>
      ) : startable ? (
        <>
          <p className="mt-4 text-small leading-relaxed text-ink-muted">
            {resit && state ? `This is a resit. Your earlier sitting stays on the record; ${COUNTING_LABEL[state.terms.counting].toLowerCase()}. ` : ""}
            {limit
              ? `Once you start, you have ${limit} minutes${limit !== minutes ? ", because the paper closes then," : ""} and the clock keeps running even if you leave. Your answers save as you go.`
              : "Your answers save as you go. Hand in when you're done."}
            {api && !limit && win.closesAt ? ` The paper closes ${fmtTime(win.closesAt)}: hand in before then.` : ""}
          </p>
          <Button
            block variant="accent" className="mt-3"
            onClick={async () => { if (!limit || await confirmDialog({ title: "Start now?", body: `You'll have ${limit} minutes.`, confirmLabel: "Start" })) onSit(); }}
          >
            {resit ? "Start your resit" : "Start"}
          </Button>
        </>
      ) : state?.status === "excused" ? (
        <p className="mt-5 text-small leading-relaxed text-ink-muted">Your teacher has excused you from this paper. It has no mark, and it doesn't count against you.</p>
      ) : state?.submittedAt ? (
        <div className="mt-5 flex items-center gap-2.5 rounded-lg bg-ok-bg px-3.5 py-3">
          <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-ok-ink text-[11px] text-white">✓</span>
          <span className="text-small leading-relaxed text-ok-ink">
            Handed in. {paperResitWaiting(view) && w === "upcoming" ? "Your resit opens at the time above. " : ""}
            {studentCapabilities().examScores ? "Your score appears here once your teacher releases the results." : "Your teacher has your answers. Scores are not shown here: ask your teacher how you did."}
          </span>
        </div>
      ) : w === "upcoming" ? (
        <p className="mt-5 text-small text-ink-faint">You can start at the time above.</p>
      ) : api ? (
        <p className="mt-5 text-small leading-relaxed text-ink-muted">
          This paper has closed, and you didn't start it, so it can't be started now. If you were away for a reason, tell your teacher.
        </p>
      ) : (
        <p className="mt-5 text-small leading-relaxed text-ink-muted">
          You missed this paper. It's recorded as missed, not as a 0. If you were away for a reason, tell your teacher: they can give you a time to sit it.
        </p>
      )}

      {paper.mode === "online" && paper.filePath && isOpen && !result && (
        <Button block variant="secondary" className="mt-2" onClick={onOpenFile}>Open the reference sheet</Button>
      )}
    </>
  );
}
