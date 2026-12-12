import type { Tx } from "../../db/sql.js";
import { conflict, forbidden, notFound, validationError } from "../../http/errors.js";
import { startOnlineAttempt, submitOnlineAttempt, type OnlineExamQuestion } from "../academics/higherEd.js";
import {
  assertPaperSittable,
  assertWithinTime,
  attemptDeadline,
  examRefusal,
  isOverduePastGrace,
  windowState,
  type PaperKindName,
  type PaperMode,
  type WindowState,
} from "../academics/examWindow.js";

/**
 * A learner's online exams (docs/STUDENT-ACCOUNTS.md, owner decision 4): the PUBLISHED papers of their own current-year
 * classes, and their OWN attempts only. The caller's learner has already been proven by the route (`student_my_learner()`);
 * every statement here is still filtered by school and by that learner.
 *
 * What a learner never sees: a teacher's answer key (`correct_answer` is never selected into a learner's answer), another
 * learner's attempt, an unpublished paper, a paper of another class, and their own score until the teacher
 * releases the paper's results (N17, migration 159); then each attempt of that paper carries `score`.
 *
 * W2.12 (docs/EXAM-PAPERS.md): a paper also carries its kind, how it is taken (online, or read on screen), its instructions,
 * the window it is open and the time allowed. A learner may START only an online paper whose window is open; may SAVE and
 * SUBMIT only until the attempt's deadline (the earlier of start + time allowed and the closing time) plus two minutes' grace.
 * The times are judged against the database's now(), carried in every paper row as db_now.
 */
export const PAPER_NOT_FOUND = "Exam paper not found";
export const ATTEMPT_NOT_FOUND = "Attempt not found";
const MAX_ANSWER_LENGTH = 1000;

export interface LearnerQuestion {
  id: string;
  prompt: string;
  kind: "mcq" | "true_false" | "short_answer" | "long_answer";
  options: string[] | null;
  points: number;
}

/** The question as a learner may see it: an allowlist of fields, so the answer key can never ride along. */
function forLearner(q: OnlineExamQuestion): LearnerQuestion {
  return { id: q.id, prompt: q.prompt, kind: q.kind, options: q.options ?? null, points: q.points };
}

interface PaperRow {
  id: string;
  title: string;
  max_score: string;
  class_id: string;
  class_name: string;
  subject_id: string;
  subject_name: string;
  published_at: Date;
  questions: OnlineExamQuestion[] | null;
  kind: PaperKindName;
  mode: PaperMode;
  instructions: string;
  opens_at: Date | null;
  closes_at: Date | null;
  duration_minutes: number | null;
  results_released_at?: Date | null;
  db_now: Date;
}

/** Published papers of the learner's active memberships of active classes in the current academic year. */
const PAPERS_SQL = `
  SELECT p.id, p.title, p.max_score::text AS max_score, p.class_id, c.name AS class_name, p.subject_id, s.name AS subject_name,
         p.published_at, p.questions, p.kind, p.mode, p.instructions, p.opens_at, p.closes_at, p.duration_minutes,
         p.results_released_at, now() AS db_now
    FROM online_exam_papers p
    JOIN classes c ON c.tenant_id = p.tenant_id AND c.id = p.class_id AND c.active = true AND c.archived_at IS NULL
    JOIN subjects s ON s.tenant_id = p.tenant_id AND s.id = p.subject_id
   WHERE p.tenant_id = $1 AND p.published_at IS NOT NULL AND p.archived_at IS NULL
     AND EXISTS (
       SELECT 1 FROM class_memberships cm
         JOIN academic_years y ON y.tenant_id = cm.tenant_id AND y.id = cm.academic_year_id AND y.is_current = true
        WHERE cm.tenant_id = p.tenant_id AND cm.class_id = p.class_id AND cm.learner_id = $2
          AND cm.active = true AND cm.archived_at IS NULL)`;

async function myPaper(tx: Tx, input: { tenantId: string; learnerId: string; paperId: string; allowArchived?: boolean }): Promise<PaperRow | null> {
  const sql = input.allowArchived ? PAPERS_SQL.replace(" AND p.archived_at IS NULL", "") : PAPERS_SQL;
  const res = await tx.query<PaperRow>(`${sql} AND p.id = $3`, [input.tenantId, input.learnerId, input.paperId]);
  return res.rows[0] ?? null;
}

export interface MyAttemptSummary {
  id: string;
  status: "in_progress" | "submitted";
  started_at: string;
  submitted_at: string | null;
  /** When this attempt has to be in (an in-progress attempt of a paper with a time limit or a closing time); otherwise null. */
  deadline: string | null;
  /** Visible only once the teacher has released results (N17). */
  score?: number | null;
}

export interface MyOnlineExam {
  id: string;
  title: string;
  max_score: string;
  class: { id: string; name: string };
  subject: { id: string; name: string };
  published_at: string;
  question_count: number;
  kind: PaperKindName;
  mode: PaperMode;
  instructions: string;
  opens_at: string | null;
  closes_at: string | null;
  duration_minutes: number | null;
  /** Judged by the database clock: upcoming (not open yet), open, or closed. */
  window_state: WindowState;
  /** True once the teacher has released results (N17). */
  results_released: boolean;
  /** The learner's own attempts at this paper (oldest first). A learner may start one attempt. */
  attempts: MyAttemptSummary[];
}

const iso = (v: Date | string): string => new Date(v).toISOString();

function summaryOf(
  p: PaperRow,
  a: { id: string; status: MyAttemptSummary["status"]; created_at: Date; submitted_at: Date | null; extended_until?: Date | null; released_score?: string | null },
): MyAttemptSummary {
  const deadline = a.status === "in_progress" ? attemptDeadline(a.created_at, p, a.extended_until ?? null) : null;
  const released = p.results_released_at != null;
  return {
    id: a.id,
    status: a.status,
    started_at: iso(a.created_at),
    submitted_at: a.submitted_at ? iso(a.submitted_at) : null,
    deadline: deadline ? deadline.toISOString() : null,
    ...(released && a.released_score != null ? { score: Number(a.released_score) } : {}),
  };
}

function examOf(p: PaperRow, attempts: MyAttemptSummary[]): MyOnlineExam {
  return {
    id: p.id,
    title: p.title,
    max_score: p.max_score,
    class: { id: p.class_id, name: p.class_name },
    subject: { id: p.subject_id, name: p.subject_name },
    published_at: iso(p.published_at),
    question_count: p.questions?.length ?? 0,
    kind: p.kind,
    mode: p.mode,
    instructions: p.instructions,
    opens_at: p.opens_at ? iso(p.opens_at) : null,
    closes_at: p.closes_at ? iso(p.closes_at) : null,
    duration_minutes: p.duration_minutes,
    window_state: windowState(p, new Date(p.db_now)),
    results_released: p.results_released_at != null,
    attempts,
  };
}

async function myAttemptsAt(tx: Tx, input: { tenantId: string; learnerId: string; papers: PaperRow[] }) {
  return tx.query<{
    id: string; paper_id: string; status: MyAttemptSummary["status"]; created_at: Date; submitted_at: Date | null; extended_until: Date | null; released_score: string | null;
  }>(
    `SELECT a.id, a.paper_id, a.status, a.created_at, a.submitted_at, a.extended_until,
            COALESCE(a.final_score, (SELECT m.score FROM attempt_marks m WHERE m.tenant_id = a.tenant_id AND m.attempt_id = a.id LIMIT 1))::text AS released_score
       FROM online_exam_attempts a
      WHERE a.tenant_id = $1 AND a.learner_id = $2 AND a.paper_id = ANY($3::uuid[])
      ORDER BY a.created_at, a.id`,
    [input.tenantId, input.learnerId, input.papers.map((p) => p.id)],
  );
}

export async function listMyOnlineExams(tx: Tx, input: { tenantId: string; learnerId: string }): Promise<MyOnlineExam[]> {
  const papers = await tx.query<PaperRow>(`${PAPERS_SQL} ORDER BY p.published_at DESC, p.id LIMIT 200`, [input.tenantId, input.learnerId]);
  if (papers.rows.length === 0) return [];
  const attempts = await myAttemptsAt(tx, { tenantId: input.tenantId, learnerId: input.learnerId, papers: papers.rows });
  return papers.rows.map((p) =>
    examOf(p, attempts.rows.filter((a) => a.paper_id === p.id).map((a) => summaryOf(p, a))),
  );
}

export interface MyOnlineExamDetail extends MyOnlineExam {
  /** The typed text of a read-only paper, from the moment it opens (and after it closes); null for an online paper and before it opens. */
  body: string | null;
}

/** One paper of the learner (the same scope as the list). A read-only paper's text is shown once its window has opened. */
export async function getMyOnlineExam(tx: Tx, input: { tenantId: string; learnerId: string; paperId: string }): Promise<MyOnlineExamDetail> {
  const paper = await myPaper(tx, input);
  if (!paper) throw notFound(PAPER_NOT_FOUND);
  const attempts = await myAttemptsAt(tx, { tenantId: input.tenantId, learnerId: input.learnerId, papers: [paper] });
  const exam = examOf(paper, attempts.rows.map((a) => summaryOf(paper, a)));
  let body: string | null = null;
  if (paper.mode === "read" && exam.window_state !== "upcoming") {
    body = (await tx.query<{ body: string | null }>(`SELECT body FROM online_exam_papers WHERE tenant_id = $1 AND id = $2`, [input.tenantId, input.paperId])).rows[0]?.body ?? null;
  }
  return { ...exam, body };
}

export interface MyAttempt {
  id: string;
  status: "in_progress" | "submitted";
  started_at: string;
  submitted_at: string | null;
  /** The answers saved so far (or submitted): question id to the chosen answer. */
  answers: Record<string, string>;
  /** When this attempt has to be in (null: no time limit and no closing time). Saving or submitting later than this plus two minutes is refused. */
  deadline: string | null;
  paper: { id: string; title: string; max_score: string; instructions: string; duration_minutes: number | null; subject: { id: string; name: string }; questions: LearnerQuestion[] };
}

async function loadMyAttempt(tx: Tx, input: { tenantId: string; learnerId: string; attemptId: string; lock?: boolean }) {
  const res = await tx.query<{ id: string; paper_id: string; status: MyAttempt["status"]; created_at: Date; submitted_at: Date | null; extended_until: Date | null; answers: Record<string, string> | null }>(
    `SELECT id, paper_id, status, created_at, submitted_at, extended_until, answers FROM online_exam_attempts
      WHERE tenant_id = $1 AND id = $2 AND learner_id = $3${input.lock ? " FOR UPDATE" : ""}`,
    [input.tenantId, input.attemptId, input.learnerId],
  );
  const attempt = res.rows[0];
  if (!attempt) throw notFound(ATTEMPT_NOT_FOUND);
  // The paper must still be one of the learner's published papers (a class change takes it away).
  const paper = await myPaper(tx, { tenantId: input.tenantId, learnerId: input.learnerId, paperId: attempt.paper_id, allowArchived: true });
  if (!paper) throw notFound(ATTEMPT_NOT_FOUND);
  return { attempt, paper };
}

function view(attempt: { id: string; status: MyAttempt["status"]; created_at: Date; submitted_at: Date | null; extended_until?: Date | null; answers: Record<string, string> | null }, paper: PaperRow): MyAttempt {
  return {
    id: attempt.id,
    status: attempt.status,
    started_at: iso(attempt.created_at),
    submitted_at: attempt.submitted_at ? iso(attempt.submitted_at) : null,
    answers: attempt.answers ?? {},
    deadline: attempt.status === "in_progress" ? (attemptDeadline(attempt.created_at, paper, attempt.extended_until ?? null)?.toISOString() ?? null) : null,
    paper: {
      id: paper.id,
      title: paper.title,
      max_score: paper.max_score,
      instructions: paper.instructions,
      duration_minutes: paper.duration_minutes,
      subject: { id: paper.subject_id, name: paper.subject_name },
      questions: (paper.questions ?? []).map(forLearner),
    },
  };
}

/**
 * Decision #7: When an attempt passes deadline + grace, auto-submit ONLY the already-saved answers as of the deadline.
 * Never accepts new answers after the grace window. Safe to call on overdue reads or late submits.
 */
export async function closeOverduePaperAttempts(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    paperId: string;
    closes_at: Date | null;
    duration_minutes: number | null;
    now: Date;
    ip: string | null;
  },
): Promise<number> {
  const open = await tx.query<{ id: string; created_at: Date; extended_until: Date | null; answers: Record<string, string> | null }>(
    `SELECT id, created_at, extended_until, answers
       FROM online_exam_attempts
      WHERE tenant_id = $1 AND paper_id = $2 AND status = 'in_progress'
      FOR UPDATE`,
    [input.tenantId, input.paperId],
  );
  let closed = 0;
  for (const row of open.rows) {
    const deadline = attemptDeadline(row.created_at, { closes_at: input.closes_at, duration_minutes: input.duration_minutes }, row.extended_until);
    if (!isOverduePastGrace(deadline, input.now)) continue;
    await submitOnlineAttempt(tx, {
      tenantId: input.tenantId,
      actorUserId: input.actorUserId,
      attemptId: row.id,
      answers: row.answers ?? {},
      ip: input.ip,
      markedBy: null,
      submittedAtOverride: deadline!,
      autoSubmitted: true,
    });
    closed += 1;
  }
  return closed;
}

export async function getMyAttempt(
  tx: Tx,
  input: { tenantId: string; learnerId: string; attemptId: string; actorUserId?: string; ip?: string | null },
): Promise<MyAttempt> {
  const loaded = await loadMyAttempt(tx, { ...input, lock: Boolean(input.actorUserId) });
  if (input.actorUserId && loaded.attempt.status === "in_progress") {
    const deadline = attemptDeadline(loaded.attempt.created_at, loaded.paper, loaded.attempt.extended_until);
    if (isOverduePastGrace(deadline, new Date(loaded.paper.db_now))) {
      await submitOnlineAttempt(tx, {
        tenantId: input.tenantId,
        actorUserId: input.actorUserId,
        attemptId: loaded.attempt.id,
        answers: loaded.attempt.answers ?? {},
        ip: input.ip ?? null,
        markedBy: null,
        submittedAtOverride: deadline!,
        autoSubmitted: true,
      });
      const refreshed = await loadMyAttempt(tx, input);
      return view(refreshed.attempt, refreshed.paper);
    }
  }
  return view(loaded.attempt, loaded.paper);
}

/** Only answers to this paper's questions, each a short string. */
function checkAnswers(paper: PaperRow, answers: Record<string, string>): void {
  const ids = new Set((paper.questions ?? []).map((q) => q.id));
  for (const [key, value] of Object.entries(answers)) {
    if (!ids.has(key)) throw validationError("answers may only name this paper's questions");
    if (typeof value !== "string" || value.length > MAX_ANSWER_LENGTH) throw validationError(`each answer must be at most ${MAX_ANSWER_LENGTH} characters`);
  }
}

/** Start the learner's attempt at a published paper of their own class. One attempt per paper. */
export async function startMyAttempt(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; learnerId: string; paperId: string; ip: string | null },
): Promise<MyAttempt> {
  const paper = await myPaper(tx, input);
  if (!paper) throw notFound(PAPER_NOT_FOUND);
  if (paper.mode === "read") throw examRefusal("exam_read_only", "This paper is read on screen, not sat online");
  if (!paper.questions || paper.questions.length === 0) throw conflict("This paper has no questions to answer online");
  const earlier = await tx.query<{ status: string }>(
    `SELECT status FROM online_exam_attempts WHERE tenant_id = $1 AND paper_id = $2 AND learner_id = $3 LIMIT 1`,
    [input.tenantId, input.paperId, input.learnerId],
  );
  if (earlier.rows[0]) {
    throw conflict(earlier.rows[0].status === "in_progress" ? "This paper is already started: open the attempt to carry on" : "This paper has already been submitted");
  }
  // W2.12: a new attempt only while the window is open. (A learner who already started is told so above, and may carry on to
  // their deadline: the window gates STARTING, the deadline gates ANSWERING.)
  assertPaperSittable(paper, new Date(paper.db_now));
  const started = await startOnlineAttempt(tx, {
    tenantId: input.tenantId,
    actorUserId: input.actorUserId,
    paperId: input.paperId,
    learner_id: input.learnerId,
    ip: input.ip,
  });
  return getMyAttempt(tx, { tenantId: input.tenantId, learnerId: input.learnerId, attemptId: started.id });
}

/** Save answers while the attempt is in progress (the sitting page saves as it goes). Replaces the saved set. */
export async function saveMyAnswers(
  tx: Tx,
  input: { tenantId: string; learnerId: string; attemptId: string; answers: Record<string, string> },
): Promise<MyAttempt> {
  const { attempt, paper } = await loadMyAttempt(tx, { ...input, lock: true });
  if (attempt.status !== "in_progress") throw conflict("This attempt is already submitted");
  assertWithinTime(attemptDeadline(attempt.created_at, paper, attempt.extended_until), new Date(paper.db_now));
  checkAnswers(paper, input.answers);
  await tx.query(`UPDATE online_exam_attempts SET answers = $3::jsonb WHERE tenant_id = $1 AND id = $2 AND status = 'in_progress'`, [
    input.tenantId,
    input.attemptId,
    JSON.stringify(input.answers),
  ]);
  return getMyAttempt(tx, input);
}

/**
 * Submit the learner's own attempt with their answers. It is marked automatically against the paper's questions (the
 * learner is not told the score). A learner never sends a score: that is a teacher's act, refused with 403.
 * Decision #7: once past deadline + grace, ignore any new answers in the request and auto-submit what was already saved
 * as of the deadline so a learner on a slow connection never loses saved work.
 */
export async function submitMyAttempt(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; learnerId: string; attemptId: string; answers?: Record<string, string>; score?: number; ip: string | null },
): Promise<{ id: string; status: "submitted"; submitted_at: string; auto_submitted?: boolean }> {
  if (input.score !== undefined) throw forbidden("A learner submits answers, not a score");
  const { attempt, paper } = await loadMyAttempt(tx, { ...input, lock: true });
  if (attempt.status !== "in_progress") throw conflict("This attempt is already submitted");
  const deadline = attemptDeadline(attempt.created_at, paper, attempt.extended_until);
  const now = new Date(paper.db_now);
  if (isOverduePastGrace(deadline, now)) {
    const saved = attempt.answers ?? {};
    const done = await submitOnlineAttempt(tx, {
      tenantId: input.tenantId,
      actorUserId: input.actorUserId,
      attemptId: input.attemptId,
      answers: saved,
      ip: input.ip,
      markedBy: null,
      submittedAtOverride: deadline!,
      autoSubmitted: true,
    });
    return { id: done.id, status: "submitted", submitted_at: done.submitted_at!, auto_submitted: true };
  }
  const answers = input.answers ?? attempt.answers ?? {};
  checkAnswers(paper, answers);
  const done = await submitOnlineAttempt(tx, {
    tenantId: input.tenantId,
    actorUserId: input.actorUserId,
    attemptId: input.attemptId,
    answers,
    ip: input.ip,
    markedBy: null,
  });
  return { id: done.id, status: "submitted", submitted_at: done.submitted_at! };
}
