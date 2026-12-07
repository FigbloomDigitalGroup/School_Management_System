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
import { countUnreadNotices, listChildNotices, markChildNoticesRead } from "../../modules/family/healthNotices.js";
import { assertKnownQuery } from "../../modules/health/listQuery.js";
import { myChatContacts, studentChatContacts } from "../../modules/family/contacts.js";
import { assertMyOwnLearner } from "../../modules/student/self.js";
import { listMyOnlineExams } from "../../modules/student/exams.js";
import type { AuthzContext } from "../../modules/rbac/authorize.js";
import { validationError } from "../errors.js";
import type { RequestAuth } from "../middleware/authContext.js";
import { assertUuid, inTenant, optionalUuid, pageFrom } from "../routeKit.js";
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

  // Sick bay notices (docs/SICK-BAY-NOTICES.md, W2.4): what the school told this guardian about a visit of their child. Parents only,
  // like the health read (no student page shows health), so a student gets the audited 403. Gated like every per-child read: the
  // family permission, then assertMyChild (404 for another family's child, a revoked link and every other cause).
  app.get(`${C}/health/notices`, async (request) => {
    const q = (request.query ?? {}) as Record<string, unknown>;
    return inChild(
      app,
      pool,
      request,
      async ({ tx, auth, tenantId, learnerId }) => {
        // Read after the gate, so a refused caller never learns a 400. Strict: a misspelt filter must not silently mean "everything".
        assertKnownQuery(q, ["unread"]);
        if (q.unread !== undefined && q.unread !== "true" && q.unread !== "false") throw validationError("unread must be true or false");
        return listChildNotices(tx, { tenantId, userId: auth.user.id, learnerId, unreadOnly: q.unread === "true", page: pageFrom(request) });
      },
      { studentAllowed: false },
    );
  });

  // How many notices the caller has not read, across their CURRENT children (a revoked link stops counting): the badge.
  app.get(`${P}/health/notices/unread-count`, async (request) => {
    const params = request.params as { tenantId: string };
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, FAMILY_READ, { ip, deferAudit: true });
      return { unread: await countUnreadNotices(tx, { tenantId: params.tenantId, userId: auth.user.id }) };
    });
  });

  // Marks the caller's own unread notices about one child read. Idempotent by nature (a second call marks none); an Idempotency-Key is
  // accepted like on the homework PUT, and a replay marks nothing again and answers `{ marked: 0 }`.
  app.post(`${C}/health/notices/read`, async (request, reply) => {
    const params = request.params as { tenantId: string; learnerId: string };
    const out = await inChild(
      app,
      pool,
      request,
      async ({ tx, auth, tenantId, learnerId }) =>
        runIdempotent(tx, {
          key: parseIdempotencyKey(request.headers["idempotency-key"]),
          config: app.appConfig,
          routeTemplate: "POST /v1/tenants/:tenantId/me/children/:learnerId/health/notices/read",
          fingerprintInput: { params },
          status: 200,
          execute: async () => {
            const marked = await markChildNoticesRead(tx, { tenantId, userId: auth.user.id, learnerId });
            return { value: { marked }, resourceType: "family_health_notices_read", resourceId: learnerId };
          },
          replay: async () => ({ marked: 0 }),
        }),
      { studentAllowed: false },
    );
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });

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

  // W2.7c / W2.7d: Guardian child bio data & home address updates
  const ChildBioBody = z.strictObject({
    full_name: z.string().trim().min(1).max(120).optional(),
    date_of_birth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    gender: z.enum(["male", "female"]).nullable().optional(),
    birth_cert_no: z.string().max(30).nullable().optional(),
    upi_no: z.string().max(20).nullable().optional(),
    nationality: z.string().max(80).nullable().optional(),
    religion: z.string().max(80).nullable().optional(),
    previous_school: z.string().max(160).nullable().optional(),
  });

  app.put(`${C}/bio`, async (request) => {
    const body = parseOrThrow(ChildBioBody, request.body, "Invalid bio payload");
    return inChild(
      app,
      pool,
      request,
      async ({ tx, auth, tenantId, learnerId }) => {
        const curRes = await tx.query<{
          full_name: string; date_of_birth: string | null; gender: string | null;
          birth_cert_no: string | null; upi_no: string | null;
          nationality: string | null; religion: string | null; previous_school: string | null;
        }>(
          `SELECT full_name, date_of_birth::text AS date_of_birth, gender, birth_cert_no, upi_no,
                  nationality, religion, previous_school
             FROM learners WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
          [tenantId, learnerId],
        );
        const cur = curRes.rows[0];
        if (!cur) throw validationError("Learner not found");

        const saved: string[] = [];
        const pending: string[] = [];
        const everydaySets: string[] = [];
        const everydayParams: unknown[] = [learnerId, tenantId];

        for (const f of ["nationality", "religion", "previous_school"] as const) {
          if (body[f] !== undefined) {
            const val = body[f]?.trim() || null;
            if (val !== cur[f]) {
              everydayParams.push(val);
              everydaySets.push(`${f} = $${everydayParams.length}`);
              saved.push(f);
            }
          }
        }
        if (everydaySets.length > 0) {
          everydayParams.push(auth.user.id);
          everydaySets.push(`bio_updated_at = now()`, `bio_updated_by = $${everydayParams.length}`, `updated_at = now()`);
          await tx.query(
            `UPDATE learners SET ${everydaySets.join(", ")} WHERE id = $1 AND tenant_id = $2`,
            everydayParams,
          );
        }

        const idChanges: Record<string, string | null> = {};
        const idPrev: Record<string, string | null> = {};
        for (const f of ["full_name", "date_of_birth", "gender", "birth_cert_no", "upi_no"] as const) {
          if (body[f] !== undefined) {
            let val = body[f] == null ? null : String(body[f]).trim() || null;
            if (val && (f === "birth_cert_no" || f === "upi_no")) val = val.replace(/\s/g, "").toUpperCase();
            if (val !== cur[f]) {
              idChanges[f] = val;
              idPrev[f] = cur[f];
              pending.push(f);
            }
          }
        }
        if (pending.length > 0) {
          await tx.query(
            `UPDATE learner_bio_requests SET status = 'withdrawn', decided_at = now()
              WHERE tenant_id = $1 AND learner_id = $2 AND status = 'pending'`,
            [tenantId, learnerId],
          );
          await tx.query(
            `INSERT INTO learner_bio_requests (tenant_id, learner_id, requested_by, changes, previous, status)
             VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, 'pending')`,
            [tenantId, learnerId, auth.user.id, JSON.stringify(idChanges), JSON.stringify(idPrev)],
          );
        }
        return { saved, pending };
      },
      { studentAllowed: false },
    );
  });

  app.get(`${C}/bio-request`, async (request) =>
    inChild(
      app,
      pool,
      request,
      async ({ tx, tenantId, learnerId }) => {
        const r = await tx.query(
          `SELECT id, tenant_id, learner_id, requested_by, changes, previous, status, decided_by, decided_at, note, created_at
             FROM learner_bio_requests
            WHERE tenant_id = $1 AND learner_id = $2 AND status = 'pending'
            ORDER BY created_at DESC LIMIT 1`,
          [tenantId, learnerId],
        );
        return { request: r.rows[0] ?? null };
      },
      { studentAllowed: false },
    ),
  );

  app.post(`${C}/bio-request/:requestId/withdraw`, async (request) => {
    const { requestId } = request.params as { requestId: string };
    assertUuid(requestId, "requestId");
    return inChild(
      app,
      pool,
      request,
      async ({ tx, auth, tenantId, learnerId }) => {
        await tx.query(
          `UPDATE learner_bio_requests
              SET status = 'withdrawn', decided_by = $4, decided_at = now()
            WHERE tenant_id = $1 AND learner_id = $2 AND id = $3 AND status = 'pending'`,
          [tenantId, learnerId, requestId, auth.user.id],
        );
        return { ok: true };
      },
      { studentAllowed: false },
    );
  });

  const ChildHomeBody = z.strictObject({
    home_address: z.string().max(300).nullable().optional(),
    home_landmark: z.string().max(200).nullable().optional(),
    home_lat: z.number().min(-90).max(90).nullable().optional(),
    home_lng: z.number().min(-180).max(180).nullable().optional(),
  });

  app.put(`${C}/home`, async (request) => {
    const body = parseOrThrow(ChildHomeBody, request.body, "Invalid home payload");
    return inChild(
      app,
      pool,
      request,
      async ({ tx, tenantId, learnerId }) => {
        await tx.query(
          `UPDATE learners
              SET home_address = $3, home_landmark = $4, home_lat = $5, home_lng = $6, updated_at = now()
            WHERE tenant_id = $1 AND id = $2`,
          [
            tenantId,
            learnerId,
            body.home_address?.trim() || null,
            body.home_landmark?.trim() || null,
            body.home_lat ?? null,
            body.home_lng ?? null,
          ],
        );
        return { ok: true };
      },
      { studentAllowed: false },
    );
  });

  // W2.13: Parent read of child's online exam papers & released scores
  app.get(`${C}/online-exams`, async (request) =>
    inChild(
      app,
      pool,
      request,
      async ({ tx, tenantId, learnerId }) => ({
        exams: await listMyOnlineExams(tx, { tenantId, learnerId }),
      }),
      { studentAllowed: true },
    ),
  );
}
