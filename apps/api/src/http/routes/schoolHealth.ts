import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppPool } from "../../db/pool.js";
import { recordSecurityEvent } from "../../modules/audit/audit.js";
import { requirePermission } from "../../modules/rbac/authorize.js";
import {
  createSickBayVisit,
  getMedicalSettings,
  getSickBayVisit,
  listSickBayBoard,
  listSickBayVisits,
  putMedicalSettings,
  updateSickBayVisit,
  type VisitOutcome,
} from "../../modules/health/sickBay.js";
import { parseMedicalStockQuery, parseVisitListQuery } from "../../modules/health/listQuery.js";
import { MARKS, markVisitAttendance, readVisitAttendance } from "../../modules/health/visitAttendance.js";
import { addVisitMedication, getVisitMedication, listMedicalStock } from "../../modules/health/visitMedications.js";
import { parseIdempotencyKey, runIdempotent } from "../../modules/idempotency/idempotency.js";
import { notFound } from "../errors.js";
import { assertUuid, inTenant, pageFrom } from "../routeKit.js";
import { parseOrThrow } from "../validation.js";

const SettingsBody = z.strictObject({
  notify_guardians: z.enum(["all", "serious"]),
});

/** An instant with an offset (`2026-03-09T09:30:00+03:00` or `...Z`). How far back and forward is checked against the database clock. */
const Instant = z.iso.datetime({ offset: true });

const CreateBody = z.strictObject({
  learner_id: z.guid(),
  complaint: z.string().min(1).max(300),
  time_in: Instant.optional(),
  temperature_c: z.number().min(30).max(45).nullable().optional(),
  pulse_bpm: z.number().int().min(20).max(250).nullable().optional(),
  observations: z.string().max(2000).nullable().optional(),
  assessment: z.string().max(2000).nullable().optional(),
  treatment: z.string().max(2000).nullable().optional(),
});

const PatchBody = z.strictObject({
  row_version: z.number().int().min(1).optional(),
  correction_reason: z.string().min(3).max(500).nullable().optional(),
  complaint: z.string().min(1).max(300).optional(),
  time_in: Instant.optional(),
  temperature_c: z.number().min(30).max(45).nullable().optional(),
  pulse_bpm: z.number().int().min(20).max(250).nullable().optional(),
  observations: z.string().max(2000).nullable().optional(),
  assessment: z.string().max(2000).nullable().optional(),
  treatment: z.string().max(2000).nullable().optional(),
  outcome: z.enum(["class", "rest", "home", "hospital", "admitted"]).nullable().optional(),
  referred_to: z.string().max(200).nullable().optional(),
  time_out: z.string().datetime().nullable().optional(),
  follow_up: z.string().max(2000).nullable().optional(),
});

/** Medicine given at an open visit (docs/SICK-BAY-VISIT.md). The two stock fields go together; that is checked with the item, after the permission. */
const MedicationBody = z.strictObject({
  drug: z.string().min(1).max(120),
  dose: z.string().min(1).max(120),
  given_at: Instant.optional(),
  inventory_item_id: z.guid().optional(),
  stock_quantity: z.number().int().min(1).max(1000).optional(),
});

const AttendanceBody = z.strictObject({
  mark: z.enum(MARKS),
});

const P = "/v1/tenants/:tenantId/health";

export async function registerSchoolHealthRoutes(app: FastifyInstance, pool: AppPool): Promise<void> {
  app.get(`${P}/medical-settings`, async (request) => {
    const params = request.params as { tenantId: string };
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.medical.read", { ip, deferAudit: true });
      return { settings: await getMedicalSettings(tx, params.tenantId) };
    });
  });

  app.put(`${P}/medical-settings`, async (request) => {
    const params = request.params as { tenantId: string };
    const body = parseOrThrow(SettingsBody, request.body, "notify_guardians is required");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.medical.write", { ip, deferAudit: true });
      const settings = await putMedicalSettings(tx, {
        tenantId: params.tenantId,
        actorUserId: auth.user.id,
        notify_guardians: body.notify_guardians,
        ip,
      });
      return { settings };
    });
  });

  app.post(`${P}/sick-bay/visits`, async (request, reply) => {
    const params = request.params as { tenantId: string };
    const body = parseOrThrow(CreateBody, request.body, "learner_id and complaint are required");
    const visit = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.medical.write", { ip, deferAudit: true });
      return createSickBayVisit(tx, {
        tenantId: params.tenantId,
        actorUserId: auth.user.id,
        ...body,
      });
    });
    return reply.status(201).send({ visit });
  });

  app.get(`${P}/sick-bay/board`, async (request) => {
    const params = request.params as { tenantId: string };
    const page = pageFrom(request);
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.medical.read", { ip, deferAudit: true });
      const out = await listSickBayBoard(tx, params.tenantId, page.limit, page.rawCursor);
      await recordSecurityEvent(tx, {
        eventType: "health.sick_bay.board_viewed",
        actorUserId: auth.user.id,
        tenantId: params.tenantId,
        ip,
        detail: { count: out.visits.length },
      });
      return out;
    });
  });

  // Visits over a date range, discharged ones included (docs/SICK-BAY-LISTS.md). The board stays "who is in now".
  // Same gate as the board and the single visit; the query is read after the gate, so a refused caller never learns a 400.
  app.get(`${P}/sick-bay/visits`, async (request) => {
    const params = request.params as { tenantId: string };
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.medical.read", { ip, deferAudit: true });
      const query = parseVisitListQuery(request.query);
      const out = await listSickBayVisits(tx, { tenantId: params.tenantId, ...query, page: pageFrom(request) });
      await recordSecurityEvent(tx, {
        eventType: "health.sick_bay.visit_list_viewed",
        actorUserId: auth.user.id,
        tenantId: params.tenantId,
        ip,
        detail: { count: out.visits.length, from: query.from, to: query.to, status: query.status, oneLearner: query.learnerId !== undefined },
      });
      return out;
    });
  });

  app.get(`${P}/sick-bay/visits/:visitId`, async (request) => {
    const params = request.params as { tenantId: string; visitId: string };
    assertUuid(params.visitId, "visitId");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.medical.read", { ip, deferAudit: true });
      const visit = await getSickBayVisit(tx, params.tenantId, params.visitId);
      if (!visit) throw notFound("Sick bay visit not found");
      await recordSecurityEvent(tx, {
        eventType: "health.sick_bay.visit_viewed",
        actorUserId: auth.user.id,
        tenantId: params.tenantId,
        ip,
        detail: { visitId: visit.id, learnerId: visit.learner_id },
      });
      return { visit };
    });
  });

  app.patch(`${P}/sick-bay/visits/:visitId`, async (request) => {
    const params = request.params as { tenantId: string; visitId: string };
    assertUuid(params.visitId, "visitId");
    const body = parseOrThrow(PatchBody, request.body, "at least one field is required");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.medical.write", { ip, deferAudit: true });
      const visit = await updateSickBayVisit(tx, {
        tenantId: params.tenantId,
        visitId: params.visitId,
        actorUserId: auth.user.id,
        ip,
        ...body,
        outcome: body.outcome as VisitOutcome | null | undefined,
      });
      return { visit };
    });
  });

  // Medicine given at an open visit, optionally off a Medical stock line (docs/SICK-BAY-VISIT.md). The gate comes first, so a refused
  // caller always learns 403; the body is read after it. One transaction: a refusal anywhere leaves no medicine and no stock movement.
  // A retry with the same Idempotency-Key answers the original medicine and does not take stock a second time.
  app.post(`${P}/sick-bay/visits/:visitId/medications`, async (request, reply) => {
    const params = request.params as { tenantId: string; visitId: string };
    assertUuid(params.visitId, "visitId");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.medical.write", { ip, deferAudit: true });
      const body = parseOrThrow(MedicationBody, request.body, "drug and dose are required");
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: "POST /v1/tenants/:tenantId/health/sick-bay/visits/:visitId/medications",
        fingerprintInput: { params, body },
        status: 201,
        execute: async () => {
          const medication = await addVisitMedication(tx, {
            tenantId: params.tenantId,
            actorUserId: auth.user.id,
            visitId: params.visitId,
            ...body,
          });
          return { value: { medication }, resourceType: "sick_bay_visit_medication", resourceId: medication.id };
        },
        replay: async (_type, id) => {
          const medication = await getVisitMedication(tx, params.tenantId, id);
          return medication ? { medication } : null;
        },
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });

  // Mark the register from a visit that sent the learner home, to hospital or to bed (docs/SICK-BAY-VISIT.md). The Medical area is
  // enough: the register write is done here, after the permission check, for this one learner-day.
  app.post(`${P}/sick-bay/visits/:visitId/attendance`, async (request, reply) => {
    const params = request.params as { tenantId: string; visitId: string };
    assertUuid(params.visitId, "visitId");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.medical.write", { ip, deferAudit: true });
      const body = parseOrThrow(AttendanceBody, request.body, "mark (excused or absent) is required");
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: "POST /v1/tenants/:tenantId/health/sick-bay/visits/:visitId/attendance",
        fingerprintInput: { params, body },
        status: 200,
        execute: async () => {
          const done = await markVisitAttendance(tx, {
            tenantId: params.tenantId,
            actorUserId: auth.user.id,
            visitId: params.visitId,
            mark: body.mark,
            ip,
          });
          return { value: done, resourceType: "sick_bay_visit_attendance", resourceId: params.visitId };
        },
        replay: async (_type, id) => readVisitAttendance(tx, params.tenantId, id),
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });

  // The nurse's stock picker: the school's live Medical stock lines. The Medical area does not hold the inventory permissions, so this
  // is its own door; it lists nothing a picker does not need. No audit event: no health data and no person is in it.
  app.get(`${P}/medical-stock`, async (request) => {
    const params = request.params as { tenantId: string };
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.medical.read", { ip, deferAudit: true });
      return listMedicalStock(tx, params.tenantId, parseMedicalStockQuery(request.query));
    });
  });
}
