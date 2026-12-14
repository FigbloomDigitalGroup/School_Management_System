import type { FastifyInstance } from "fastify";
import { calendarDateString, isRealCalendarDate } from "../schemas.js";
import { z } from "zod";
import type { AppPool } from "../../db/pool.js";
import {
  assertCanTakeRegister,
  assignAttendanceCoverage,
  cancelAttendanceCoverage,
  getAttendanceSettings,
  getEarlySignOut,
  getRegisterById,
  listAttendanceCoverage,
  listCounted,
  listEarlySignOuts,
  listRegisters,
  recordEarlySignOut,
  resolveSession,
  upsertAfternoonRegister,
  upsertAttendanceSettings,
  upsertMorningRegister,
  voidEarlySignOut,
  type AttendanceSession,
  type RegisterOutcome,
} from "../../modules/academics/attendance.js";
import { teacherClassIds } from "../../modules/academics/structure.js";
import { parseIdempotencyKey, runIdempotent } from "../../modules/idempotency/idempotency.js";
import { hasPermission, requirePermission } from "../../modules/rbac/authorize.js";
import { validationError } from "../errors.js";
import { assertUuid, authoriseAttendanceSettingsRead, classReadScope, inTenant, optionalUuid, pageFrom } from "../routeKit.js";
import { parseOrThrow } from "../validation.js";

const DateString = calendarDateString;
const SettingsBody = z.strictObject({
  afternoon_enabled: z.boolean(),
  percentage_mode: z.enum(["session", "day"]),
});
const RegisterBody = z.strictObject({
  learner_id: z.guid(),
  class_id: z.guid(),
  term_id: z.guid(),
  taken_on: DateString,
  mark: z.enum(["present", "absent", "late", "excused"]),
  note: z.string().max(500).nullable().optional(),
  marked_at: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/)
    .nullable()
    .optional(),
  session: z.enum(["morning", "afternoon"]).nullable().optional(),
});
const BulkRegisterEntry = z.strictObject({
  learner_id: z.guid(),
  mark: z.enum(["present", "absent", "late", "excused"]),
  note: z.string().max(500).nullable().optional(),
});
const BulkRegisterBody = z.strictObject({
  class_id: z.guid(),
  term_id: z.guid(),
  taken_on: DateString,
  marked_at: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/)
    .nullable()
    .optional(),
  session: z.enum(["morning", "afternoon"]).nullable().optional(),
  entries: z.array(BulkRegisterEntry).min(1).max(200),
});
const SignOutBody = z.strictObject({
  learner_id: z.guid(),
  reason: z.string().min(1).max(200),
  collected_by_name: z.string().min(1).max(120),
  collected_by_relationship: z.string().min(1).max(60),
  id_number: z.string().min(3).max(30),
  phone: z.string().min(6).max(21),
  authorised_by: z.string().min(1).max(120),
  note: z.string().max(500).nullable().optional(),
  signed_out_time: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/).nullable().optional(),
});
const VoidBody = z.strictObject({ reason: z.string().min(1).max(200) });
const CoverageBody = z.strictObject({
  class_id: z.guid(),
  covering_staff_id: z.guid(),
  covered_staff_id: z.guid().nullable().optional(),
  coverage_date: DateString,
  session: z.enum(["morning", "afternoon", "all_day"]).optional(),
  reason: z.string().max(300).nullable().optional(),
});

/** Request bodies by OpenAPI operation key; test/openapi.stage910.contract.test.ts compares them with the spec. */
export const ATTENDANCE_REQUEST_SCHEMAS = {
  "PUT /v1/tenants/{tenantId}/attendance-settings": SettingsBody,
  "POST /v1/tenants/{tenantId}/attendance-registers": RegisterBody,
  "POST /v1/tenants/{tenantId}/attendance-registers/bulk": BulkRegisterBody,
  "POST /v1/tenants/{tenantId}/early-sign-outs": SignOutBody,
  "POST /v1/tenants/{tenantId}/early-sign-outs/{signOutId}/void": VoidBody,
  "POST /v1/tenants/{tenantId}/attendance-coverage": CoverageBody,
} as const;

export async function registerAttendanceRoutes(app: FastifyInstance, pool: AppPool): Promise<void> {
  app.get("/v1/tenants/:tenantId/attendance-settings", async (request) => {
    const params = request.params as { tenantId: string };
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      // A plain teacher who teaches a class reads them too (they take that class's register); the write below stays admin-only.
      await authoriseAttendanceSettingsRead(tx, auth, ip);
      return { settings: await getAttendanceSettings(tx, { tenantId: params.tenantId }) };
    });
  });

  app.put("/v1/tenants/:tenantId/attendance-settings", async (request) => {
    const params = request.params as { tenantId: string };
    const parsed = parseOrThrow(SettingsBody, request.body, "afternoon_enabled and percentage_mode are required");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.attendance.write", { ip, deferAudit: true });
      return { settings: await upsertAttendanceSettings(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, ...parsed, ip }) };
    });
  });

  app.post("/v1/tenants/:tenantId/attendance-registers", async (request, reply) => {
    const params = request.params as { tenantId: string };
    const parsed = parseOrThrow(RegisterBody, request.body, "learner_id, class_id, term_id, taken_on and mark are required");
    const session = resolveSession(parsed.session);
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await assertCanTakeRegister(tx, auth.authz, parsed.class_id, ip, parsed.taken_on, session);
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: "POST /v1/tenants/:tenantId/attendance-registers",
        fingerprintInput: { params, body: parsed },
        status: 200,
        execute: async () => {
          const done =
            session === "morning"
              ? await upsertMorningRegister(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, ...parsed, ip })
              : await upsertAfternoonRegister(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, ...parsed, ip });
          // R10-5: the outcome travels with the stored reference, so a replay reports what the original did.
          return {
            value: { register: done.register, outcome: done.outcome },
            resourceType: `attendance_${session}:${done.outcome}`,
            resourceId: done.register.id,
          };
        },
        // A9-6: direct lookup by id. Registers keep no history (newest wins), so this is the current row.
        replay: async (refType, id) => {
          const [type, outcome] = refType.split(":");
          const replaySession: AttendanceSession = type === "attendance_afternoon" ? "afternoon" : "morning";
          const register = await getRegisterById(tx, { tenantId: params.tenantId, session: replaySession, registerId: id });
          return register ? { register, outcome: (outcome ?? "applied") as RegisterOutcome } : null;
        },
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });

  app.post("/v1/tenants/:tenantId/attendance-registers/bulk", async (request, reply) => {
    const params = request.params as { tenantId: string };
    const parsed = parseOrThrow(BulkRegisterBody, request.body, "class_id, term_id, taken_on and entries are required");
    const seen = new Set<string>();
    for (const entry of parsed.entries) {
      if (seen.has(entry.learner_id)) throw validationError("Duplicate learner_id in entries");
      seen.add(entry.learner_id);
    }
    const session = resolveSession(parsed.session);
    const value = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await assertCanTakeRegister(tx, auth.authz, parsed.class_id, ip, parsed.taken_on, session);
      const results: Array<{ register: Awaited<ReturnType<typeof upsertMorningRegister>>["register"]; outcome: RegisterOutcome }> = [];
      let applied = 0;
      let unchanged = 0;
      let stale_ignored = 0;
      for (const entry of parsed.entries) {
        const done =
          session === "morning"
            ? await upsertMorningRegister(tx, {
                tenantId: params.tenantId,
                actorUserId: auth.user.id,
                learner_id: entry.learner_id,
                class_id: parsed.class_id,
                term_id: parsed.term_id,
                taken_on: parsed.taken_on,
                mark: entry.mark,
                note: entry.note,
                marked_at: parsed.marked_at,
                ip,
              })
            : await upsertAfternoonRegister(tx, {
                tenantId: params.tenantId,
                actorUserId: auth.user.id,
                learner_id: entry.learner_id,
                class_id: parsed.class_id,
                term_id: parsed.term_id,
                taken_on: parsed.taken_on,
                mark: entry.mark,
                note: entry.note,
                marked_at: parsed.marked_at,
                ip,
              });
        results.push(done);
        if (done.outcome === "applied") applied++;
        else if (done.outcome === "unchanged") unchanged++;
        else stale_ignored++;
      }
      return { results, applied, unchanged, stale_ignored };
    });
    return reply.status(200).send(value);
  });

  app.get("/v1/tenants/:tenantId/attendance-registers", async (request) => {
    const params = request.params as { tenantId: string };
    const query = request.query as Record<string, unknown>;
    const sessionRaw = query.session;
    const session =
      sessionRaw === undefined || sessionRaw === null || sessionRaw === ""
        ? undefined
        : resolveSession(String(sessionRaw));
    const takenOn = query.takenOn === undefined || query.takenOn === "" ? undefined : String(query.takenOn);
    if (takenOn !== undefined && !isRealCalendarDate(takenOn)) throw validationError("takenOn must be a real date in YYYY-MM-DD form");
    const page = pageFrom(request);
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      // OD-2: attendance readers see every class; a teacher sees only the classes they teach.
      const scope = await classReadScope(tx, auth, ip, "resource.attendance.read");
      const out = await listRegisters(tx, {
        tenantId: params.tenantId,
        classId: optionalUuid(query.classId, "classId"),
        takenOn,
        session,
        scopeClassIds: scope,
        page,
      });
      return { registers: out.items, page: out.page };
    });
  });

  app.get("/v1/tenants/:tenantId/attendance-counted", async (request) => {
    const params = request.params as { tenantId: string };
    const query = request.query as Record<string, unknown>;
    // OD-4: one term per request (no unbounded all-time scan), optional class, cursor paging.
    const termId = optionalUuid(query.termId, "termId");
    if (!termId) throw validationError("termId is required");
    const classId = optionalUuid(query.classId, "classId");
    const page = pageFrom(request);
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.attendance.read", { ip, deferAudit: true });
      const out = await listCounted(tx, { tenantId: params.tenantId, termId, classId, page });
      return { entries: out.items, page: out.page };
    });
  });

  app.post("/v1/tenants/:tenantId/early-sign-outs", async (request, reply) => {
    const params = request.params as { tenantId: string };
    const parsed = parseOrThrow(SignOutBody, request.body, "learner and collector fields are required");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: "POST /v1/tenants/:tenantId/early-sign-outs",
        fingerprintInput: { params, body: parsed },
        status: 201,
        execute: async () => {
          const recorded = await recordEarlySignOut(tx, {
            tenantId: params.tenantId,
            actorUserId: auth.user.id,
            authz: auth.authz,
            ...parsed,
            ip,
          });
          return { value: recorded, resourceType: "early_sign_out", resourceId: recorded.sign_out.id };
        },
        replay: async (_t, id) =>
          getEarlySignOut(tx, {
            tenantId: params.tenantId,
            signOutId: id,
            includeCollector: await hasPermission(tx, auth.authz, "resource.early_sign_out.collector.read"),
          }),
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });

  app.get("/v1/tenants/:tenantId/early-sign-outs", async (request) => {
    const params = request.params as { tenantId: string };
    const takenOnRaw = (request.query as { takenOn?: unknown }).takenOn;
    const takenOn = takenOnRaw === undefined || takenOnRaw === "" ? undefined : String(takenOnRaw);
    if (takenOn !== undefined && !isRealCalendarDate(takenOn)) throw validationError("takenOn must be a real date in YYYY-MM-DD form");
    const page = pageFrom(request);
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      // OD-2: holders of resource.early_sign_out.read see every sign-out; a teacher sees a sanitised list
      // (collector always null) for learners of the classes they teach; anyone else gets 403.
      let scope: string[] | null = null;
      if (!(await hasPermission(tx, auth.authz, "resource.early_sign_out.read"))) {
        scope = auth.authz.tenantId ? await teacherClassIds(tx, { tenantId: auth.authz.tenantId, userId: auth.user.id }) : [];
        if (scope.length === 0) await requirePermission(tx, auth.authz, "resource.early_sign_out.read", { ip, deferAudit: true });
      }
      const includeCollector = scope === null && (await hasPermission(tx, auth.authz, "resource.early_sign_out.collector.read"));
      const out = await listEarlySignOuts(tx, { tenantId: params.tenantId, takenOn, includeCollector, scopeClassIds: scope, page });
      return { sign_outs: out.items, page: out.page };
    });
  });

  app.get("/v1/tenants/:tenantId/early-sign-outs/:signOutId", async (request) => {
    const params = request.params as { tenantId: string; signOutId: string };
    assertUuid(params.signOutId, "signOutId");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.early_sign_out.read", { ip, deferAudit: true });
      const includeCollector = await hasPermission(tx, auth.authz, "resource.early_sign_out.collector.read");
      return getEarlySignOut(tx, { tenantId: params.tenantId, signOutId: params.signOutId, includeCollector });
    });
  });

  app.post("/v1/tenants/:tenantId/early-sign-outs/:signOutId/void", async (request, reply) => {
    const params = request.params as { tenantId: string; signOutId: string };
    assertUuid(params.signOutId, "signOutId");
    const parsed = parseOrThrow(VoidBody, request.body, "reason is required");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: "POST /v1/tenants/:tenantId/early-sign-outs/:signOutId/void",
        fingerprintInput: { params, body: parsed },
        status: 200,
        execute: async () => {
          const voided = await voidEarlySignOut(tx, {
            tenantId: params.tenantId,
            actorUserId: auth.user.id,
            authz: auth.authz,
            signOutId: params.signOutId,
            reason: parsed.reason,
            ip,
          });
          return { value: voided, resourceType: "early_sign_out", resourceId: params.signOutId };
        },
        replay: async () =>
          getEarlySignOut(tx, {
            tenantId: params.tenantId,
            signOutId: params.signOutId,
            includeCollector: await hasPermission(tx, auth.authz, "resource.early_sign_out.collector.read"),
          }),
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });

  app.post("/v1/tenants/:tenantId/attendance-coverage", async (request, reply) => {
    const params = request.params as { tenantId: string };
    const parsed = parseOrThrow(CoverageBody, request.body, "class_id, covering_staff_id and coverage_date are required");
    const coverage = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.attendance.write", { ip, deferAudit: true });
      return assignAttendanceCoverage(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, ...parsed, ip });
    });
    return reply.status(201).send({ coverage });
  });

  app.get("/v1/tenants/:tenantId/attendance-coverage", async (request) => {
    const params = request.params as { tenantId: string };
    const q = request.query as Record<string, unknown>;
    const coverageDate = q.coverageDate === undefined || q.coverageDate === "" ? undefined : String(q.coverageDate);
    if (coverageDate !== undefined && !isRealCalendarDate(coverageDate)) {
      throw validationError("coverageDate must be a real date in YYYY-MM-DD form");
    }
    const page = pageFrom(request);
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.attendance.read", { ip, deferAudit: true });
      const out = await listAttendanceCoverage(tx, {
        tenantId: params.tenantId,
        classId: optionalUuid(q.classId, "classId"),
        coverageDate,
        page,
      });
      return { coverage: out.items, page: out.page };
    });
  });

  app.post("/v1/tenants/:tenantId/attendance-coverage/:coverageId/cancel", async (request) => {
    const params = request.params as { tenantId: string; coverageId: string };
    assertUuid(params.coverageId, "coverageId");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.attendance.write", { ip, deferAudit: true });
      const coverage = await cancelAttendanceCoverage(tx, {
        tenantId: params.tenantId,
        coverageId: params.coverageId,
        actorUserId: auth.user.id,
        ip,
      });
      return { coverage };
    });
  });
}
