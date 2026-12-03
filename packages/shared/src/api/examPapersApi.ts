import type { ExamPaperRow, QuestionDraft } from "../examPapers";
import { teachingLearners } from "./attendanceApi";
import { apiClient } from "./client";
import { newIdempotencyKey } from "../queue";
import { isApiError } from "./errors";
import { listClassesOrEmpty, listMembershipsOrEmpty } from "./feesApi";
import { API_PAGE_LIMIT, listAllPages } from "./paging";
import { activeTenantId } from "./peopleApi";
import type { components } from "./schema";
import { permissionCodes } from "./sessionApi";
import { listActiveLearnerIds, listApiSubjects } from "./setupApi";
import { apiListTeachingAssignments, apiMyStaffId, mayReadSchoolAcademics, whenRefused } from "./teachingLookups";

/**
 * Online exam papers on apps/api: the API side of `examPapers.ts`, plus the school class/subject/size
 * lookups used by `ExamPapers`.
 *
 * Differences from Supabase, handled here rather than in the screens:
 *  - `GET /online-exam-papers` returns `{ id, tenantId, class_id, subject_id, title, max_score, created_at, published_at }`
 *    (and `questions` when returned). There is no read-only PDF/typed mode, open/close window, duration,
 *    edit, delete, unpublish, or attempt/scripts listing endpoint.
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
    kind: "exam",
    title: p.title,
    instructions: "",
    classId: p.class_id,
    className: classById.get(p.class_id) ?? "—",
    subjectId: p.subject_id,
    subjectName: subjectById.get(p.subject_id) ?? "—",
    examId: null,
    examName: null,
    mode: "online",
    filePath: null,
    fileName: null,
    opensAt: p.created_at,
    closesAt: null,
    durationMinutes: null,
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

/** Creates an online exam paper on apps/api and returns its id. */
export async function apiCreateOnlineExamPaper(
  tenantId: string,
  input: { classId: string; subjectId: string; title: string; maxScore: number; questions: QuestionDraft[] },
): Promise<string> {
  if (!input.classId) throw new Error("Pick the class.");
  if (!input.subjectId) throw new Error("Pick the subject.");
  const title = input.title.trim().replace(/\s+/g, " ");
  if (!title) throw new Error("Give the paper a title, e.g. Mid-term Mathematics Paper 1.");
  if (title.length > 160) throw new Error("Keep the title to 160 characters or fewer.");

  const apiQuestions = input.questions.length > 0 ? apiQuestionsFromDrafts(input.questions) : null;
  const maxScore = apiQuestions ? apiQuestions.reduce((sum, q) => sum + q.points, 0) : input.maxScore;
  if (!Number.isFinite(maxScore) || maxScore <= 0 || maxScore > 10000) {
    throw new Error("Total marks must be greater than 0 and at most 10000.");
  }

  const res = await apiClient().post("/v1/tenants/{tenantId}/online-exam-papers", {
    path: { tenantId },
    body: {
      class_id: input.classId,
      subject_id: input.subjectId,
      title,
      max_score: maxScore,
      questions: apiQuestions,
    },
    tenantId,
  });
  return res.paper.id;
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
        ? "A learner has already started this paper, so its total marks and questions can no longer change. The title can."
        : "This paper has been archived, so it can't be changed.",
    );
    this.name = "ExamPaperChangeRefused";
    this.reason = reason;
  }
}

export interface OnlinePaperChanges {
  title?: string;
  /** The score ceiling. Ignored when `questions` is given: the ceiling is then the total of the questions' marks, as when creating. */
  maxScore?: number;
  /** Replaces EVERY question on the paper (the API takes the whole set). Must not be empty. */
  questions?: QuestionDraft[];
}

/**
 * Edits an online paper (`PATCH .../{paperId}`, `resource.academics.write`). Only the fields given are sent. Giving `questions`
 * replaces the whole set and sets the ceiling to their total. Once any attempt exists the API refuses the ceiling and the questions
 * with a 409; that comes back as `ExamPaperChangeRefused("started")` (the title alone is still accepted), and a 409 on an archived
 * paper as `ExamPaperChangeRefused("archived")`. Nothing is sent when nothing is given.
 */
export async function apiUpdateOnlineExamPaper(
  tenantId: string,
  paperId: string,
  changes: OnlinePaperChanges,
): Promise<void> {
  const body: { title?: string; max_score?: number; questions?: ApiPaperQuestion[] } = {};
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
  } else if (changes.maxScore !== undefined) {
    if (!Number.isFinite(changes.maxScore) || changes.maxScore <= 0 || changes.maxScore > 10000) {
      throw new Error("Total marks must be greater than 0 and at most 10000.");
    }
    body.max_score = changes.maxScore;
  }
  if (Object.keys(body).length === 0) return;

  try {
    await apiClient().patch("/v1/tenants/{tenantId}/online-exam-papers/{paperId}", { path: { tenantId, paperId }, body, tenantId });
  } catch (err) {
    if (isApiError(err) && err.code === "conflict") {
      if (/attempt/i.test(err.message)) throw new ExamPaperChangeRefused("started");
      if (/archived/i.test(err.message)) throw new ExamPaperChangeRefused("archived");
    }
    throw err;
  }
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
