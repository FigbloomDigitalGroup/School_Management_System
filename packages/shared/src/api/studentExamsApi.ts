import type { LearnerExamState } from "../examExtensions";
import type { Answers, AttemptSession, ExamPaperRow, SittingQuestion } from "../examPapers";
import type { StudentPaper } from "../studentExams";
import { apiClient } from "./client";
import { isApiError } from "./errors";
import { apiFetchChildOnlineExams } from "./examPapersApi";
import { apiFetchOwnLearner } from "./ownLearner";
import { familyTenantId } from "./parentApi";
import type { components } from "./schema";

/**
 * A learner's online exams on apps/api: the API side of studentExams.ts and the sitting functions of examPapers.ts, for the Exams & tests
 * pages (docs/web-on-api/student-pages.md; apps/api/docs/STUDENT-ACCOUNTS.md, "Online exams").
 *
 * The API's exam is smaller than Supabase's, and the differences are handled here, not in the screens:
 *  - A paper is the PUBLISHED paper of the learner's own class: a title, subject, total marks and either objective questions (multiple
 *    choice and true or false) sat online, or, for a read-only paper (`mode: "read"`, migration 156), a typed text the learner reads.
 *    Since W2.12 it also has a kind, instructions, an opening and closing time and a time allowed; the server judges the window by its own
 *    clock (`window_state`) and refuses a start before it opens, after it closes, or of a read-only paper, and a save or hand-in more than
 *    two minutes after the attempt's `deadline`. Those refusals come as 409 with the reason in `error.details[0].code`, and are turned into
 *    plain sentences here (`ExamRefusal`). There are no files and no "missed": a paper never started is just closed.
 *  - A learner has ONE attempt per paper (no resits). Starting it twice is a 409, so a paper already started is carried on from its attempt.
 *  - The answer to a question is the text of the chosen option (the server compares it with the key, ignoring case and spaces); the screens
 *    keep the option's number, which is turned into its text on the way out and back on the way in. A true or false question has no
 *    options of its own: "True" and "False" are offered.
 *  - The learner is never told a score: the server marks the attempt and sends back no mark, so there is no "your score" and no review
 *    (studentCapabilities().examScores). A paper with no questions cannot be sat online (409) and is left out of the list; a read-only
 *    paper has none by design and stays.
 *  - The server sends no time of its own with an attempt, so the countdown is against this device's clock, corrected by what the server's
 *    answers show (`skewFromWindowState` for the list, the start time of a fresh attempt for the sitting).
 */

type StudentExam = components["schemas"]["StudentOnlineExam"];
type StudentAttempt = components["schemas"]["StudentOnlineExamAttempt"];
type StudentQuestion = components["schemas"]["StudentOnlineExamQuestion"];

export function paperFromStudentExam(p: StudentExam): ExamPaperRow {
  const max = Number(p.max_score);
  return {
    id: p.id, kind: p.kind ?? "exam", title: p.title, instructions: p.instructions ?? "",
    classId: p.class.id, className: p.class.name, subjectId: p.subject.id, subjectName: p.subject.name,
    examId: null, examName: null, mode: p.mode ?? "online", filePath: null, fileName: null,
    // `opens_at` null: open as soon as it was published (every paper made before migration 156).
    opensAt: p.opens_at ?? p.published_at, closesAt: p.closes_at ?? null, durationMinutes: p.duration_minutes ?? null,
    publishedAt: p.published_at, resultsReleasedAt: null,
    questionCount: p.question_count, attemptCount: p.attempts.length,
    maxScore: Number.isFinite(max) && max > 0 ? max : null,
  };
}

/** Where the learner stands: no attempt, one under way, or one handed in. One attempt is all there is, and there is never an extension or an excusal. */
export function stateFromStudentExam(p: StudentExam): LearnerExamState {
  const a = p.attempts[p.attempts.length - 1];
  return {
    paperId: p.id,
    terms: { opensAt: p.opens_at ?? p.published_at, closesAt: p.closes_at ?? null, extraMinutes: 0, attemptsAllowed: 1, counting: "latest" },
    attemptsUsed: p.attempts.length,
    startedAt: a?.started_at ?? null,
    submittedAt: a?.submitted_at ?? null,
    // Only an attempt still under way has one (null once handed in, or when the paper has no time allowed and no closing time).
    deadline: a?.deadline ?? null,
    status: !a ? "not_started" : a.status === "in_progress" ? "in_progress" : "submitted",
  };
}

/** The server's grace on a late save or hand-in (`ATTEMPT_GRACE_SECONDS`): after the deadline plus this, it refuses with `exam_time_up`. */
export const API_ATTEMPT_GRACE_MS = 120_000;

/**
 * How far this device's clock is from the server's, as far as one answer shows: the server said the window is `upcoming`, `open` or
 * `closed` (by its own clock), so its time is somewhere in that span. If this device's `nowMs` is inside it the clock is taken as right
 * (0); if not, the smallest shift that puts it inside the span (a device that is minutes slow shows an open paper as "coming up", and
 * this corrects that). Never more than the answer proves.
 */
export function skewFromWindowState(
  windowState: "upcoming" | "open" | "closed", opensAt: string | null, closesAt: string | null, nowMs: number,
): number {
  const opens = opensAt ? Date.parse(opensAt) : -Infinity;
  const closes = closesAt ? Date.parse(closesAt) : Infinity;
  const [lo, hi] = windowState === "upcoming" ? [-Infinity, opens] : windowState === "open" ? [opens, closes] : [closes, Infinity];
  if (!(lo < hi)) return 0;
  if (nowMs < lo) return lo - nowMs;
  if (nowMs >= hi) return hi - 1 - nowMs;
  return 0;
}

// ---------------------------------------------------------------- what the server refuses, in words

export type ExamRefusalCode = "exam_read_only" | "exam_not_open" | "exam_closed" | "exam_time_up";

export const EXAM_REFUSAL_MESSAGE: Record<ExamRefusalCode, string> = {
  exam_read_only: "This paper is read on screen. It isn't sat online, so there is nothing to start.",
  exam_not_open: "This paper hasn't opened yet. Come back when it opens.",
  exam_closed: "This paper has closed, so it can't be started now.",
  exam_time_up: "Time is up for this paper. The answers you saved before the time ran out are kept, but nothing more can be saved.",
};

/** The server refused a start, save or hand-in because of the paper's window or time allowed. `message` is a sentence for the learner. */
export class ExamRefusal extends Error {
  readonly code: ExamRefusalCode;
  constructor(code: ExamRefusalCode) {
    super(EXAM_REFUSAL_MESSAGE[code]);
    this.name = "ExamRefusal";
    this.code = code;
  }
}

/** The `ExamRefusal` an error stands for (a 409 whose `details[0].code` is one of the four reasons), or null. */
export function examRefusalOf(err: unknown): ExamRefusal | null {
  if (!isApiError(err) || err.code !== "conflict") return null;
  const code = err.details[0]?.code;
  return code && code in EXAM_REFUSAL_MESSAGE ? new ExamRefusal(code as ExamRefusalCode) : null;
}

async function listMine(): Promise<StudentExam[]> {
  const tenantId = familyTenantId();
  return (await apiClient().get("/v1/tenants/{tenantId}/me/learner/online-exams", { path: { tenantId }, tenantId })).papers;
}

/** The papers published for the learner's class (online, and read-only), with their own standing on each. */
export async function apiLoadStudentPapers(): Promise<StudentPaper[]> {
  const papers = await listMine();
  const now = Date.now();
  return papers
    // An online paper with no questions cannot be sat (409), so it is left out; a read-only paper has none by design.
    .filter((p) => p.mode === "read" || p.question_count > 0)
    .map((p) => {
      const paper = paperFromStudentExam(p);
      return {
        paper,
        // A read-only paper is never started, so it has no standing of its own.
        state: p.mode === "read" ? undefined : stateFromStudentExam(p),
        result: undefined,
        total: undefined,
        apiRules: { skewMs: skewFromWindowState(p.window_state, paper.opensAt, paper.closesAt, now), graceMs: API_ATTEMPT_GRACE_MS },
      };
    });
}

/** A parent's view of one child's published online exams (and any released scores). */
export async function apiLoadChildPapers(learnerId: string): Promise<StudentPaper[]> {
  const { exams } = await apiFetchChildOnlineExams(learnerId);
  const now = Date.now();
  return exams
    .filter((p) => p.mode === "read" || p.question_count > 0)
    .map((p) => {
      const paper = paperFromStudentExam(p);
      const latest = p.attempts[p.attempts.length - 1];
      const hasScore = p.results_released && latest && typeof latest.score === "number";
      return {
        paper,
        state: p.mode === "read" ? undefined : stateFromStudentExam(p),
        result: hasScore
          ? {
            id: latest.id,
            studentId: learnerId,
            attemptNo: p.attempts.length,
            startedAt: latest.started_at,
            submittedAt: latest.submitted_at,
            answers: {},
            questionMarks: {},
            questionNotes: {},
            autoScore: null,
            finalScore: latest.score ?? null,
            feedback: null,
          }
          : undefined,
        total: hasScore ? (paper.maxScore ?? undefined) : undefined,
        apiRules: { skewMs: skewFromWindowState(p.window_state, paper.opensAt, paper.closesAt, now), graceMs: API_ATTEMPT_GRACE_MS },
      };
    });
}

/** A read-only paper's typed text for the learner: empty until the paper has opened (the server sends it only from then on). */
export async function apiFetchPaperText(paperId: string): Promise<string> {
  const tenantId = familyTenantId();
  const r = await apiClient().get("/v1/tenants/{tenantId}/me/learner/online-exams/{paperId}", { path: { tenantId, paperId }, tenantId });
  return r.paper.body ?? "";
}

// ---------------------------------------------------------------- one sitting

/** What a sitting remembers between its calls: the attempt and the paper's questions, so a save needs no read. */
interface Sitting {
  attemptId: string;
  startedAt: string;
  questions: StudentQuestion[];
  /** Server time minus this device's clock, known when this page started the attempt (the start time is the server's "now"); else 0. */
  skewMs: number;
}

const sittings = new Map<string, Sitting>();
const starting = new Map<string, Promise<AttemptSession>>();

/** Kept per signed-in person, so a sitting is never carried over to whoever signs in next on the same page. */
const keyOf = (paperId: string): string => `${apiClient().session()?.userId ?? ""}|${paperId}`;

/** The options a question offers: its own, or True and False for a true or false question that lists none. */
export function optionsOf(q: Pick<StudentQuestion, "kind" | "options">): string[] {
  return q.options && q.options.length ? q.options : q.kind === "true_false" ? ["True", "False"] : [];
}

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The saved answers (option text) as the screen keeps them (option numbers); one that matches no option is kept as text. */
export function answersToScreen(questions: readonly StudentQuestion[], saved: Record<string, string>): Answers {
  const out: Answers = {};
  for (const q of questions) {
    const text = saved[q.id];
    if (text === undefined) continue;
    const k = optionsOf(q).findIndex((o) => same(o, text));
    out[q.id] = k >= 0 ? k : text;
  }
  return out;
}

/** The screen's answers (option numbers) as the server takes them (option text), for this paper's questions only; a number with no such option is left out. */
export function answersToServer(questions: readonly StudentQuestion[], answers: Answers): Record<string, string> {
  const out: Record<string, string> = {};
  for (const q of questions) {
    const a = answers[q.id];
    if (a === undefined) continue;
    const text = typeof a === "number" ? optionsOf(q)[a] : a;
    if (text !== undefined) out[q.id] = text;
  }
  return out;
}

function isStudentAttempt(a: unknown): a is StudentAttempt {
  const o = a as { id?: unknown; paper?: { questions?: unknown } } | null;
  return !!o && typeof o.id === "string" && Array.isArray(o.paper?.questions);
}

function sessionOf(paperId: string, a: StudentAttempt, skewMs: number): AttemptSession {
  return {
    id: a.id, paperId, attemptNo: 1, startedAt: a.started_at, submittedAt: a.submitted_at, deadline: a.deadline ?? null,
    answers: answersToScreen(a.paper.questions, a.answers), skewMs, timedOut: false,
  };
}

async function readAttempt(attemptId: string): Promise<StudentAttempt> {
  const tenantId = familyTenantId();
  return (await apiClient().get("/v1/tenants/{tenantId}/me/learner/online-exam-attempts/{attemptId}", { path: { tenantId, attemptId }, tenantId })).attempt;
}

async function begin(paperId: string): Promise<AttemptSession> {
  const tenantId = familyTenantId();
  const paper = async () => (await listMine()).find((p) => p.id === paperId);
  const mine = async () => (await paper())?.attempts.at(-1);
  const listed = await paper();
  if (!listed) throw new Error("That paper is not open to you.");
  let existing = listed.attempts.at(-1);
  let attempt: StudentAttempt;
  let skewMs = sittings.get(keyOf(paperId))?.skewMs ?? 0;
  if (existing) {
    attempt = await readAttempt(existing.id);
  } else {
    const learner = await apiFetchOwnLearner();
    try {
      const made = (await apiClient().post("/v1/tenants/{tenantId}/online-exam-papers/{paperId}/attempts", {
        path: { tenantId, paperId }, body: { learner_id: learner.learner_id }, tenantId,
      })).attempt;
      if (!isStudentAttempt(made)) throw new Error("The server's answer about that paper was not understood.");
      attempt = made;
      // A fresh attempt starts at the server's "now", so its start time against this device's clock is the skew (a little low by the trip's time).
      skewMs = Date.parse(made.started_at) - Date.now();
    } catch (err) {
      // The paper has not opened, has closed, or is read on screen: say so in words.
      const refusal = examRefusalOf(err);
      if (refusal) throw refusal;
      // Another start of the same paper got there first (the page opened twice): carry on with that attempt.
      if (!(isApiError(err) && err.code === "conflict")) throw err;
      existing = await mine();
      if (!existing) throw err;
      attempt = await readAttempt(existing.id);
    }
  }
  sittings.set(keyOf(paperId), { attemptId: attempt.id, startedAt: attempt.started_at, questions: attempt.paper.questions, skewMs });
  return sessionOf(paperId, attempt, skewMs);
}

/** Starts the learner's attempt at a paper, or picks up the one under way. Asked twice at once (a page that renders twice), it is one start. */
export function apiStartExamAttempt(paperId: string): Promise<AttemptSession> {
  const key = keyOf(paperId);
  const running = starting.get(key);
  if (running) return running;
  const p = begin(paperId).finally(() => { starting.delete(key); });
  starting.set(key, p);
  return p;
}

async function sittingOf(paperId: string): Promise<Sitting> {
  const known = sittings.get(keyOf(paperId));
  if (known) return known;
  await apiStartExamAttempt(paperId);
  const s = sittings.get(keyOf(paperId));
  if (!s) throw new Error("That paper is not open to you.");
  return s;
}

/** The paper's questions (without the key), as the sitting screen reads them: every question is a choice. */
export async function apiFetchSittingQuestions(paperId: string): Promise<SittingQuestion[]> {
  const s = await sittingOf(paperId);
  return s.questions.map((q) => ({ id: q.id, kind: "choice", prompt: q.prompt, options: optionsOf(q), points: q.points }));
}

/**
 * Saves the answers (`submit` false: the server replaces the saved set) or hands them in (`submit` true: the answers go with the hand-in and
 * the server marks them; it sends back no score).
 */
export async function apiSaveExamAttempt(paperId: string, answers: Answers, submit: boolean): Promise<AttemptSession> {
  const tenantId = familyTenantId();
  const s = await sittingOf(paperId);
  const body = { answers: answersToServer(s.questions, answers) };
  try {
    if (submit) {
      const done = (await apiClient().post("/v1/tenants/{tenantId}/online-exam-attempts/{attemptId}/submit", { path: { tenantId, attemptId: s.attemptId }, body, tenantId })) as { submitted_at?: string };
      sittings.delete(keyOf(paperId));
      return {
        id: s.attemptId, paperId, attemptNo: 1, startedAt: s.startedAt, submittedAt: done.submitted_at ?? new Date().toISOString(), deadline: null,
        answers, skewMs: s.skewMs, timedOut: false,
      };
    }
    const saved = (await apiClient().put("/v1/tenants/{tenantId}/me/learner/online-exam-attempts/{attemptId}/answers", { path: { tenantId, attemptId: s.attemptId }, body, tenantId })).attempt;
    return sessionOf(paperId, saved, s.skewMs);
  } catch (err) {
    // Time is up (more than two minutes past the deadline): what was saved in time stays, and nothing more is taken.
    throw examRefusalOf(err) ?? err;
  }
}

/** Forgets what a sitting kept (sign-out, tests). */
export function forgetSittings(): void {
  sittings.clear();
  starting.clear();
}
