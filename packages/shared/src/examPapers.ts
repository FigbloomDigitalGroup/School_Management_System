import {
  apiArchiveOnlineExamPaper, apiCreateOnlineExamPaper, apiFetchExamPapers, apiFetchLinkableExams, apiFetchMyTeachingPairs, apiFetchPaperBody,
  apiPublishOnlineExamPaper, apiUpdateOnlineExamPaper,
  type ApiPaperFields, type OnlinePaperChanges,
} from "./api/examPapersApi";
import { activeTenantId } from "./api/peopleApi";
export { ExamPaperChangeRefused, apiPaperFieldChanges, apiPaperFieldsProblem, type ApiPaperFields, type OnlinePaperChanges } from "./api/examPapersApi";
import { apiFetchPaperText, apiFetchSittingQuestions, apiSaveExamAttempt, apiStartExamAttempt } from "./api/studentExamsApi";
export { ExamRefusal, EXAM_REFUSAL_MESSAGE, examRefusalOf, type ExamRefusalCode } from "./api/studentExamsApi";
import { NotOnApiError } from "./capabilities";

/**
 * Exam papers and assessments (supabase/migrations/20261025030000_exam_papers.sql).
 * A teacher posts a paper for one class and subject; learners either read it
 * (a PDF or typed paper, written by hand in the exam room) or sit it online
 * (timed, choice questions marked automatically, written answers marked by
 * the teacher). "Assessment" covers CATs, quizzes and tests: the same engine.
 */

export type PaperKind = "exam" | "assessment";
export type PaperMode = "read" | "online";
export type QuestionKind = "choice" | "short" | "long";

export const PAPER_KIND_LABEL: Record<PaperKind, string> = { exam: "Exam", assessment: "Test / CAT" };
export const PAPER_MODE_LABEL: Record<PaperMode, string> = { read: "Read only", online: "Sat online" };
export const QUESTION_KIND_LABEL: Record<QuestionKind, string> = { choice: "Multiple choice", short: "Short answer", long: "Long answer" };

/** Answers as stored: an option index for a choice question, text for a written one. Keyed by question id. */
export type Answers = Record<string, number | string>;

const TITLE_MAX = 160;
const INSTRUCTIONS_MAX = 4000;
const BODY_MAX = 50000;
const PROMPT_MAX = 4000;
const OPTIONS_MIN = 2;
const OPTIONS_MAX = 8;
const POINTS_MAX = 100;
const DURATION_MAX = 600;
/** Mirrors the database: answers saved up to two minutes after time is up still count (a slow connection). */
export const SUBMIT_GRACE_MS = 2 * 60_000;

// ---------------------------------------------------------------- the paper
export interface PaperInput {
  kind: PaperKind;
  title: string;
  instructions: string;
  classId: string;
  subjectId: string;
  /** The term exam this counts towards, so its scores can go into the Gradebook. */
  examId: string | null;
  mode: PaperMode;
  /** A read-mode paper typed in rather than uploaded. */
  body: string;
  /** ISO timestamps. */
  opensAt: string;
  closesAt: string | null;
  /** Online only; null = no time limit beyond closesAt. */
  durationMinutes: number | null;
}

type Checked<T> = { ok: true; value: T } | { ok: false; message: string };

/**
 * Checks the paper form. `hasFile` says whether a PDF is attached (or about
 * to be): a read-mode paper needs either that or typed text.
 */
export function validatePaper(input: PaperInput, { hasFile }: { hasFile: boolean }): Checked<PaperInput> {
  const title = input.title.trim().replace(/\s+/g, " ");
  const instructions = input.instructions.trim();
  const body = input.mode === "read" ? input.body.trim() : "";
  if (!input.classId) return { ok: false, message: "Pick the class." };
  if (!input.subjectId) return { ok: false, message: "Pick the subject." };
  if (!title) return { ok: false, message: "Give the paper a title, e.g. Mid-term Mathematics Paper 1." };
  if (title.length > TITLE_MAX) return { ok: false, message: `Keep the title to ${TITLE_MAX} characters or fewer.` };
  if (instructions.length > INSTRUCTIONS_MAX) return { ok: false, message: `Keep the instructions to ${INSTRUCTIONS_MAX} characters or fewer.` };
  if (body.length > BODY_MAX) return { ok: false, message: "The typed paper is too long. Upload it as a PDF instead." };
  if (input.mode === "read" && !body && !hasFile) return { ok: false, message: "Upload the paper as a PDF or type it in." };
  const opens = Date.parse(input.opensAt);
  if (Number.isNaN(opens)) return { ok: false, message: "Pick when the paper opens." };
  let closesAt: string | null = null;
  if (input.closesAt) {
    const closes = Date.parse(input.closesAt);
    if (Number.isNaN(closes)) return { ok: false, message: "That closing time isn't a real date." };
    if (closes <= opens) return { ok: false, message: "The paper has to close after it opens." };
    closesAt = input.closesAt;
  }
  let durationMinutes: number | null = null;
  if (input.mode === "online" && input.durationMinutes !== null) {
    const d = input.durationMinutes;
    if (!Number.isInteger(d) || d < 1 || d > DURATION_MAX) {
      return { ok: false, message: `The time allowed must be a whole number of minutes, 1 to ${DURATION_MAX}.` };
    }
    durationMinutes = d;
  }
  return { ok: true, value: { ...input, title, instructions, body, closesAt, durationMinutes } };
}

// ---------------------------------------------------------------- questions
export interface QuestionDraft {
  kind: QuestionKind;
  prompt: string;
  /** Choice only. */
  options: string[];
  points: number;
  /** Choice only: index into `options`. */
  correctOption: number | null;
  /** Written only, optional: what a good answer looks like, for whoever marks it. */
  modelAnswer: string;
}

export const blankQuestion = (kind: QuestionKind = "choice"): QuestionDraft => ({
  kind, prompt: "", options: kind === "choice" ? ["", ""] : [], points: 1, correctOption: null, modelAnswer: "",
});

// The paper editor's question changes, on the web and on the phone: one set of rules for what a type change, a move or an option removal does.

/** The question as another kind: choice keeps its options and key (or starts with two empty options), written ones lose both. */
export function changeQuestionKind<Q extends QuestionDraft>(q: Q, kind: QuestionKind): Q {
  return {
    ...q, kind,
    options: kind === "choice" ? (q.options.length >= OPTIONS_MIN ? q.options : Array.from({ length: OPTIONS_MIN }, () => "")) : [],
    correctOption: kind === "choice" ? q.correctOption : null,
  };
}

/** The list with the item at `from` moved by `by` places; the same list when that would take it past either end. */
export function moveQuestion<Q>(questions: Q[], from: number, by: number): Q[] {
  const to = from + by;
  if (from < 0 || from >= questions.length || to < 0 || to >= questions.length) return questions;
  const next = [...questions];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved!);
  return next;
}

/** A choice question with option `k` removed. The key follows its option, and is cleared when the keyed option itself goes. Never below two options. */
export function removeOption<Q extends QuestionDraft>(q: Q, k: number): Q {
  if (q.options.length <= OPTIONS_MIN || k < 0 || k >= q.options.length) return q;
  const key = q.correctOption;
  return {
    ...q,
    options: q.options.filter((_, j) => j !== k),
    correctOption: key === k ? null : key !== null && key > k ? key - 1 : key,
  };
}

/** A choice question with one more empty option, up to the most a question may have. */
export function addOption<Q extends QuestionDraft>(q: Q): Q {
  return q.options.length >= OPTIONS_MAX ? q : { ...q, options: [...q.options, ""] };
}

/** Whether another option can be added to (or one removed from) a choice question. */
export const canAddOption = (q: QuestionDraft): boolean => q.options.length < OPTIONS_MAX;
export const canRemoveOption = (q: QuestionDraft): boolean => q.options.length > OPTIONS_MIN;

/** Checks every question in the builder. Messages name the question by number. */
export function validateQuestions(questions: QuestionDraft[]): Checked<QuestionDraft[]> {
  const value: QuestionDraft[] = [];
  for (const [i, q] of questions.entries()) {
    const n = `Question ${i + 1}`;
    const prompt = q.prompt.trim();
    if (!prompt) return { ok: false, message: `${n} has no question written.` };
    if (prompt.length > PROMPT_MAX) return { ok: false, message: `${n} is too long. Keep it to ${PROMPT_MAX} characters.` };
    if (!Number.isInteger(q.points) || q.points < 1 || q.points > POINTS_MAX) {
      return { ok: false, message: `${n}: marks must be a whole number from 1 to ${POINTS_MAX}.` };
    }
    if (q.kind === "choice") {
      const options = q.options.map((o) => o.trim());
      if (options.length < OPTIONS_MIN || options.length > OPTIONS_MAX) {
        return { ok: false, message: `${n} needs ${OPTIONS_MIN} to ${OPTIONS_MAX} options.` };
      }
      if (options.some((o) => !o)) return { ok: false, message: `${n} has an empty option. Fill it in or remove it.` };
      if (new Set(options.map((o) => o.toLowerCase())).size !== options.length) return { ok: false, message: `${n} has the same option twice.` };
      if (q.correctOption === null || q.correctOption < 0 || q.correctOption >= options.length) {
        return { ok: false, message: `${n}: pick the correct option.` };
      }
      value.push({ ...q, prompt, options, correctOption: q.correctOption, modelAnswer: "" });
    } else {
      value.push({ ...q, prompt, options: [], correctOption: null, modelAnswer: q.modelAnswer.trim() });
    }
  }
  return { ok: true, value };
}

export const totalPoints = (questions: { points: number }[]): number => questions.reduce((sum, q) => sum + q.points, 0);

/** Why a paper can't be published yet, or null if it can. */
export function publishProblem(p: { mode: PaperMode; hasContent: boolean; questionCount: number }): string | null {
  if (p.mode === "online" && p.questionCount === 0) return "Add at least one question before publishing.";
  if (p.mode === "read" && !p.hasContent) return "Upload the paper or type it in before publishing.";
  return null;
}

// ---------------------------------------------------------------- marking
export interface MarkableQuestion {
  id: string;
  kind: QuestionKind;
  points: number;
  /** Null when the question has no key (written, or a choice the teacher marks by hand). */
  correctOption: number | null;
}

/**
 * The marks the system gives itself, the same way exam_auto_mark() does in
 * the database: a choice question with a key is right or wrong; a blank
 * written answer scores 0. Marks a teacher has already given (`given`) for
 * the rest are kept. `final` is null until every question has a mark.
 */
export function autoMark(questions: MarkableQuestion[], answers: Answers, given: Record<string, number> = {}) {
  const marks: Record<string, number> = { ...given };
  let auto = 0;
  let total = 0;
  let complete = true;
  for (const q of questions) {
    if (q.kind === "choice" && q.correctOption !== null) {
      marks[q.id] = answers[q.id] === q.correctOption ? q.points : 0;
      auto += marks[q.id]!;
    } else if (!(q.id in answers)) {
      marks[q.id] = 0;
    }
    const m = marks[q.id];
    if (m === undefined) complete = false;
    else total += m;
  }
  return { marks, auto, final: complete ? total : null };
}

/** Questions a teacher still has to mark by hand on a script. */
export function needsHandMarking(q: MarkableQuestion): boolean {
  return !(q.kind === "choice" && q.correctOption !== null);
}

/** "14 / 20 · 70%". */
export function scoreLabel(score: number | null, total: number): string {
  if (score === null) return "Not marked yet";
  if (total <= 0) return String(score);
  return `${score} / ${total} · ${Math.round((score / total) * 100)}%`;
}

/** A paper score scaled to a term exam's total, the same rounding send_exam_scores_to_gradebook() uses. */
export function scaleToExam(score: number, total: number, outOf: number): number {
  return total > 0 ? Math.round((score * outOf) / total) : 0;
}

// ---------------------------------------------------------------- the clock
/** When an attempt has to be in: the time limit or the closing time, whichever is first. Null = no limit. */
export function attemptDeadline(startedAt: string, durationMinutes: number | null, closesAt: string | null): Date | null {
  const byDuration = durationMinutes !== null ? Date.parse(startedAt) + durationMinutes * 60_000 : null;
  const byClose = closesAt ? Date.parse(closesAt) : null;
  if (byDuration === null && byClose === null) return null;
  if (byDuration === null) return new Date(byClose!);
  if (byClose === null) return new Date(byDuration);
  return new Date(Math.min(byDuration, byClose));
}

/** Milliseconds left, never negative. `skewMs` is server time minus this device's clock. */
export function timeLeftMs(deadline: Date | string, nowMs: number, skewMs = 0): number {
  const d = typeof deadline === "string" ? Date.parse(deadline) : deadline.getTime();
  return Math.max(0, d - (nowMs + skewMs));
}

/** "1:05:09", "12:04", "0:09". */
export function formatTimeLeft(ms: number): string {
  const s = Math.ceil(Math.max(0, ms) / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

/**
 * What a screen reader is told as the clock runs down: nothing until 5 minutes are left, then one sentence at 5 minutes, at 1 minute and at
 * zero (the text only changes at those three points, so a live region does not read the clock every second).
 */
export function timeLeftAnnouncement(ms: number): string {
  if (ms <= 0) return "Time is up.";
  if (ms <= 60_000) return "One minute left.";
  if (ms <= 5 * 60_000) return "Five minutes left.";
  return "";
}

export type PaperWindow = "upcoming" | "open" | "closed";

export function paperWindow(p: { opensAt: string; closesAt: string | null }, nowMs: number): PaperWindow {
  if (nowMs < Date.parse(p.opensAt)) return "upcoming";
  if (p.closesAt && nowMs >= Date.parse(p.closesAt)) return "closed";
  return "open";
}

export type PaperStatusTone = "muted" | "ok" | "info" | "warn";

/** The badge staff see on a paper: a draft, published but not open yet, open now, closed, or with its results out. */
export function paperStatus(
  p: { publishedAt: string | null; resultsReleasedAt: string | null; opensAt: string; closesAt: string | null },
  nowMs: number,
): { label: string; tone: PaperStatusTone } {
  if (!p.publishedAt) return { label: "Draft", tone: "muted" };
  if (p.resultsReleasedAt) return { label: "Results out", tone: "ok" };
  const w = paperWindow(p, nowMs);
  return w === "upcoming" ? { label: "Published", tone: "info" } : w === "open" ? { label: "Open now", tone: "warn" } : { label: "Closed", tone: "muted" };
}

const fmtWhen = (iso: string) =>
  new Date(iso).toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

/** "Opens Mon 3 Nov, 08:00 · closes Mon 3 Nov, 10:00". */
export function windowLabel(p: { opensAt: string; closesAt: string | null }, nowMs: number): string {
  const opens = nowMs < Date.parse(p.opensAt) ? `Opens ${fmtWhen(p.opensAt)}` : `Opened ${fmtWhen(p.opensAt)}`;
  if (!p.closesAt) return opens;
  return `${opens} · ${nowMs < Date.parse(p.closesAt) ? "closes" : "closed"} ${fmtWhen(p.closesAt)}`;
}

/**
 * The "When" a staff list shows. Like `windowLabel`, except that a paper never given an opening time (API build) reads "Opens when it is
 * published" until it is published, not a made-up date.
 */
export function paperWhenLabel(p: Pick<ExamPaperRow, "opensAt" | "closesAt" | "publishedAt" | "opensWhenPublished">, nowMs: number): string {
  if (!p.opensWhenPublished || p.publishedAt) return windowLabel(p, nowMs);
  if (!p.closesAt) return "Opens when it is published";
  return `Opens when it is published · ${nowMs < Date.parse(p.closesAt) ? "closes" : "closed"} ${fmtWhen(p.closesAt)}`;
}

/** `<input type="datetime-local">` value for an ISO time, in this device's timezone. */
export function toLocalInput(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

/** The ISO time for a `datetime-local` value (read in this device's timezone), or null if empty. */
export function fromLocalInput(value: string): string | null {
  if (!value) return null;
  const t = new Date(value).getTime();
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

/** Where a paper's file lives in private-documents; families can read this prefix once the paper opens. */
export function examPaperFilePath(tenantId: string, paperId: string, fileName: string): string {
  return `${tenantId}/exam-papers/${paperId}/${Date.now()}-${fileName.replace(/[^\w.\- ]+/g, "_")}`;
}

// ---------------------------------------------------------------- data: staff
export interface ExamPaperRow {
  id: string;
  kind: PaperKind;
  title: string;
  instructions: string;
  classId: string;
  className: string;
  subjectId: string;
  subjectName: string;
  examId: string | null;
  examName: string | null;
  mode: PaperMode;
  filePath: string | null;
  fileName: string | null;
  opensAt: string;
  closesAt: string | null;
  durationMinutes: number | null;
  publishedAt: string | null;
  resultsReleasedAt: string | null;
  /** Staff only (families can't count questions before they start). */
  questionCount: number;
  /** Staff only: learners who have started or submitted. */
  attemptCount: number;
  /** Total marks on API online papers (where questions may be omitted). */
  maxScore?: number | null;
  /** API build only: the paper was never given an opening time, so it opens when it is published (`opens_at` null, migration 156). `opensAt` is then the publication time, or the creation time of a draft. */
  opensWhenPublished?: boolean;
  /** API build only: a read-only paper has its typed text (the text is read with `fetchPaperContent`). */
  hasBody?: boolean;
}

/**
 * Every paper in the school, newest opening first. Staff can read them all;
 * a teacher's screen narrows this to the classes and subjects they teach
 * (fetchMyTeachingPairs).
 */
export async function fetchExamPapers(tenantId: string): Promise<ExamPaperRow[]> {
  return apiFetchExamPapers(tenantId);
}

/** "classId:subjectId" for every class and subject this teacher is assigned. */
export async function fetchMyTeachingPairs(teacherId: string): Promise<Set<string>> {
  return apiFetchMyTeachingPairs();
}

/** This term's exams in the school, for "Counts towards". */
export async function fetchCurrentTermExams(tenantId: string): Promise<{ id: string; name: string; outOf: number }[]> {
  return [];
}

/**
 * The exams "Counts towards" offers for a paper of this class and subject. Supabase: this term's exams (whatever the class). API build:
 * only the DRAFT exams of this class and subject in the current term, because that is what the API lets a paper link to
 * (`apiFetchLinkableExams`).
 */
export async function fetchLinkableExams(tenantId: string, classId: string, subjectId: string): Promise<{ id: string; name: string; outOf: number }[]> {
  return apiFetchLinkableExams(tenantId, classId, subjectId);
}

export interface StaffQuestion extends QuestionDraft {
  id: string;
}

/** Everything the editor needs: the typed text, and the questions with their keys. */
export async function fetchPaperContent(paperId: string): Promise<{ body: string; questions: StaffQuestion[] }> {
  // API build: the typed text only. The API sends staff no questions and no answer keys (finding exam-papers-9), so there are none to return.
  return { body: await apiFetchPaperBody(paperId), questions: [] };
}

/**
 * Why a paper already saved can't be published yet, or null. The typed text isn't in the list row,
 * so it is only looked up for a read-only paper that has no file.
 * On the API build the list does not carry a paper's questions (`questionCount` is always 0), so nothing can be said before
 * publishing. (A learner's Exams page leaves out a paper with no questions, so an empty one is never offered to them.)
 */
export async function savedPaperPublishProblem(p: Pick<ExamPaperRow, "id" | "mode" | "filePath" | "questionCount">): Promise<string | null> {
  return null;
}

export async function createOnlineExamPaper(
  tenantId: string,
  input: { classId: string; subjectId: string; title: string; maxScore: number; questions: QuestionDraft[] } & ApiPaperFields,
): Promise<string> {
  return apiCreateOnlineExamPaper(tenantId, input);
}

/**
 * API build only: changes a saved online paper's title, total marks, questions, kind, instructions, mode, typed text, window, time allowed
 * or the exam it counts towards (`PATCH`). Giving `questions` replaces the whole set and sets the total marks from them. Once a learner has
 * started the paper the API refuses the marks, the questions and a change of mode (the rest still goes through): that is an
 * `ExamPaperChangeRefused` with `reason: "started"`. Supabase edits a paper through `updateExamPaper`,
 * `savePaperBody` and `saveExamQuestions` instead.
 */
export async function updateOnlineExamPaper(paperId: string, changes: OnlinePaperChanges): Promise<void> {
  return apiUpdateOnlineExamPaper(activeTenantId(), paperId, changes);
}

export async function createExamPaper(tenantId: string, input: PaperInput): Promise<string> {
  throw new NotOnApiError("Scheduled exam papers");
}

export async function updateExamPaper(id: string, input: PaperInput): Promise<void> {
  throw new NotOnApiError("Editing an exam paper");
}

/** The typed read-mode paper; an empty body removes it. */
export async function savePaperBody(paperId: string, body: string): Promise<void> {
  throw new NotOnApiError("Typed exam papers");
}

export async function setPaperFile(paperId: string, file: { path: string; name: string } | null): Promise<void> {
  throw new NotOnApiError("Exam paper files");
}

/** Replaces all of an online paper's questions and keys at once. Refused once anyone has started. */
export async function saveExamQuestions(paperId: string, questions: QuestionDraft[]): Promise<void> {
  throw new NotOnApiError("Editing paper questions");
}

/**
 * Publishes a paper to its class, or takes it back to a draft. On the API build only publishing exists (`POST .../publish`,
 * which keeps the first time if repeated): the API has no unpublish, because a learner may already have started the paper.
 */
export async function setPaperPublished(paperId: string, published: boolean): Promise<void> {
  if (!published) throw new NotOnApiError("Unpublishing an exam paper");
  return apiPublishOnlineExamPaper(paperId);
}

/**
 * Removes a paper. On the API build nothing is deleted: this archives the paper (owner decision N10). The row is kept, it leaves the
 * school, teacher and learner lists, and it can no longer be published or started; a learner already part-way through can finish.
 * There is no restore.
 */
export async function deleteExamPaper(paperId: string): Promise<void> {
  return apiArchiveOnlineExamPaper(paperId);
}

export interface AttemptRow {
  id: string;
  studentId: string;
  /** 1 for the first sitting; a resit is 2, 3, ... (20261030100000_exam_extensions). */
  attemptNo: number;
  startedAt: string;
  submittedAt: string | null;
  answers: Answers;
  questionMarks: Record<string, number>;
  questionNotes: Record<string, string>;
  autoScore: number | null;
  finalScore: number | null;
  feedback: string | null;
}

/**
 * The class list against who has sat the paper. Attempts whose time ran out
 * without Submit are submitted first, so the list is complete.
 */
export async function fetchPaperScripts(paper: Pick<ExamPaperRow, "id" | "classId" | "mode">): Promise<{
  learners: { id: string; name: string; adm: string }[];
  attempts: AttemptRow[];
}> {
  throw new NotOnApiError("Exam scripts");
}

export async function markExamAttempt(attemptId: string, marks: Record<string, number | null>, notes: Record<string, string>, feedback: string): Promise<void> {
  throw new NotOnApiError("Marking exam scripts");
}

export async function releaseExamResults(paperId: string, release: boolean): Promise<void> {
  throw new NotOnApiError("Releasing exam results");
}

/** Writes the marked scores into the linked term exam's marks; returns how many learners. */
export async function sendExamScoresToGradebook(paperId: string): Promise<number> {
  throw new NotOnApiError("Sending paper scores to the Gradebook");
}

// ---------------------------------------------------------------- data: learners and families
/** Published papers for a class, as a learner or parent sees them. Question counts aren't visible to them. */
export async function fetchClassPapers(classId: string): Promise<ExamPaperRow[]> {
  throw new NotOnApiError("This exam paper read");
}

export interface MyAttemptStatus {
  paperId: string;
  startedAt: string;
  submittedAt: string | null;
  deadline: string | null;
}

/** The signed-in learner's own attempts: started / submitted only, never the marks. */
export async function fetchMyAttemptStatuses(): Promise<Map<string, MyAttemptStatus>> {
  throw new NotOnApiError("This exam paper read");
}

/**
 * Released results for one learner (row-level security hides anything not yet
 * released), by paper id: the sitting that counts (is_counting, a computed
 * column) where a resit means there is more than one.
 */
export async function fetchReleasedAttempts(studentId: string): Promise<Map<string, AttemptRow>> {
  throw new NotOnApiError("This exam paper read");
}

/** A read-mode paper's typed text, once it has opened. */
export async function fetchPaperText(paperId: string): Promise<string> {
  return apiFetchPaperText(paperId);
}

/** Each paper's total marks, for papers whose questions the caller can read (a family: once results are out). */
export async function fetchPaperTotals(paperIds: string[]): Promise<Map<string, number>> {
  throw new NotOnApiError("This exam paper read");
}

export interface SittingQuestion {
  id: string;
  kind: QuestionKind;
  prompt: string;
  options: string[];
  points: number;
}

/** The questions, without keys: readable by a learner only once they've started. */
export async function fetchSittingQuestions(paperId: string): Promise<SittingQuestion[]> {
  return apiFetchSittingQuestions(paperId);
}

export interface AttemptSession {
  id: string;
  paperId: string;
  attemptNo: number;
  startedAt: string;
  submittedAt: string | null;
  deadline: string | null;
  answers: Answers;
  /** Server time minus this device's clock, so the countdown matches the server's. */
  skewMs: number;
  /** Time was up before this save arrived: the last saved answers were submitted. */
  timedOut: boolean;
}

/** Starts the clock, or picks up an attempt already under way. */
export async function startExamAttempt(paperId: string): Promise<AttemptSession> {
  return apiStartExamAttempt(paperId);
}

/** Autosave (submit = false) or hand in (submit = true). */
export async function saveExamAttempt(paperId: string, answers: Answers, submit: boolean): Promise<AttemptSession> {
  return apiSaveExamAttempt(paperId, answers, submit);
}
