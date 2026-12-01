import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppPool } from "../../db/pool.js";
import type { Tx } from "../../db/sql.js";
import { requirePermission } from "../../modules/rbac/authorize.js";
import { assertMyChild, listMyChildren, type ChildLink } from "../../modules/family/children.js";
import {
  childAttendance,
  childHomework,
  childMaterials,
  childReportCards,
  childResults,
  childTimetable,
} from "../../modules/family/academics.js";
import { readHomeworkDone, setHomeworkDone } from "../../modules/family/homeworkHandIn.js";
import { parseIdempotencyKey, runIdempotent } from "../../modules/idempotency/idempotency.js";
import { familyBehaviour } from "../../modules/behaviour/behaviour.js";
import { childAiHelper, childFees } from "../../modules/family/fees.js";
import { childActivities, childHealth, childItems } from "../../modules/family/life.js";
import { myChatContacts, studentChatContacts } from "../../modules/family/contacts.js";
import { assertMyOwnLearner } from "../../modules/student/self.js";
import type { AuthzContext } from "../../modules/rbac/authorize.js";
import { validationError } from "../errors.js";
import type { RequestAuth } from "../middleware/authContext.js";
import { assertUuid, inTenant, optionalUuid } from "../routeKit.js";
import { isRealCalendarDate } from "../schemas.js";
import { parseOrThrow } from "../validation.js";

/**
 * Family reads (A1, docs/FAMILY-READS.md): a parent reads the records of their own linked children. Every route needs
 * `resource.family.read` (an audited 403 for staff), and every per-child route then proves the learner is the caller's
 * child in this school (404 for every other case, audited).
 *
 * Student accounts (docs/STUDENT-ACCOUNTS.md): a `student` member reads THEIR OWN learner through the same per-learner
 * paths (one learner id for both roles, so the web modules are shared). The student branch needs
 * `resource.student.self.read` and proves the learner is the caller's own by `student_my_learner()`; a student never
 * reaches `/me/children` (the list) or `/health`, and a parent never takes the student branch.
 */
const FAMILY_READ = "resource.family.read" as const;
export const STUDENT_SELF_READ = "resource.student.self.read" as const;
const P = "/v1/tenants/:tenantId/me";
const C = `${P}/children/:learnerId`;

export type LearnerReader = "family" | "student";

const HomeworkDoneBody = z.strictObject({ done: z.boolean() });

export const FAMILY_REQUEST_SCHEMAS = {
  "PUT /v1/tenants/{tenantId}/me/children/{learnerId}/homework/{homeworkId}/done": HomeworkDoneBody,
} as const;

/**
 * Which rule decides "my learner" for this caller: the student branch for a `student` member (when the path allows it),
 * the family branch for everyone else. The permission is checked here, so a teacher or administrator gets the usual
 * audited 403 for `resource.family.read`, and a student on a parent-only path the same 403.
 */
export async function requireLearnerReader(
  tx: Tx,
  authz: AuthzContext,
  ip: string | null,
  opts: { studentAllowed: boolean },
): Promise<LearnerReader> {
  if (opts.studentAllowed && authz.membership?.role === "student") {
    await requirePermission(tx, authz, STUDENT_SELF_READ, { ip, deferAudit: true });
    return "student";
  }
  await requirePermission(tx, authz, FAMILY_READ, { ip, deferAudit: true });
  return "family";
}

function optionalDate(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !isRealCalendarDate(value)) {
    throw validationError(`${field} must be a date (YYYY-MM-DD)`);
  }
  return value;
}

export async function inChild<T>(
  app: FastifyInstance,
  pool: AppPool,
  request: FastifyRequest,
  fn: (ctx: { tx: Tx; auth: RequestAuth; ip: string | null; tenantId: string; learnerId: string; link: ChildLink | null; reader: LearnerReader }) => Promise<T>,
  opts: { studentAllowed: boolean } = { studentAllowed: true },
): Promise<T> {
  const params = request.params as { tenantId: string; learnerId: string };
  assertUuid(params.learnerId, "learnerId");
  return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
    const reader = await requireLearnerReader(tx, auth.authz, ip, opts);
    const gate = { learnerId: params.learnerId, actorUserId: auth.user.id, tenantId: params.tenantId, ip };
    let link: ChildLink | null = null;
    if (reader === "student") await assertMyOwnLearner(tx, gate);
    else link = await assertMyChild(tx, gate);
    return fn({ tx, auth, ip, tenantId: params.tenantId, learnerId: params.learnerId, link, reader });
  });
}

export async function registerFamilyRoutes(app: FastifyInstance, pool: AppPool): Promise<void> {
  app.get(`${P}/children`, async (request) => {
    const params = request.params as { tenantId: string };
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, FAMILY_READ, { ip, deferAudit: true });
      return { children: await listMyChildren(tx, params.tenantId) };
    });
  });

  app.get(`${C}/attendance`, async (request) => {
    const q = request.query as Record<string, unknown>;
    const from = optionalDate(q.from, "from");
    const to = optionalDate(q.to, "to");
    return inChild(app, pool, request, async ({ tx, tenantId, learnerId }) => ({
      attendance: await childAttendance(tx, { tenantId, learnerId, from, to }),
    }));
  });

  app.get(`${C}/results`, async (request) => {
    const termId = optionalUuid((request.query as Record<string, unknown>).termId, "termId");
    return inChild(app, pool, request, async ({ tx, tenantId, learnerId }) => childResults(tx, { tenantId, learnerId, termId }));
  });

  app.get(`${C}/report-cards`, async (request) =>
    inChild(app, pool, request, async ({ tx, tenantId, learnerId }) => ({
      report_cards: await childReportCards(tx, { tenantId, learnerId }),
    })),
  );

  app.get(`${C}/homework`, async (request) => {
    const from = optionalDate((request.query as Record<string, unknown>).from, "from");
    // The reader decides how much of the teacher's "For parents" guide is sent (docs/HOMEWORK.md).
    return inChild(app, pool, request, async ({ tx, auth, tenantId, learnerId, reader }) =>
      childHomework(tx, { tenantId, learnerId, reader, userId: auth.user.id, from }),
    );
  });

  // Marks one piece of homework done, or takes that back (docs/HOMEWORK-HAND-IN.md). The learner for their own learner, a parent
  // only for a young learner's class (a plain 403 otherwise). It uses the per-learner read permissions and the same gate as the
  // reads above (a staff caller gets the audited 403); the homework must be a live item of the learner's current class (404).
  app.put(`${C}/homework/:homeworkId/done`, async (request, reply) => {
    const params = request.params as { tenantId: string; learnerId: string; homeworkId: string };
    assertUuid(params.homeworkId, "homeworkId");
    const body = parseOrThrow(HomeworkDoneBody, request.body, "done (true or false) is required");
    const out = await inChild(app, pool, request, async ({ tx, auth, ip, tenantId, learnerId, reader }) =>
      runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: "PUT /v1/tenants/:tenantId/me/children/:learnerId/homework/:homeworkId/done",
        fingerprintInput: { params, body },
        status: 200,
        execute: async () => {
          const state = await setHomeworkDone(tx, {
            tenantId,
            learnerId,
            homeworkId: params.homeworkId,
            done: body.done,
            reader,
            actorUserId: auth.user.id,
            ip,
          });
          return { value: state, resourceType: "homework_done", resourceId: params.homeworkId };
        },
        // A replay answers the CURRENT state of this learner's mark on this homework, from this caller's side.
        replay: async () => readHomeworkDone(tx, { tenantId, learnerId, homeworkId: params.homeworkId, userId: auth.user.id, reader }),
      }),
    );
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });

  app.get(`${C}/materials`, async (request) =>
    inChild(app, pool, request, async ({ tx, tenantId, learnerId }) => ({
      materials: await childMaterials(tx, { tenantId, learnerId }),
    })),
  );

  app.get(`${C}/timetable`, async (request) =>
    inChild(app, pool, request, async ({ tx, tenantId, learnerId }) => ({
      timetable: await childTimetable(tx, { tenantId, learnerId }),
    })),
  );

  app.get(`${C}/fees`, async (request) =>
    inChild(app, pool, request, async ({ tx, tenantId, learnerId }) => ({
      invoices: await childFees(tx, { tenantId, learnerId }),
    })),
  );

  // Behaviour (docs/BEHAVIOUR.md, S2b): what the school shares with the family, for a parent's child and a learner's own record.
  app.get(`${C}/behaviour`, async (request) =>
    inChild(app, pool, request, async ({ tx, tenantId, learnerId }) => ({
      behaviour: await familyBehaviour(tx, { tenantId, learnerId }),
    })),
  );

  app.get(`${C}/activities`, async (request) =>
    inChild(app, pool, request, async ({ tx, tenantId, learnerId }) => ({
      activities: await childActivities(tx, { tenantId, learnerId }),
    })),
  );

  app.get(`${C}/items`, async (request) =>
    inChild(app, pool, request, async ({ tx, tenantId, learnerId }) => ({
      items: await childItems(tx, { tenantId, learnerId }),
    })),
  );

  // Parents only: no student page shows health (docs/STUDENT-ACCOUNTS.md), so a student gets the audited 403.
  app.get(`${C}/health`, async (request) =>
    inChild(
      app,
      pool,
      request,
      async ({ tx, tenantId, learnerId }) => ({
        health: await childHealth(tx, { tenantId, learnerId }),
      }),
      { studentAllowed: false },
    ),
  );

  // The guardian's opt-in for the child's study helper (parent/study-helper). A learner does not read it: whether the student
  // helper must check that opt-in is an open owner question (student-5 in docs/STUDENT-ACCOUNTS.md), so a student gets the audited 403.
  app.get(`${C}/ai-helper`, async (request) =>
    inChild(
      app,
      pool,
      request,
      async ({ tx, tenantId, learnerId }) => ({
        ai_helper: await childAiHelper(tx, { tenantId, learnerId }),
      }),
      { studentAllowed: false },
    ),
  );

  // A parent: administrators and their children's teachers. A student: administrators and their own class's teachers.
  app.get(`${P}/chat-contacts`, async (request) => {
    const params = request.params as { tenantId: string };
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      const reader = await requireLearnerReader(tx, auth.authz, ip, { studentAllowed: true });
      return { contacts: reader === "student" ? await studentChatContacts(tx, params.tenantId) : await myChatContacts(tx, params.tenantId) };
    });
  });
}
