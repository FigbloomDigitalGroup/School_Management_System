import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppPool } from "../../db/pool.js";
import { requirePermission } from "../../modules/rbac/authorize.js";
import { recordSecurityEvent } from "../../modules/audit/audit.js";
import { assertBandAssignable } from "../../modules/finance/fareBands.js";
import { myOwnLearner, LEARNER_NOT_FOUND } from "../../modules/student/self.js";
import { assertMyChild } from "../../modules/family/children.js";
import { notFound, validationError } from "../errors.js";
import { assertUuid, inTenant } from "../routeKit.js";
import { calendarDateString, uuidString } from "../schemas.js";
import { parseOrThrow } from "../validation.js";

/**
 * Remaining school module routes (migration 160):
 *  - W2.16a: Link a subject to a CBE learning area
 *  - W2.16b/c: Higher-ed section assessments/marks + learner's own higher-ed sections/results
 *  - W2.19: Saved Bloom chats, monthly study-helper usage & school AI toggle
 *  - W2.2b: Stop a medication schedule
 *  - W2.5b/c & W2.6: Route stop bulk editor, route riders with names/homes, route speed limit & trip incident counts
 *  - W2.21: Period-level timetable coverage
 *  - W2.22: Activity events & parent child activity-events read
 */
const LinkLearningAreaBody = z.strictObject({ learning_area_id: uuidString.nullable() });

const SectionAssessmentBody = z.strictObject({
  title: z.string().trim().min(1).max(160),
  kind: z.enum(["cat", "assignment", "exam", "lab", "other"]).optional(),
  weight: z.number().positive().max(100).optional(),
  max_score: z.number().positive().max(10000).optional(),
});

const SectionMarksBody = z.strictObject({
  marks: z.array(z.strictObject({ learner_id: uuidString, score: z.number().min(0).max(10000) })).max(500),
});

const CreateCoverageBody = z.strictObject({
  slot_id: uuidString,
  cover_date: calendarDateString,
  absent_staff_id: uuidString.nullable().optional(),
  cover_staff_id: uuidString.nullable().optional(),
  note: z.string().max(500).nullable().optional(),
});

/**
 * Request bodies of the Academics-tagged operations of this file by OpenAPI operation key;
 * test/openapi.stage910.contract.test.ts compares them with the spec (every Academics operation is covered by that guard).
 */
export const COMPLETION_REQUEST_SCHEMAS = {
  "PUT /v1/tenants/{tenantId}/subjects/{subjectId}/learning-area": LinkLearningAreaBody,
  "POST /v1/tenants/{tenantId}/he-sections/{sectionId}/assessments": SectionAssessmentBody,
  "PUT /v1/tenants/{tenantId}/he-section-assessments/{assessmentId}/marks": SectionMarksBody,
  "POST /v1/tenants/{tenantId}/timetable-coverage": CreateCoverageBody,
} as const;

export async function registerModulesCompletionRoutes(app: FastifyInstance, pool: AppPool): Promise<void> {
  // ---- W2.16a: Link subject to CBE learning area
  app.put("/v1/tenants/:tenantId/subjects/:subjectId/learning-area", async (request) => {
    const { tenantId, subjectId } = request.params as { tenantId: string; subjectId: string };
    assertUuid(subjectId, "subjectId");
    const body = parseOrThrow(LinkLearningAreaBody, request.body, "learning_area_id is required");
    return inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      if (body.learning_area_id) {
        const la = await tx.query(`SELECT 1 FROM learning_areas WHERE tenant_id = $1 AND id = $2`, [tenantId, body.learning_area_id]);
        if (la.rowCount !== 1) throw validationError("Learning area not found in this school");
      }
      const r = await tx.query<{ id: string; learning_area_id: string | null }>(
        `UPDATE subjects SET learning_area_id = $3, updated_at = now()
          WHERE tenant_id = $1 AND id = $2 RETURNING id, learning_area_id`,
        [tenantId, subjectId, body.learning_area_id],
      );
      if (!r.rows[0]) throw notFound("Subject not found");
      return { subject: r.rows[0] };
    });
  });

  // ---- W2.16b: Higher-ed section assessments & marks
  app.get("/v1/tenants/:tenantId/he-sections/:sectionId/assessments", async (request) => {
    const { tenantId, sectionId } = request.params as { tenantId: string; sectionId: string };
    assertUuid(sectionId, "sectionId");
    return inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.read", { ip, deferAudit: true });
      const r = await tx.query(
        `SELECT id, section_id, title, kind, weight::float AS weight, max_score::float AS max_score, created_at
           FROM he_section_assessments
          WHERE tenant_id = $1 AND section_id = $2 AND archived_at IS NULL
          ORDER BY created_at ASC`,
        [tenantId, sectionId],
      );
      return { assessments: r.rows };
    });
  });

  app.post("/v1/tenants/:tenantId/he-sections/:sectionId/assessments", async (request, reply) => {
    const { tenantId, sectionId } = request.params as { tenantId: string; sectionId: string };
    assertUuid(sectionId, "sectionId");
    const body = parseOrThrow(SectionAssessmentBody, request.body, "title is required");
    const res = await inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      const sec = await tx.query(`SELECT 1 FROM he_sections WHERE tenant_id = $1 AND id = $2`, [tenantId, sectionId]);
      if (sec.rowCount !== 1) throw notFound("Section not found");
      const r = await tx.query(
        `INSERT INTO he_section_assessments (tenant_id, section_id, title, kind, weight, max_score, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, section_id, title, kind, weight::float AS weight, max_score::float AS max_score, created_at`,
        [tenantId, sectionId, body.title, body.kind ?? "cat", body.weight ?? 100, body.max_score ?? 100, auth.user.id],
      );
      return { assessment: r.rows[0] };
    });
    return reply.status(201).send(res);
  });

  app.get("/v1/tenants/:tenantId/he-section-assessments/:assessmentId/marks", async (request) => {
    const { tenantId, assessmentId } = request.params as { tenantId: string; assessmentId: string };
    assertUuid(assessmentId, "assessmentId");
    return inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.read", { ip, deferAudit: true });
      const r = await tx.query(
        `SELECT learner_id, score::float AS score, updated_at
           FROM he_section_marks WHERE tenant_id = $1 AND section_assessment_id = $2`,
        [tenantId, assessmentId],
      );
      return { marks: r.rows };
    });
  });

  app.put("/v1/tenants/:tenantId/he-section-assessments/:assessmentId/marks", async (request) => {
    const { tenantId, assessmentId } = request.params as { tenantId: string; assessmentId: string };
    assertUuid(assessmentId, "assessmentId");
    const body = parseOrThrow(SectionMarksBody, request.body, "marks array is required");
    return inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      const a = await tx.query(`SELECT 1 FROM he_section_assessments WHERE tenant_id = $1 AND id = $2 AND archived_at IS NULL`, [tenantId, assessmentId]);
      if (a.rowCount !== 1) throw notFound("Section assessment not found");
      for (const m of body.marks) {
        await tx.query(
          `INSERT INTO he_section_marks (tenant_id, section_assessment_id, learner_id, score, entered_by)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (tenant_id, section_assessment_id, learner_id) DO UPDATE
             SET score = EXCLUDED.score, entered_by = EXCLUDED.entered_by, updated_at = now()`,
          [tenantId, assessmentId, m.learner_id, m.score, auth.user.id],
        );
      }
      return { ok: true, count: body.marks.length };
    });
  });

  // ---- W2.16c: Higher-ed learner's own sections, meetings & grades
  app.get("/v1/tenants/:tenantId/me/learner/he-sections", async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    return inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.student.self.read", { ip, deferAudit: true });
      const own = await myOwnLearner(tx);
      if (!own) throw notFound(LEARNER_NOT_FOUND);
      const r = await tx.query(
        `SELECT e.id AS enrolment_id, e.status, s.id AS section_id, s.label AS section_label, s.room,
                c.id AS course_id, c.code AS course_code, c.title AS course_title, c.credit_hours::float AS credit_hours,
                t.id AS term_id, t.label AS term_label,
                g.score::float AS final_score, g.grade AS final_grade
           FROM he_enrolments e
           JOIN he_sections s ON s.id = e.section_id AND s.tenant_id = e.tenant_id
           JOIN he_courses c ON c.id = s.course_id AND c.tenant_id = s.tenant_id
           JOIN academic_terms t ON t.id = s.term_id AND t.tenant_id = s.tenant_id
           LEFT JOIN he_grades g ON g.enrolment_id = e.id AND g.tenant_id = e.tenant_id
          WHERE e.tenant_id = $1 AND e.learner_id = $2
          ORDER BY t.starts_on DESC, c.code`,
        [tenantId, own.learner_id],
      );
      return { sections: r.rows };
    });
  });

  // ---- W2.19: Saved Bloom chats, monthly study-helper usage & school AI toggle
  app.get("/v1/tenants/:tenantId/ai/chats", async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    return inTenant(app, pool, request, tenantId, async ({ tx, auth }) => {
      const r = await tx.query(
        `SELECT id, title, messages, created_at, updated_at
           FROM ai_chats
          WHERE tenant_id = $1 AND user_id = $2 AND archived_at IS NULL
          ORDER BY updated_at DESC LIMIT 100`,
        [tenantId, auth.user.id],
      );
      return { chats: r.rows };
    });
  });

  const AiChatBody = z.strictObject({
    title: z.string().trim().min(1).max(200),
    messages: z.array(z.strictObject({ role: z.enum(["user", "assistant"]), content: z.string().max(12000) })).max(200),
  });

  app.post("/v1/tenants/:tenantId/ai/chats", async (request, reply) => {
    const { tenantId } = request.params as { tenantId: string };
    const body = parseOrThrow(AiChatBody, request.body, "title and messages are required");
    const out = await inTenant(app, pool, request, tenantId, async ({ tx, auth }) => {
      const r = await tx.query(
        `INSERT INTO ai_chats (tenant_id, user_id, title, messages)
         VALUES ($1, $2, $3, $4::jsonb)
         RETURNING id, title, messages, created_at, updated_at`,
        [tenantId, auth.user.id, body.title, JSON.stringify(body.messages)],
      );
      return { chat: r.rows[0] };
    });
    return reply.status(201).send(out);
  });

  const AiChatPatch = z.strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    messages: z.array(z.strictObject({ role: z.enum(["user", "assistant"]), content: z.string().max(12000) })).max(200).optional(),
  });

  app.patch("/v1/tenants/:tenantId/ai/chats/:chatId", async (request) => {
    const { tenantId, chatId } = request.params as { tenantId: string; chatId: string };
    assertUuid(chatId, "chatId");
    const body = parseOrThrow(AiChatPatch, request.body, "title or messages required");
    return inTenant(app, pool, request, tenantId, async ({ tx, auth }) => {
      const r = await tx.query(
        `UPDATE ai_chats
            SET title = COALESCE($4, title),
                messages = COALESCE($5::jsonb, messages),
                updated_at = now()
          WHERE tenant_id = $1 AND user_id = $2 AND id = $3 AND archived_at IS NULL
          RETURNING id, title, messages, created_at, updated_at`,
        [tenantId, auth.user.id, chatId, body.title ?? null, body.messages ? JSON.stringify(body.messages) : null],
      );
      if (!r.rows[0]) throw notFound("Chat not found");
      return { chat: r.rows[0] };
    });
  });

  app.post("/v1/tenants/:tenantId/ai/chats/:chatId/archive", async (request) => {
    const { tenantId, chatId } = request.params as { tenantId: string; chatId: string };
    assertUuid(chatId, "chatId");
    return inTenant(app, pool, request, tenantId, async ({ tx, auth }) => {
      const r = await tx.query(
        `UPDATE ai_chats SET archived_at = now(), updated_at = now()
          WHERE tenant_id = $1 AND user_id = $2 AND id = $3 AND archived_at IS NULL RETURNING id`,
        [tenantId, auth.user.id, chatId],
      );
      if (!r.rows[0]) throw notFound("Chat not found");
      return { ok: true };
    });
  });

  app.get("/v1/tenants/:tenantId/ai/usage", async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const month = String((request.query as { month?: string }).month ?? new Date().toISOString().slice(0, 7));
    if (!/^\d{4}-\d{2}$/.test(month)) throw validationError("month must be YYYY-MM");
    return inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.finance.read", { ip, deferAudit: true });
      const r = await tx.query(
        `SELECT learner_id, month_key, questions_count, tokens_used, updated_at
           FROM ai_usage_monthly WHERE tenant_id = $1 AND month_key = $2`,
        [tenantId, month],
      );
      return { month, items: r.rows };
    });
  });

  const AiSchoolSettingsBody = z.strictObject({
    ai_enabled: z.boolean(),
    access_mode: z.enum(["all", "opt_in"]).optional(),
  });

  app.put("/v1/tenants/:tenantId/ai/settings", async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const body = parseOrThrow(AiSchoolSettingsBody, request.body, "ai_enabled boolean is required");
    return inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.finance.administer", { ip, deferAudit: true });
      const r = await tx.query(
        `INSERT INTO finance_ai_helper_settings (tenant_id, ai_enabled, access_mode, updated_by)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (tenant_id) DO UPDATE
           SET ai_enabled = EXCLUDED.ai_enabled,
               access_mode = COALESCE($5, finance_ai_helper_settings.access_mode),
               updated_by = EXCLUDED.updated_by,
               updated_at = now()
         RETURNING tenant_id, ai_enabled, access_mode, updated_at`,
        [tenantId, body.ai_enabled, body.access_mode ?? "all", auth.user.id, body.access_mode ?? null],
      );
      return { settings: r.rows[0] };
    });
  });

  // ---- W2.2b: Stop a medication schedule
  const StopScheduleBody = z.strictObject({ reason: z.string().max(500).nullable().optional() });

  app.post("/v1/tenants/:tenantId/health/medications/schedules/:scheduleId/stop", async (request) => {
    const { tenantId, scheduleId } = request.params as { tenantId: string; scheduleId: string };
    assertUuid(scheduleId, "scheduleId");
    const body = parseOrThrow(StopScheduleBody, request.body ?? {}, "Invalid stop payload");
    return inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.medication.write", { ip, deferAudit: true });
      const r = await tx.query(
        `UPDATE medication_schedules
            SET active = false, cancelled_at = COALESCE(cancelled_at, now()),
                cancelled_reason = COALESCE($3, cancelled_reason)
          WHERE tenant_id = $1 AND id = $2
          RETURNING id, active, cancelled_at, cancelled_reason`,
        [tenantId, scheduleId, body.reason?.trim() || null],
      );
      if (!r.rows[0]) throw notFound("Medication schedule not found");
      return { schedule: r.rows[0] };
    });
  });

  // ---- W2.5b/c & W2.6: Fleet stop editor, speed limit & route riders with names/homes
  const ReplaceStopsBody = z.strictObject({
    stops: z.array(z.strictObject({
      id: uuidString.optional(),
      name: z.string().trim().min(1).max(160),
      lat: z.number().min(-90).max(90).nullable().optional(),
      lng: z.number().min(-180).max(180).nullable().optional(),
      // Transport prices (slice 2). Left out: the stop keeps its band (a new stop has none); null clears it.
      fare_band_id: uuidString.nullable().optional(),
    })).max(100),
    speed_limit_kph: z.number().int().min(10).max(160).nullable().optional(),
  });

  app.put("/v1/tenants/:tenantId/transport-routes/:routeId/stops", async (request) => {
    const { tenantId, routeId } = request.params as { tenantId: string; routeId: string };
    assertUuid(routeId, "routeId");
    const body = parseOrThrow(ReplaceStopsBody, request.body, "stops array is required");
    return inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.transport.write", { ip, deferAudit: true });
      // An archived route's stops cannot be changed (they were switched off with it). FOR SHARE: archiving the route waits for this save.
      const route = await tx.query(`SELECT 1 FROM transport_routes WHERE tenant_id = $1 AND id = $2 AND active = true FOR SHARE`, [tenantId, routeId]);
      if (route.rowCount !== 1) throw notFound("Transport route not found");

      if (body.speed_limit_kph !== undefined) {
        await tx.query(`UPDATE transport_routes SET speed_limit_kph = $3 WHERE tenant_id = $1 AND id = $2`, [tenantId, routeId, body.speed_limit_kph]);
      }

      // Fare bands (slice 2): every band named must be a switched-on band of this school, unless the stop already has it.
      const bandNow = new Map<string, string | null>(
        (await tx.query<{ id: string; fare_band_id: string | null }>(`SELECT id, fare_band_id FROM route_stops WHERE tenant_id = $1 AND route_id = $2`, [tenantId, routeId])).rows.map((r) => [r.id, r.fare_band_id]),
      );
      const bandChanges: Array<{ stopId: string; from: string | null; to: string | null }> = [];
      for (const s of body.stops) {
        if (s.fare_band_id === undefined) continue;
        const before = s.id && bandNow.has(s.id) ? bandNow.get(s.id)! : null;
        if (s.fare_band_id === before) continue;
        if (s.fare_band_id) await assertBandAssignable(tx, tenantId, s.fare_band_id);
        if (s.id && bandNow.has(s.id)) bandChanges.push({ stopId: s.id, from: before, to: s.fare_band_id });
      }

      // A route's stops share one unique (route_id, sequence) index, checked row by row, and a removed stop keeps its old number.
      // So a reorder (two stops swapping places) or a new stop on a number a removed one holds would collide. First move every
      // stop of the route above every number in use and above the new list, then number the kept ones 1..n, then park the
      // removed ones after them (n+1..), which keeps the numbers compact from one edit to the next.
      const nowHeld = await tx.query<{ top: number; total: number }>(
        `SELECT COALESCE(MAX(sequence), 0)::int AS top, COUNT(*)::int AS total FROM route_stops WHERE tenant_id = $1 AND route_id = $2`,
        [tenantId, routeId],
      );
      const { top, total } = nowHeld.rows[0]!;
      await tx.query(
        `UPDATE route_stops SET sequence = sequence + $3 WHERE tenant_id = $1 AND route_id = $2`,
        [tenantId, routeId, top + body.stops.length + total],
      );

      const keptIds: string[] = [];
      for (let i = 0; i < body.stops.length; i++) {
        const s = body.stops[i]!;
        const seq = i + 1;
        if (s.id) {
          const upd = await tx.query<{ id: string }>(
            `UPDATE route_stops SET name = $4, sequence = $5, lat = $6, lng = $7, active = true,
                    fare_band_id = CASE WHEN $8::boolean THEN $9::uuid ELSE fare_band_id END
              WHERE tenant_id = $1 AND route_id = $2 AND id = $3 RETURNING id`,
            [tenantId, routeId, s.id, s.name, seq, s.lat ?? null, s.lng ?? null, s.fare_band_id !== undefined, s.fare_band_id ?? null],
          );
          if (upd.rows[0]) { keptIds.push(upd.rows[0].id); continue; }
        }
        const ins = await tx.query<{ id: string }>(
          `INSERT INTO route_stops (tenant_id, route_id, name, sequence, lat, lng, active, fare_band_id)
           VALUES ($1, $2, $3, $4, $5, $6, true, $7) RETURNING id`,
          [tenantId, routeId, s.name, seq, s.lat ?? null, s.lng ?? null, s.fare_band_id ?? null],
        );
        keptIds.push(ins.rows[0]!.id);
        if (s.fare_band_id) bandChanges.push({ stopId: ins.rows[0]!.id, from: null, to: s.fare_band_id });
      }
      await tx.query(
        `UPDATE route_stops r SET active = false, sequence = $4 + x.rn
           FROM (SELECT id, row_number() OVER (ORDER BY sequence, id)::int AS rn
                   FROM route_stops
                  WHERE tenant_id = $1 AND route_id = $2 AND NOT (id = ANY($3::uuid[]))) x
          WHERE r.tenant_id = $1 AND r.route_id = $2 AND r.id = x.id`,
        [tenantId, routeId, keptIds, body.stops.length],
      );
      const out = await tx.query(
        `SELECT id, tenant_id, route_id, name, sequence, lat, lng, fare_band_id
           FROM route_stops WHERE tenant_id = $1 AND route_id = $2 AND active = true ORDER BY sequence`,
        [tenantId, routeId],
      );
      // A stop's band decides what its riders are billed for transport (money), so a change of band is audited.
      if (bandChanges.length > 0) {
        await recordSecurityEvent(tx, {
          eventType: "transport.stop.fare_band_changed",
          actorUserId: auth.user.id,
          tenantId,
          detail: { routeId, changes: bandChanges },
          ip,
        });
      }
      return { stops: out.rows };
    });
  });

  app.get("/v1/tenants/:tenantId/transport-routes/:routeId/riders-detail", async (request) => {
    const { tenantId, routeId } = request.params as { tenantId: string; routeId: string };
    assertUuid(routeId, "routeId");
    return inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.transport.read", { ip, deferAudit: true });
      const r = await tx.query(
        `SELECT lt.learner_id, l.full_name, l.admission_no, lt.stop_id, lt.trip,
                l.home_address, l.home_landmark, l.home_lat, l.home_lng
           FROM learner_transport lt
           JOIN learners l ON l.id = lt.learner_id AND l.tenant_id = lt.tenant_id
          WHERE lt.tenant_id = $1 AND lt.route_id = $2 AND l.active = true AND l.archived_at IS NULL
          ORDER BY l.full_name`,
        [tenantId, routeId],
      );
      return { riders: r.rows };
    });
  });

  // ---- W2.21: Period-level timetable coverage (independent of pending attendance migrations)
  app.get("/v1/tenants/:tenantId/timetable-coverage", async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const q = request.query as { from?: string; to?: string };
    return inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.read", { ip, deferAudit: true });
      const r = await tx.query(
        `SELECT id, slot_id, cover_date::text AS cover_date, absent_staff_id, cover_staff_id, status, note, created_at
           FROM timetable_coverage
          WHERE tenant_id = $1
            AND ($2::date IS NULL OR cover_date >= $2::date)
            AND ($3::date IS NULL OR cover_date <= $3::date)
          ORDER BY cover_date ASC, created_at ASC LIMIT 500`,
        [tenantId, q.from ?? null, q.to ?? null],
      );
      return { items: r.rows };
    });
  });

  app.post("/v1/tenants/:tenantId/timetable-coverage", async (request, reply) => {
    const { tenantId } = request.params as { tenantId: string };
    const body = parseOrThrow(CreateCoverageBody, request.body, "slot_id and cover_date are required");
    const out = await inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      const r = await tx.query(
        `INSERT INTO timetable_coverage (tenant_id, slot_id, cover_date, absent_staff_id, cover_staff_id, status, note, created_by)
         VALUES ($1, $2, $3::date, $4, $5, $6, $7, $8)
         RETURNING id, slot_id, cover_date::text AS cover_date, absent_staff_id, cover_staff_id, status, note, created_at`,
        [
          tenantId, body.slot_id, body.cover_date,
          body.absent_staff_id ?? null, body.cover_staff_id ?? null,
          body.cover_staff_id ? "assigned" : "needed", body.note?.trim() || null, auth.user.id,
        ],
      );
      return { coverage: r.rows[0] };
    });
    return reply.status(201).send(out);
  });

  app.post("/v1/tenants/:tenantId/timetable-coverage/:coverageId/cancel", async (request) => {
    const { tenantId, coverageId } = request.params as { tenantId: string; coverageId: string };
    assertUuid(coverageId, "coverageId");
    return inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.academics.write", { ip, deferAudit: true });
      const r = await tx.query(
        `UPDATE timetable_coverage SET status = 'cancelled' WHERE tenant_id = $1 AND id = $2 RETURNING id, status`,
        [tenantId, coverageId],
      );
      if (!r.rows[0]) throw notFound("Coverage entry not found");
      return { coverage: r.rows[0] };
    });
  });

  // ---- W2.22: Activity events & parent read
  app.get("/v1/tenants/:tenantId/activities/:activityId/events", async (request) => {
    const { tenantId, activityId } = request.params as { tenantId: string; activityId: string };
    assertUuid(activityId, "activityId");
    return inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.activity.read", { ip, deferAudit: true });
      const r = await tx.query(
        `SELECT id, activity_id, title, kind, event_date::text AS event_date, location, description, results_summary, created_at
           FROM activity_events
          WHERE tenant_id = $1 AND activity_id = $2 AND archived_at IS NULL
          ORDER BY event_date DESC, created_at DESC`,
        [tenantId, activityId],
      );
      return { events: r.rows };
    });
  });

  const ActivityEventBody = z.strictObject({
    title: z.string().trim().min(1).max(160),
    kind: z.enum(["fixture", "competition", "trip", "performance", "award", "other"]).optional(),
    event_date: calendarDateString,
    location: z.string().max(200).nullable().optional(),
    description: z.string().max(4000).optional(),
    results_summary: z.string().max(2000).nullable().optional(),
  });

  app.post("/v1/tenants/:tenantId/activities/:activityId/events", async (request, reply) => {
    const { tenantId, activityId } = request.params as { tenantId: string; activityId: string };
    assertUuid(activityId, "activityId");
    const body = parseOrThrow(ActivityEventBody, request.body, "title and event_date are required");
    const out = await inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.activity.write", { ip, deferAudit: true });
      const r = await tx.query(
        `INSERT INTO activity_events (tenant_id, activity_id, title, kind, event_date, location, description, results_summary, created_by)
         VALUES ($1, $2, $3, $4, $5::date, $6, $7, $8, $9)
         RETURNING id, activity_id, title, kind, event_date::text AS event_date, location, description, results_summary, created_at`,
        [
          tenantId, activityId, body.title, body.kind ?? "fixture", body.event_date,
          body.location?.trim() || null, body.description?.trim() ?? "", body.results_summary?.trim() || null, auth.user.id,
        ],
      );
      return { event: r.rows[0] };
    });
    return reply.status(201).send(out);
  });

  app.get("/v1/tenants/:tenantId/me/children/:learnerId/activity-events", async (request) => {
    const { tenantId, learnerId } = request.params as { tenantId: string; learnerId: string };
    assertUuid(learnerId, "learnerId");
    return inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.family.read", { ip, deferAudit: true });
      await assertMyChild(tx, { tenantId, learnerId, actorUserId: auth.user.id, ip });
      const r = await tx.query(
        `SELECT e.id, e.activity_id, a.name AS activity_name, e.title, e.kind, e.event_date::text AS event_date,
                e.location, e.description, e.results_summary
           FROM activity_events e
           JOIN activities a ON a.id = e.activity_id AND a.tenant_id = e.tenant_id
           JOIN activity_members m ON m.activity_id = a.id AND m.tenant_id = a.tenant_id AND m.learner_id = $2
          WHERE e.tenant_id = $1 AND e.archived_at IS NULL AND a.archived_at IS NULL
          ORDER BY e.event_date DESC LIMIT 100`,
        [tenantId, learnerId],
      );
      return { events: r.rows };
    });
  });
}
