import { AppError } from "../../http/errors.js";

/**
 * When an online exam paper may be sat (W2.12, docs/EXAM-PAPERS.md "W2.12 and W2.13"). Pure functions: the callers pass the
 * database's `now()` (never the API host's clock), so the same transaction sees one time. The rules are those of the
 * Supabase `start_exam_attempt` / `save_exam_attempt` functions that schools use today.
 */

/** Answers that arrive up to two minutes after the deadline still count (a slow connection); Supabase's SUBMIT_GRACE_MS. */
export const ATTEMPT_GRACE_SECONDS = 120;

export type PaperMode = "online" | "read";
export type PaperKindName = "exam" | "assessment";
export type WindowState = "upcoming" | "open" | "closed";

/** The machine-readable reason of a 409 from the sitting routes (`error.details[0].code`). */
export type ExamRefusal = "exam_read_only" | "exam_not_open" | "exam_closed" | "exam_time_up";

export interface PaperTiming {
  mode: PaperMode;
  opens_at: Date | string | null;
  closes_at: Date | string | null;
  duration_minutes: number | null;
}

const ms = (v: Date | string | null): number | null => (v === null ? null : new Date(v).getTime());

/** Upcoming before `opens_at`, closed from `closes_at` on, open otherwise. A paper with no window is always open. */
export function windowState(paper: Pick<PaperTiming, "opens_at" | "closes_at">, now: Date): WindowState {
  const opens = ms(paper.opens_at);
  const closes = ms(paper.closes_at);
  if (opens !== null && now.getTime() < opens) return "upcoming";
  if (closes !== null && now.getTime() >= closes) return "closed";
  return "open";
}

/**
 * When an attempt has to be in: the earlier of `started + duration` and the paper's closing time; null when the paper has
 * neither. If an office extension (`extended_until`) is later than that deadline (or there was no deadline), it becomes the deadline.
 */
export function attemptDeadline(
  startedAt: Date | string,
  paper: Pick<PaperTiming, "closes_at" | "duration_minutes">,
  extendedUntil: Date | string | null = null,
): Date | null {
  const closes = ms(paper.closes_at);
  const byDuration = paper.duration_minutes === null ? null : new Date(startedAt).getTime() + paper.duration_minutes * 60_000;
  const base = byDuration === null ? closes : closes === null ? byDuration : Math.min(byDuration, closes);
  const ext = ms(extendedUntil);
  const deadline = ext !== null && (base === null || ext > base) ? ext : base;
  return deadline === null ? null : new Date(deadline);
}

/** True once the deadline plus the two-minute connection grace window has elapsed. */
export function isOverduePastGrace(deadline: Date | null, now: Date): boolean {
  return deadline !== null && now.getTime() > deadline.getTime() + ATTEMPT_GRACE_SECONDS * 1000;
}

/** A 409 `conflict` whose `details` carry the reason, so a client need not match the words. */
export function examRefusal(reason: ExamRefusal, message: string): AppError {
  return new AppError(409, "conflict", message, true, undefined, [{ field: "paper", code: reason, message }]);
}

/** A paper may be started (by the learner) only when it is sat online and its window is open. */
export function assertPaperSittable(paper: PaperTiming, now: Date): void {
  if (paper.mode === "read") throw examRefusal("exam_read_only", "This paper is read on screen, not sat online");
  const state = windowState(paper, now);
  if (state === "upcoming") {
    throw examRefusal("exam_not_open", `This paper has not opened yet. It opens at ${new Date(paper.opens_at!).toISOString()}`);
  }
  if (state === "closed") throw examRefusal("exam_closed", "This paper has closed");
}

/** Saving or submitting answers is refused once the deadline and the two minutes of grace have passed. */
export function assertWithinTime(deadline: Date | null, now: Date): void {
  if (deadline !== null && now.getTime() > deadline.getTime() + ATTEMPT_GRACE_SECONDS * 1000) {
    throw examRefusal("exam_time_up", "The time for this paper is up");
  }
}
