import type { ExamPaperRow, PaperKind, PaperMode, QuestionDraft } from "../examPapers";
import { teachingLearners } from "./attendanceApi";
import { apiClient } from "./client";
import { newIdempotencyKey } from "../queue";
import { isApiError } from "./errors";
import { listClassesOrEmpty, listMembershipsOrEmpty } from "./feesApi";
import { listAssessments } from "./gradesApi";
import { API_PAGE_LIMIT, listAllPages } from "./paging";
import { activeTenantId } from "./peopleApi";
import type { components } from "./schema";
import { permissionCodes } from "./sessionApi";
import { listAcademicTerms, listActiveLearnerIds, listApiSubjects } from "./setupApi";
import { apiListTeachingAssignments, apiMyStaffId, mayReadSchoolAcademics, whenRefused } from "./teachingLookups";

/**
 * Online exam papers on apps/api: the API side of `examPapers.ts`, plus the school class/subject/size
 * lookups used by `ExamPapers`.
 *
 * Differences from Supabase, handled here rather than in the screens:
 *  - `GET /online-exam-papers` returns `{ id, tenantId, class_id, subject_id, title, max_score, created_at, published_at }` plus,
 *    since migration 156 (W2.12), `kind`, `mode`, `instructions`, `has_body`, `opens_at`, `closes_at`, `duration_minutes` and
 *    `assessment_id` (and `questions` when returned). There is no PDF paper, delete, unpublish, or attempt/scripts listing endpoint.
 *  - W2.12: create and PATCH take those fields too. A read-only paper (`mode: "read"`) is TYPED in (`body`, 1 to 50000 characters) and has
 *    no questions and no time allowed; an online paper has no body. `opens_at` null means "as soon as it is published". The window and the
 *    time allowed are enforced on the learner's attempt. `mode` locks after the first attempt (409, like the content). The text of a paper
 *    is read with `GET .../online-exam-papers/{paperId}` (no list carries it). `assessment_id` links the paper to a DRAFT exam of the same
 *    class and subject in the current term. Fields left at their default are NOT sent, so an API from before migration 156 (strict
 *    bodies) still takes a plain paper.
 *  - A new paper is a DRAFT (migration 110): `published_at` is null and learners read only papers where it is set. The
 *    office makes it visible with `POST .../online-exam-papers/{paperId}/publish` (`resource.academics.write`; publishing
 *    again keeps the first time). The API has no unpublish: a learner may already have started the paper.
 *  - W1.3: `PATCH .../{paperId}` edits the title, the score ceiling (`max_score`) and the questions (`resource.academics.write`).
 *    The ceiling and the questions LOCK once any attempt exists (409 "Exam content cannot be changed after an attempt has started");
 *    the title stays editable. `POST .../{paperId}/archive` keeps the row and hides it from the school, teacher and learner lists
 *    (idempotent, one way: no restore route); an archived paper cannot be published or changed, and attempts already in progress can
 *    still be finished. There is no DELETE.
 *  - Staff reads (`GET /online-exam-papers`, the PATCH and archive answers) do NOT carry `questions`; only the create answer does. So
 *    a saved paper's questions, and whether anyone has started it, cannot be read back (API findings in docs/web-on-api/exam-papers.md).
 *  - `POST /online-exam-papers` uses strict validation (`z.strictObject`): it accepts `{ class_id,
 *    subject_id, title, max_score, questions? }` where each question is `mcq` or `true_false` with
 *    `id`, `prompt` (<= 1000), `options` (each <= 200), `correct_answer` (option text), and `points`.
 */

type ApiOnlineExamPaper = components["schemas"]["OnlineExamPaper"];
export type ApiPaperQuestion = NonNullable<components["schemas"]["PostOnlineExamPapersRequest"]["questions"]>[number];

const API_PROMPT_MAX = 1000;
const API_OPTION_MAX = 200;

function whenForbidden<T>(fallback: T): (err: unknown) => T {
  return (err) => {
    if (isApiError(err) && err.code === "forbidden") return fallback;
    throw err;
  };
}

/** Validates and converts editor question drafts into the API's strict `mcq` question objects. */
export function apiQuestionsFromDrafts(questions: readonly QuestionDraft[]): ApiPaperQuestion[] {
  return questions.map((q, i) => {
    const label = `Question ${i + 1}`;
    if (q.kind !== "choice") {
      throw new Error(`${label}: only multiple-choice questions are supported on the new system.`);
    }
    const prompt = q.prompt.trim();
    if (!prompt) throw new Error(`${label} has no question written.`);
    if (prompt.length > API_PROMPT_MAX) {
      throw new Error(`${label} is too long. Keep it to ${API_PROMPT_MAX} characters.`);
    }
    const options = q.options.map((o) => o.trim());
    if (options.length < 2) throw new Error(`${label} needs at least 2 options.`);
    if (options.some((o) => !o)) throw new Error(`${label} has an empty option. Fill it in or remove it.`);
    const tooLong = options.find((o) => o.length > API_OPTION_MAX);
    if (tooLong) throw new Error(`${label}: keep each option to ${API_OPTION_MAX} characters or fewer.`);
    if (q.correctOption === null || q.correctOption < 0 || q.correctOption >= options.length) {
      throw new Error(`${label}: pick the correct option.`);
    }
    if (!Number.isInteger(q.points) || q.points < 1 || q.points > 1000) {
      throw new Error(`${label}: marks must be a whole number from 1 to 1000.`);
    }
    return {
      id: `q${i + 1}`,
      prompt,
      kind: "mcq",
      options,
      correct_answer: options[q.correctOption]!,
      points: q.points,
    };
  });
}

function mapPaper(
  p: ApiOnlineExamPaper,
  classById: ReadonlyMap<string, string>,
  subjectById: ReadonlyMap<string, string>,
): ExamPaperRow {
  const parsedMax = Number(p.max_score);
  return {
    id: p.id,
    kind: p.kind ?? "exam",
    title: p.title,
    instructions: p.instructions ?? "",
    classId: p.class_id,
    className: classById.get(p.class_id) ?? "—",
    subjectId: p.subject_id,
    subjectName: subjectById.get(p.subject_id) ?? "—",
    examId: p.assessment_id ?? null,
    examName: null,
    mode: p.mode ?? "online",
    filePath: null,
    fileName: null,
    // A null `opens_at` means "as soon as it is published" (and is what every paper made before migration 156 has): the opening time shown
    // is then the publication time, or the creation time of a draft, and `opensWhenPublished` says it was never set.
    opensAt: p.opens_at ?? p.published_at ?? p.created_at,
    opensWhenPublished: p.opens_at == null,
    closesAt: p.closes_at ?? null,
    durationMinutes: p.duration_minutes ?? null,
    hasBody: p.has_body ?? false,
    // null until the office publishes it (migration 110). Never the creation time: a new paper is a draft learners cannot see.
    publishedAt: p.published_at ?? null,
    resultsReleasedAt: null,
    questionCount: p.questions?.length ?? 0,
    attemptCount: 0,
    maxScore: Number.isFinite(parsedMax) && parsedMax > 0 ? parsedMax : null,
  };
}

/**
 * Lists the online exam papers of the school, resolving class and subject names. A person without the Academics area (a plain
 * teacher) gets the papers of the classes they teach from `GET /me/teaching/online-exam-papers`.
 */
export async function apiFetchExamPapers(tenantId: string): Promise<ExamPaperRow[]> {
  const schoolWide = await mayReadSchoolAcademics(tenantId);
  const [papers, classes, subjects] = await Promise.all([
    listAllPages(async (cursor) => {
      const r = schoolWide
        ? await apiClient().get("/v1/tenants/{tenantId}/online-exam-papers", { path: { tenantId }, query: { limit: API_PAGE_LIMIT, cursor }, tenantId })
        : await apiClient().get("/v1/tenants/{tenantId}/me/teaching/online-exam-papers", { path: { tenantId }, query: { limit: API_PAGE_LIMIT, cursor }, tenantId });
      return { items: r.papers, page: r.page };
    }),
    listClassesOrEmpty(tenantId),
    listApiSubjects(tenantId).catch(whenForbidden([])),
  ]);

  const classById = new Map(classes.map((c) => [c.id, c.name]));
  const subjectById = new Map(subjects.map((s) => [s.id, s.name]));
  return papers.map((p) => mapPaper(p, classById, subjectById));
}

const INSTRUCTIONS_MAX = 4000;
const BODY_MAX = 50000;
const DURATION_MAX = 600;

/**
 * The W2.12 fields of a paper the screen has, as the API takes them. `opensAt` and `closesAt` are ISO times (null: not set).
 * `body` is the typed text of a read-only paper; an online paper has none.
 */
export interface ApiPaperFields {
  kind?: PaperKind;
  mode?: PaperMode;
  instructions?: string;
  body?: string;
  opensAt?: string | null;
  closesAt?: string | null;
  /** Online papers only; null: no limit beyond the closing time. */
  durationMinutes?: number | null;
  /** The draft exam it counts towards (an assessment id); null or absent: none. */
  examId?: string | null;
}

/**
 * Why the fields of a paper cannot be saved together, in a sentence, or null. The same rules as the API's `checkPaperShape` and the CHECKs of
 * migration 156, so a person is told before a request goes out: a read-only paper needs its text and has no questions and no time allowed,
 * an online paper has no typed text, the paper closes after it opens, and the time allowed is 1 to 600 whole minutes.
 */
export function apiPaperFieldsProblem(f: {
  mode: PaperMode; instructions: string; body: string; opensAt: string | null; closesAt: string | null;
  durationMinutes: number | null; questionCount: number;
}): string | null {
  if (f.instructions.trim().length > INSTRUCTIONS_MAX) return `Keep the instructions to ${INSTRUCTIONS_MAX} characters or fewer.`;
  const body = f.body.trim();
  if (f.mode === "read") {
    if (!body) return "Type the paper in: a read-only paper needs its text.";
    if (body.length > BODY_MAX) return `The typed paper is too long. Keep it to ${BODY_MAX} characters or fewer.`;
    if (f.questionCount > 0) return "A read-only paper has no online questions. Remove them, or choose Sit it online.";
    if (f.durationMinutes !== null) return "The time allowed only applies to a paper sat online. Clear it, or choose Sit it online.";
  } else if (body) {
    return "Only a read-only paper has typed text. Clear it, or choose Read only.";
  }
  if (f.opensAt && Number.isNaN(Date.parse(f.opensAt))) return "Pick a real opening time.";
  if (f.closesAt && Number.isNaN(Date.parse(f.closesAt))) return "Pick a real closing time.";
  if (f.opensAt && f.closesAt && Date.parse(f.closesAt) <= Date.parse(f.opensAt)) return "The paper has to close after it opens.";
  if (f.durationMinutes !== null && (!Number.isInteger(f.durationMinutes) || f.durationMinutes < 1 || f.durationMinutes > DURATION_MAX)) {
    return `The time allowed must be a whole number of minutes, 1 to ${DURATION_MAX}.`;
  }
  return null;
}

/** Creates an online exam paper on apps/api and returns its id. Fields left at their default (an exam, sat online, nothing else) are not sent. */
export async function apiCreateOnlineExamPaper(
  tenantId: string,
  input: { classId: string; subjectId: string; title: string; maxScore: number; questions: QuestionDraft[] } & ApiPaperFields,
): Promise<string> {
  if (!input.classId) throw new Error("Pick the class.");
  if (!input.subjectId) throw new Error("Pick the subject.");
  const title = input.title.trim().replace(/\s+/g, " ");
  if (!title) throw new Error("Give the paper a title, e.g. Mid-term Mathematics Paper 1.");
  if (title.length > 160) throw new Error("Keep the title to 160 characters or fewer.");

  const mode: PaperMode = input.mode ?? "online";
  const problem = apiPaperFieldsProblem({
    mode, instructions: input.instructions ?? "", body: mode === "read" ? (input.body ?? "") : "", opensAt: input.opensAt ?? null,
    closesAt: input.closesAt ?? null, durationMinutes: input.durationMinutes ?? null, questionCount: input.questions.length,
  });
  if (problem) throw new Error(problem);

  // A read-only paper sends no questions at all.
  const apiQuestions = mode === "online" && input.questions.length > 0 ? apiQuestionsFromDrafts(input.questions) : null;
  const maxScore = apiQuestions ? apiQuestions.reduce((sum, q) => sum + q.points, 0) : input.maxScore;
  if (!Number.isFinite(maxScore) || maxScore <= 0 || maxScore > 10000) {
    throw new Error("Total marks must be greater than 0 and at most 10000.");
  }

  const body: components["schemas"]["PostOnlineExamPapersRequest"] = {
    class_id: input.classId,
    subject_id: input.subjectId,
    title,
    max_score: maxScore,
    questions: apiQuestions,
  };
  if (input.kind && input.kind !== "exam") body.kind = input.kind;
  if (mode === "read") {
    body.mode = "read";
    body.body = (input.body ?? "").trim();
  }
  const instructions = (input.instructions ?? "").trim();
  if (instructions) body.instructions = instructions;
  if (input.opensAt) body.opens_at = input.opensAt;
  if (input.closesAt) body.closes_at = input.closesAt;
  if (mode === "online" && input.durationMinutes != null) body.duration_minutes = input.durationMinutes;
  if (input.examId) body.assessment_id = input.examId;

  const res = await apiClient().post("/v1/tenants/{tenantId}/online-exam-papers", { path: { tenantId }, body, tenantId });
  return res.paper.id;
}

/**
 * The typed text of a read-only paper (`GET .../online-exam-papers/{paperId}`, for whoever may write the paper). No list carries it;
 * empty for an online paper. The questions and their answer keys are never in this read (finding exam-papers-9).
 */
export async function apiFetchPaperBody(paperId: string, tenantId: string = activeTenantId()): Promise<string> {
  const res = await apiClient().get("/v1/tenants/{tenantId}/online-exam-papers/{paperId}", { path: { tenantId, paperId }, tenantId });
  return res.paper.body ?? "";
}

/**
 * The exams a paper can count towards on the API: the DRAFT exams (an assessment of kind `exam`, not archived, marks not published) of this
 * class and subject in the school's CURRENT term, by title. That is the API's own rule for the link (`assertLinkable`): Supabase's list is
 * every exam of the term whatever the class. A person who may not read the Gradebook (a plain teacher: no Academics area) gets an empty list.
 */
export async function apiFetchLinkableExams(tenantId: string, classId: string, subjectId: string): Promise<{ id: string; name: string; outOf: number }[]> {
  if (!classId || !subjectId) return [];
  try {
    const term = (await listAcademicTerms(tenantId)).find((t) => t.is_current);
    if (!term) return [];
    const rows = await listAssessments(tenantId, { classId, termId: term.id });
    return rows
      .filter((a) => a.kind === "exam" && a.status === "draft" && !a.archived_at && a.subject_id === subjectId)
      .map((a) => ({ id: a.id, name: a.title, outOf: Number(a.max_score) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (err) {
    return whenForbidden([])(err);
  }
}

/**
 * Publishes a paper to the learners of its class (`POST .../publish`, `resource.academics.write`). Publishing again is safe: the
 * API keeps the first time. There is no way back (no unpublish endpoint), so the screen offers none.
 */
export async function apiPublishOnlineExamPaper(paperId: string, tenantId: string = activeTenantId()): Promise<void> {
  await apiClient().post("/v1/tenants/{tenantId}/online-exam-papers/{paperId}/publish", {
    path: { tenantId, paperId },
    tenantId,
  });
}

/** Why the API refused a change to a paper: a learner already started it (content is locked), or it is archived. */
export class ExamPaperChangeRefused extends Error {
  readonly reason: "started" | "archived";
  constructor(reason: "started" | "archived") {
    super(
      reason === "started"
        ? "A learner has already started this paper, so its total marks, its questions and whether it is sat online or read only can no longer change. Everything else, such as the title, instructions and times, still can."
        : "This paper has been archived, so it can't be changed.",
    );
    this.name = "ExamPaperChangeRefused";
    this.reason = reason;
  }
}

export interface OnlinePaperChanges extends ApiPaperFields {
  title?: string;
  /** The score ceiling. Ignored when `questions` is given: the ceiling is then the total of the questions' marks, as when creating. */
  maxScore?: number;
  /** Replaces EVERY question on the paper (the API takes the whole set). Must not be empty. */
  questions?: QuestionDraft[];
  /**
   * Switching to a read-only paper sends no questions and clears the time allowed (the API refuses a read-only paper with either);
   * switching to an online paper clears the typed text. The screen sets these two when it changes `mode`.
   */
  clearQuestions?: boolean;
}

/**
 * Edits an online paper (`PATCH .../{paperId}`, `resource.academics.write`, or an assigned teacher). Only the fields given are sent
 * (`null` clears an opening or closing time, the time allowed or the link). Giving `questions` replaces the whole set and sets the ceiling
 * to their total. Once any attempt exists the API refuses the ceiling, the questions and a change of `mode` with a 409; that comes back as
 * `ExamPaperChangeRefused("started")` (the title, instructions, window, time allowed and link are still accepted), and a 409 on an archived
 * paper as `ExamPaperChangeRefused("archived")`. Any other refusal (a link to an exam that is archived, published or of another term) passes
 * through with the API's own sentence. Nothing is sent when nothing is given.
 */
export async function apiUpdateOnlineExamPaper(
  tenantId: string,
  paperId: string,
  changes: OnlinePaperChanges,
): Promise<void> {
  const body: components["schemas"]["PatchOnlineExamPapersRequest"] = {};
  if (changes.title !== undefined) {
    const title = changes.title.trim().replace(/\s+/g, " ");
    if (!title) throw new Error("Give the paper a title, e.g. Mid-term Mathematics Paper 1.");
    if (title.length > 160) throw new Error("Keep the title to 160 characters or fewer.");
    body.title = title;
  }
  if (changes.questions !== undefined) {
    if (changes.questions.length === 0) throw new Error("Add at least one question, or keep the current questions.");
    const questions = apiQuestionsFromDrafts(changes.questions);
    const total = questions.reduce((sum, q) => sum + q.points, 0);
    if (!Number.isFinite(total) || total <= 0 || total > 10000) throw new Error("Total marks must be greater than 0 and at most 10000.");
    body.questions = questions;
    body.max_score = total;
  } else if (changes.clearQuestions) {
    body.questions = null;
    if (changes.maxScore !== undefined) body.max_score = checkedCeiling(changes.maxScore);
  } else if (changes.maxScore !== undefined) {
    body.max_score = checkedCeiling(changes.maxScore);
  }
  if (changes.kind !== undefined) body.kind = changes.kind;
  if (changes.mode !== undefined) body.mode = changes.mode;
  if (changes.instructions !== undefined) {
    if (changes.instructions.trim().length > INSTRUCTIONS_MAX) throw new Error(`Keep the instructions to ${INSTRUCTIONS_MAX} characters or fewer.`);
    body.instructions = changes.instructions.trim();
  }
  if (changes.body !== undefined) {
    if (changes.body.trim().length > BODY_MAX) throw new Error(`The typed paper is too long. Keep it to ${BODY_MAX} characters or fewer.`);
    if (changes.mode === "read" && !changes.body.trim()) throw new Error("Type the paper in: a read-only paper needs its text.");
    body.body = changes.body.trim();
  }
  if (changes.opensAt !== undefined) body.opens_at = changes.opensAt;
  if (changes.closesAt !== undefined) body.closes_at = changes.closesAt;
  if (changes.opensAt && changes.closesAt && Date.parse(changes.closesAt) <= Date.parse(changes.opensAt)) throw new Error("The paper has to close after it opens.");
  if (changes.durationMinutes !== undefined) {
    const d = changes.durationMinutes;
    if (d !== null && (!Number.isInteger(d) || d < 1 || d > DURATION_MAX)) throw new Error(`The time allowed must be a whole number of minutes, 1 to ${DURATION_MAX}.`);
    body.duration_minutes = d;
  }
  if (changes.examId !== undefined) body.assessment_id = changes.examId;
  if (Object.keys(body).length === 0) return;

  try {
    await apiClient().patch("/v1/tenants/{tenantId}/online-exam-papers/{paperId}", { path: { tenantId, paperId }, body, tenantId });
  } catch (err) {
    if (isApiError(err) && err.code === "conflict") {
      if (/attempt/i.test(err.message)) throw new ExamPaperChangeRefused("started");
      // The paper itself is archived ("Archived exam papers cannot be changed"); "That exam is archived" is about the linked exam and passes through.
      if (/^archived exam paper/i.test(err.message)) throw new ExamPaperChangeRefused("archived");
    }
    throw err;
  }
}

function checkedCeiling(maxScore: number): number {
  if (!Number.isFinite(maxScore) || maxScore <= 0 || maxScore > 10000) throw new Error("Total marks must be greater than 0 and at most 10000.");
  return maxScore;
}

/**
 * What changed between a saved paper and the editor's values, as the fields to send in a PATCH (only differences; the opening and closing
 * time and the time allowed compare as instants, so `08:00` typed again is no change). Switching `mode` carries what the API needs with it:
 * to read, the typed text and no time allowed and no questions; to online, no typed text. `savedBody` is the paper's text as read from
 * the by-id read (empty for an online paper).
 */
export function apiPaperFieldChanges(
  saved: Pick<ExamPaperRow, "kind" | "mode" | "instructions" | "opensAt" | "opensWhenPublished" | "closesAt" | "durationMinutes" | "examId">,
  savedBody: string,
  edited: { kind: PaperKind; mode: PaperMode; instructions: string; body: string; opensAt: string | null; closesAt: string | null; durationMinutes: number | null; examId: string | null },
): Pick<OnlinePaperChanges, "kind" | "mode" | "instructions" | "body" | "opensAt" | "closesAt" | "durationMinutes" | "examId" | "clearQuestions"> {
  const out: ReturnType<typeof apiPaperFieldChanges> = {};
  const instant = (iso: string | null) => (iso ? new Date(iso).getTime() : null);
  if (edited.kind !== saved.kind) out.kind = edited.kind;
  if (edited.instructions.trim() !== saved.instructions.trim()) out.instructions = edited.instructions;
  const savedOpens = saved.opensWhenPublished ? null : saved.opensAt;
  if (instant(edited.opensAt) !== instant(savedOpens)) out.opensAt = edited.opensAt;
  if (instant(edited.closesAt) !== instant(saved.closesAt)) out.closesAt = edited.closesAt;
  const duration = edited.mode === "online" ? edited.durationMinutes : null;
  if (duration !== saved.durationMinutes) out.durationMinutes = duration;
  if (edited.examId !== saved.examId) out.examId = edited.examId;
  if (edited.mode !== saved.mode) {
    out.mode = edited.mode;
    if (edited.mode === "read") {
      out.body = edited.body;
      out.clearQuestions = true;
    } else {
      out.body = "";
    }
  } else if (edited.mode === "read" && edited.body.trim() !== savedBody.trim()) {
    out.body = edited.body;
  }
  return out;
}

/**
 * Archives a paper (`POST .../{paperId}/archive`, `resource.academics.write`): the row is kept but leaves the school, teacher and
 * learner lists, and it can no longer be published, changed or started. A learner already part-way through can still finish.
 * One way and idempotent; there is no restore route.
 */
export async function apiArchiveOnlineExamPaper(paperId: string, tenantId: string = activeTenantId()): Promise<void> {
  await apiClient().post("/v1/tenants/{tenantId}/online-exam-papers/{paperId}/archive", {
    path: { tenantId, paperId },
    tenantId,
    idempotencyKey: newIdempotencyKey(),
  });
}

/** All active classes of a school as `{ id, name }` options, ordered by name. */
export async function apiFetchSchoolClassOptions(tenantId: string): Promise<{ id: string; name: string }[]> {
  const classes = await listClassesOrEmpty(tenantId);
  return classes
    .map((c) => ({ id: c.id, name: c.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** All active subjects of a school as `{ id, name }` options, ordered by name. */
export async function apiFetchSchoolSubjectOptions(tenantId: string): Promise<{ id: string; name: string }[]> {
  const subjects = await listApiSubjects(tenantId).catch(whenForbidden([]));
  return subjects
    .map((s) => ({ id: s.id, name: s.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Active learner headcounts per class id on apps/api. A person who may not read the learner list (a plain teacher) counts the learners
 * of the classes they teach from `GET /me/teaching/learners`, which already lists only active learners of active memberships.
 */
export async function apiFetchClassSizes(classIds: string[]): Promise<Record<string, number>> {
  if (classIds.length === 0) return {};
  const tenantId = activeTenantId();
  const wanted = new Set(classIds);
  const counts: Record<string, number> = Object.fromEntries(classIds.map((id) => [id, 0]));

  if (!(await permissionCodes(tenantId)).includes("resource.learner.read")) {
    const seen = new Set<string>();
    for (const l of await teachingLearners(tenantId)) {
      if (!wanted.has(l.class_id) || seen.has(`${l.class_id}:${l.learner_id}`)) continue;
      seen.add(`${l.class_id}:${l.learner_id}`);
      counts[l.class_id] = (counts[l.class_id] ?? 0) + 1;
    }
    return counts;
  }

  const [memberships, activeLearners] = await Promise.all([
    listMembershipsOrEmpty(tenantId),
    listActiveLearnerIds(tenantId),
  ]);

  for (const m of memberships) {
    if (!wanted.has(m.class_id)) continue;
    if (activeLearners && !activeLearners.has(m.learner_id)) continue;
    counts[m.class_id] = (counts[m.class_id] ?? 0) + 1;
  }
  return counts;
}

/** `"classId:subjectId"` pairs this signed-in teacher is assigned to teach, via `GET /staff/me`. */
export async function apiFetchMyTeachingPairs(tenantId?: string): Promise<Set<string>> {
  const tid = tenantId ?? activeTenantId();
  const myStaffId = await apiMyStaffId(tid);
  if (!myStaffId) return new Set();
  const assignments = await apiListTeachingAssignments(tid).catch(whenRefused([]));
  return new Set(
    assignments
      .filter((a) => a.staff_member_id === myStaffId && a.active)
      .map((a) => `${a.class_id}:${a.subject_id}`),
  );
}

// ---------------------------------------------------------------- W2.13 scripts, marking, release, override, gradebook

export interface ApiExamAttemptRow {
  id: string;
  learner_id: string;
  learner_name: string;
  admission_no: string;
  status: string;
  started_at: string;
  submitted_at: string | null;
  answers: Record<string, string>;
  auto_score: number | null;
  manual_marks: Record<string, number>;
  feedback: Record<string, string>;
  final_score: number | null;
  marked_at: string | null;
  extended_until: string | null;
  excused: boolean;
  excuse_reason: string | null;
  sent_to_gradebook_at: string | null;
}

export async function apiListExamAttempts(paperId: string, tenantId: string = activeTenantId()) {
  return apiClient().get("/v1/tenants/{tenantId}/online-exam-papers/{paperId}/attempts", {
    path: { tenantId, paperId },
    tenantId,
  });
}

export async function apiMarkExamAttempt(
  attemptId: string,
  input: { manual_marks?: Record<string, number>; feedback?: Record<string, string>; final_score: number },
  tenantId: string = activeTenantId(),
) {
  return apiClient().post("/v1/tenants/{tenantId}/online-exam-attempts/{attemptId}/mark", {
    path: { tenantId, attemptId },
    tenantId,
    body: input,
  });
}

export async function apiReleaseExamResults(paperId: string, tenantId: string = activeTenantId()) {
  return apiClient().post("/v1/tenants/{tenantId}/online-exam-papers/{paperId}/release", {
    path: { tenantId, paperId },
    tenantId,
  });
}

export async function apiOverrideExamAttempt(
  paperId: string,
  attemptId: string,
  input: { extended_until?: string | null; excused?: boolean; excuse_reason?: string | null },
  tenantId: string = activeTenantId(),
) {
  return apiClient().post("/v1/tenants/{tenantId}/online-exam-papers/{paperId}/attempts/{attemptId}/override", {
    path: { tenantId, paperId, attemptId },
    tenantId,
    body: input,
  });
}

export async function apiSendExamToGradebook(paperId: string, tenantId: string = activeTenantId()) {
  return apiClient().post("/v1/tenants/{tenantId}/online-exam-papers/{paperId}/send-to-gradebook", {
    path: { tenantId, paperId },
    tenantId,
  });
}

export async function apiFetchChildOnlineExams(learnerId: string, tenantId: string = activeTenantId()) {
  return apiClient().get("/v1/tenants/{tenantId}/me/children/{learnerId}/online-exams", {
    path: { tenantId, learnerId },
    tenantId,
  });
}
