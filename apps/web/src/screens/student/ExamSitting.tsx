import { useCallback, useEffect, useRef, useState } from "react";
import {
  ExamRefusal, fetchSittingQuestions, formatTimeLeft, saveExamAttempt, scoreLabel, startExamAttempt, studentCapabilities, timeLeftMs, timeLeftAnnouncement,
  totalPoints,
  type Answers, type AttemptRow, type AttemptSession, type ExamPaperRow,
} from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { Button } from "../../components/ui/Button";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useToast } from "../../components/ui/Toast";
import { useAsync } from "../../lib/useAsync";
import { confirmDialog } from "../../components/ui/Confirm";

const AUTOSAVE_MS = 15_000;
const TEXTAREA = "w-full resize-y rounded-md border border-[#D3DAD5] px-3 py-2.5 font-sans text-body outline-none focus:border-forest";

/**
 * Sitting an online paper, or (`review`) looking back at a marked one.
 * Starting records the start time on the server, which also enforces the
 * time limit: answers are saved every few seconds and when the page is
 * hidden, and handed in automatically when the clock reaches zero.
 */
export function ExamSitting({ paper, review, onExit }: { paper: ExamPaperRow; review?: AttemptRow; onExit: () => void }) {
  return review ? <Review paper={paper} attempt={review} onExit={onExit} /> : <Sitting paper={paper} onExit={onExit} />;
}

function Sitting({ paper, onExit }: { paper: ExamPaperRow; onExit: () => void }) {
  const toast = useToast();
  const [session, setSession] = useState<AttemptSession | null>(null);
  const [answers, setAnswers] = useState<Answers>({});
  const [now, setNow] = useState(Date.now());
  const [submitting, setSubmitting] = useState(false);
  const [saveNote, setSaveNote] = useState("");
  // The server refused a save or hand-in because the time was up (API build): what was saved in time is kept, nothing more is taken.
  const [timeUp, setTimeUp] = useState(false);
  const dirty = useRef(false);
  const answersRef = useRef<Answers>({});
  answersRef.current = answers;
  const finished = useRef(false);

  const { data: questions, loading, error } = useAsync(async () => {
    const s = await startExamAttempt(paper.id);
    setSession(s);
    setAnswers(s.answers);
    finished.current = !!s.submittedAt;
    return fetchSittingQuestions(paper.id);
  }, [paper.id]);

  /** Resolves "time_up" when the server said the time is up (the sitting is over; nothing is thrown), undefined otherwise. */
  const save = useCallback(async (submit: boolean): Promise<"time_up" | undefined> => {
    if (finished.current) return undefined;
    if (!submit && !dirty.current) return undefined;
    dirty.current = false;
    try {
      const s = await saveExamAttempt(paper.id, answersRef.current, submit);
      setSession(s);
      if (s.submittedAt) finished.current = true;
      setSaveNote(`Saved ${new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`);
      return undefined;
    } catch (err) {
      if (err instanceof ExamRefusal && err.code === "exam_time_up") {
        finished.current = true;
        setTimeUp(true);
        setSaveNote("");
        return "time_up";
      }
      dirty.current = true;
      setSaveNote("Not saved: check your connection");
      if (submit) throw err;
      return undefined;
    }
  }, [paper.id]);

  // Autosave, plus once more whenever the tab is hidden (switching apps, closing the laptop).
  useEffect(() => {
    const id = window.setInterval(() => void save(false), AUTOSAVE_MS);
    const onHide = () => { if (document.visibilityState === "hidden") void save(false); };
    document.addEventListener("visibilitychange", onHide);
    return () => { window.clearInterval(id); document.removeEventListener("visibilitychange", onHide); };
  }, [save]);

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const left = session?.deadline ? timeLeftMs(session.deadline, now, session.skewMs) : null;

  const submit = useCallback(async (auto: boolean) => {
    setSubmitting(true);
    try {
      const outcome = await save(true);
      if (auto && outcome !== "time_up") toast("Time is up. Your answers have been handed in.");
    } catch (err) {
      toast(err instanceof Error ? `Could not hand in: ${err.message}` : "Could not hand in.", "error");
    } finally {
      setSubmitting(false);
    }
  }, [save, toast]);

  // The clock reached zero: hand in what's there. Once only; if that fails
  // (no connection) the Hand in button is still there, and the server hands
  // in the last saved answers itself when the teacher opens the scripts.
  const autoTried = useRef(false);
  useEffect(() => {
    if (left === 0 && session && !session.submittedAt && !autoTried.current) {
      autoTried.current = true;
      void submit(true);
    }
  }, [left, session, submit]);

  function answer(id: string, value: number | string) {
    dirty.current = true;
    setAnswers((a) => {
      const next = { ...a };
      if (value === "") delete next[id];
      else next[id] = value;
      return next;
    });
  }

  async function confirmSubmit() {
    const blank = (questions ?? []).filter((q) => !(q.id in answers)).length;
    const ok = await confirmDialog({
      title: blank ? "Hand in anyway?" : "Hand in now?",
      body: `${blank ? `${blank} question${blank === 1 ? " is" : "s are"} unanswered. ` : ""}You can't change your answers after.`,
      confirmLabel: "Hand in",
    });
    if (ok) void submit(false);
  }

  const handedIn = !!session?.submittedAt;
  const announcement = left === null || handedIn || timeUp ? "" : timeLeftAnnouncement(left);

  return (
    <>
      <PageHead
        eyebrow={`${paper.subjectName} · ${paper.className}`}
        title={paper.title}
        actions={
          handedIn || timeUp || error ? <Button onClick={onExit}>Back to exams</Button> : (
            <div className="flex flex-wrap items-center gap-3">
              {left !== null && (
                <span
                  role="timer"
                  aria-label="Time left"
                  className="rounded-md px-3 py-1.5 font-mono text-[15px] font-semibold"
                  style={left < 5 * 60_000 ? { background: "#FBE9DF", color: "#B8460A" } : { background: "#EEF1EE", color: "#17402A" }}
                >
                  {formatTimeLeft(left)}
                </span>
              )}
              <Button onClick={() => { void save(false); onExit(); }}>Save and leave</Button>
              <Button variant="accent" disabled={submitting || !questions} onClick={confirmSubmit}>{submitting ? "Handing in…" : "Hand in"}</Button>
            </div>
          )
        }
      />

      <div className="mx-auto max-w-[760px] px-7 py-6">
        {/* One announcement at 5 minutes, 1 minute and time up, so a screen reader is not read the clock every second. */}
        <span className="sr-only" role="status" aria-live="polite">{announcement}</span>
        {error ? (
          <p role="alert" className="flex items-center gap-1.5 rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3 py-2.5 text-[12.5px] text-warn-ink">
            <span aria-hidden>✕</span>{error.message}
          </p>
        ) : loading || !questions ? (
          <TableSkeleton rows={5} />
        ) : timeUp ? (
          <div role="alert" className="rounded-lg border border-line bg-page px-3.5 py-3 text-small leading-relaxed text-ink">
            <p className="font-semibold">Time is up.</p>
            <p className="mt-1">
              The answers you saved before the time ran out are kept. Anything you typed since your last save could not be saved, and nothing more can be
              added. If you think something is missing, tell your teacher.
            </p>
          </div>
        ) : handedIn ? (
          <div className="flex items-center gap-2.5 rounded-lg bg-ok-bg px-3.5 py-3">
            <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-ok-ink text-[11px] text-white">✓</span>
            <span className="text-small leading-relaxed text-ok-ink">
              {session?.timedOut ? "Time ran out, so your last saved answers were handed in." : "Handed in."}{" "}
              {studentCapabilities().examScores ? "Your score appears on the Exams page once your teacher releases the results." : "Your teacher has your answers. Scores are not shown here: ask your teacher how you did."}
            </span>
          </div>
        ) : (
          <>
            {paper.instructions && <p className="mb-4 whitespace-pre-line rounded-lg border border-line-soft bg-page px-3.5 py-3 text-[13px] leading-relaxed">{paper.instructions}</p>}
            <ol className="grid gap-4">
              {questions.map((q, i) => (
                <li key={q.id} className="rounded-lg border border-line bg-white p-4">
                  <div className="flex items-start justify-between gap-3">
                    <p className="whitespace-pre-line text-[14px] font-semibold leading-snug">{i + 1}. {q.prompt}</p>
                    <span className="shrink-0 font-mono text-[11px] text-ink-faint">{q.points} mark{q.points === 1 ? "" : "s"}</span>
                  </div>
                  {q.kind === "choice" ? (
                    <div className="mt-3 grid gap-2">
                      {q.options.map((o, k) => (
                        <label key={k} className="flex cursor-pointer items-center gap-2.5 rounded-md border px-3 py-2 text-[13.5px]"
                          style={answers[q.id] === k ? { borderColor: "#17402A", background: "#F1F6F2" } : { borderColor: "#E3E8E4" }}>
                          <input type="radio" name={q.id} checked={answers[q.id] === k} onChange={() => answer(q.id, k)} />
                          <span className="font-mono text-[11.5px] text-ink-faint">{String.fromCharCode(65 + k)}</span>
                          {o}
                        </label>
                      ))}
                    </div>
                  ) : (
                    <textarea
                      aria-label={`Answer to question ${i + 1}`}
                      className={`${TEXTAREA} mt-3`}
                      rows={q.kind === "long" ? 8 : 2}
                      value={typeof answers[q.id] === "string" ? (answers[q.id] as string) : ""}
                      onChange={(e) => answer(q.id, e.target.value)}
                      onBlur={() => void save(false)}
                    />
                  )}
                </li>
              ))}
            </ol>
            <div className="mt-5 flex items-center justify-between">
              <span className="text-[12px] text-ink-faint">{saveNote || "Your answers save as you go."}</span>
              <Button variant="accent" disabled={submitting} onClick={confirmSubmit}>{submitting ? "Handing in…" : "Hand in"}</Button>
            </div>
          </>
        )}
      </div>
    </>
  );
}

function Review({ paper, attempt, onExit }: { paper: ExamPaperRow; attempt: AttemptRow; onExit: () => void }) {
  const { data: questions, loading, error } = useAsync(() => fetchSittingQuestions(paper.id), [paper.id]);
  return (
    <>
      <PageHead
        eyebrow={`${paper.subjectName} · marked`}
        title={paper.title}
        blurb={questions ? `Your score: ${scoreLabel(attempt.finalScore, totalPoints(questions))}` : undefined}
        actions={<Button onClick={onExit}>Back to exams</Button>}
      />
      <div className="mx-auto max-w-[760px] px-7 py-6">
        {error ? (
          <p className="flex items-center gap-1.5 rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3 py-2.5 text-[12.5px] text-warn-ink">
            <span aria-hidden>✕</span>Could not load the paper: {error.message}
          </p>
        ) : loading || !questions ? (
          <TableSkeleton rows={5} />
        ) : (
          <>
            {attempt.feedback && <p className="mb-4 whitespace-pre-line rounded-lg bg-ok-bg px-3.5 py-3 text-small leading-relaxed text-ok-ink">{attempt.feedback}</p>}
            <ol className="grid gap-3">
              {questions.map((q, i) => {
                const a = attempt.answers[q.id];
                const got = attempt.questionMarks[q.id] ?? 0;
                return (
                  <li key={q.id} className="rounded-lg border border-line bg-white p-4">
                    <div className="flex items-start justify-between gap-3">
                      <p className="whitespace-pre-line text-[13.5px] font-semibold leading-snug">{i + 1}. {q.prompt}</p>
                      <span className="shrink-0 font-mono text-[12px] font-semibold" style={{ color: got === q.points ? "#1F7A4A" : got === 0 ? "#B8460A" : undefined }}>
                        {got} / {q.points}
                      </span>
                    </div>
                    <p className="mt-2 whitespace-pre-line text-[13px] leading-relaxed text-ink-muted">
                      {a === undefined ? "No answer" : typeof a === "number" ? q.options[a] ?? "—" : a}
                    </p>
                    {attempt.questionNotes[q.id] && <p className="mt-1.5 text-[12.5px] text-ink">Teacher: {attempt.questionNotes[q.id]}</p>}
                  </li>
                );
              })}
            </ol>
          </>
        )}
      </div>
    </>
  );
}
