import type { FastifyInstance, FastifyRequest } from "fastify";
import { calendarDateString } from "../schemas.js";
import { z } from "zod";
import type { AppPool } from "../../db/pool.js";
import {
  archiveHomework,
  archiveExam,
  correctMark,
  createAssessment,
  archiveLearningMaterial,
  createGradingScheme,
  createHomework,
  findAssessmentInScope,
  getAssessmentById,
  getGradingSchemeById,
  getHomeworkById,
  getLearningMaterialById,
  getMarkById,
  getMarkCorrectionById,
  getReportCardById,
  listAssessments,
  listGradingSchemes,
  listHomework,
  listLearningMaterials,
  listMarkCorrections,
  listMarks,
  listReportCards,
  closeAssessment,
  publishAssessment,
  publishReportCard,
  sendReportCard,
  registerLearningMaterial,
  setLearningMaterialPublished,
  updateLearningMaterial,
  updateHomework,
  updateExamTitle,
  upsertMark,
  HOMEWORK_HAND_IN,
  type PublicAssessment,
} from "../../modules/academics/assessments.js";
import { teacherClassIds, userMayAssessClassSubject } from "../../modules/academics/structure.js";
import {
  authoriseCommentWrite,
  clearReportCardComments,
  listReportCardComments,
  saveReportCardComments,
} from "../../modules/academics/reportCardComments.js";
import { parseIdempotencyKey, runIdempotent } from "../../modules/idempotency/idempotency.js";
import { hasPermission, requirePermission } from "../../modules/rbac/authorize.js";
import type { Tx } from "../../db/sql.js";
import type { RequestAuth } from "../middleware/authContext.js";
import { AppError, notFound, validationError } from "../errors.js";
import { assertUuid, authoriseContentWrite, classReadScope, inTenant, optionalUuid, pageFrom } from "../routeKit.js";
import { parseOrThrow } from "../validation.js";
import { renderSimplePdf, toCsv } from "../../modules/reporting/exportFormat.js";

const DateString = calendarDateString;

const AssessmentBody = z.strictObject({
  class_id: z.guid(),
  subject_id: z.guid(),
  term_id: z.guid(),
  title: z.string().min(1).max(160),
  kind: z.enum(["exam", "homework", "cbe", "other"]),
  max_score: z.number().positive().max(10000),
  components: z
    .array(
      z.strictObject({
        name: z.string().min(1).max(80),
        max_score: z.number().positive().max(10000),
        weight: z.number().nonnegative().nullable().optional(),
        sort_order: z.number().int().optional(),
      }),
    )
    .optional(),
});
const ExamPatch = z.strictObject({ title: z.string().min(1).max(160) });
const MarkBody = z.strictObject({
  learner_id: z.guid(),
  score: z.number().nullable().optional(),
  absence: z.enum(["missed", "excused"]).nullable().optional(),
  grade: z.string().max(16).nullable().optional(),
  row_version: z.number().int().nonnegative().nullable().optional(),
});
const BulkMarksBody = z.strictObject({
  marks: z.array(MarkBody).min(1).max(200),
});
const CorrectionBody = z.strictObject({
  learner_id: z.guid(),
  score: z.number().nullable().optional(),
  absence: z.enum(["missed", "excused"]).nullable().optional(),
  grade: z.string().max(16).nullable().optional(),
  reason: z.string().min(5).max(500),
  row_version: z.number().int().nonnegative(),
});
/**
 * The "For parents" guide (docs/HOMEWORK.md): the live shape, every key optional. A blank text, an empty list and a null
 * `minutes` mean "nothing" and are tidied away before saving.
 */
const HomeworkGuide = z.strictObject({
  about: z.string().optional(),
  needs: z.array(z.string().max(80)).max(20).optional(),
  help: z.string().optional(),
  avoid: z.string().optional(),
  minutes: z.number().int().min(1).max(600).nullable().optional(),
});
const HomeworkHandInValue = z.enum(HOMEWORK_HAND_IN);
const HomeworkBody = z.strictObject({
  class_id: z.guid(),
  subject_id: z.guid(),
  term_id: z.guid(),
  title: z.string().min(1).max(160),
  due_on: DateString,
  // Instructions may be blank (the live app allows it); `body` itself is still sent.
  body: z.string().max(8000),
  hand_in: HomeworkHandInValue.optional(),
  parent_guide: HomeworkGuide.nullable().optional(),
});
/** A field left out keeps its value; `parent_guide: null` clears the guide. The term cannot change. */
const HomeworkPatch = z
  .strictObject({
    class_id: z.guid().optional(),
    subject_id: z.guid().optional(),
    title: z.string().min(1).max(160).optional(),
    due_on: DateString.optional(),
    body: z.string().max(8000).optional(),
    hand_in: HomeworkHandInValue.optional(),
    parent_guide: HomeworkGuide.nullable().optional(),
  });
const MaterialBody = z.strictObject({
  title: z.string().min(1).max(160),
  description: z.string().max(4000).nullable().optional(),
  class_id: z.guid().nullable().optional(),
  subject_id: z.guid().nullable().optional(),
  url: z.string().max(2000).nullable().optional(),
});
const MaterialPatch = z.strictObject({
  title: z.string().min(1).max(160).optional(),
  description: z.string().max(4000).nullable().optional(),
  class_id: z.guid().nullable().optional(),
  subject_id: z.guid().nullable().optional(),
  url: z.string().max(2000).nullable().optional(),
}).refine((body) => Object.keys(body).length > 0, "At least one field is required");
const SchemeBody = z.strictObject({
  name: z.string().min(1).max(80),
  version: z.number().int().positive().optional(),
  rules: z.unknown(),
});
const ReportBody = z.strictObject({
  term_id: z.guid(),
  class_id: z.guid(),
  grading_scheme_id: z.guid().nullable().optional(),
  /** W2.9: the assessments that count; left out = every published one. An empty list = no marks on the card. */
  assessment_ids: z.array(z.guid()).max(100).optional(),
  /** W2.9: optional sections; a key left out is off. */
  options: z
    .strictObject({
      show_position: z.boolean().optional(),
      show_attendance: z.boolean().optional(),
      show_fees: z.boolean().optional(),
      next_term_begins: DateString.nullable().optional(),
    })
    .optional(),
  /** W2.10: true saves a draft hidden from families until sent. */
  draft: z.boolean().optional(),
});
/** One learner's texts. A field left out keeps its value; null or blank clears it (docs/REPORT-CARDS-OPTIONS.md). */
const ReportCardCommentEntry = z.strictObject({
  learner_id: z.guid(),
  teacher_comment: z.string().max(4000).nullable().optional(),
  principal_comment: z.string().max(4000).nullable().optional(),
});
const ReportCardCommentsBody = z.strictObject({
  class_id: z.guid(),
  term_id: z.guid(),
  comments: z.array(ReportCardCommentEntry).min(1).max(200),
});

/** Request bodies by OpenAPI operation key; test/openapi.stage910.contract.test.ts compares them with the spec. */
export const ASSESSMENT_REQUEST_SCHEMAS = {
  "POST /v1/tenants/{tenantId}/assessments": AssessmentBody,
  "PATCH /v1/tenants/{tenantId}/assessments/{assessmentId}": ExamPatch,
  "POST /v1/tenants/{tenantId}/assessments/{assessmentId}/marks": MarkBody,
  "POST /v1/tenants/{tenantId}/assessments/{assessmentId}/marks/bulk": BulkMarksBody,
  "POST /v1/tenants/{tenantId}/assessments/{assessmentId}/mark-corrections": CorrectionBody,
  "POST /v1/tenants/{tenantId}/homework-items": HomeworkBody,
  "PATCH /v1/tenants/{tenantId}/homework-items/{homeworkId}": HomeworkPatch,
  "POST /v1/tenants/{tenantId}/learning-materials": MaterialBody,
  "PATCH /v1/tenants/{tenantId}/learning-materials/{materialId}": MaterialPatch,
  "POST /v1/tenants/{tenantId}/grading-schemes": SchemeBody,
  "POST /v1/tenants/{tenantId}/report-cards": ReportBody,
  "PUT /v1/tenants/{tenantId}/report-card-comments": ReportCardCommentsBody,
} as const;

function expectedRowVersion(request: FastifyRequest, bodyVersion: number | null | undefined): number | null {
  const header = request.headers["if-match"];
  let fromHeader: number | null = null;
  if (header !== undefined) {
    const raw = String(Array.isArray(header) ? header[0] : header).replace(/^W\//, "").replaceAll('"', "");
    if (!/^\d+$/.test(raw)) throw validationError("If-Match must be a row version");
    fromHeader = Number(raw);
  }
  const fromBody = bodyVersion === undefined ? null : bodyVersion;
  if (fromHeader !== null && fromBody !== null && fromHeader !== fromBody) {
    throw validationError("If-Match and row_version disagree");
  }
  return fromHeader ?? fromBody;
}

/**
 * OD-2 + A9-9: resolve an assessment for a reader. Academics readers see any assessment (404 only when it
 * does not exist). A teacher sees only assessments of classes they teach; an assessment of another class
 * answers exactly like a missing one (404), so ids outside the teacher's scope reveal nothing. A user who
 * teaches nothing gets 403 before any lookup.
 */
async function assessmentForReader(tx: Tx, auth: RequestAuth, ip: string | null, tenantId: string, assessmentId: string) {
  const scope = await classReadScope(tx, auth, ip, "resource.academics.read");
  const assessment = await findAssessmentInScope(tx, { tenantId, assessmentId, scopeClassIds: scope });
  if (!assessment) throw notFound("Assessment not found");
  return assessment;
}

/**
 * A9-9: authorise a mark write before revealing whether the assessment exists. Academics writers: any
 * assessment. Otherwise the caller must teach some class (else 403, no lookup); an assessment outside
 * those classes answers 404 like a missing one; inside them, the caller must teach its subject (403).
 */
async function assessmentForMarkWrite(
  tx: Tx,
  auth: RequestAuth,
  ip: string | null,
  tenantId: string,
  assessmentId: string,
): Promise<PublicAssessment> {
  if (await hasPermission(tx, auth.authz, "resource.academics.write")) {
    return getAssessmentById(tx, { tenantId, assessmentId });
  }
  const classes = await teacherClassIds(tx, { tenantId, userId: auth.user.id });
  if (classes.length === 0) {
    await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
  }
  const assessment = await findAssessmentInScope(tx, { tenantId, assessmentId, scopeClassIds: classes });
  if (!assessment) throw notFound("Assessment not found");
  const assessor = await userMayAssessClassSubject(tx, {
    tenantId,
    userId: auth.user.id,
    classId: assessment.class_id,
    subjectId: assessment.subject_id,
  });
  if (!assessor) await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
  return assessment;
}

export async function registerAcademicsAssessmentRoutes(app: FastifyInstance, pool: AppPool): Promise<void> {
  app.post("/v1/tenants/:tenantId/assessments", async (request, reply) => {
    const params = request.params as { tenantId: string };
    const parsed = parseOrThrow(AssessmentBody, request.body, "class_id, subject_id, term_id, title, kind and max_score are required");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: "POST /v1/tenants/:tenantId/assessments",
        fingerprintInput: { params, body: parsed },
        status: 201,
        execute: async () => {
          const assessment = await createAssessment(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, ...parsed, ip });
          return { value: { assessment }, resourceType: "assessment", resourceId: assessment.id };
        },
        replay: async (_t, id) => {
          try {
            return { assessment: await getAssessmentById(tx, { tenantId: params.tenantId, assessmentId: id, includeArchived: true }) };
          } catch (err) {
            if (err instanceof AppError && err.statusCode === 404) return null;
            throw err;
          }
        },
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });


  app.get("/v1/tenants/:tenantId/assessments", async (request) => {
    const params = request.params as { tenantId: string };
    const query = request.query as Record<string, unknown>;
    const page = pageFrom(request);
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      const scope = await classReadScope(tx, auth, ip, "resource.academics.read");
      const out = await listAssessments(tx, {
        tenantId: params.tenantId,
        classId: optionalUuid(query.classId, "classId"),
        termId: optionalUuid(query.termId, "termId"),
        scopeClassIds: scope,
        page,
      });
      return { assessments: out.items, page: out.page };
    });
  });

  app.patch("/v1/tenants/:tenantId/assessments/:assessmentId", async (request) => {
    const params = request.params as { tenantId: string; assessmentId: string };
    assertUuid(params.assessmentId, "assessmentId");
    const parsed = parseOrThrow(ExamPatch, request.body, "title is required");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      const assessment = await updateExamTitle(tx, { tenantId: params.tenantId, assessmentId: params.assessmentId, actorUserId: auth.user.id, ...parsed, ip });
      return { assessment };
    });
  });

  app.post("/v1/tenants/:tenantId/assessments/:assessmentId/archive", async (request, reply) => {
    const params = request.params as { tenantId: string; assessmentId: string };
    assertUuid(params.assessmentId, "assessmentId");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: "POST /v1/tenants/:tenantId/assessments/:assessmentId/archive",
        fingerprintInput: { params },
        status: 200,
        execute: async () => {
          const assessment = await archiveExam(tx, { tenantId: params.tenantId, assessmentId: params.assessmentId, actorUserId: auth.user.id, ip });
          return { value: { assessment }, resourceType: "assessment_archived", resourceId: assessment.id };
        },
        replay: async () => ({ assessment: await getAssessmentById(tx, { tenantId: params.tenantId, assessmentId: params.assessmentId, includeArchived: true }) }),
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });


  app.post("/v1/tenants/:tenantId/assessments/:assessmentId/publish", async (request, reply) => {
    const params = request.params as { tenantId: string; assessmentId: string };
    assertUuid(params.assessmentId, "assessmentId");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: "POST /v1/tenants/:tenantId/assessments/:assessmentId/publish",
        fingerprintInput: { params },
        status: 200,
        execute: async () => {
          const assessment = await publishAssessment(tx, {
            tenantId: params.tenantId,
            assessmentId: params.assessmentId,
            actorUserId: auth.user.id,
            ip,
          });
          return { value: { assessment }, resourceType: "assessment", resourceId: assessment.id };
        },
        replay: async () => ({ assessment: await getAssessmentById(tx, { tenantId: params.tenantId, assessmentId: params.assessmentId, includeArchived: true }) }),
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });


  app.post("/v1/tenants/:tenantId/assessments/:assessmentId/close", async (request, reply) => {
    const params = request.params as { tenantId: string; assessmentId: string };
    assertUuid(params.assessmentId, "assessmentId");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: "POST /v1/tenants/:tenantId/assessments/:assessmentId/close",
        fingerprintInput: { params },
        status: 200,
        execute: async () => {
          const assessment = await closeAssessment(tx, {
            tenantId: params.tenantId,
            assessmentId: params.assessmentId,
            actorUserId: auth.user.id,
            ip,
          });
          return { value: { assessment }, resourceType: "assessment_closed", resourceId: assessment.id };
        },
        replay: async () => ({ assessment: await getAssessmentById(tx, { tenantId: params.tenantId, assessmentId: params.assessmentId, includeArchived: true }) }),
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });


  app.post("/v1/tenants/:tenantId/assessments/:assessmentId/marks", async (request, reply) => {
    const params = request.params as { tenantId: string; assessmentId: string };
    assertUuid(params.assessmentId, "assessmentId");
    const parsed = parseOrThrow(MarkBody, request.body, "learner_id and score or absence are required");
    const rowVersion = expectedRowVersion(request, parsed.row_version);
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await assessmentForMarkWrite(tx, auth, ip, params.tenantId, params.assessmentId);
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: "POST /v1/tenants/:tenantId/assessments/:assessmentId/marks",
        fingerprintInput: { params, body: parsed, rowVersion },
        status: rowVersion && rowVersion > 0 ? 200 : 201,
        execute: async () => {
          const mark = await upsertMark(tx, {
            tenantId: params.tenantId,
            actorUserId: auth.user.id,
            assessmentId: params.assessmentId,
            learner_id: parsed.learner_id,
            score: parsed.score,
            absence: parsed.absence,
            grade: parsed.grade,
            rowVersion,
            ip,
          });
          return { value: { mark }, resourceType: "mark_entry", resourceId: mark.id };
        },
        // A9-6: direct lookup by id.
        replay: async (_t, id) => {
          const mark = await getMarkById(tx, { tenantId: params.tenantId, markId: id });
          return mark ? { mark } : null;
        },
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });

  app.post("/v1/tenants/:tenantId/assessments/:assessmentId/marks/bulk", async (request, reply) => {
    const params = request.params as { tenantId: string; assessmentId: string };
    assertUuid(params.assessmentId, "assessmentId");
    const parsed = parseOrThrow(BulkMarksBody, request.body, "marks (1 to 200 items) is required");
    const seen = new Set<string>();
    for (const item of parsed.marks) {
      if (seen.has(item.learner_id)) throw validationError("Duplicate learner_id in marks");
      seen.add(item.learner_id);
    }
    const marks = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await assessmentForMarkWrite(tx, auth, ip, params.tenantId, params.assessmentId);
      const saved: Array<Awaited<ReturnType<typeof upsertMark>>> = [];
      for (const item of parsed.marks) {
        saved.push(
          await upsertMark(tx, {
            tenantId: params.tenantId,
            actorUserId: auth.user.id,
            assessmentId: params.assessmentId,
            learner_id: item.learner_id,
            score: item.score,
            absence: item.absence,
            grade: item.grade,
            rowVersion: item.row_version ?? null,
            ip,
          }),
        );
      }
      return saved;
    });
    return reply.status(200).send({ marks });
  });

  app.get("/v1/tenants/:tenantId/assessments/:assessmentId/marks", async (request) => {
    const params = request.params as { tenantId: string; assessmentId: string };
    assertUuid(params.assessmentId, "assessmentId");
    const page = pageFrom(request);
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await assessmentForReader(tx, auth, ip, params.tenantId, params.assessmentId);
      const out = await listMarks(tx, { tenantId: params.tenantId, assessmentId: params.assessmentId, page });
      return { marks: out.items, page: out.page };
    });
  });

  // OD-1: correct a mark on a published assessment. Academics writers only (class assessors cannot).
  app.post("/v1/tenants/:tenantId/assessments/:assessmentId/mark-corrections", async (request, reply) => {
    const params = request.params as { tenantId: string; assessmentId: string };
    assertUuid(params.assessmentId, "assessmentId");
    const parsed = parseOrThrow(CorrectionBody, request.body, "learner_id, score or absence, reason and row_version are required");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: "POST /v1/tenants/:tenantId/assessments/:assessmentId/mark-corrections",
        fingerprintInput: { params, body: parsed },
        status: 201,
        execute: async () => {
          const done = await correctMark(tx, {
            tenantId: params.tenantId,
            actorUserId: auth.user.id,
            assessmentId: params.assessmentId,
            learner_id: parsed.learner_id,
            score: parsed.score,
            absence: parsed.absence,
            grade: parsed.grade,
            reason: parsed.reason,
            rowVersion: parsed.row_version,
            ip,
          });
          return { value: done, resourceType: "mark_correction", resourceId: done.correction.id };
        },
        replay: async (_t, id) => getMarkCorrectionById(tx, { tenantId: params.tenantId, correctionId: id }),
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });


  app.get("/v1/tenants/:tenantId/assessments/:assessmentId/mark-corrections", async (request) => {
    const params = request.params as { tenantId: string; assessmentId: string };
    assertUuid(params.assessmentId, "assessmentId");
    const page = pageFrom(request);
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await assessmentForReader(tx, auth, ip, params.tenantId, params.assessmentId);
      const out = await listMarkCorrections(tx, { tenantId: params.tenantId, assessmentId: params.assessmentId, page });
      return { corrections: out.items, page: out.page };
    });
  });

  app.post("/v1/tenants/:tenantId/homework-items", async (request, reply) => {
    const params = request.params as { tenantId: string };
    const parsed = parseOrThrow(HomeworkBody, request.body, "class_id, subject_id, term_id, title, due_on and body are required");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await authoriseContentWrite(tx, auth, ip, async () => [{ classId: parsed.class_id, subjectId: parsed.subject_id }]);
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: "POST /v1/tenants/:tenantId/homework-items",
        fingerprintInput: { params, body: parsed },
        status: 201,
        execute: async () => {
          const homework = await createHomework(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, ...parsed, ip });
          return { value: { homework }, resourceType: "homework_item", resourceId: homework.id };
        },
        replay: async (_t, id) => {
          const homework = await getHomeworkById(tx, { tenantId: params.tenantId, homeworkId: id });
          return homework ? { homework } : null;
        },
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });


  // Same permission as the create above (docs/HOMEWORK.md): a person who may set homework may change or archive it.
  app.patch("/v1/tenants/:tenantId/homework-items/:homeworkId", async (request) => {
    const params = request.params as { tenantId: string; homeworkId: string };
    assertUuid(params.homeworkId, "homeworkId");
    const parsed = parseOrThrow(HomeworkPatch, request.body, "at least one homework field is required");
    if (Object.keys(parsed).length === 0) throw validationError("at least one homework field is required");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await authoriseContentWrite(tx, auth, ip, async () => {
        const now = await getHomeworkById(tx, { tenantId: params.tenantId, homeworkId: params.homeworkId });
        if (!now) return [];
        const moved = parsed.class_id !== undefined || parsed.subject_id !== undefined;
        return [
          { classId: now.class_id, subjectId: now.subject_id },
          ...(moved ? [{ classId: parsed.class_id ?? now.class_id, subjectId: parsed.subject_id ?? now.subject_id }] : []),
        ];
      });
      const homework = await updateHomework(tx, {
        tenantId: params.tenantId,
        homeworkId: params.homeworkId,
        actorUserId: auth.user.id,
        ...parsed,
        ip,
      });
      return { homework };
    });
  });

  // "Delete" on the API is an archive (decision N10): the item leaves every list, nothing is removed, no restore.
  app.post("/v1/tenants/:tenantId/homework-items/:homeworkId/archive", async (request, reply) => {
    const params = request.params as { tenantId: string; homeworkId: string };
    assertUuid(params.homeworkId, "homeworkId");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await authoriseContentWrite(tx, auth, ip, async () => {
        const now = await getHomeworkById(tx, { tenantId: params.tenantId, homeworkId: params.homeworkId });
        return now ? [{ classId: now.class_id, subjectId: now.subject_id }] : [];
      });
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: "POST /v1/tenants/:tenantId/homework-items/:homeworkId/archive",
        fingerprintInput: { params },
        status: 200,
        execute: async () => {
          const homework = await archiveHomework(tx, {
            tenantId: params.tenantId,
            homeworkId: params.homeworkId,
            actorUserId: auth.user.id,
            ip,
          });
          return { value: { homework }, resourceType: "homework_item_archived", resourceId: homework.id };
        },
        replay: async () => {
          const homework = await getHomeworkById(tx, { tenantId: params.tenantId, homeworkId: params.homeworkId });
          return homework ? { homework } : null;
        },
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });


  app.get("/v1/tenants/:tenantId/homework-items", async (request) => {
    const params = request.params as { tenantId: string };
    const classId = optionalUuid((request.query as { classId?: unknown }).classId, "classId");
    const page = pageFrom(request);
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.read", { ip, deferAudit: true });
      const out = await listHomework(tx, { tenantId: params.tenantId, classId, page });
      return { homework: out.items, page: out.page };
    });
  });

  app.post("/v1/tenants/:tenantId/learning-materials", async (request, reply) => {
    const params = request.params as { tenantId: string };
    const parsed = parseOrThrow(MaterialBody, request.body, "title is required");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await authoriseContentWrite(tx, auth, ip, async () => [{ classId: parsed.class_id ?? null, subjectId: parsed.subject_id ?? null }]);
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: "POST /v1/tenants/:tenantId/learning-materials",
        fingerprintInput: { params, body: parsed },
        status: 201,
        execute: async () => {
          const material = await registerLearningMaterial(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, ...parsed, ip });
          return { value: { material }, resourceType: "learning_material", resourceId: material.id };
        },
        replay: async (_t, id) => {
          const material = await getLearningMaterialById(tx, { tenantId: params.tenantId, materialId: id });
          return material ? { material } : null;
        },
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });


  app.patch("/v1/tenants/:tenantId/learning-materials/:materialId", async (request) => {
    const params = request.params as { tenantId: string; materialId: string };
    assertUuid(params.materialId, "materialId");
    const parsed = parseOrThrow(MaterialPatch, request.body, "at least one material field is required");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await authoriseContentWrite(tx, auth, ip, async () => {
        const now = await getLearningMaterialById(tx, { tenantId: params.tenantId, materialId: params.materialId });
        if (!now) return [];
        const moved = parsed.class_id !== undefined || parsed.subject_id !== undefined;
        return [
          { classId: now.class_id, subjectId: now.subject_id },
          ...(moved
            ? [{ classId: parsed.class_id !== undefined ? parsed.class_id : now.class_id, subjectId: parsed.subject_id !== undefined ? parsed.subject_id : now.subject_id }]
            : []),
        ];
      });
      const material = await updateLearningMaterial(tx, {
        tenantId: params.tenantId,
        materialId: params.materialId,
        actorUserId: auth.user.id,
        ...parsed,
        ip,
      });
      return { material };
    });
  });

  app.post("/v1/tenants/:tenantId/learning-materials/:materialId/archive", async (request, reply) => {
    const params = request.params as { tenantId: string; materialId: string };
    assertUuid(params.materialId, "materialId");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await authoriseContentWrite(tx, auth, ip, async () => {
        const now = await getLearningMaterialById(tx, { tenantId: params.tenantId, materialId: params.materialId });
        return now ? [{ classId: now.class_id, subjectId: now.subject_id }] : [];
      });
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: "POST /v1/tenants/:tenantId/learning-materials/:materialId/archive",
        fingerprintInput: { params },
        status: 200,
        execute: async () => {
          const material = await archiveLearningMaterial(tx, { tenantId: params.tenantId, materialId: params.materialId, actorUserId: auth.user.id, ip });
          return { value: { material }, resourceType: "learning_material_archived", resourceId: material.id };
        },
        replay: async () => {
          const material = await getLearningMaterialById(tx, { tenantId: params.tenantId, materialId: params.materialId });
          return material ? { material } : null;
        },
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });


  for (const [action, published] of [["publish", true], ["unpublish", false]] as const) {
    app.post(`/v1/tenants/:tenantId/learning-materials/:materialId/${action}`, async (request, reply) => {
      const params = request.params as { tenantId: string; materialId: string };
      assertUuid(params.materialId, "materialId");
      const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
        await authoriseContentWrite(tx, auth, ip, async () => {
          const now = await getLearningMaterialById(tx, { tenantId: params.tenantId, materialId: params.materialId });
          return now ? [{ classId: now.class_id, subjectId: now.subject_id }] : [];
        });
        return runIdempotent(tx, {
          key: parseIdempotencyKey(request.headers["idempotency-key"]),
          config: app.appConfig,
          routeTemplate: `POST /v1/tenants/:tenantId/learning-materials/:materialId/${action}`,
          fingerprintInput: { params },
          status: 200,
          execute: async () => {
            const material = await setLearningMaterialPublished(tx, {
              tenantId: params.tenantId,
              materialId: params.materialId,
              actorUserId: auth.user.id,
              published,
              ip,
            });
            return { value: { material }, resourceType: `learning_material_${action}ed`, resourceId: material.id };
          },
          replay: async () => {
            const material = await getLearningMaterialById(tx, { tenantId: params.tenantId, materialId: params.materialId });
            return material ? { material } : null;
          },
        });
      });
      if (out.replayed) reply.header("Idempotent-Replayed", "true");
      return reply.status(out.status).send(out.value);
    });
  }

  app.get("/v1/tenants/:tenantId/learning-materials", async (request) => {
    const params = request.params as { tenantId: string };
    const classId = optionalUuid((request.query as { classId?: unknown }).classId, "classId");
    const page = pageFrom(request);
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.read", { ip, deferAudit: true });
      const out = await listLearningMaterials(tx, { tenantId: params.tenantId, classId, page });
      return { materials: out.items, page: out.page };
    });
  });

  app.post("/v1/tenants/:tenantId/grading-schemes", async (request, reply) => {
    const params = request.params as { tenantId: string };
    const parsed = parseOrThrow(SchemeBody, request.body, "name and rules are required");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: "POST /v1/tenants/:tenantId/grading-schemes",
        fingerprintInput: { params, body: parsed },
        status: 201,
        execute: async () => {
          const scheme = await createGradingScheme(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, ...parsed, ip });
          return { value: { scheme }, resourceType: "grading_scheme", resourceId: scheme.id };
        },
        replay: async (_t, id) => {
          const scheme = await getGradingSchemeById(tx, { tenantId: params.tenantId, schemeId: id });
          return scheme ? { scheme } : null;
        },
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });


  app.get("/v1/tenants/:tenantId/grading-schemes", async (request) => {
    const params = request.params as { tenantId: string };
    const page = pageFrom(request);
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.read", { ip, deferAudit: true });
      const out = await listGradingSchemes(tx, { tenantId: params.tenantId, page });
      return { schemes: out.items, page: out.page };
    });
  });

  app.post("/v1/tenants/:tenantId/report-cards", async (request, reply) => {
    const params = request.params as { tenantId: string };
    const parsed = parseOrThrow(ReportBody, request.body, "term_id and class_id are required");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      // W2.9: a card must not carry a figure the person who makes it cannot read, so these sections also need that area's read right.
      if (parsed.options?.show_attendance) await requirePermission(tx, auth.authz, "resource.attendance.read", { ip, deferAudit: true });
      if (parsed.options?.show_fees) await requirePermission(tx, auth.authz, "resource.finance.read", { ip, deferAudit: true });
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: "POST /v1/tenants/:tenantId/report-cards",
        fingerprintInput: { params, body: parsed },
        status: 201,
        execute: async () => {
          const report_card = await publishReportCard(tx, {
            tenantId: params.tenantId,
            termId: parsed.term_id,
            classId: parsed.class_id,
            gradingSchemeId: parsed.grading_scheme_id ?? null,
            assessmentIds: parsed.assessment_ids ?? null,
            options: parsed.options
              ? {
                  showPosition: parsed.options.show_position,
                  showAttendance: parsed.options.show_attendance,
                  showFees: parsed.options.show_fees,
                  nextTermBegins: parsed.options.next_term_begins,
                }
              : null,
            draft: parsed.draft === true,
            actorUserId: auth.user.id,
            ip,
          });
          return { value: { report_card }, resourceType: "report_card", resourceId: report_card.id };
        },
        replay: async (_t, id) => {
          try {
            return { report_card: await getReportCardById(tx, { tenantId: params.tenantId, reportCardId: id }) };
          } catch (err) {
            if (err instanceof AppError && err.statusCode === 404) return null;
            throw err;
          }
        },
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });


  app.get("/v1/tenants/:tenantId/report-cards", async (request) => {
    const params = request.params as { tenantId: string };
    const query = request.query as { classId?: string; termId?: string };
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      const scope = await classReadScope(tx, auth, ip, "resource.academics.read");
      const out = await listReportCards(tx, {
        tenantId: params.tenantId,
        page: pageFrom(request),
        classId: optionalUuid(query.classId, "classId"),
        termId: optionalUuid(query.termId, "termId"),
        scopeClassIds: scope,
      });
      return { report_cards: out.items, page: out.page };
    });
  });

  // W2.10: send a draft report card to families (no withdraw per N11)
  app.post("/v1/tenants/:tenantId/report-cards/:reportCardId/send", async (request) => {
    const params = request.params as { tenantId: string; reportCardId: string };
    assertUuid(params.reportCardId, "reportCardId");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      const report_card = await sendReportCard(tx, {
        tenantId: params.tenantId,
        reportCardId: params.reportCardId,
        actorUserId: auth.user.id,
        ip,
      });
      return { report_card };
    });
  });

  // ---- W2.9: report card comments (migration 153, docs/REPORT-CARDS-OPTIONS.md)
  app.get("/v1/tenants/:tenantId/report-card-comments", async (request) => {
    const params = request.params as { tenantId: string };
    const query = request.query as { classId?: string; termId?: string };
    const classId = String(query.classId ?? "");
    const termId = String(query.termId ?? "");
    assertUuid(classId, "classId");
    assertUuid(termId, "termId");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      const scope = await classReadScope(tx, auth, ip, "resource.academics.read");
      const page = pageFrom(request);
      if (scope !== null && !scope.includes(classId)) return { items: [], page: { next_cursor: null, limit: page.limit } };
      const out = await listReportCardComments(tx, { tenantId: params.tenantId, classId, termId, page });
      return { items: out.items, page: out.page };
    });
  });

  app.put("/v1/tenants/:tenantId/report-card-comments", async (request) => {
    const params = request.params as { tenantId: string };
    const parsed = parseOrThrow(ReportCardCommentsBody, request.body, "class_id, term_id and comments are required");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      const authority = await authoriseCommentWrite(tx, auth.authz, parsed.class_id, ip);
      const items = await saveReportCardComments(tx, {
        tenantId: params.tenantId,
        classId: parsed.class_id,
        termId: parsed.term_id,
        authority,
        comments: parsed.comments.map((c) => ({
          learnerId: c.learner_id,
          teacher: c.teacher_comment,
          principal: c.principal_comment,
        })),
        actorUserId: auth.user.id,
        ip,
      });
      return { items };
    });
  });

  app.delete("/v1/tenants/:tenantId/report-card-comments", async (request) => {
    const params = request.params as { tenantId: string };
    const query = request.query as { classId?: string; termId?: string };
    const classId = String(query.classId ?? "");
    const termId = String(query.termId ?? "");
    assertUuid(classId, "classId");
    assertUuid(termId, "termId");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      const authority = await authoriseCommentWrite(tx, auth.authz, classId, ip);
      return clearReportCardComments(tx, {
        tenantId: params.tenantId,
        classId,
        termId,
        authority,
        actorUserId: auth.user.id,
        ip,
      });
    });
  });

  app.get("/v1/tenants/:tenantId/report-cards/:reportCardId/export", async (request, reply) => {
    const params = request.params as { tenantId: string; reportCardId: string };
    assertUuid(params.reportCardId, "reportCardId");
    const formatRaw = String((request.query as { format?: string }).format ?? "json").toLowerCase();
    if (formatRaw !== "json" && formatRaw !== "csv" && formatRaw !== "pdf") {
      throw validationError("format must be json, csv or pdf");
    }
    const card = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      const scope = await classReadScope(tx, auth, ip, "resource.academics.read");
      const rc = await getReportCardById(tx, { tenantId: params.tenantId, reportCardId: params.reportCardId });
      if (scope !== null && !scope.includes(rc.class_id)) throw notFound("Report card not found");
      return rc;
    });
    if (formatRaw === "csv") {
      const rows = card.figures.learners.map((l) => [
        l.learner_id,
        l.sum,
        l.count,
        l.average ?? "",
        l.grade ?? "",
      ]);
      const csv = toCsv(["learner_id", "sum", "count", "average", "grade"], rows);
      return reply
        .header("content-type", "text/csv; charset=utf-8")
        .header("content-disposition", `attachment; filename="report-card-${card.id}.csv"`)
        .send(csv);
    }
    if (formatRaw === "pdf") {
      const lines = [
        `Report Card ID: ${card.id}`,
        `Class ID: ${card.class_id} | Term ID: ${card.term_id}`,
        `Published: ${card.published_at}`,
        `Numeric learners: ${card.figures.learners.length}`,
        ...card.figures.learners.map(
          (l) => `Learner ${l.learner_id}: sum=${l.sum}, avg=${l.average ?? "-"}, grade=${l.grade ?? "-"}`,
        ),
        `CBE learners: ${card.figures.cbe.learners.length}`,
        `Competency learners: ${card.figures.competencies.learners.length}`,
      ];
      const pdf = renderSimplePdf("FigBloom Report Card", lines);
      return reply
        .header("content-type", "application/pdf")
        .header("content-disposition", `attachment; filename="report-card-${card.id}.pdf"`)
        .send(pdf);
    }
    return { report_card: card };
  });
}
