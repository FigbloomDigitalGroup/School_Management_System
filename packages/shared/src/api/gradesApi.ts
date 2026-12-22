import { NotOnApiError, type GradesAccess } from "../capabilities";
import type { MarkAbsence } from "../examExtensions";
import type { Exam, Subject } from "../types";
import { apiClient } from "./client";
import { isApiError, userMessage } from "./errors";
import { API_PAGE_LIMIT, listAllPages } from "./paging";
import { settlePool, type Settled } from "./pool";
import type { components } from "./schema";
import { newIdempotencyKey } from "../queue";
import { permissionCodes } from "./sessionApi";
import { listAcademicTerms, listApiSubjects, listClasses, subjectFromApi } from "./setupApi";
import { apiMyStaffId } from "./teachingLookups";

/**
 * Exams and marks on apps/api (the grades slice): the API side of exams.ts and the marks functions of teacherData.ts.
 *
 * The API's model differs from what the screens expect, and the differences are handled here, not in the screens:
 *  - An exam is a name for the term ("Mock 1"). The API has no such record: it has an ASSESSMENT for each class and subject, with
 *    a title, a kind, a `max_score` and a status (draft, published, closed). So an exam here is every assessment of kind "exam"
 *    that has the same title in a term, and its id is `<termId>|<title>`. Making an exam makes one assessment for every class and
 *    subject that has a teacher.
 *  - The paper's total is the assessment's `max_score`, not a fixed 100.
 *  - Publishing is final and needs the Academics area; a published paper's marks are locked (a recorded correction is the only
 *    change). So "Withdraw results" does not exist, and a teacher who only has their classes can save marks but not publish.
 *  - A mark is a number, or (W2.14) no score with a reason: `absence` "missed" or "excused", never a 0. A blank score is saved as
 *    "missed"; a learner already recorded as missed or excused is left as they are.
 *  - There is no bulk write: marks are sent a few at a time, and a failure says how many were saved.
 *  - Renaming and archiving an exam (W1.5, migration 129) each work on one assessment, so an exam (a title in a term) is changed with
 *    one call per paper, a few at a time. Both are idempotent in effect, so a run that stopped part way is finished by running it
 *    again: the answer says how many papers went through. There is no DELETE: archiving keeps the papers and their marks, takes the
 *    exam off every active list and off families' results, and refuses further mark changes; report cards already published keep
 *    their snapshot. Only assessments of kind "exam" are touched. There is no restore.
 *  - An assessment carries its number of stored marks (`marks_entered`), so an exam's mark count is the sum over its papers.
 */

type ApiAssessment = components["schemas"]["Assessment"];
type ApiMark = components["schemas"]["Mark"];

/** Marks sent at once (the API has no bulk write; the same limit as registers). */
export const MARK_WRITE_CONCURRENCY = 4;

function tenantIdOrThrow(tenantId?: string): string {
  const id = tenantId ?? apiClient().activeTenant();
  if (!id) throw new Error("No active school selected.");
  return id;
}

// ---------------------------------------------------------------- an exam is a title in a term

export function examIdOf(termId: string, title: string): string {
  return `${termId}|${title}`;
}

export function parseExamId(examId: string): { termId: string; title: string } {
  const at = examId.indexOf("|");
  if (at <= 0) throw new Error("That exam is not one of this school's exams.");
  return { termId: examId.slice(0, at), title: examId.slice(at + 1) };
}

const sameTitle = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The numbers of an assessment's decimal text. */
export const numberOf = (text: string): number => Number(text);

export async function listAssessments(tenantId: string, query: { classId?: string; termId?: string }): Promise<ApiAssessment[]> {
  return listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/assessments", {
      path: { tenantId }, query: { ...query, limit: API_PAGE_LIMIT, cursor }, tenantId,
    });
    return { items: r.assessments, page: r.page };
  });
}

export async function listMarksOf(tenantId: string, assessmentId: string): Promise<ApiMark[]> {
  return listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/assessments/{assessmentId}/marks", {
      path: { tenantId, assessmentId }, query: { limit: API_PAGE_LIMIT, cursor }, tenantId,
    });
    return { items: r.marks, page: r.page };
  });
}

/** The assessments of kind "exam", in the order they were made. */
export function examPapersOf(rows: readonly ApiAssessment[]): ApiAssessment[] {
  return rows.filter((a) => a.kind === "exam").sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
}

interface ExamGroup { termId: string; name: string; papers: ApiAssessment[] }

/** The exams the papers make up: one per term and title (ignoring case and edge spaces), by name. */
export function groupExams(rows: readonly ApiAssessment[]): ExamGroup[] {
  const groups = new Map<string, ExamGroup>();
  for (const a of examPapersOf(rows)) {
    const key = `${a.term_id}|${a.title.trim().toLowerCase()}`;
    const g = groups.get(key) ?? { termId: a.term_id, name: a.title, papers: [] };
    g.papers.push(a);
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
}

const earliest = (dates: (string | null)[]): string | null => {
  const present = dates.filter((d): d is string => !!d).sort();
  return present[0] ?? null;
};

export function examFromGroup(tenantId: string, g: ExamGroup): Exam {
  return {
    id: examIdOf(g.termId, g.name), tenant_id: tenantId, term_id: g.termId, name: g.name,
    out_of: numberOf(g.papers[0]!.max_score), published_at: earliest(g.papers.map((p) => p.published_at)),
  };
}

/** The term's exams, for the Gradebook's picker. A teacher reads only the papers of the classes they teach. */
export async function apiFetchExamsForTerm(termId: string, tenantId?: string): Promise<Exam[]> {
  const tid = tenantIdOrThrow(tenantId);
  return groupExams(await listAssessments(tid, { termId })).map((g) => examFromGroup(tid, g));
}

/** An exam as the Exams page lists it. `marksEntered` is the stored marks of all its papers added up. */
export interface ApiExamSummary {
  id: string;
  name: string;
  outOf: number;
  marksEntered: number;
  resultsOut: number;
  /** Papers set: one per class and subject. */
  papers: number;
}

export async function apiFetchExamSummaries(termId: string, tenantId?: string): Promise<ApiExamSummary[]> {
  const tid = tenantIdOrThrow(tenantId);
  return groupExams(await listAssessments(tid, { termId })).map((g) => ({
    id: examIdOf(g.termId, g.name),
    name: g.name,
    outOf: numberOf(g.papers[0]!.max_score),
    marksEntered: g.papers.reduce((sum, p) => sum + p.marks_entered, 0),
    resultsOut: g.papers.filter((p) => p.status !== "draft").length,
    papers: g.papers.length,
  }));
}

// ---------------------------------------------------------------- making an exam

/** Every class of the term's year and subject that has a teacher: the papers an exam is made of. */
async function papersToSet(tenantId: string, termId: string): Promise<{ classId: string; subjectId: string }[]> {
  const terms = await listAcademicTerms(tenantId);
  const term = terms.find((t) => t.id === termId);
  if (!term) throw new Error("That term is not one of this school's terms.");
  const [classes, assignments] = await Promise.all([
    listClasses(tenantId, term.academic_year_id),
    listAllPages(async (cursor) => {
      const r = await apiClient().get("/v1/tenants/{tenantId}/teaching-assignments", {
        path: { tenantId }, query: { active: true, limit: API_PAGE_LIMIT, cursor }, tenantId,
      });
      return { items: r.assignments, page: r.page };
    }),
  ]);
  const inYear = new Set(classes.map((c) => c.id));
  const seen = new Set<string>();
  const out: { classId: string; subjectId: string }[] = [];
  for (const a of assignments) {
    const key = `${a.class_id}|${a.subject_id}`;
    if (!a.active || !inYear.has(a.class_id) || seen.has(key)) continue;
    seen.add(key);
    out.push({ classId: a.class_id, subjectId: a.subject_id });
  }
  return out;
}

export interface SetUpResult { made: number; alreadyThere: number }

/**
 * Makes the exam's papers: one for each class and subject that has a teacher and has no paper of this title yet. Running it again
 * for the same title makes only the missing ones (a subject given a teacher after the exam was made).
 */
export async function apiSetUpExam(termId: string, name: string, outOf: number, tenantId?: string): Promise<SetUpResult> {
  const tid = tenantIdOrThrow(tenantId);
  const [wanted, existing] = await Promise.all([papersToSet(tid, termId), listAssessments(tid, { termId })]);
  if (wanted.length === 0) {
    throw new Error("No class has a subject teacher yet. An exam is set for each class and subject that has one: give the subjects teachers in Classes first.");
  }
  const have = new Set(examPapersOf(existing).filter((a) => sameTitle(a.title, name)).map((a) => `${a.class_id}|${a.subject_id}`));
  const todo = wanted.filter((w) => !have.has(`${w.classId}|${w.subjectId}`));
  if (todo.length === 0) return { made: 0, alreadyThere: wanted.length };

  const settled = await settlePool(todo, MARK_WRITE_CONCURRENCY, async (w) => {
    await apiClient().post("/v1/tenants/{tenantId}/assessments", {
      path: { tenantId: tid },
      body: { class_id: w.classId, subject_id: w.subjectId, term_id: termId, title: name, kind: "exam", max_score: outOf },
      tenantId: tid,
    });
  });
  const failed = settled.filter((s): s is { ok: false; error: unknown } => !s.ok);
  const made = todo.length - failed.length;
  if (failed.length === 0) return { made, alreadyThere: wanted.length - todo.length };
  const detail = userMessage(failed[0]!.error);
  if (made === 0) throw new Error(detail);
  throw new Error(`Set up ${made} of ${todo.length} papers (${failed.length} failed: ${detail}). Use "Add new class subjects" to finish.`);
}

/** The papers of the exam that the school has not made yet, for "Add new class subjects". */
export function apiTopUpExam(examId: string, outOf: number, tenantId?: string): Promise<SetUpResult> {
  const { termId, title } = parseExamId(examId);
  return apiSetUpExam(termId, title, outOf, tenantId);
}

// ---------------------------------------------------------------- renaming and archiving an exam

const paperKey = (a: ApiAssessment) => `${a.class_id}|${a.subject_id}`;

/** The papers of one exam (the active ones: the API does not list archived papers), and every exam paper of its term. */
async function activePapersOf(tid: string, examId: string): Promise<{ papers: ApiAssessment[]; termPapers: ApiAssessment[]; title: string }> {
  const { termId, title } = parseExamId(examId);
  const termPapers = examPapersOf(await listAssessments(tid, { termId }));
  return { papers: termPapers.filter((a) => sameTitle(a.title, title)), termPapers, title };
}

/**
 * What a change to an exam's papers came to. Nothing done at all is thrown as the API's sentence. Some done and some not comes back,
 * so the screen can say how many went through (running the same change again finishes the rest).
 */
function changeResult(total: number, settled: Settled<void>[]): PaperActionResult {
  const failed = settled.filter((s): s is { ok: false; error: unknown } => !s.ok);
  const firstError = failed[0] ? userMessage(failed[0].error) : null;
  if (failed.length > 0 && failed.length === total) throw new Error(firstError ?? "The change was refused.");
  return { done: total - failed.length, failed: failed.length, firstError };
}

/**
 * Renames an exam: every one of its papers gets the new title (`PATCH .../assessments/{id}`, Academics write), a few at a time.
 * Refused before any call when another exam of the term already has the name for one of the same classes and subjects. Another exam
 * of that name with different classes and subjects is the rest of a rename that stopped part way, and the two halves join. Papers that
 * already carry the exact new title are not sent again, so pressing Rename again after a partial failure sends only what is left.
 */
export async function apiRenameExam(examId: string, name: string, tenantId?: string): Promise<PaperActionResult> {
  const tid = tenantIdOrThrow(tenantId);
  const next = name.trim().replace(/\s+/g, " ");
  if (!next) throw new Error("Give the exam a name, e.g. Mock 1 or End of Term 3.");
  const { papers, termPapers, title } = await activePapersOf(tid, examId);
  if (papers.length === 0) throw new Error(`"${title}" is no longer an exam of this term (it may have been archived). Reload the page.`);
  const mine = new Set(papers.map(paperKey));
  if (termPapers.some((a) => sameTitle(a.title, next) && !sameTitle(a.title, title) && mine.has(paperKey(a)))) {
    throw new Error(`This term already has an exam called "${next}".`);
  }
  const todo = papers.filter((p) => p.title !== next);
  const settled = await settlePool(todo, MARK_WRITE_CONCURRENCY, async (p) => {
    await apiClient().patch("/v1/tenants/{tenantId}/assessments/{assessmentId}", {
      path: { tenantId: tid, assessmentId: p.id }, body: { title: next }, tenantId: tid,
    });
  });
  const res = changeResult(todo.length, settled);
  return { ...res, done: res.done + (papers.length - todo.length) };
}

/**
 * Archives an exam (what "Delete" does, owner decision N10): every one of its papers is archived (`POST .../assessments/{id}/archive`,
 * Academics write, idempotent), a few at a time. Marks and published report cards are kept; the exam leaves every active list and
 * families' results, and takes no more marks. An exam with no active paper is already archived: nothing is sent.
 */
export async function apiArchiveExam(examId: string, tenantId?: string): Promise<PaperActionResult> {
  const tid = tenantIdOrThrow(tenantId);
  const { papers } = await activePapersOf(tid, examId);
  const settled = await settlePool(papers, MARK_WRITE_CONCURRENCY, async (p) => {
    await apiClient().post("/v1/tenants/{tenantId}/assessments/{assessmentId}/archive", {
      path: { tenantId: tid, assessmentId: p.id }, tenantId: tid, idempotencyKey: newIdempotencyKey(),
    });
  });
  return changeResult(papers.length, settled);
}

// ---------------------------------------------------------------- the Exams page: papers, publish, close

export interface ExamSetPaper {
  id: string;
  classId: string;
  className: string;
  subjectId: string;
  subjectName: string;
  status: "draft" | "published" | "closed";
  outOf: number;
  publishedAt: string | null;
}

export async function apiFetchExamPapers(examId: string, tenantId?: string): Promise<ExamSetPaper[]> {
  const tid = tenantIdOrThrow(tenantId);
  const { termId, title } = parseExamId(examId);
  const [rows, classes, subjects] = await Promise.all([listAssessments(tid, { termId }), listClasses(tid), listApiSubjects(tid, { includeArchived: true })]); // archived subjects too: a paper keeps its subject's name
  const className = new Map(classes.map((c) => [c.id, c.name]));
  const subjectName = new Map(subjects.map((s) => [s.id, s.name]));
  return examPapersOf(rows)
    .filter((a) => sameTitle(a.title, title))
    .map((a) => ({
      id: a.id, classId: a.class_id, className: className.get(a.class_id) ?? "Class", subjectId: a.subject_id,
      subjectName: subjectName.get(a.subject_id) ?? "Subject", status: a.status, outOf: numberOf(a.max_score), publishedAt: a.published_at,
    }))
    .sort((a, b) => a.className.localeCompare(b.className) || a.subjectName.localeCompare(b.subjectName));
}

/** How many marks each paper has (one read each, a few at once). A paper that could not be read is left out. */
export async function apiCountPaperMarks(paperIds: readonly string[], tenantId?: string): Promise<Map<string, number>> {
  const tid = tenantIdOrThrow(tenantId);
  const settled = await settlePool(paperIds, MARK_WRITE_CONCURRENCY, async (id) => (await listMarksOf(tid, id)).length);
  const out = new Map<string, number>();
  settled.forEach((s, i) => { if (s.ok) out.set(paperIds[i]!, s.value); });
  return out;
}

export interface PaperActionResult { done: number; failed: number; firstError: string | null }

/** Publishes or closes papers, a few at once. Every paper is tried; the answer says how many were done. */
export async function apiPaperAction(action: "publish" | "close", paperIds: readonly string[], tenantId?: string): Promise<PaperActionResult> {
  const tid = tenantIdOrThrow(tenantId);
  const settled = await settlePool(paperIds, MARK_WRITE_CONCURRENCY, async (assessmentId) => {
    if (action === "publish") await apiClient().post("/v1/tenants/{tenantId}/assessments/{assessmentId}/publish", { path: { tenantId: tid, assessmentId }, tenantId: tid });
    else await apiClient().post("/v1/tenants/{tenantId}/assessments/{assessmentId}/close", { path: { tenantId: tid, assessmentId }, tenantId: tid });
  });
  const failed = settled.filter((s): s is { ok: false; error: unknown } => !s.ok);
  return { done: paperIds.length - failed.length, failed: failed.length, firstError: failed[0] ? userMessage(failed[0].error) : null };
}

// ---------------------------------------------------------------- the Gradebook

/** What the signed-in person may do with grades (see GradesAccess). */
export async function apiFetchGradesAccess(tenantId?: string): Promise<GradesAccess> {
  const tid = tenantIdOrThrow(tenantId);
  let codes: string[];
  try {
    codes = await permissionCodes(tid);
  } catch (err) {
    if (isApiError(err) && err.code === "forbidden") return { gradebook: false, gradebookReason: GRADEBOOK_REFUSED, publish: false };
    throw err;
  }
  const may = (code: string) => codes.includes(code);
  // The school-wide reads (Academics and People areas), or a teacher's own classes: a teacher with no admin area reads their classes' terms,
  // assessments and marks, and the names of their learners (`/me/teaching/learners`), and may save marks as a class assessor. Publishing stays
  // with an Academics writer.
  const gradebook = (may("resource.academics.read") && may("resource.learner.read")) || may("resource.teaching.read");
  return { gradebook, gradebookReason: gradebook ? null : GRADEBOOK_REFUSED, publish: may("resource.academics.write") };
}

export const GRADEBOOK_REFUSED =
  "The new system does not let you read this school's terms, subjects and learners with the access you have, so the Gradebook cannot open for you yet. Ask the school office to give you the Academics and People areas.";

/**
 * The staff id of the person `teacherUserId`. Someone who may read the staff list finds them there; anyone else (a plain teacher) reads
 * their own record (`GET /staff/me`, open to every member), decided from their permissions so no read is made only to be refused.
 */
async function staffIdOf(tenantId: string, teacherUserId: string): Promise<string | null> {
  if ((await permissionCodes(tenantId)).includes("resource.staff.read")) {
    try {
      const staff = await listAllPages(async (cursor) => {
        const r = await apiClient().get("/v1/tenants/{tenantId}/staff", { path: { tenantId }, query: { active: true, limit: API_PAGE_LIMIT, cursor }, tenantId });
        return { items: r.staff, page: r.page };
      });
      return staff.find((s) => s.userId === teacherUserId)?.id ?? null;
    } catch (err) {
      if (!(isApiError(err) && err.code === "forbidden")) throw err;
    }
  }
  return apiMyStaffId(tenantId);
}

/** The subjects this teacher teaches in one class: their own teaching assignments there. A person with no linked staff record has none. */
export async function apiFetchTeacherSubjectsForClass(teacherUserId: string, classId: string, tenantId?: string): Promise<Subject[]> {
  const tid = tenantIdOrThrow(tenantId);
  const mineId = await staffIdOf(tid, teacherUserId);
  if (!mineId) return [];
  const [assignments, subjects] = await Promise.all([
    listAllPages(async (cursor) => {
      const r = await apiClient().get("/v1/tenants/{tenantId}/teaching-assignments", {
        path: { tenantId: tid }, query: { classId, staffMemberId: mineId, active: true, limit: API_PAGE_LIMIT, cursor }, tenantId: tid,
      });
      return { items: r.assignments, page: r.page };
    }),
    listApiSubjects(tid),
  ]);
  const mineIds = new Set(assignments.filter((a) => a.class_id === classId && a.staff_member_id === mineId && a.active).map((a) => a.subject_id));
  return subjects.filter((s) => mineIds.has(s.id)).map((s) => subjectFromApi(s, tid)).sort((a, b) => a.name.localeCompare(b.name));
}

/** The paper of one exam for one class and subject. Throws a sentence the Gradebook shows when there is none. */
async function paperFor(tenantId: string, examId: string, classId: string, subjectId: string): Promise<ApiAssessment> {
  const { termId, title } = parseExamId(examId);
  const rows = await listAssessments(tenantId, { classId, termId });
  const paper = examPapersOf(rows).find((a) => a.subject_id === subjectId && sameTitle(a.title, title));
  if (!paper) throw new Error(`There is no "${title}" paper for this class and subject yet, or the exam was archived. The school office adds papers in Exams ("Add new class subjects").`);
  return paper;
}

/** Which subjects of the exam are out (published or closed) for the class. */
export async function apiFetchPublishedSubjects(examId: string, classId: string, tenantId?: string): Promise<Set<string>> {
  const tid = tenantIdOrThrow(tenantId);
  const { termId, title } = parseExamId(examId);
  const rows = await listAssessments(tid, { classId, termId });
  return new Set(examPapersOf(rows).filter((a) => sameTitle(a.title, title) && a.status !== "draft").map((a) => a.subject_id));
}

export async function apiFetchMarksForExamSubject(
  examId: string, subjectId: string, studentIds: string[], classId: string | undefined, tenantId?: string,
): Promise<Record<string, number | null>> {
  if (!studentIds.length) return {};
  if (!classId) throw new Error("Pick a class first.");
  const tid = tenantIdOrThrow(tenantId);
  const paper = await paperFor(tid, examId, classId, subjectId);
  const wanted = new Set(studentIds);
  const out: Record<string, number | null> = {};
  for (const m of await listMarksOf(tid, paper.id)) if (wanted.has(m.learner_id)) out[m.learner_id] = m.score === null ? null : numberOf(m.score);
  return out;
}

/**
 * Learners recorded as missed or excused on one subject of an exam (W2.14), keyed by learner: the API side of `fetchMarkAbsences`. It only
 * labels the "abs" the Gradebook already shows, so with no class to look in it answers none instead of refusing.
 */
export async function apiFetchMarkAbsences(
  examId: string, subjectId: string, studentIds: string[], classId: string | undefined, tenantId?: string,
): Promise<Record<string, MarkAbsence>> {
  if (!studentIds.length || !classId) return {};
  const tid = tenantIdOrThrow(tenantId);
  const paper = await paperFor(tid, examId, classId, subjectId);
  const wanted = new Set(studentIds);
  const out: Record<string, MarkAbsence> = {};
  for (const m of await listMarksOf(tid, paper.id)) if (m.absence && wanted.has(m.learner_id)) out[m.learner_id] = m.absence;
  return out;
}

export interface ApiMarkRow { student_id: string; exam_id: string; subject_id: string; score: number | null }

/**
 * Saves a class's marks for one subject of an exam, as a draft. Marks that have not changed are not sent, and a published paper is locked
 * (refused before anything is written). A blank score ("abs") is a learner who missed the paper: it is saved as `absence: "missed"`, never
 * as a 0, over a saved mark too. A learner already recorded as missed or excused keeps that record (an excused learner stays excused).
 * The writes go a few at a time; if some fail, the sentence says how many were saved.
 */
export async function apiSaveExamMarks(rows: readonly ApiMarkRow[], classId: string | undefined, tenantId?: string): Promise<void> {
  if (!rows.length) return;
  if (!classId) throw new Error("Pick a class first.");
  const tid = tenantIdOrThrow(tenantId);
  const first = rows[0]!;
  const paper = await paperFor(tid, first.exam_id, classId, first.subject_id);
  if (paper.status !== "draft") throw new Error("These marks are published, and published marks are final on the new system.");
  const existing = new Map((await listMarksOf(tid, paper.id)).map((m) => [m.learner_id, m]));
  const max = numberOf(paper.max_score);

  const writes: { learnerId: string; score: number | null; rowVersion: number | null }[] = [];
  for (const r of rows) {
    const had = existing.get(r.student_id);
    if (r.score === null) {
      if (had && had.absence) continue;
      writes.push({ learnerId: r.student_id, score: null, rowVersion: had ? had.row_version : null });
      continue;
    }
    if (r.score < 0 || r.score > max) throw new Error(`This paper is out of ${max}.`);
    if (had && had.score !== null && numberOf(had.score) === r.score) continue;
    writes.push({ learnerId: r.student_id, score: r.score, rowVersion: had ? had.row_version : null });
  }
  if (!writes.length) return;

  const BULK_BATCH_SIZE = 200;
  let savedCount = 0;
  try {
    for (let i = 0; i < writes.length; i += BULK_BATCH_SIZE) {
      const batch = writes.slice(i, i + BULK_BATCH_SIZE);
      await apiClient().post("/v1/tenants/{tenantId}/assessments/{assessmentId}/marks/bulk", {
        path: { tenantId: tid, assessmentId: paper.id },
        body: {
          marks: batch.map((w) => ({
            learner_id: w.learnerId,
            ...(w.score === null ? { score: null, absence: "missed" as const } : { score: w.score }),
            ...(w.rowVersion === null ? {} : { row_version: w.rowVersion }),
          })),
        },
        tenantId: tid,
      });
      savedCount += batch.length;
    }
    return;
  } catch (err) {
    if (!(savedCount === 0 && isApiError(err) && err.status === 404)) {
      const detail = userMessage(err);
      if (savedCount === 0) throw new Error(detail);
      throw new Error(`Saved ${savedCount} of ${writes.length} marks (${writes.length - savedCount} failed: ${detail})`);
    }
  }

  // Older API deployments without /bulk fall back transparently to single-row POSTs.
  const settled = await settlePool(writes, MARK_WRITE_CONCURRENCY, async (w) => {
    await apiClient().post("/v1/tenants/{tenantId}/assessments/{assessmentId}/marks", {
      path: { tenantId: tid, assessmentId: paper.id },
      body: {
        learner_id: w.learnerId, ...(w.score === null ? { score: null, absence: "missed" as const } : { score: w.score }),
        ...(w.rowVersion === null ? {} : { row_version: w.rowVersion }),
      },
      tenantId: tid,
    });
  });
  const failed = settled.filter((s): s is { ok: false; error: unknown } => !s.ok);
  if (failed.length === 0) return;
  const detail = userMessage(failed[0]!.error);
  if (failed.length === writes.length) throw new Error(detail);
  throw new Error(`Saved ${writes.length - failed.length} of ${writes.length} marks (${failed.length} failed: ${detail})`);
}

/**
 * Replaces one mark on a published paper through the API's append-only correction history. The correction route is restricted to
 * Academics writers; the web also hides the action from everyone without that permission. `row_version: 0` records a first mark where
 * this learner had none. A draft must still use the ordinary Gradebook save.
 */
export async function apiCorrectPublishedMark(
  input: { examId: string; classId: string; subjectId: string; learnerId: string; score: number; reason: string }, tenantId?: string,
): Promise<void> {
  const tid = tenantIdOrThrow(tenantId);
  const reason = input.reason.trim();
  if (reason.length < 5 || reason.length > 500) throw new Error("Give a reason between 5 and 500 characters.");
  const paper = await paperFor(tid, input.examId, input.classId, input.subjectId);
  if (paper.status === "draft") throw new Error("This paper is still a draft. Save its mark in the Gradebook instead.");
  const max = numberOf(paper.max_score);
  if (!Number.isFinite(input.score) || input.score < 0 || input.score > max) throw new Error(`This paper is out of ${max}.`);
  const existing = (await listMarksOf(tid, paper.id)).find((mark) => mark.learner_id === input.learnerId);
  if (existing && existing.score !== null && numberOf(existing.score) === input.score) throw new Error("Enter a different mark to record a correction.");
  try {
    await apiClient().post("/v1/tenants/{tenantId}/assessments/{assessmentId}/mark-corrections", {
      path: { tenantId: tid, assessmentId: paper.id },
      body: { learner_id: input.learnerId, score: input.score, reason, row_version: existing?.row_version ?? 0 },
      tenantId: tid,
    });
  } catch (err) {
    if (isApiError(err) && err.code === "forbidden") throw new Error("Only staff with Academics write access can correct published marks on the new system.");
    throw err;
  }
}

export async function apiPublishMarks(examId: string, classId: string, subjectId: string, tenantId?: string): Promise<void> {
  const tid = tenantIdOrThrow(tenantId);
  const paper = await paperFor(tid, examId, classId, subjectId);
  try {
    await apiClient().post("/v1/tenants/{tenantId}/assessments/{assessmentId}/publish", { path: { tenantId: tid, assessmentId: paper.id }, tenantId: tid });
  } catch (err) {
    if (isApiError(err) && err.code === "forbidden") throw new Error("Only the school office (the Academics area) can publish marks on the new system.");
    throw err;
  }
}

export function apiUnpublishMarks(): never {
  throw new NotOnApiError("Taking published results back to draft");
}
