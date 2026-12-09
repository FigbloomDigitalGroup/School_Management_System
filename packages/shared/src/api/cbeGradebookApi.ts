import { today } from "../attendance";
import type { CbeAssessment, CbeEntry, StrandNode } from "../cbeData";
import { NotOnApiError } from "../capabilities";
import type { Strand } from "../curriculum";
import { CBC_RUBRIC_4, CBC_RUBRIC_8 } from "../gradingSchemes";
import { WriteError, isRetryableStatus, newIdempotencyKey } from "../queue";
import { apiClient } from "./client";
import { isApiError, userMessage } from "./errors";
import { API_PAGE_LIMIT, listAllPages } from "./paging";
import { activeTenantId } from "./peopleApi";
import { settlePool } from "./pool";
import type { components } from "./schema";

/**
 * The teacher's CBE strand gradebook on apps/api: the API side of cbeData.ts (fetchCbeAssessments, createCbeAssessment,
 * fetchStrandsForGrade, addSchoolStrand, fetchCbeEntries, saveCbeEntries, publishCbeAssessment). The routes are in
 * apps/api/src/http/routes/academicsCbe.ts. The shared types stay the ones the screens already use; the differences
 * from Supabase are handled here, not in the screens:
 *
 *  - An assessment belongs to a LEARNING AREA, not a subject. The screens pass a subject id, so it is turned into its
 *    learning area first (`apiLearningAreaOfSubject`). The API stores `subjects.learning_area_id` (migration 160) but
 *    does not return it on any read yet, so that lookup is a NotOnApiError until it does; the strand lookup itself
 *    already takes the learning area id the screen holds.
 *  - Strands belong to a learning area, not to a grade, and sub-strands are their own table. The grade a screen asks
 *    for is carried onto the shared `Strand` it gets back and is not a filter. Every strand is the school's own.
 *  - The API has no formative/summative kind: the assessments come back as "summative" (what the family read does).
 *    Its `assessment_date` may be empty: the day it was created stands in for `assessed_on`.
 *  - There is no per-learner comment endpoint. A result row carries `teacher_feedback`, which is also where the family
 *    read takes a learner's comment from; the comment is kept on every strand result of that learner.
 *  - A result needs its points: they come from the assessment's rubric when one is attached, else from the CBC level
 *    table (the same table the Supabase `rubric_points()` function holds). Changing a result that exists needs its
 *    `row_version` and a reason (5-500 characters), which the screens do not ask for.
 *  - A result cannot be removed, so clearing a strand back to blank is refused.
 */

type ApiCbeAssessment = components["schemas"]["CbeAssessment"];
type ApiCbeResult = components["schemas"]["CbeResult"];
type ApiStrand = components["schemas"]["Strand"];
type ApiSubStrand = components["schemas"]["SubStrand"];
type ApiSubject = components["schemas"]["Subject"];

/** Max requests in flight while a grid is written (as for attendance registers). */
export const CBE_WRITE_CONCURRENCY = 4;
/** Sent as the reason when a saved level or comment replaces one that was already recorded. */
export const CBE_REVISION_REASON = "Changed in the gradebook";

function notOnApi(what: string): WriteError {
  return new WriteError(new NotOnApiError(what).message, false);
}

/** A failed read or write as the gradebook screens understand it: a WriteError, retryable only where the server or network was at fault. */
function asWriteError(err: unknown): unknown {
  if (!isApiError(err)) return err;
  return new WriteError(userMessage(err), isRetryableStatus(err.status) && err.status !== 401, err.status);
}

// ---------------------------------------------------------------- mapping

export function cbeAssessmentFromApi(a: ApiCbeAssessment, tenantId: string): CbeAssessment {
  return {
    id: a.id,
    tenant_id: tenantId,
    term_id: a.term_id,
    class_id: a.class_id,
    // The shared assessment names a subject; the API's names a learning area, and a screen only ever compares it with ids it asked for.
    subject_id: a.learning_area_id,
    title: a.title,
    kind: "summative",
    assessed_on: a.assessment_date ?? a.created_at.slice(0, 10),
    published_at: a.published_at,
    created_by: null,
    created_at: a.created_at,
  };
}

function strandFromApi(s: ApiStrand, grade: number, order: number, tenantId: string): Strand {
  return {
    id: s.id, tenant_id: tenantId, learning_area_id: s.learning_area_id, grade, parent_id: null,
    code: s.code, name: s.name, sort_order: order, source: null, verified_at: null,
  };
}

function subStrandFromApi(s: ApiSubStrand, areaId: string, grade: number, order: number, tenantId: string): Strand {
  return {
    id: s.id, tenant_id: tenantId, learning_area_id: areaId, grade, parent_id: s.strand_id,
    code: s.code, name: s.name, sort_order: order, source: null, verified_at: null,
  };
}

/** A strand code the API needs and the screen does not ask for: the name, upper-cased, as one token (max 32 characters). */
export function strandCodeFromName(name: string): string {
  const code = name.trim().toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32).replace(/-+$/g, "");
  return code || "STRAND";
}

// ---------------------------------------------------------------- reads

/**
 * The learning area a subject is linked to. `learning_area_id` is not a field of the API's subject read yet, so a subject
 * row that does not carry it cannot be resolved: that is a NotOnApiError, not "not linked".
 */
export async function apiLearningAreaOfSubject(tenantId: string, subjectId: string): Promise<string> {
  const subjects = await listAllPages<ApiSubject>(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/subjects", { path: { tenantId }, query: { limit: API_PAGE_LIMIT, cursor }, tenantId });
    return { items: r.subjects, page: r.page };
  });
  const subject = subjects.find((s) => s.id === subjectId) as (ApiSubject & { learning_area_id?: string | null }) | undefined;
  if (!subject) throw new Error("That subject was not found.");
  if (subject.learning_area_id === undefined) throw new NotOnApiError("A subject's link to its KICD learning area");
  if (!subject.learning_area_id) throw new Error(`${subject.name} isn't linked to a KICD learning area, so there are no strands to assess against.`);
  return subject.learning_area_id;
}

export async function apiFetchCbeAssessments(classId: string, subjectId: string, termId: string): Promise<CbeAssessment[]> {
  const tenantId = activeTenantId();
  const areaId = await apiLearningAreaOfSubject(tenantId, subjectId);
  const rows = await listAllPages<ApiCbeAssessment>(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/cbe-assessments", { path: { tenantId }, query: { classId, limit: API_PAGE_LIMIT, cursor }, tenantId });
    return { items: r.cbe_assessments, page: r.page };
  });
  // The list filters by class only: the term and learning area are narrowed here.
  return rows
    .filter((a) => a.class_id === classId && a.term_id === termId && a.learning_area_id === areaId)
    .map((a) => cbeAssessmentFromApi(a, tenantId))
    .sort((a, b) => b.assessed_on.localeCompare(a.assessed_on) || b.created_at.localeCompare(a.created_at));
}

/** Strands of one learning area with their sub-strands. The API's strands have no grade, so `grade` only labels what comes back. */
export async function apiFetchStrandsForGrade(learningAreaId: string, grade: number): Promise<StrandNode[]> {
  const tenantId = activeTenantId();
  const [strands, subStrands] = await Promise.all([
    listAllPages<ApiStrand>(async (cursor) => {
      const r = await apiClient().get("/v1/tenants/{tenantId}/strands", { path: { tenantId }, query: { limit: API_PAGE_LIMIT, cursor }, tenantId });
      return { items: r.strands, page: r.page };
    }),
    listAllPages<ApiSubStrand>(async (cursor) => {
      const r = await apiClient().get("/v1/tenants/{tenantId}/sub-strands", { path: { tenantId }, query: { limit: API_PAGE_LIMIT, cursor }, tenantId });
      return { items: r.sub_strands, page: r.page };
    }),
  ]);
  // Neither list can be narrowed by learning area in the API's contract, so the school's whole set is read and cut down here.
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
  const mine = strands.filter((s) => s.learning_area_id === learningAreaId).sort(byName);
  return mine.map((s, i) => ({
    ...strandFromApi(s, grade, (i + 1) * 10, tenantId),
    subStrands: subStrands.filter((x) => x.strand_id === s.id).sort(byName).map((x, j) => subStrandFromApi(x, learningAreaId, grade, (j + 1) * 10, tenantId)),
  }));
}

async function listResults(tenantId: string, assessmentId: string): Promise<ApiCbeResult[]> {
  return listAllPages<ApiCbeResult>(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/cbe-assessments/{cbeAssessmentId}/results", {
      path: { tenantId, cbeAssessmentId: assessmentId }, query: { limit: API_PAGE_LIMIT, cursor }, tenantId,
    });
    return { items: r.results, page: r.page };
  });
}

export async function apiFetchCbeEntries(assessmentId: string): Promise<Record<string, CbeEntry>> {
  const tenantId = activeTenantId();
  const results = await listResults(tenantId, assessmentId);
  const out: Record<string, CbeEntry> = {};
  const entry = (id: string) => (out[id] ??= { levels: {}, comment: "" });
  const commentAt = new Map<string, string>();
  for (const r of results) {
    if (r.strand_id) entry(r.learner_id).levels[r.strand_id] = r.level_code;
    // The learner's comment is the feedback on their results; if rows disagree, the most recently marked one wins.
    const fb = r.teacher_feedback?.trim();
    if (fb && r.marked_at >= (commentAt.get(r.learner_id) ?? "")) {
      commentAt.set(r.learner_id, r.marked_at);
      entry(r.learner_id).comment = fb;
    }
  }
  return out;
}

// ---------------------------------------------------------------- writes

export async function apiCreateCbeAssessment(input: {
  tenantId: string; termId: string; classId: string; subjectId: string; title: string; kind: CbeAssessment["kind"]; createdBy: string;
}): Promise<CbeAssessment> {
  const areaId = await apiLearningAreaOfSubject(input.tenantId, input.subjectId);
  const r = await apiClient().post("/v1/tenants/{tenantId}/cbe-assessments", {
    path: { tenantId: input.tenantId }, tenantId: input.tenantId, idempotencyKey: newIdempotencyKey(),
    // `kind` and `createdBy` have no field: the API records the signed-in user and has no formative/summative.
    body: { class_id: input.classId, learning_area_id: areaId, term_id: input.termId, title: input.title, assessment_date: today() },
  });
  return cbeAssessmentFromApi(r.cbe_assessment, input.tenantId);
}

export async function apiAddSchoolStrand(tenantId: string, learningAreaId: string, grade: number, name: string): Promise<Strand> {
  const r = await apiClient().post("/v1/tenants/{tenantId}/strands", {
    path: { tenantId }, tenantId, idempotencyKey: newIdempotencyKey(),
    body: { learning_area_id: learningAreaId, code: strandCodeFromName(name), name: name.trim() },
  });
  return strandFromApi(r.strand, grade, 1000, tenantId);
}

/** Level code -> points for one assessment: its rubric's descriptors, else the CBC 4- and 8-level tables (their codes do not overlap). */
async function pointsTable(tenantId: string, rubricConfigId: string | null): Promise<Map<string, number>> {
  if (rubricConfigId) {
    const configs = await listAllPages<components["schemas"]["RubricConfig"]>(async (cursor) => {
      const r = await apiClient().get("/v1/tenants/{tenantId}/rubric-configs", { path: { tenantId }, query: { limit: API_PAGE_LIMIT, cursor }, tenantId });
      return { items: r.rubric_configs, page: r.page };
    });
    const cfg = configs.find((c) => c.id === rubricConfigId);
    if (cfg) return new Map(cfg.descriptors.map((d) => [d.level_code, d.points]));
  }
  return new Map([...CBC_RUBRIC_4, ...CBC_RUBRIC_8].map((l) => [l.code, l.points]));
}

/**
 * Writes a teacher's grid, one result per judged cell (a few at a time), keeping each learner's comment as the feedback
 * on their results. Refused before anything is sent: a cleared cell (no endpoint removes a result) and a comment for a
 * learner who has no strand judged (there is no result row to carry it).
 */
export async function apiSaveCbeEntries(input: {
  tenantId: string; assessmentId: string; enteredBy: string;
  results: { studentId: string; strandId: string; code: string }[];
  cleared: { studentId: string; strandId: string }[];
  comments: { studentId: string; comment: string }[];
}): Promise<void> {
  const { tenantId, assessmentId } = input;
  if (input.cleared.length) throw notOnApi("Clearing a judged strand back to blank");

  let work: { studentId: string; strandId: string; code: string; existing?: ApiCbeResult; feedback: string | null }[];
  let points: Map<string, number>;
  try {
    const [found, existing] = await Promise.all([
      apiClient().get("/v1/tenants/{tenantId}/cbe-assessments/{cbeAssessmentId}", { path: { tenantId, cbeAssessmentId: assessmentId }, tenantId }),
      listResults(tenantId, assessmentId),
    ]);
    points = await pointsTable(tenantId, found.cbe_assessment.rubric_config_id);
    const current = new Map<string, ApiCbeResult>();
    for (const r of existing) if (r.strand_id) current.set(`${r.learner_id}|${r.strand_id}`, r);

    const comments = new Map(input.comments.map((c) => [c.studentId, c.comment.trim() || null]));
    const judged = new Set([...current.values()].map((r) => r.learner_id).concat(input.results.map((r) => r.studentId)));
    const noRow = [...comments].find(([learner, text]) => text && !judged.has(learner));
    if (noRow) throw notOnApi("A report comment for a learner with no strand judged yet");

    const cells = new Map<string, { studentId: string; strandId: string; code: string }>();
    for (const r of input.results) cells.set(`${r.studentId}|${r.strandId}`, r);
    // A changed comment is carried by every strand result of that learner, so their other rows are written again at their own level.
    for (const [key, row] of current) {
      if (comments.has(row.learner_id) && !cells.has(key)) cells.set(key, { studentId: row.learner_id, strandId: row.strand_id!, code: row.level_code });
    }
    work = [];
    for (const [key, cell] of cells) {
      const existingRow = current.get(key);
      const feedback = comments.has(cell.studentId) ? comments.get(cell.studentId)! : (existingRow?.teacher_feedback ?? null);
      if (existingRow && existingRow.level_code === cell.code && (existingRow.teacher_feedback ?? null) === feedback) continue;
      if (!points.has(cell.code) && !(existingRow && existingRow.level_code === cell.code)) {
        throw new WriteError(`"${cell.code}" is not a level of this assessment's rubric.`, false);
      }
      work.push({ ...cell, existing: existingRow, feedback });
    }
  } catch (err) {
    throw asWriteError(err);
  }

  const settled = await settlePool(work, CBE_WRITE_CONCURRENCY, async (w) => {
    const keep = w.existing && w.existing.level_code === w.code;
    await apiClient().post("/v1/tenants/{tenantId}/cbe-assessments/{cbeAssessmentId}/results", {
      path: { tenantId, cbeAssessmentId: assessmentId }, tenantId, idempotencyKey: newIdempotencyKey(),
      body: {
        learner_id: w.studentId,
        strand_id: w.strandId,
        level_code: w.code,
        points: keep ? Number(w.existing!.points) : points.get(w.code)!,
        teacher_feedback: w.feedback,
        // A changed result must not wipe what other screens recorded on it.
        observation: w.existing?.observation ?? null,
        evidence_asset_id: w.existing?.evidence_asset_id ?? null,
        completion_status: w.existing?.completion_status,
        criterion_scores: (w.existing?.criterion_scores ?? null) as components["schemas"]["PostCbeAssessmentsResultsRequest"]["criterion_scores"],
        ...(w.existing ? { row_version: w.existing.row_version, reason: CBE_REVISION_REASON } : {}),
      },
    });
  });
  const failed = settled.filter((s): s is { ok: false; error: unknown } => !s.ok);
  if (!failed.length) return;
  const first = failed[0]!.error;
  const retryable = failed.some((f) => isApiError(f.error) && (f.error.status === 0 || f.error.status >= 500 || f.error.status === 429));
  const detail = userMessage(first);
  throw new WriteError(
    failed.length === work.length ? detail : `Saved ${work.length - failed.length} of ${work.length} judgements (${failed.length} failed: ${detail})`,
    retryable,
    isApiError(first) ? first.status : undefined,
  );
}

/**
 * Publishes an assessment. The API only checks that it is still a draft; the screens hold the "every cell judged" rule
 * themselves (Publish stays disabled until the grid is full), as they do on Supabase.
 */
export async function apiPublishCbeAssessment(assessmentId: string): Promise<void> {
  const tenantId = activeTenantId();
  await apiClient().post("/v1/tenants/{tenantId}/cbe-assessments/{cbeAssessmentId}/publish", {
    path: { tenantId, cbeAssessmentId: assessmentId }, tenantId, idempotencyKey: newIdempotencyKey(),
  });
}
