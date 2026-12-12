import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppPool } from "../../db/pool.js";
import {
  archiveHeMeeting,
  createHeCourse,
  createHeEnrolment,
  createHeMeeting,
  createHeSection,
  createOnlinePaper,
  archiveOnlinePaper,
  correctHeGrade,
  getHeGradeForEnrolment,
  getHeGradeVersion,
  listHeGradeRevisions,
  getHeCourseById,
  getHeEnrolmentById,
  getHeMeetingById,
  getHeSectionById,
  getOnlinePaperById,
  readOnlinePaper,
  getOnlineAttempt,
  listHeCourses,
  listHeEnrolments,
  listHeMeetings,
  listHeSections,
  listOnlinePapers,
  recordHeGrade,
  publishOnlinePaper,
  startOnlineAttempt,
  submitOnlineAttempt,
  updateHeCourse,
  updateHeMeeting,
  updateHeSection,
  updateOnlinePaper,
  withdrawHeEnrolment,
} from "../../modules/academics/higherEd.js";
import { parseIdempotencyKey, runIdempotent } from "../../modules/idempotency/idempotency.js";
import { getLiveKitProvider } from "../../modules/communications/livekitProvider.js";
import { requirePermission } from "../../modules/rbac/authorize.js";
import { closeOverduePaperAttempts, startMyAttempt, submitMyAttempt } from "../../modules/student/exams.js";
import { assertMyOwnLearner, LEARNER_NOT_FOUND, myOwnLearner } from "../../modules/student/self.js";
import type { Tx } from "../../db/sql.js";
import { conflict, notFound, validationError } from "../errors.js";
import type { RequestAuth } from "../middleware/authContext.js";
import { assertUuid, authoriseContentWrite, inTenant, optionalBool, optionalUuid, pageFrom } from "../routeKit.js";
import { parseOrThrow } from "../validation.js";
import { STUDENT_SELF_READ } from "./family.js";

/**
 * Student accounts (docs/STUDENT-ACCOUNTS.md, owner decision 4): a `student` member reaches the two attempt endpoints for
 * their OWN learner only (a published paper of their own class; their own attempt), never with a score. Returns the
 * caller's own learner id for a student, null for anyone else (who keeps the `resource.academics.write` rule).
 */
async function studentSitter(tx: Tx, auth: RequestAuth, ip: string | null): Promise<string | null> {
  if (auth.authz.membership?.role !== "student") return null;
  await requirePermission(tx, auth.authz, STUDENT_SELF_READ, { ip, deferAudit: true });
  const own = await myOwnLearner(tx);
  if (!own) throw notFound(LEARNER_NOT_FOUND);
  return own.learner_id;
}

const CourseBody = z.strictObject({
  code: z.string().min(1).max(32),
  title: z.string().min(1).max(160),
  credit_hours: z.number().positive().optional(),
  /** Optional free text (1-100 characters): the department the course belongs to. */
  department: z.string().min(1).max(100).nullable().optional(),
});
/** Change a course's title and/or department (`null` clears it). The code and the credit hours never change. */
const CoursePatch = z
  .strictObject({
    title: z.string().min(1).max(160).optional(),
    department: z.string().min(1).max(100).nullable().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, "At least one course field is required");
const SectionBody = z.strictObject({
  course_id: z.guid(),
  term_id: z.guid(),
  label: z.string().min(1).max(32),
  /** A staff record of this school (a lecturer). Optional: a section may have none yet. */
  instructor_staff_id: z.guid().nullable().optional(),
  /** Optional: where the section meets (1-64 characters) and how many learners it is meant for (1-10000). */
  room: z.string().min(1).max(64).nullable().optional(),
  capacity: z.number().int().min(1).max(10000).nullable().optional(),
});
/** Name, change or clear (`null`) a section's instructor, room and capacity. At least one field. */
const SectionPatch = z
  .strictObject({
    instructor_staff_id: z.guid().nullable().optional(),
    room: z.string().min(1).max(64).nullable().optional(),
    capacity: z.number().int().min(1).max(10000).nullable().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, "At least one section field is required");
const MeetingTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/);
const MeetingBody = z.strictObject({
  day_of_week: z.number().int().min(1).max(7),
  starts_at: MeetingTime,
  ends_at: MeetingTime,
  /** What the meeting is (Lecture, Lab ...). */
  label: z.string().min(1).max(64).nullable().optional(),
  room: z.string().min(1).max(64).nullable().optional(),
});
const MeetingPatch = z
  .strictObject({
    day_of_week: z.number().int().min(1).max(7).optional(),
    starts_at: MeetingTime.optional(),
    ends_at: MeetingTime.optional(),
    label: z.string().min(1).max(64).nullable().optional(),
    room: z.string().min(1).max(64).nullable().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, "At least one meeting field is required");
const EnrolBody = z.strictObject({ section_id: z.guid(), learner_id: z.guid() });
const GradeBody = z.strictObject({ score: z.number(), grade: z.string().max(16).nullable().optional() });
const GradeCorrectionBody = z.strictObject({
  score: z.number(),
  grade: z.string().max(16).nullable().optional(),
  reason: z.string().min(5).max(500),
  row_version: z.number().int().positive(),
});
const QuestionSchema = z.strictObject({
  id: z.string().min(1).max(64),
  prompt: z.string().min(1).max(1000),
  kind: z.enum(["mcq", "true_false", "short_answer", "long_answer"]),
  options: z.array(z.string().min(1).max(200)).optional(),
  correct_answer: z.string().max(200).optional(),
  model_answer: z.string().max(4000).nullable().optional(),
  points: z.number().positive().max(1000),
});
/**
 * W2.12 (migration 156, docs/EXAM-PAPERS.md): the optional fields of a paper, on create and on PATCH. All optional, so a
 * body from before them is accepted exactly as it was. `null` clears opens_at, closes_at, duration_minutes, assessment_id
 * and body where the paper may be without them (a read-only paper cannot lose its body). The rules that tie them together
 * (a read-only paper needs its text and has no questions or time limit, the window closes after it opens, the link is to an
 * exam of the same class and subject) are checked against the stored paper in `modules/academics/higherEd.ts`.
 */
const PaperFields = {
  /** An exam, or a test / CAT (the same engine; the word the school uses). Default "exam". */
  kind: z.enum(["exam", "assessment"]).optional(),
  /** "online": the learner sits it in the app (default). "read": the learner reads its typed text, nothing is sat online. */
  mode: z.enum(["online", "read"]).optional(),
  /** Shown to the learner before and while they sit it; at most 4000 characters after trimming. */
  instructions: z.string().max(4000).optional(),
  /** The typed text of a read-only paper (1 to 50000 characters after trimming). */
  body: z.string().max(50000).nullable().optional(),
  /** When learners may start it (null: as soon as it is published) and when it closes (null: never). */
  opens_at: z.iso.datetime({ offset: true }).nullable().optional(),
  closes_at: z.iso.datetime({ offset: true }).nullable().optional(),
  /** The time allowed once started, in minutes (1 to 600); an online paper only. */
  duration_minutes: z.number().int().min(1).max(600).nullable().optional(),
  /** The exam (assessment) its scores will go into: same class and subject, kind exam, a draft, of the current term. */
  assessment_id: z.guid().nullable().optional(),
};
const PaperBody = z.strictObject({
  class_id: z.guid(),
  subject_id: z.guid(),
  title: z.string().min(1).max(160),
  max_score: z.number().positive(),
  questions: z.array(QuestionSchema).nullable().optional(),
  ...PaperFields,
});
const PaperPatch = z.strictObject({
  title: z.string().min(1).max(160).optional(),
  max_score: z.number().positive().max(10000).optional(),
  questions: z.array(QuestionSchema).nullable().optional(),
  ...PaperFields,
}).refine((body) => Object.keys(body).length > 0, "At least one exam paper field is required");
const AttemptBody = z.strictObject({ learner_id: z.guid() });
const SubmitBody = z.strictObject({
  score: z.number().optional(),
  answers: z.record(z.string(), z.string()).optional(),
});
/** W2.13: the marker's manual marks (by question id), per-question feedback and the final score of one submitted script. */
const MarkAttemptBody = z.strictObject({
  manual_marks: z.record(z.string(), z.number().min(0).max(1000)).optional(),
  feedback: z.record(z.string(), z.string().max(1000)).optional(),
  final_score: z.number().min(0).max(10000),
});
/** W2.13: extend one learner's deadline and/or excuse their attempt (`null` clears the extension or the reason). */
const OverrideAttemptBody = z.strictObject({
  extended_until: z.iso.datetime({ offset: true }).nullable().optional(),
  excused: z.boolean().optional(),
  excuse_reason: z.string().max(500).nullable().optional(),
});

/** Request bodies by OpenAPI operation key; test/openapi.stage910.contract.test.ts compares them with the spec. */
export const HIGHER_REQUEST_SCHEMAS = {
  "POST /v1/tenants/{tenantId}/he-courses": CourseBody,
  "PATCH /v1/tenants/{tenantId}/he-courses/{courseId}": CoursePatch,
  "POST /v1/tenants/{tenantId}/he-sections": SectionBody,
  "PATCH /v1/tenants/{tenantId}/he-sections/{sectionId}": SectionPatch,
  "POST /v1/tenants/{tenantId}/he-sections/{sectionId}/meetings": MeetingBody,
  "PATCH /v1/tenants/{tenantId}/he-section-meetings/{meetingId}": MeetingPatch,
  "POST /v1/tenants/{tenantId}/he-enrolments": EnrolBody,
  "POST /v1/tenants/{tenantId}/he-enrolments/{enrolmentId}/grade": GradeBody,
  "POST /v1/tenants/{tenantId}/he-enrolments/{enrolmentId}/grade-corrections": GradeCorrectionBody,
  "POST /v1/tenants/{tenantId}/online-exam-papers": PaperBody,
  "PATCH /v1/tenants/{tenantId}/online-exam-papers/{paperId}": PaperPatch,
  "POST /v1/tenants/{tenantId}/online-exam-papers/{paperId}/attempts": AttemptBody,
  "POST /v1/tenants/{tenantId}/online-exam-attempts/{attemptId}/submit": SubmitBody,
  "POST /v1/tenants/{tenantId}/online-exam-attempts/{attemptId}/mark": MarkAttemptBody,
  "POST /v1/tenants/{tenantId}/online-exam-papers/{paperId}/attempts/{attemptId}/override": OverrideAttemptBody,
} as const;

export async function registerAcademicsHigherRoutes(app: FastifyInstance, pool: AppPool): Promise<void> {
  app.post("/v1/tenants/:tenantId/he-courses", async (request, reply) => {
    const params = request.params as { tenantId: string };
    const parsed = parseOrThrow(CourseBody, request.body, "code and title are required");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: "POST /v1/tenants/:tenantId/he-courses",
        fingerprintInput: { params, body: parsed },
        status: 201,
        execute: async () => {
          const course = await createHeCourse(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, ...parsed, ip });
          return { value: { course }, resourceType: "he_course", resourceId: course.id };
        },
        replay: async (_t, id) => {
          const course = await getHeCourseById(tx, { tenantId: params.tenantId, id });
          return course ? { course } : null;
        },
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });

  app.get("/v1/tenants/:tenantId/he-courses", async (request) => {
    const params = request.params as { tenantId: string };
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.read", { ip, deferAudit: true });
      const out = await listHeCourses(tx, { tenantId: params.tenantId, page: pageFrom(request) });
      return { courses: out.items, page: out.page };
    });
  });

  // Change a course's title and/or department. Same permission as creating a course. Naturally idempotent, so no key.
  app.patch("/v1/tenants/:tenantId/he-courses/:courseId", async (request) => {
    const params = request.params as { tenantId: string; courseId: string };
    assertUuid(params.courseId, "courseId");
    const parsed = parseOrThrow(CoursePatch, request.body, "at least one of title and department is required");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      const course = await updateHeCourse(tx, {
        tenantId: params.tenantId,
        actorUserId: auth.user.id,
        courseId: params.courseId,
        ...parsed,
        ip,
      });
      return { course };
    });
  });

  app.post("/v1/tenants/:tenantId/he-sections", async (request, reply) => {
    const params = request.params as { tenantId: string };
    const parsed = parseOrThrow(SectionBody, request.body, "course_id, term_id and label are required");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: "POST /v1/tenants/:tenantId/he-sections",
        fingerprintInput: { params, body: parsed },
        status: 201,
        execute: async () => {
          const section = await createHeSection(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, ...parsed, ip });
          return { value: { section }, resourceType: "he_section", resourceId: section.id };
        },
        replay: async (_t, id) => {
          const section = await getHeSectionById(tx, { tenantId: params.tenantId, id });
          return section ? { section } : null;
        },
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });

  // Name, change or clear (null) a section's instructor, room and capacity. Same permission as creating a section. Naturally
  // idempotent, so no key.
  app.patch("/v1/tenants/:tenantId/he-sections/:sectionId", async (request) => {
    const params = request.params as { tenantId: string; sectionId: string };
    assertUuid(params.sectionId, "sectionId");
    const parsed = parseOrThrow(SectionPatch, request.body, "at least one of instructor_staff_id, room and capacity is required");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      const section = await updateHeSection(tx, {
        tenantId: params.tenantId,
        actorUserId: auth.user.id,
        sectionId: params.sectionId,
        ...parsed,
        ip,
      });
      return { section };
    });
  });

  app.get("/v1/tenants/:tenantId/he-sections", async (request) => {
    const params = request.params as { tenantId: string };
    const courseId = optionalUuid((request.query as { courseId?: unknown }).courseId, "courseId");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.read", { ip, deferAudit: true });
      const out = await listHeSections(tx, { tenantId: params.tenantId, courseId, page: pageFrom(request) });
      return { sections: out.items, page: out.page };
    });
  });

  // A section's weekly meetings (W1.8). Reads need academics.read; writes need academics.write, as the rest of the section.
  app.get("/v1/tenants/:tenantId/he-sections/:sectionId/meetings", async (request) => {
    const params = request.params as { tenantId: string; sectionId: string };
    assertUuid(params.sectionId, "sectionId");
    const active = optionalBool((request.query as { active?: unknown }).active, "active");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.read", { ip, deferAudit: true });
      const out = await listHeMeetings(tx, {
        tenantId: params.tenantId,
        sectionId: params.sectionId,
        active: active ?? undefined,
        page: pageFrom(request),
      });
      return { meetings: out.items, page: out.page };
    });
  });

  app.post("/v1/tenants/:tenantId/he-sections/:sectionId/meetings", async (request, reply) => {
    const params = request.params as { tenantId: string; sectionId: string };
    assertUuid(params.sectionId, "sectionId");
    const parsed = parseOrThrow(MeetingBody, request.body, "day_of_week, starts_at and ends_at are required");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: "POST /v1/tenants/:tenantId/he-sections/:sectionId/meetings",
        fingerprintInput: { params, body: parsed },
        status: 201,
        execute: async () => {
          const meeting = await createHeMeeting(tx, {
            tenantId: params.tenantId,
            actorUserId: auth.user.id,
            sectionId: params.sectionId,
            ...parsed,
            ip,
          });
          return { value: { meeting }, resourceType: "he_section_meeting", resourceId: meeting.id };
        },
        replay: async (_t, id) => {
          const meeting = await getHeMeetingById(tx, { tenantId: params.tenantId, meetingId: id });
          return meeting ? { meeting } : null;
        },
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });

  app.patch("/v1/tenants/:tenantId/he-section-meetings/:meetingId", async (request) => {
    const params = request.params as { tenantId: string; meetingId: string };
    assertUuid(params.meetingId, "meetingId");
    const parsed = parseOrThrow(MeetingPatch, request.body, "at least one meeting field is required");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      const meeting = await updateHeMeeting(tx, {
        tenantId: params.tenantId,
        actorUserId: auth.user.id,
        meetingId: params.meetingId,
        ...parsed,
        ip,
      });
      return { meeting };
    });
  });

  app.post("/v1/tenants/:tenantId/he-section-meetings/:meetingId/archive", async (request, reply) => {
    const params = request.params as { tenantId: string; meetingId: string };
    assertUuid(params.meetingId, "meetingId");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: "POST /v1/tenants/:tenantId/he-section-meetings/:meetingId/archive",
        fingerprintInput: { params },
        status: 200,
        execute: async () => {
          const meeting = await archiveHeMeeting(tx, {
            tenantId: params.tenantId,
            actorUserId: auth.user.id,
            meetingId: params.meetingId,
            ip,
          });
          return { value: { meeting }, resourceType: "he_section_meeting", resourceId: meeting.id };
        },
        replay: async () => {
          const meeting = await getHeMeetingById(tx, { tenantId: params.tenantId, meetingId: params.meetingId });
          return meeting ? { meeting } : null;
        },
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });

  app.post("/v1/tenants/:tenantId/he-enrolments", async (request, reply) => {
    const params = request.params as { tenantId: string };
    const parsed = parseOrThrow(EnrolBody, request.body, "section_id and learner_id are required");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: "POST /v1/tenants/:tenantId/he-enrolments",
        fingerprintInput: { params, body: parsed },
        status: 201,
        execute: async () => {
          const enrolment = await createHeEnrolment(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, ...parsed, ip });
          return { value: { enrolment }, resourceType: "he_enrolment", resourceId: enrolment.id };
        },
        replay: async (_t, id) => {
          const enrolment = await getHeEnrolmentById(tx, { tenantId: params.tenantId, id });
          return enrolment ? { enrolment } : null;
        },
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });

  // Withdraw a learner from a section (W1.8): status becomes 'withdrawn', with the time and the person. Final, never a delete.
  // Withdrawing one that is already withdrawn returns it unchanged. Same permission as enrolling.
  app.post("/v1/tenants/:tenantId/he-enrolments/:enrolmentId/withdraw", async (request, reply) => {
    const params = request.params as { tenantId: string; enrolmentId: string };
    assertUuid(params.enrolmentId, "enrolmentId");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: "POST /v1/tenants/:tenantId/he-enrolments/:enrolmentId/withdraw",
        fingerprintInput: { params },
        status: 200,
        execute: async () => {
          const enrolment = await withdrawHeEnrolment(tx, {
            tenantId: params.tenantId,
            actorUserId: auth.user.id,
            enrolmentId: params.enrolmentId,
            ip,
          });
          return { value: { enrolment }, resourceType: "he_enrolment", resourceId: enrolment.id };
        },
        replay: async () => {
          const enrolment = await getHeEnrolmentById(tx, { tenantId: params.tenantId, id: params.enrolmentId });
          return enrolment ? { enrolment } : null;
        },
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });

  app.get("/v1/tenants/:tenantId/he-enrolments", async (request) => {
    const params = request.params as { tenantId: string };
    const sectionId = optionalUuid((request.query as { sectionId?: unknown }).sectionId, "sectionId");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.read", { ip, deferAudit: true });
      const out = await listHeEnrolments(tx, { tenantId: params.tenantId, sectionId, page: pageFrom(request) });
      return { enrolments: out.items, page: out.page };
    });
  });

  app.post("/v1/tenants/:tenantId/he-enrolments/:enrolmentId/grade", async (request, reply) => {
    const params = request.params as { tenantId: string; enrolmentId: string };
    assertUuid(params.enrolmentId, "enrolmentId");
    const parsed = parseOrThrow(GradeBody, request.body, "score is required");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: "POST /v1/tenants/:tenantId/he-enrolments/:enrolmentId/grade",
        fingerprintInput: { params, body: parsed },
        status: 201,
        execute: async () => {
          const done = await recordHeGrade(tx, {
            tenantId: params.tenantId,
            actorUserId: auth.user.id,
            enrolmentId: params.enrolmentId,
            ...parsed,
            ip,
          });
          // OD-5: 201 for a first grade, 200 for an identical resend. Replays return the original version.
          return {
            value: { grade: done.grade, outcome: done.outcome },
            resourceType: `${done.ref.type}:${done.outcome}`,
            resourceId: done.ref.id,
            status: done.outcome === "created" ? 201 : 200,
          };
        },
        replay: async (refType, id) => {
          const [type, outcome] = refType.split(":");
          const grade = await getHeGradeVersion(tx, { tenantId: params.tenantId, refType: type ?? "", refId: id });
          return grade ? { grade, outcome: (outcome ?? "created") as "created" | "unchanged" } : null;
        },
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });

  app.get("/v1/tenants/:tenantId/he-enrolments/:enrolmentId/grade", async (request) => {
    const params = request.params as { tenantId: string; enrolmentId: string };
    assertUuid(params.enrolmentId, "enrolmentId");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.read", { ip, deferAudit: true });
      return { grade: await getHeGradeForEnrolment(tx, { tenantId: params.tenantId, enrolmentId: params.enrolmentId }) };
    });
  });

  // OD-5: authorised correction of an existing grade (also on a withdrawn enrolment). Never creates a first grade.
  app.post("/v1/tenants/:tenantId/he-enrolments/:enrolmentId/grade-corrections", async (request, reply) => {
    const params = request.params as { tenantId: string; enrolmentId: string };
    assertUuid(params.enrolmentId, "enrolmentId");
    const parsed = parseOrThrow(GradeCorrectionBody, request.body, "score, reason and row_version are required");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: "POST /v1/tenants/:tenantId/he-enrolments/:enrolmentId/grade-corrections",
        fingerprintInput: { params, body: parsed },
        status: 200,
        execute: async () => {
          const done = await correctHeGrade(tx, {
            tenantId: params.tenantId,
            actorUserId: auth.user.id,
            enrolmentId: params.enrolmentId,
            score: parsed.score,
            grade: parsed.grade,
            reason: parsed.reason,
            rowVersion: parsed.row_version,
            ip,
          });
          return { value: { grade: done.grade }, resourceType: done.ref.type, resourceId: done.ref.id };
        },
        replay: async (refType, id) => {
          const grade = await getHeGradeVersion(tx, { tenantId: params.tenantId, refType, refId: id });
          return grade ? { grade } : null;
        },
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });

  app.get("/v1/tenants/:tenantId/he-enrolments/:enrolmentId/grade-revisions", async (request) => {
    const params = request.params as { tenantId: string; enrolmentId: string };
    assertUuid(params.enrolmentId, "enrolmentId");
    const page = pageFrom(request);
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.read", { ip, deferAudit: true });
      const out = await listHeGradeRevisions(tx, { tenantId: params.tenantId, enrolmentId: params.enrolmentId, page });
      return { revisions: out.items, page: out.page };
    });
  });

  app.post("/v1/tenants/:tenantId/online-exam-papers", async (request, reply) => {
    const params = request.params as { tenantId: string };
    const parsed = parseOrThrow(PaperBody, request.body, "class_id, subject_id, title and max_score are required");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await authoriseContentWrite(tx, auth, ip, async () => [{ classId: parsed.class_id, subjectId: parsed.subject_id }]);
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: "POST /v1/tenants/:tenantId/online-exam-papers",
        fingerprintInput: { params, body: parsed },
        status: 201,
        execute: async () => {
          const paper = await createOnlinePaper(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, ...parsed, ip });
          return { value: { paper }, resourceType: "online_exam_paper", resourceId: paper.id };
        },
        replay: async (_t, id) => {
          const paper = await getOnlinePaperById(tx, { tenantId: params.tenantId, id });
          return paper ? { paper } : null;
        },
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });

  app.get("/v1/tenants/:tenantId/online-exam-papers", async (request) => {
    const params = request.params as { tenantId: string };
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.read", { ip, deferAudit: true });
      const out = await listOnlinePapers(tx, { tenantId: params.tenantId, page: pageFrom(request) });
      return { papers: out.items, page: out.page };
    });
  });

  // W2.12: one paper with its typed body, for the person who may edit it (the same rule as PATCH: resource.academics.write, or a
  // teacher assigned to its class and subject). The list has no body (`has_body` says one exists); no questions here either.
  app.get("/v1/tenants/:tenantId/online-exam-papers/:paperId", async (request) => {
    const params = request.params as { tenantId: string; paperId: string };
    assertUuid(params.paperId, "paperId");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await authoriseContentWrite(tx, auth, ip, async () => {
        const now = await getOnlinePaperById(tx, { tenantId: params.tenantId, id: params.paperId });
        return now ? [{ classId: now.class_id, subjectId: now.subject_id }] : [];
      });
      return { paper: await readOnlinePaper(tx, { tenantId: params.tenantId, id: params.paperId }) };
    });
  });

  app.patch("/v1/tenants/:tenantId/online-exam-papers/:paperId", async (request) => {
    const params = request.params as { tenantId: string; paperId: string };
    assertUuid(params.paperId, "paperId");
    const parsed = parseOrThrow(PaperPatch, request.body, "at least one exam paper field is required");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await authoriseContentWrite(tx, auth, ip, async () => {
        const now = await getOnlinePaperById(tx, { tenantId: params.tenantId, id: params.paperId });
        return now ? [{ classId: now.class_id, subjectId: now.subject_id }] : [];
      });
      const paper = await updateOnlinePaper(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, paperId: params.paperId, ...parsed, ip });
      return { paper };
    });
  });

  app.post("/v1/tenants/:tenantId/online-exam-papers/:paperId/archive", async (request, reply) => {
    const params = request.params as { tenantId: string; paperId: string };
    assertUuid(params.paperId, "paperId");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await authoriseContentWrite(tx, auth, ip, async () => {
        const now = await getOnlinePaperById(tx, { tenantId: params.tenantId, id: params.paperId });
        return now ? [{ classId: now.class_id, subjectId: now.subject_id }] : [];
      });
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: "POST /v1/tenants/:tenantId/online-exam-papers/:paperId/archive",
        fingerprintInput: { params },
        status: 200,
        execute: async () => {
          const paper = await archiveOnlinePaper(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, paperId: params.paperId, ip });
          return { value: { paper }, resourceType: "online_exam_paper_archived", resourceId: paper.id };
        },
        replay: async () => {
          const paper = await getOnlinePaperById(tx, { tenantId: params.tenantId, id: params.paperId });
          return paper ? { paper } : null;
        },
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });

  // Migration 110 (docs/STUDENT-ACCOUNTS.md): learners of the paper's class see it only once it is published. Naturally
  // idempotent (publishing twice keeps the first time), so no key.
  app.post("/v1/tenants/:tenantId/online-exam-papers/:paperId/publish", async (request) => {
    const params = request.params as { tenantId: string; paperId: string };
    assertUuid(params.paperId, "paperId");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await authoriseContentWrite(tx, auth, ip, async () => {
        const now = await getOnlinePaperById(tx, { tenantId: params.tenantId, id: params.paperId });
        return now ? [{ classId: now.class_id, subjectId: now.subject_id }] : [];
      });
      return { paper: await publishOnlinePaper(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, paperId: params.paperId, ip }) };
    });
  });

  app.post("/v1/tenants/:tenantId/online-exam-papers/:paperId/attempts", async (request, reply) => {
    const params = request.params as { tenantId: string; paperId: string };
    assertUuid(params.paperId, "paperId");
    const parsed = parseOrThrow(AttemptBody, request.body, "learner_id is required");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      const own = await studentSitter(tx, auth, ip);
      if (own !== null) {
        // A learner starts their own attempt only: any other learner id is the audited 404 of every per-learner read.
        await assertMyOwnLearner(tx, { learnerId: parsed.learner_id, actorUserId: auth.user.id, tenantId: params.tenantId, ip });
        const attempt = await startMyAttempt(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, learnerId: own, paperId: params.paperId, ip });
        return { replayed: false, status: 201, value: { attempt } };
      }
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: "POST /v1/tenants/:tenantId/online-exam-papers/:paperId/attempts",
        fingerprintInput: { params, body: parsed },
        status: 201,
        execute: async () => {
          const attempt = await startOnlineAttempt(tx, {
            tenantId: params.tenantId,
            actorUserId: auth.user.id,
            paperId: params.paperId,
            learner_id: parsed.learner_id,
            ip,
          });
          return { value: { attempt }, resourceType: "online_exam_attempt", resourceId: attempt.id };
        },
        replay: async (_t, id) => {
          const found = await getOnlineAttempt(tx, { tenantId: params.tenantId, attemptId: id });
          if (!found) return null;
          const { mark: _mark, ...attempt } = found;
          return { attempt };
        },
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });

  app.post("/v1/tenants/:tenantId/online-exam-attempts/:attemptId/submit", async (request, reply) => {
    const params = request.params as { tenantId: string; attemptId: string };
    assertUuid(params.attemptId, "attemptId");
    const parsed = parseOrThrow(SubmitBody, request.body, "score or answers is required");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      const own = await studentSitter(tx, auth, ip);
      if (own !== null) {
        // The learner's own attempt only (another learner's attempt is a 404), answers only (a score is a 403), no mark back.
        const attempt = await submitMyAttempt(tx, {
          tenantId: params.tenantId,
          actorUserId: auth.user.id,
          learnerId: own,
          attemptId: params.attemptId,
          answers: parsed.answers,
          score: parsed.score,
          ip,
        });
        return { replayed: false, status: 200, value: { attempt } };
      }
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: "POST /v1/tenants/:tenantId/online-exam-attempts/:attemptId/submit",
        fingerprintInput: { params, body: parsed },
        status: 200,
        execute: async () => {
          const attempt = await submitOnlineAttempt(tx, {
            tenantId: params.tenantId,
            actorUserId: auth.user.id,
            attemptId: params.attemptId,
            score: parsed.score,
            answers: parsed.answers,
            ip,
          });
          return { value: { attempt }, resourceType: "online_exam_attempt", resourceId: attempt.id };
        },
        replay: async (_t, id) => {
          const found = await getOnlineAttempt(tx, { tenantId: params.tenantId, attemptId: id });
          if (!found || !found.mark || found.submitted_at === null) return null;
          return { attempt: { id: found.id, status: found.status, submitted_at: found.submitted_at, auto_marked: false, mark: found.mark } };
        },
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });

  // ---- W2.13: online exam scripts, marking, release (N17), override and send-to-gradebook

  app.get("/v1/tenants/:tenantId/online-exam-papers/:paperId/attempts", async (request) => {
    const params = request.params as { tenantId: string; paperId: string };
    assertUuid(params.paperId, "paperId");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.read", { ip, deferAudit: true });
      const paperRes = await tx.query<{
        id: string; title: string; max_score: string; questions: unknown; results_released_at: Date | null; assessment_id: string | null;
        closes_at: Date | null; duration_minutes: number | null; db_now: Date;
      }>(
        `SELECT id, title, max_score::text AS max_score, questions, results_released_at, assessment_id,
                closes_at, duration_minutes, now() AS db_now
           FROM online_exam_papers WHERE tenant_id = $1 AND id = $2`,
        [params.tenantId, params.paperId],
      );
      const paper = paperRes.rows[0];
      if (!paper) throw notFound("Online exam paper not found");

      await closeOverduePaperAttempts(tx, {
        tenantId: params.tenantId,
        actorUserId: auth.user.id,
        paperId: params.paperId,
        closes_at: paper.closes_at,
        duration_minutes: paper.duration_minutes,
        now: new Date(paper.db_now),
        ip,
      });

      const res = await tx.query<{
        id: string; learner_id: string; learner_name: string; admission_no: string;
        status: string; created_at: Date; submitted_at: Date | null;
        answers: Record<string, string> | null;
        auto_score: string | null; manual_marks: Record<string, number> | null;
        feedback: Record<string, string> | null; final_score: string | null;
        marked_at: Date | null; extended_until: Date | null;
        excused: boolean; excuse_reason: string | null; sent_to_gradebook_at: Date | null;
      }>(
        `SELECT a.id, a.learner_id, l.full_name AS learner_name, l.admission_no,
                a.status, a.created_at, a.submitted_at,
                a.answers,
                (SELECT m.score::text FROM attempt_marks m
                  WHERE m.tenant_id = a.tenant_id AND m.attempt_id = a.id LIMIT 1) AS auto_score,
                a.manual_marks, a.feedback, a.final_score::text AS final_score,
                a.marked_at, a.extended_until, a.excused, a.excuse_reason, a.sent_to_gradebook_at
           FROM online_exam_attempts a
           JOIN learners l ON l.id = a.learner_id AND l.tenant_id = a.tenant_id
          WHERE a.tenant_id = $1 AND a.paper_id = $2
          ORDER BY l.full_name, a.created_at`,
        [params.tenantId, params.paperId],
      );

      return {
        paper: {
          id: paper.id,
          title: paper.title,
          max_score: Number(paper.max_score),
          questions: Array.isArray(paper.questions) ? paper.questions : [],
          results_released_at: paper.results_released_at ? paper.results_released_at.toISOString() : null,
          assessment_id: paper.assessment_id,
        },
        attempts: res.rows.map((r) => ({
          id: r.id,
          learner_id: r.learner_id,
          learner_name: r.learner_name,
          admission_no: r.admission_no,
          status: r.status,
          started_at: r.created_at.toISOString(),
          submitted_at: r.submitted_at ? r.submitted_at.toISOString() : null,
          answers: r.answers ?? {},
          auto_score: r.auto_score != null ? Number(r.auto_score) : null,
          manual_marks: r.manual_marks ?? {},
          feedback: r.feedback ?? {},
          final_score: r.final_score != null ? Number(r.final_score) : (r.auto_score != null ? Number(r.auto_score) : null),
          marked_at: r.marked_at ? r.marked_at.toISOString() : null,
          extended_until: r.extended_until ? r.extended_until.toISOString() : null,
          excused: r.excused,
          excuse_reason: r.excuse_reason,
          sent_to_gradebook_at: r.sent_to_gradebook_at ? r.sent_to_gradebook_at.toISOString() : null,
        })),
      };
    });
  });

  app.post("/v1/tenants/:tenantId/online-exam-attempts/:attemptId/mark", async (request) => {
    const params = request.params as { tenantId: string; attemptId: string };
    assertUuid(params.attemptId, "attemptId");
    const body = parseOrThrow(MarkAttemptBody, request.body, "final_score is required");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      const res = await tx.query<{ id: string; final_score: string; marked_at: Date }>(
        `UPDATE online_exam_attempts
            SET manual_marks = COALESCE($3::jsonb, manual_marks),
                feedback = COALESCE($4::jsonb, feedback),
                final_score = $5,
                marked_at = now(),
                marked_by = $6
          WHERE tenant_id = $1 AND id = $2
          RETURNING id, final_score::text AS final_score, marked_at`,
        [
          params.tenantId,
          params.attemptId,
          body.manual_marks ? JSON.stringify(body.manual_marks) : null,
          body.feedback ? JSON.stringify(body.feedback) : null,
          body.final_score,
          auth.user.id,
        ],
      );
      const row = res.rows[0];
      if (!row) throw notFound("Attempt not found");
      return { attempt: { id: row.id, final_score: Number(row.final_score), marked_at: row.marked_at.toISOString() } };
    });
  });

  app.post("/v1/tenants/:tenantId/online-exam-papers/:paperId/release", async (request) => {
    const params = request.params as { tenantId: string; paperId: string };
    assertUuid(params.paperId, "paperId");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      const res = await tx.query<{ id: string; results_released_at: Date }>(
        `UPDATE online_exam_papers
            SET results_released_at = COALESCE(results_released_at, now()),
                results_released_by = COALESCE(results_released_by, $3)
          WHERE tenant_id = $1 AND id = $2 AND archived_at IS NULL
          RETURNING id, results_released_at`,
        [params.tenantId, params.paperId, auth.user.id],
      );
      const row = res.rows[0];
      if (!row) throw notFound("Online exam paper not found");
      return { paper_id: row.id, results_released_at: row.results_released_at.toISOString() };
    });
  });

  app.post("/v1/tenants/:tenantId/online-exam-papers/:paperId/attempts/:attemptId/override", async (request) => {
    const params = request.params as { tenantId: string; paperId: string; attemptId: string };
    assertUuid(params.paperId, "paperId");
    assertUuid(params.attemptId, "attemptId");
    const body = parseOrThrow(OverrideAttemptBody, request.body, "Invalid override payload");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      const res = await tx.query<{ id: string; extended_until: Date | null; excused: boolean; excuse_reason: string | null }>(
        `UPDATE online_exam_attempts
            SET extended_until = COALESCE($4::timestamptz, extended_until),
                excused = COALESCE($5::boolean, excused),
                excuse_reason = COALESCE($6, excuse_reason)
          WHERE tenant_id = $1 AND paper_id = $2 AND id = $3
          RETURNING id, extended_until, excused, excuse_reason`,
        [params.tenantId, params.paperId, params.attemptId, body.extended_until ?? null, body.excused ?? null, body.excuse_reason ?? null],
      );
      const row = res.rows[0];
      if (!row) throw notFound("Attempt not found");
      return {
        attempt: {
          id: row.id,
          extended_until: row.extended_until ? row.extended_until.toISOString() : null,
          excused: row.excused,
          excuse_reason: row.excuse_reason,
        },
      };
    });
  });

  app.post("/v1/tenants/:tenantId/online-exam-papers/:paperId/send-to-gradebook", async (request) => {
    const params = request.params as { tenantId: string; paperId: string };
    assertUuid(params.paperId, "paperId");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      const paperRes = await tx.query<{ id: string; assessment_id: string | null; max_score: string }>(
        `SELECT id, assessment_id, max_score::text AS max_score FROM online_exam_papers WHERE tenant_id = $1 AND id = $2`,
        [params.tenantId, params.paperId],
      );
      const paper = paperRes.rows[0];
      if (!paper) throw notFound("Online exam paper not found");
      if (!paper.assessment_id) throw validationError("Link this paper to a term exam first.");

      // The linked exam's marks table is mark_entries. Hold the assessment row (FOR SHARE) as upsertMark does, so a
      // concurrent publish waits for this write, and refuse once it is published: those marks change only by correction.
      const assessmentRes = await tx.query<{ status: string; max_score: string; archived_at: Date | null }>(
        `SELECT status, max_score::text AS max_score, archived_at FROM assessments WHERE tenant_id = $1 AND id = $2 FOR SHARE`,
        [params.tenantId, paper.assessment_id],
      );
      const assessment = assessmentRes.rows[0];
      if (!assessment || assessment.archived_at !== null) throw notFound("Assessment not found");
      if (assessment.status !== "draft") {
        throw conflict("Marks of a published assessment are locked. Record a correction instead.");
      }

      const attempts = await tx.query<{ id: string; learner_id: string; score: string | null }>(
        `SELECT a.id, a.learner_id,
                COALESCE(a.final_score, (SELECT m.score FROM attempt_marks m WHERE m.tenant_id = a.tenant_id AND m.attempt_id = a.id LIMIT 1))::text AS score
           FROM online_exam_attempts a
          WHERE a.tenant_id = $1 AND a.paper_id = $2 AND a.excused = false AND a.status = 'submitted'`,
        [params.tenantId, params.paperId],
      );
      let written = 0;
      for (const att of attempts.rows) {
        if (att.score == null) continue;
        // The score goes in as it is (no scaling: open question 7 of docs/SUPABASE-REPLACEMENT-REMAINING.md), so it must fit the exam.
        const fits = await tx.query<{ ok: boolean }>(`SELECT ($1::numeric >= 0 AND $1::numeric <= $2::numeric) AS ok`, [att.score, assessment.max_score]);
        if (!fits.rows[0]?.ok) throw validationError("A script's score is above the linked exam's total, so it cannot be sent as it is.");
        // One mark per learner and exam (mark_entries_assessment_learner_uidx). A replaced mark steps row_version by one
        // (trigger mark_entries_version_step) and drops any absence flag (score and absence are exclusive).
        await tx.query(
          `INSERT INTO mark_entries (tenant_id, assessment_id, learner_id, score, marked_by, row_version)
           VALUES ($1, $2, $3, $4, $5, 1)
           ON CONFLICT (assessment_id, learner_id) DO UPDATE
             SET score = EXCLUDED.score, absence = NULL, marked_at = now(), marked_by = EXCLUDED.marked_by,
                 row_version = mark_entries.row_version + 1`,
          [params.tenantId, paper.assessment_id, att.learner_id, att.score, auth.user.id],
        );
        await tx.query(
          `UPDATE online_exam_attempts SET sent_to_gradebook_at = now() WHERE tenant_id = $1 AND id = $2`,
          [params.tenantId, att.id],
        );
        written += 1;
      }
      return { ok: true, assessment_id: paper.assessment_id, written };
    });
  });

  app.post("/v1/tenants/:tenantId/live-classes/token", async (request, reply) => {
    const params = request.params as { tenantId: string };
    const body = parseOrThrow(
      z.strictObject({
        room_name: z.string().min(1).max(120),
        role: z.enum(["host", "participant"]).optional(),
      }),
      request.body,
      "room_name is required",
    );
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.read", { ip, deferAudit: true });
      return getLiveKitProvider().createRoomToken({
        tenantId: params.tenantId,
        roomName: body.room_name,
        participantIdentity: auth.user.id,
        participantName: auth.user.full_name ?? auth.user.id,
        role: body.role ?? "participant",
      });
    });
    if (out.status === "not_configured") return reply.status(503).send(out);
    return reply.status(200).send(out);
  });
}
