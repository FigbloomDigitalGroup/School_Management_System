import { COMPETENCY_LEVELS, competencyKey, ratedItems, type CompetencyKind } from "../competencies";
import { gradingSchemeFor, rubricFor } from "../gradingSchemes";
import { REPORT_CARD_COMMENT_MAX } from "../reportCardCommentEdits";
import {
  buildReportCards,
  type ExamChoice, type ReportCardCbeArea, type ReportCardData, type ReportCardOptions, type ReportCardSetup, type StoredReportCard,
} from "../reportCards";
import { apiFetchTeacherClasses } from "./attendanceApi";
import { apiClient } from "./client";
import { isApiError } from "./errors";
import { API_PAGE_LIMIT, listAllPages } from "./paging";
import { activeTenantId } from "./peopleApi";
import { settlePool } from "./pool";
import type { components } from "./schema";
import { accentFromApi, permissionCodes } from "./sessionApi";
import { byYear, classGroupFromApi, listAcademicTerms, listAcademicYears, listApiSubjects, listClasses, yearNumberOf } from "./setupApi";

/**
 * Report cards and core competencies on apps/api: the API side of reportCards.ts and competencies.ts.
 *
 * Handled here rather than in the screens:
 *  - `POST /v1/tenants/{tenantId}/report-cards` publishes one class-level snapshot immediately (no draft state, no
 *    withdraw/unpublish). W2.9 (apps/api/docs/REPORT-CARDS-OPTIONS.md) adds `assessment_ids` (which assessments count) and
 *    `options` (position, attendance, fees, next term date; `show_activities` is refused, so it is never sent), and the
 *    comments kept by `GET`/`PUT /report-card-comments` are copied onto the card at publish time.
 *  - An API "assessment" belongs to one class and one subject, so the screen's "exam" is every assessment of the class that
 *    shares a title (and kind): choosing an exam sends all of its published assessments.
 *  - `GET /v1/tenants/{tenantId}/report-cards` returns snapshots newest first. We hydrate the latest snapshot
 *    into one `StoredReportCard` per learner using its `figures` (marks, CBE, competencies, and the W2.9 sections position,
 *    attendance, fees and next term date), the current comments, plus the snapshot's assessment marks and
 *    learner/class/term metadata where the caller has permission to read them, so the table and client-side
 *    PDF downloads work cleanly.
 *  - Plain teachers (OD-2) can read `/classes`, `/report-cards`, `/assessments`, `/assessments/{id}/marks`,
 *    and `/competency-ratings` for classes they teach, but get 403 on `/academic-terms`, `/academic-years`,
 *    `/learners`, and `/subjects`, and 403 on `POST /competency-ratings`. Reads degrade cleanly without
 *    inventing data.
 *  - `POST /v1/tenants/{tenantId}/competency-ratings` requires `row_version` when changing an existing rating; we cache
 *    the rating's `id` and `row_version` per rating. Clearing a rating (W1.10c, apps/api/docs/COMPETENCY-RATINGS.md) is
 *    `DELETE /competency-ratings/{id}?row_version=`: the row is kept on the server (stamped cleared), leaves the list, and
 *    rating it again needs no `row_version`, so both cached values are dropped after a clear.
 */

type ApiReportCard = components["schemas"]["ReportCard"];
type ApiAssessment = components["schemas"]["Assessment"];
type ApiMark = components["schemas"]["Mark"];
type ApiLearner = components["schemas"]["Learner"];
type ApiCompetencyRating = components["schemas"]["CompetencyRating"];

const MARK_FETCH_CONCURRENCY = 4;

/** A refused read (403) answers `fallback`; any other failure is passed on. */
function whenForbidden<T>(fallback: T): (err: unknown) => T {
  return (err) => {
    if (isApiError(err) && err.code === "forbidden") return fallback;
    throw err;
  };
}

// ---------------------------------------------------------------- competency row_version cache

const ratingVersions = new Map<string, number>();
/** The rating row's id beside its version: a clear is addressed by id. */
const ratingIds = new Map<string, string>();

function versionKey(tenantId: string, termId: string, learnerId: string, kind: CompetencyKind, item: string): string {
  return `${tenantId}|${termId}|${learnerId}|${kind}|${item}`;
}

/** Clears the cached competency rating row_versions (for tests). */
export function resetCompetencyRatingVersions(): void {
  ratingVersions.clear();
  ratingIds.clear();
}

function cacheRating(tenantId: string, r: ApiCompetencyRating): void {
  const key = versionKey(tenantId, r.term_id, r.learner_id, r.kind, r.item);
  ratingVersions.set(key, r.row_version);
  ratingIds.set(key, r.id);
}

/** Whether the signed-in caller holds `resource.academics.write` (needed for POST /competency-ratings). */
export async function apiCanWriteCompetencyRatings(tenantId?: string): Promise<boolean> {
  const tid = tenantId ?? activeTenantId();
  const codes = await permissionCodes(tid).catch(() => [] as string[]);
  return codes.includes("resource.academics.write");
}

// ---------------------------------------------------------------- setup (terms & classes)

export async function apiFetchReportCardSetup(tenantId: string, classTeacherUserId?: string): Promise<ReportCardSetup> {
  const [rawTerms, classes] = await Promise.all([
    listAcademicTerms(tenantId).catch(whenForbidden([])),
    classTeacherUserId
      ? apiFetchTeacherClasses(classTeacherUserId, tenantId)
      : listClasses(tenantId).then((rows) => rows.map((c) => classGroupFromApi(c, tenantId)).sort(byYear)),
  ]);

  let terms = [...rawTerms]
    .sort((a, b) => b.starts_on.localeCompare(a.starts_on) || b.label.localeCompare(a.label))
    .map((t) => ({ id: t.id, name: t.label, isCurrent: t.is_current }));

  // Plain teachers cannot read /academic-terms (403), but GET /report-cards is OD-2 scoped.
  // Surface any term_ids that already have published report cards for their classes so they can view/download them.
  if (terms.length === 0 && classTeacherUserId && classes.length > 0) {
    const pubs = await listReportCards(tenantId).catch(whenForbidden([]));
    const seen = new Set<string>();
    const discovered: { id: string; name: string; isCurrent: boolean }[] = [];
    for (const p of pubs) {
      if (seen.has(p.term_id)) continue;
      seen.add(p.term_id);
      discovered.push({
        id: p.term_id,
        name: discovered.length === 0 ? "Latest published term" : `Published term ${discovered.length + 1}`,
        isCurrent: discovered.length === 0,
      });
    }
    terms = discovered;
  }

  return {
    terms,
    classes: classes.map((c) => ({ id: c.id, name: c.name, level: c.level })),
  };
}

// ---------------------------------------------------------------- assessments / unpublished marks

async function listAssessments(tenantId: string, query: { termId?: string; classId?: string }): Promise<ApiAssessment[]> {
  return listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/assessments", {
      path: { tenantId },
      query: { ...query, limit: API_PAGE_LIMIT, cursor },
      tenantId,
    });
    return { items: r.assessments, page: r.page };
  });
}

/** One exam of the screen on the API: the assessments of a class that share a kind and a title (one per subject). */
const examKeyOf = (a: Pick<ApiAssessment, "kind" | "title">) => `${a.kind}|${a.title.trim().toLowerCase()}`;
/** Only a published, not archived assessment can count on a card: `POST /report-cards` refuses any other (a closed one too). */
const countsOnCard = (a: ApiAssessment) => a.status === "published" && !a.archived_at;

/**
 * The term's exams. With a class (the report cards screen): the class's assessments grouped by title, with the assessments behind each
 * (`assessmentIds` all of them, `publishedAssessmentIds` those that can count) because the API wants assessment ids, one per subject.
 * Without one: every assessment of the term, one by one (older callers).
 */
export async function apiFetchTermExams(termId: string, classId?: string): Promise<ExamChoice[]> {
  const tenantId = activeTenantId();
  const rows = await listAssessments(tenantId, classId ? { termId, classId } : { termId }).catch(whenForbidden([]));
  const byPublication = (a: ApiAssessment, b: ApiAssessment) => {
    const aPub = a.published_at ? 0 : 1;
    const bPub = b.published_at ? 0 : 1;
    return aPub - bPub || (a.published_at ?? "").localeCompare(b.published_at ?? "") || a.title.localeCompare(b.title);
  };
  if (!classId) {
    return [...rows].sort(byPublication).map((a) => ({
      id: a.id,
      name: a.title,
      outOf: Number(a.max_score) || 100,
      published: a.status === "published" || a.status === "closed",
    }));
  }
  const groups = new Map<string, { first: ApiAssessment; all: string[]; counted: string[] }>();
  for (const a of [...rows].filter((r) => !r.archived_at).sort(byPublication)) {
    const key = examKeyOf(a);
    const g = groups.get(key) ?? { first: a, all: [], counted: [] };
    g.all.push(a.id);
    if (countsOnCard(a)) g.counted.push(a.id);
    groups.set(key, g);
  }
  return [...groups.entries()].map(([key, g]) => ({
    id: key,
    name: g.first.title,
    outOf: Number(g.first.max_score) || 100,
    published: g.counted.length > 0,
    assessmentIds: g.all,
    publishedAssessmentIds: g.counted,
  }));
}

export async function apiFetchUnpublishedMarks(
  classId: string,
  examIds: string[],
): Promise<{ examId: string; examName: string; subjectId: string; subjectName: string }[]> {
  if (!examIds.length) return [];
  const tenantId = activeTenantId();
  const wanted = new Set(examIds);
  const [assessments, subjects] = await Promise.all([
    listAssessments(tenantId, { classId }).catch(whenForbidden([])),
    listApiSubjects(tenantId, { includeArchived: true }).catch(whenForbidden([])), // archived subjects too: a report card keeps its subjects' names
  ]);
  const subjectName = new Map(subjects.map((s) => [s.id, s.name]));
  return assessments
    .filter((a) => wanted.has(a.id) && a.status === "draft")
    .map((a) => ({
      examId: a.id,
      examName: a.title,
      subjectId: a.subject_id,
      subjectName: subjectName.get(a.subject_id) ?? "Subject",
    }))
    .sort((a, b) => a.examName.localeCompare(b.examName) || a.subjectName.localeCompare(b.subjectName));
}

// ---------------------------------------------------------------- report cards

async function listReportCards(tenantId: string, query: { termId?: string; classId?: string } = {}): Promise<ApiReportCard[]> {
  return listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/report-cards", {
      path: { tenantId },
      query: { ...query, limit: API_PAGE_LIMIT, cursor },
      tenantId,
    });
    return { items: r.report_cards, page: r.page };
  });
}

async function listAssessmentMarks(tenantId: string, assessmentId: string): Promise<ApiMark[]> {
  return listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/assessments/{assessmentId}/marks", {
      path: { tenantId, assessmentId },
      query: { limit: API_PAGE_LIMIT, cursor },
      tenantId,
    });
    return { items: r.marks, page: r.page };
  });
}

async function fetchSchoolSummary(tenantId: string): Promise<ReportCardData["school"]> {
  const [tenantRes, profileRes] = await Promise.all([
    apiClient().get("/v1/tenants/{tenantId}", { path: { tenantId }, tenantId }).catch(whenForbidden(null)),
    apiClient().get("/v1/tenants/{tenantId}/school-profile", { path: { tenantId }, tenantId }).catch(whenForbidden(null)),
  ]);
  const profile = profileRes?.schoolProfile ?? null;
  const tenant = tenantRes ?? null;
  const rawCountry = profile?.country;
  const country = typeof rawCountry === "string" && /^[A-Za-z]{2}$/.test(rawCountry.trim()) ? rawCountry.trim().toUpperCase() : "KE";
  return {
    name: profile?.name ?? tenant?.name ?? "School",
    county: profile?.county ?? null,
    country,
    logoUrl: null,
    accent: accentFromApi(profile?.accent),
  };
}

/**
 * Reads the latest published report-card snapshot for `(termId, classId)` and hydrates one
 * `StoredReportCard` per learner for the table and PDF downloads.
 */
export async function apiFetchClassReportCards(termId: string, classId: string): Promise<StoredReportCard[]> {
  const tenantId = activeTenantId();
  const snapshots = await listReportCards(tenantId, { termId, classId });
  if (!snapshots.length) return [];
  const latest = snapshots[0]!;

  // Collect every learner id present in the snapshot (marks, CBE, or competencies).
  const learnerIds = new Set<string>();
  for (const l of latest.figures.learners) learnerIds.add(l.learner_id);
  for (const l of latest.figures.cbe?.learners ?? []) learnerIds.add(l.learner_id);
  for (const l of latest.figures.competencies?.learners ?? []) learnerIds.add(l.learner_id);
  if (learnerIds.size === 0) return [];

  const [school, years, terms, classes, subjects, learners, assessments, comments] = await Promise.all([
    fetchSchoolSummary(tenantId),
    listAcademicYears(tenantId).catch(whenForbidden([])),
    listAcademicTerms(tenantId).catch(whenForbidden([])),
    listClasses(tenantId).catch(whenForbidden([])),
    listApiSubjects(tenantId, { includeArchived: true }).catch(whenForbidden([])), // archived subjects too: a report card keeps its subjects' names
    listAllPages(async (cursor) => {
      const r = await apiClient().get("/v1/tenants/{tenantId}/learners", {
        path: { tenantId },
        query: { active: true, limit: API_PAGE_LIMIT, cursor },
        tenantId,
      });
      return { items: r.learners, page: r.page };
    }).catch(whenForbidden([] as ApiLearner[])),
    listAssessments(tenantId, { classId, termId }).catch(whenForbidden([])),
    apiFetchReportCardComments(tenantId, termId, classId).catch(whenForbidden([] as ReportCardCommentRow[])),
  ]);
  const commentOf = new Map(comments.map((c) => [c.learnerId, c]));

  const termRow = terms.find((t) => t.id === termId);
  const yearRow = termRow ? years.find((y) => y.id === termRow.academic_year_id) : undefined;
  const classRow = classes.find((c) => c.id === classId);
  const subjectById = new Map(subjects.map((s) => [s.id, s]));
  const learnerById = new Map(learners.map((l) => [l.id, l]));

  const snapshotAssessmentIds = new Set(latest.figures.assessment_ids);
  const includedAssessments = assessments
    .filter((a) => snapshotAssessmentIds.has(a.id))
    .sort((a, b) => {
      const aPub = a.published_at ? 0 : 1;
      const bPub = b.published_at ? 0 : 1;
      return aPub - bPub || (a.published_at ?? "").localeCompare(b.published_at ?? "") || a.title.localeCompare(b.title);
    });

  // One column per exam (the assessments of the class that share a title), not one per subject's assessment. Scores go to the card as
  // percentages so a subject marked out of 50 and another out of 100 in the same exam sit in one column.
  const examOf = new Map<string, string>();
  const examColumns: { id: string; name: string; outOf: number }[] = [];
  for (const a of includedAssessments) {
    const key = examKeyOf(a);
    examOf.set(a.id, key);
    if (!examColumns.some((e) => e.id === key)) examColumns.push({ id: key, name: a.title, outOf: 100 });
  }

  // Fetch marks for the snapshot's assessments so subject rows and PDFs have exact scores.
  const markBatches = await settlePool(includedAssessments, MARK_FETCH_CONCURRENCY, async (a) => ({
    assessment: a,
    marks: await listAssessmentMarks(tenantId, a.id).catch(whenForbidden([] as ApiMark[])),
  }));

  const marksInput: {
    studentId: string; examId: string; subjectId: string; subjectName: string; subjectCode: string; score: number | null;
  }[] = [];
  for (const batch of markBatches) {
    if (!batch.ok) continue;
    const { assessment, marks } = batch.value;
    const subj = subjectById.get(assessment.subject_id);
    for (const m of marks) {
      if (!learnerIds.has(m.learner_id)) continue;
      const numeric = m.score === null ? NaN : Number(m.score);
      const outOf = Number(assessment.max_score);
      marksInput.push({
        studentId: m.learner_id,
        examId: examOf.get(assessment.id) ?? assessment.id,
        subjectId: assessment.subject_id,
        subjectName: subj?.name ?? assessment.title,
        subjectCode: subj?.code ?? "",
        score: Number.isFinite(numeric) ? (outOf > 0 ? (numeric / outOf) * 100 : 0) : null,
      });
    }
  }

  const classLevel = classRow?.education_level ?? "secondary";
  const scheme = gradingSchemeFor(school.country, classLevel);
  const rubric = rubricFor(school.country, classLevel);

  // Hydrate CBE snapshot results per learner.
  const cbeMap = new Map<string, ReportCardCbeArea[]>();
  const rubricLabel = (code: string) =>
    rubric?.find((r) => r.code === code)?.label ?? COMPETENCY_LEVELS.find((r) => r.code === code)?.label ?? code;
  for (const entry of latest.figures.cbe?.learners ?? []) {
    const areas: ReportCardCbeArea[] = entry.results.map((r) => ({
      area: r.title,
      assessment: r.instrument_type,
      level: r.level_code,
      label: rubricLabel(r.level_code),
      comment: r.teacher_feedback ?? r.observation ?? null,
      strands: [],
    }));
    if (areas.length) cbeMap.set(entry.learner_id, areas);
  }

  // Hydrate competency/value ratings from the snapshot.
  const compMap = new Map<string, ReturnType<typeof ratedItems>>();
  for (const entry of latest.figures.competencies?.learners ?? []) {
    const levels = new Map<string, string>();
    for (const r of entry.ratings) {
      if (r.kind === "competency" || r.kind === "value") {
        levels.set(competencyKey(r.kind, r.item), r.level_code);
      }
    }
    const items = ratedItems(levels);
    if (items.length) compMap.set(entry.learner_id, items);
  }

  const learnerList = [...learnerIds]
    .map((id) => {
      const l = learnerById.get(id);
      return {
        id,
        name: l?.full_name ?? `Learner ${id.slice(0, 8)}`,
        admissionNo: l?.admission_no ?? "",
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  // The W2.9 sections come from the snapshot, never from what the screen would default to: a figure the publisher did not choose is not shown.
  const fig = latest.figures;
  const positionOf = new Map((fig.position?.learners ?? []).map((l) => [l.learner_id, l.position]));
  const attendance = new Map((fig.attendance?.learners ?? []).map((l) => [l.learner_id, { present: l.present, days: l.days }]));
  const fees = new Map((fig.fees?.learners ?? []).map((l) => [l.learner_id, { billedCents: l.billed_minor, paidCents: l.paid_minor }]));

  const built = buildReportCards({
    school,
    term: {
      name: termRow?.label ?? "Term",
      year: yearRow ? yearNumberOf(yearRow) : termRow ? Number(termRow.starts_on.slice(0, 4)) : new Date().getFullYear(),
      startsOn: termRow?.starts_on ?? latest.published_at.slice(0, 10),
      endsOn: termRow?.ends_on ?? latest.published_at.slice(0, 10),
    },
    className: classRow?.name ?? "Class",
    classTeacher: null,
    scheme,
    exams: examColumns,
    learners: learnerList,
    marks: marksInput,
    cbe: cbeMap,
    competencies: compMap,
    rubric: rubric?.map((r) => ({ code: r.code, label: r.label })) ?? null,
    attendance,
    fees,
    options: {
      showPosition: false,
      showAttendance: fig.attendance !== undefined,
      showFees: fig.fees !== undefined,
      showActivities: false,
      nextTermBegins: fig.next_term_begins ?? null,
    },
    today: latest.published_at.slice(0, 10),
  });

  // If marks weren't readable or empty, keep the server snapshot's exact mean & grade.
  const snapshotByLearner = new Map(latest.figures.learners.map((l) => [l.learner_id, l]));
  return built.map((card) => {
    if (fig.position) {
      card.summary.position = positionOf.get(card.learner.id) ?? null;
      card.summary.ranked = fig.position.ranked;
    }
    const snap = snapshotByLearner.get(card.learner.id);
    if (snap && card.summary.mean === null && snap.average !== null) {
      const avg = Math.round(Number(snap.average));
      if (Number.isFinite(avg)) {
        card.summary.mean = avg;
        card.summary.subjectsSat = snap.count;
        if (snap.grade) card.summary.grade = snap.grade;
      }
    }
    const isDraft = latest.status === "draft";
    return {
      id: `${latest.id}:${card.learner.id}`,
      termId: latest.term_id,
      studentId: card.learner.id,
      classId: latest.class_id,
      data: card,
      teacherComment: commentOf.get(card.learner.id)?.teacherComment ?? null,
      principalComment: commentOf.get(card.learner.id)?.principalComment ?? null,
      onPublishedCard: commentOf.get(card.learner.id)?.onPublishedCard ?? null,
      publishedAt: isDraft ? null : (latest.sent_at ?? latest.published_at),
      preparedAt: latest.published_at,
    };
  });
}

/** What the person chose on the screen: the published assessments that count (empty: no marks on the card) and the optional sections. */
export interface ApiReportCardChoice {
  assessmentIds: string[];
  options: ReportCardOptions;
}

/**
 * The body of `POST /report-cards`. Without a choice it is the three-field body the API has always taken. With one, the options go as
 * the API names them (snake_case, a key left out is off). `show_activities` is never sent: the API refuses it (no events or achievements
 * yet), and the screen hides that option on this build.
 */
export function reportCardPostBody(
  termId: string,
  classId: string,
  choice?: ApiReportCardChoice,
  opts?: { draft?: boolean },
): components["schemas"]["PostReportCardsRequest"] {
  const draftPart = opts?.draft ? { draft: true as const } : {};
  if (!choice) return { term_id: termId, class_id: classId, ...draftPart };
  const o = choice.options;
  return {
    term_id: termId,
    class_id: classId,
    assessment_ids: [...new Set(choice.assessmentIds)],
    options: {
      show_position: o.showPosition,
      show_attendance: o.showAttendance,
      show_fees: o.showFees,
      ...(o.nextTermBegins ? { next_term_begins: o.nextTermBegins } : {}),
    },
    ...draftPart,
  };
}

const PUBLISH_NOT_ALLOWED =
  "Only staff with Academics access can publish report cards on the new system. Attendance figures also need Attendance access, and fee figures need Finance access.";
const PUBLISH_EXAM_GONE = "One of the chosen exams is no longer published for this class and term. Reload the page and choose the exams again.";
const PUBLISH_NOT_FOUND = "This class or term was not found. Reload the page and try again.";

function publishRefusal(err: unknown): unknown {
  if (!isApiError(err)) return err;
  if (err.code === "forbidden") return new Error(PUBLISH_NOT_ALLOWED);
  if (err.code === "not_found") return new Error(PUBLISH_NOT_FOUND);
  if (err.code === "validation_error") {
    if (/not published for this class and term|can be chosen only once/i.test(err.message)) return new Error(PUBLISH_EXAM_GONE);
    return new Error(err.message);
  }
  return err;
}

/** Publishes a class report card snapshot on the API and returns the publication id and learner count. */
export async function apiPublishClassReportCard(
  tenantId: string,
  termId: string,
  classId: string,
  choice?: ApiReportCardChoice,
  opts?: { draft?: boolean },
): Promise<{ reportCardId: string; learnerCount: number }> {
  const res = await apiClient()
    .post("/v1/tenants/{tenantId}/report-cards", {
      path: { tenantId },
      body: reportCardPostBody(termId, classId, choice, opts),
      tenantId,
    })
    .catch((err: unknown) => {
      throw publishRefusal(err);
    });
  const rc = res.report_card;
  const ids = new Set<string>();
  for (const l of rc.figures.learners) ids.add(l.learner_id);
  for (const l of rc.figures.cbe?.learners ?? []) ids.add(l.learner_id);
  for (const l of rc.figures.competencies?.learners ?? []) ids.add(l.learner_id);
  return { reportCardId: rc.id, learnerCount: ids.size };
}

export async function apiSaveReportCards(
  tenantId: string,
  termId: string,
  classId: string,
  choice?: ApiReportCardChoice,
): Promise<{ saved: number; skippedPublished: number }> {
  const { learnerCount } = await apiPublishClassReportCard(tenantId, termId, classId, choice);
  return { saved: learnerCount, skippedPublished: 0 };
}

// ---------------------------------------------------------------- comments (W2.9)

/** One learner's stored comments for a class and term, and whether the newest published card holds them. */
export interface ReportCardCommentRow {
  learnerId: string;
  teacherComment: string | null;
  principalComment: string | null;
  /** null: nothing published for the class and term yet. true: the newest card holds these texts. false: changed since it was sent. */
  onPublishedCard: boolean | null;
}

/** Only the texts the person changed, per learner: `teacher` and/or `principal`; null or blank clears. */
export interface ReportCardCommentEntry {
  learnerId: string;
  teacher?: string | null;
  principal?: string | null;
}

/** `PUT /report-card-comments` takes up to 200 learners and is all or nothing for the request. */
export const COMMENT_PUT_LIMIT = 200;

const COMMENT_NOT_ALLOWED =
  "Only the class teacher of this class or the school office can write these comments. The principal's comment is written by the office.";
const COMMENT_LOCKED =
  "The report cards of this class have already been published, so only the school office can change a comment now. Ask the office to change it; it reaches families with the next publication.";
const COMMENT_TOO_LONG = `A comment can be at most ${REPORT_CARD_COMMENT_MAX} characters. Shorten it and save again.`;
const COMMENT_LEARNER_GONE = "One of these learners is no longer in this class. Reload the page and try again.";
const COMMENT_NOT_FOUND = "This class or term was not found. Reload the page and try again.";

function commentRefusal(err: unknown): unknown {
  if (!isApiError(err)) return err;
  if (err.code === "forbidden") return new Error(COMMENT_NOT_ALLOWED);
  if (err.code === "conflict") return new Error(COMMENT_LOCKED);
  if (err.code === "not_found") return new Error(COMMENT_NOT_FOUND);
  if (err.code === "validation_error") {
    if (/at most \d+ characters/i.test(err.message)) return new Error(COMMENT_TOO_LONG);
    if (/not in this class/i.test(err.message)) return new Error(COMMENT_LEARNER_GONE);
    return new Error(err.message);
  }
  return err;
}

const commentRowFromApi = (c: components["schemas"]["ReportCardComment"]): ReportCardCommentRow => ({
  learnerId: c.learner_id,
  teacherComment: c.teacher_comment,
  principalComment: c.principal_comment,
  onPublishedCard: c.on_published_card,
});

/** Every stored comment of a class and term (all pages). Learners with no comment at all are not listed. */
export async function apiFetchReportCardComments(tenantId: string, termId: string, classId: string): Promise<ReportCardCommentRow[]> {
  const rows = await listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/report-card-comments", {
      path: { tenantId },
      query: { classId, termId, limit: API_PAGE_LIMIT, cursor },
      tenantId,
    });
    return { items: r.items, page: r.page };
  });
  return rows.map(commentRowFromApi);
}

/**
 * Saves comments. Only the fields named in an entry are sent (snake_case, trimmed; blank clears as null), and an entry that names none is
 * dropped. A text over the limit is refused here, before anything is sent. More than 200 learners go in several requests, each all or nothing.
 * Answers the saved rows, with `onPublishedCard`.
 */
export async function apiSaveReportCardComments(
  tenantId: string,
  termId: string,
  classId: string,
  entries: ReportCardCommentEntry[],
): Promise<ReportCardCommentRow[]> {
  const comments: { learner_id: string; teacher_comment?: string | null; principal_comment?: string | null }[] = [];
  for (const e of entries) {
    const c: { learner_id: string; teacher_comment?: string | null; principal_comment?: string | null } = { learner_id: e.learnerId };
    for (const [key, text] of [["teacher_comment", e.teacher], ["principal_comment", e.principal]] as const) {
      if (text === undefined) continue;
      const t = text === null ? "" : text.trim();
      if (t.length > REPORT_CARD_COMMENT_MAX) throw new Error(COMMENT_TOO_LONG);
      c[key] = t === "" ? null : t;
    }
    if (c.teacher_comment !== undefined || c.principal_comment !== undefined) comments.push(c);
  }
  const saved: ReportCardCommentRow[] = [];
  for (let i = 0; i < comments.length; i += COMMENT_PUT_LIMIT) {
    const r = await apiClient()
      .put("/v1/tenants/{tenantId}/report-card-comments", {
        path: { tenantId },
        body: { class_id: classId, term_id: termId, comments: comments.slice(i, i + COMMENT_PUT_LIMIT) },
        tenantId,
      })
      .catch((err: unknown) => {
        throw commentRefusal(err);
      });
    saved.push(...r.items.map(commentRowFromApi));
  }
  return saved;
}

/** What the signed-in person may do with a report card on the API; the screen offers only what will be accepted. */
export interface ReportCardRights {
  /** `resource.academics.write`: publishes, and writes the class teacher's and the principal's comments. */
  office: boolean;
  /** `resource.attendance.read`: needed, as well as the above, for the attendance figure on the card. */
  attendance: boolean;
  /** `resource.finance.read`: needed, as well as the above, for the fee figure on the card. */
  fees: boolean;
}

export async function apiReportCardRights(tenantId?: string): Promise<ReportCardRights> {
  const tid = tenantId ?? activeTenantId();
  const codes = await permissionCodes(tid).catch(() => [] as string[]);
  return {
    office: codes.includes("resource.academics.write"),
    attendance: codes.includes("resource.attendance.read"),
    fees: codes.includes("resource.finance.read"),
  };
}

// ---------------------------------------------------------------- competencies

async function listCompetencyRatings(
  tenantId: string,
  query: { termId?: string; learnerId?: string },
): Promise<ApiCompetencyRating[]> {
  return listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/competency-ratings", {
      path: { tenantId },
      query: { ...query, limit: API_PAGE_LIMIT, cursor },
      tenantId,
    });
    return { items: r.ratings, page: r.page };
  });
}

export async function apiFetchCompetencyRatings(
  termId: string,
  studentIds: string[],
): Promise<Map<string, Map<string, string>>> {
  const out = new Map<string, Map<string, string>>();
  if (!studentIds.length) return out;
  const tenantId = activeTenantId();
  const wanted = new Set(studentIds);
  const rows = await listCompetencyRatings(tenantId, { termId });
  for (const r of rows) {
    cacheRating(tenantId, r);
    if (!wanted.has(r.learner_id)) continue;
    const m = out.get(r.learner_id) ?? new Map<string, string>();
    m.set(competencyKey(r.kind, r.item), r.level_code);
    out.set(r.learner_id, m);
  }
  return out;
}

export async function apiSaveCompetencyRating(
  tenantId: string,
  termId: string,
  studentId: string,
  kind: CompetencyKind,
  item: string,
  level: string | null,
): Promise<void> {
  if (level === null) return apiClearCompetencyRating(tenantId, termId, studentId, kind, item);
  if (level !== "EE" && level !== "ME" && level !== "AE" && level !== "BE") {
    throw new Error("Competency level must be EE, ME, AE, or BE.");
  }
  const key = versionKey(tenantId, termId, studentId, kind, item);
  let rowVersion = ratingVersions.get(key);
  if (rowVersion === undefined) {
    const existing = await listCompetencyRatings(tenantId, { termId, learnerId: studentId }).catch(whenForbidden([]));
    for (const r of existing) cacheRating(tenantId, r);
    rowVersion = ratingVersions.get(key);
  }
  const res = await apiClient().post("/v1/tenants/{tenantId}/competency-ratings", {
    path: { tenantId },
    body: {
      term_id: termId,
      learner_id: studentId,
      kind,
      item,
      level_code: level,
      ...(rowVersion !== undefined ? { row_version: rowVersion } : {}),
    },
    tenantId,
  });
  cacheRating(tenantId, res.rating);
}

const CLEAR_NOT_ALLOWED = "Only staff with Academics access can change ratings on the new system.";
const CLEAR_CHANGED = "This rating changed since you opened it. Reload to see the current rating.";
const CLEAR_NOT_FOUND = "That rating was not found. Reload to see the current ratings.";

/**
 * Takes a rating back to unrated: `DELETE /competency-ratings/{id}?row_version=` (W1.10c). Nothing rated means nothing to do.
 * The id and version come from what the list or the last save cached; with neither cached the learner's ratings are read
 * once. After a clear both are dropped (rating again needs no version). `cleared: false` (already cleared) is the same outcome.
 */
async function apiClearCompetencyRating(
  tenantId: string,
  termId: string,
  studentId: string,
  kind: CompetencyKind,
  item: string,
): Promise<void> {
  const key = versionKey(tenantId, termId, studentId, kind, item);
  let ratingId = ratingIds.get(key);
  if (ratingId === undefined) {
    const existing = await listCompetencyRatings(tenantId, { termId, learnerId: studentId }).catch((err: unknown) => {
      if (isApiError(err) && err.code === "forbidden") throw new Error(CLEAR_NOT_ALLOWED);
      throw err;
    });
    for (const r of existing) cacheRating(tenantId, r);
    ratingId = ratingIds.get(key);
  }
  if (ratingId === undefined) return;
  const rowVersion = ratingVersions.get(key);
  try {
    await apiClient().delete("/v1/tenants/{tenantId}/competency-ratings/{ratingId}", {
      path: { tenantId, ratingId },
      query: rowVersion === undefined ? {} : { row_version: rowVersion },
      tenantId,
    });
  } catch (err) {
    if (isApiError(err)) {
      if (err.code === "forbidden") throw new Error(CLEAR_NOT_ALLOWED);
      if (err.code === "conflict") {
        ratingVersions.delete(key);
        ratingIds.delete(key);
        throw new Error(CLEAR_CHANGED);
      }
      if (err.code === "not_found") {
        ratingVersions.delete(key);
        ratingIds.delete(key);
        throw new Error(CLEAR_NOT_FOUND);
      }
    }
    throw err;
  }
  ratingVersions.delete(key);
  ratingIds.delete(key);
}

/** W2.10: Sends a draft report card to families (`POST /report-cards/{reportCardId}/send`). */
export async function apiSendReportCard(tenantId: string, reportCardId: string): Promise<void> {
  await apiClient().post("/v1/tenants/{tenantId}/report-cards/{reportCardId}/send", {
    path: { tenantId, reportCardId },
    tenantId,
  });
}

/**
 * W2.10: Sends one or more hydrated API report-card ids (`publicationId:learnerId` or raw `publicationId`) to families.
 * Deduplicates by class publication id so selecting 40 learner rows sends the class publication once.
 */
export async function apiSendReportCards(tenantId: string, cardIds: string[]): Promise<void> {
  const pubIds = [...new Set(cardIds.map((id) => id.split(":")[0]!).filter(Boolean))];
  for (const pubId of pubIds) {
    await apiSendReportCard(tenantId, pubId);
  }
}
