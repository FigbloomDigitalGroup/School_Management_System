import type { Tx } from "../../db/sql.js";
import { conflict, notFound, validationError } from "../../http/errors.js";
import type { PageInfo } from "../../http/pagination.js";
import { pageQuery, type PageInput } from "../academics/pagination.js";
import { recordSecurityEvent } from "../audit/audit.js";
import { inSchoolDays, type VisitListStatus } from "./listQuery.js";
import { emitSickBayNotices } from "./sickBayNotices.js";
import {
  assertNotInTheFuture,
  assertNotTooOld,
  withMedications,
  type VisitMedication,
} from "./visitMedications.js";

export type VisitOutcome = "class" | "rest" | "home" | "hospital" | "admitted";

export interface MedicalSettings {
  notify_guardians: "all" | "serious";
  /**
   * W2.4 (docs/SICK-BAY-NOTICES.md): the API tells a learner's guardians who have an account when a visit's outcome is set or changes,
   * under this setting. Always true now (it was false until the notices were built); kept so an older client that reads it still works.
   */
  guardian_notices_available: boolean;
}

/** One row of `sick_bay_visits`, as the board, the lists and the single read select it (`COLS`). */
export interface SickBayVisitRow {
  id: string;
  tenant_id: string;
  learner_id: string;
  time_in: string;
  complaint: string;
  temperature_c: string | null;
  pulse_bpm: number | null;
  observations: string | null;
  assessment: string | null;
  treatment: string | null;
  outcome: VisitOutcome | null;
  referred_to: string | null;
  time_out: string | null;
  follow_up: string | null;
  attendance_mark: "excused" | "absent" | null;
  attendance_marked_at: string | null;
  logged_by: string | null;
  row_version: number;
  correction_reason: string | null;
  updated_at: string;
}

/** The visit as the API returns it from EVERY route: the row and the medicines given at it, oldest first (W2.3). */
export interface SickBayVisit extends SickBayVisitRow {
  medications: VisitMedication[];
}

const COLS = `id, tenant_id, learner_id, time_in, complaint, temperature_c, pulse_bpm, observations,
  assessment, treatment, outcome, referred_to, time_out, follow_up, attendance_mark, attendance_marked_at,
  logged_by, row_version, correction_reason, updated_at`;

export async function getMedicalSettings(tx: Tx, tenantId: string): Promise<MedicalSettings> {
  const res = await tx.query<{ notify_guardians: "all" | "serious" }>(
    `SELECT notify_guardians FROM medical_settings WHERE tenant_id = $1`,
    [tenantId],
  );
  return {
    notify_guardians: res.rows[0]?.notify_guardians ?? "serious",
    guardian_notices_available: true,
  };
}

export async function putMedicalSettings(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; notify_guardians: "all" | "serious"; ip?: string | null },
): Promise<MedicalSettings> {
  const res = await tx.query<{ notify_guardians: "all" | "serious" }>(
    `INSERT INTO medical_settings (tenant_id, notify_guardians, updated_by, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (tenant_id) DO UPDATE SET notify_guardians = EXCLUDED.notify_guardians, updated_by = EXCLUDED.updated_by, updated_at = now()
     RETURNING notify_guardians`,
    [input.tenantId, input.notify_guardians, input.actorUserId],
  );
  await recordSecurityEvent(tx, {
    eventType: "health.medical_settings.updated",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    ip: input.ip,
    detail: { notify_guardians: res.rows[0]!.notify_guardians, guardian_notices_available: true },
  });
  return {
    notify_guardians: res.rows[0]!.notify_guardians,
    guardian_notices_available: true,
  };
}

export async function createSickBayVisit(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    learner_id: string;
    complaint: string;
    /** When the learner came in, if not now (an ISO-8601 time with an offset): at most 5 minutes ahead and 366 days back. */
    time_in?: string;
    temperature_c?: number | null;
    pulse_bpm?: number | null;
    observations?: string | null;
    assessment?: string | null;
    treatment?: string | null;
  },
): Promise<SickBayVisit> {
  if (!input.complaint.trim()) throw validationError("complaint is required");
  const learner = await tx.query(`SELECT 1 FROM learners WHERE tenant_id = $1 AND id = $2 AND archived_at IS NULL`, [
    input.tenantId,
    input.learner_id,
  ]);
  if (!learner.rows[0]) throw validationError("learner_id must be an active learner in this school");
  if (input.time_in !== undefined) {
    await assertNotInTheFuture(tx, input.time_in, "time_in");
    await assertNotTooOld(tx, input.time_in, "time_in");
  }
  const res = await tx.query<SickBayVisitRow>(
    `INSERT INTO sick_bay_visits (
       tenant_id, learner_id, complaint, temperature_c, pulse_bpm, observations, assessment, treatment, logged_by, time_in
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, COALESCE($10::timestamptz, now()))
     RETURNING ${COLS}`,
    [
      input.tenantId,
      input.learner_id,
      input.complaint.trim(),
      input.temperature_c ?? null,
      input.pulse_bpm ?? null,
      input.observations ?? null,
      input.assessment ?? null,
      input.treatment ?? null,
      input.actorUserId,
      input.time_in ?? null,
    ],
  );
  const row = res.rows[0]!;
  await recordSecurityEvent(tx, {
    eventType: "health.sick_bay.visit_created",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { visitId: row.id, learnerId: row.learner_id, rowVersion: row.row_version, timeInSupplied: input.time_in !== undefined },
  });
  // A new visit has no medicines yet.
  return { ...row, medications: [] };
}

export async function getSickBayVisit(tx: Tx, tenantId: string, visitId: string): Promise<SickBayVisit | null> {
  const res = await tx.query<SickBayVisitRow>(`SELECT ${COLS} FROM sick_bay_visits WHERE tenant_id = $1 AND id = $2`, [
    tenantId,
    visitId,
  ]);
  return (await withMedications(tx, tenantId, res.rows))[0] ?? null;
}

export async function listSickBayBoard(
  tx: Tx,
  tenantId: string,
  limit: number,
  rawCursor?: unknown,
): Promise<{ visits: SickBayVisit[]; page: PageInfo }> {
  const page: PageInput = { limit, rawCursor };
  const inner = `SELECT ${COLS} FROM sick_bay_visits WHERE tenant_id = $1 AND time_out IS NULL`;
  const res = await pageQuery<SickBayVisitRow>(
    tx,
    inner,
    [tenantId],
    { name: "sick_bay_board_time_in_asc", expr: "q.time_in", type: "timestamptz", dir: "asc" },
    page,
  );
  const visits = await withMedications(tx, tenantId, res.rows.map(({ page_key: _pk, ...rest }) => rest));
  return { visits, page: res.page };
}

/**
 * Visits that came in on a school day from `from` to `to` (both inclusive, in the school's own time zone), discharged ones
 * included, newest first (docs/SICK-BAY-LISTS.md). The same row as the board and `GET .../visits/{visitId}`: one definition
 * (`COLS`). The caller has already checked `resource.medical.read` and validated the range (`parseVisitListQuery`).
 */
export async function listSickBayVisits(
  tx: Tx,
  input: { tenantId: string; from: string; to: string; learnerId?: string; status: VisitListStatus; page: PageInput },
): Promise<{ visits: SickBayVisit[]; page: PageInfo }> {
  const statusFilter =
    input.status === "open" ? " AND time_out IS NULL" : input.status === "closed" ? " AND time_out IS NOT NULL" : "";
  const inner = `SELECT ${COLS} FROM sick_bay_visits
    WHERE tenant_id = $1 AND ${inSchoolDays("time_in", 2, 3)}
      AND ($4::uuid IS NULL OR learner_id = $4::uuid)${statusFilter}`;
  const res = await pageQuery<SickBayVisitRow>(
    tx,
    inner,
    [input.tenantId, input.from, input.to, input.learnerId ?? null],
    { name: "sick_bay_visits_time_in_desc", expr: "q.time_in", type: "timestamptz", dir: "desc" },
    input.page,
  );
  const visits = await withMedications(tx, input.tenantId, res.rows.map(({ page_key: _pk, ...rest }) => rest));
  return { visits, page: res.page };
}

export async function updateSickBayVisit(
  tx: Tx,
  input: {
    tenantId: string;
    visitId: string;
    actorUserId: string;
    ip?: string | null;
    row_version?: number;
    correction_reason?: string | null;
    complaint?: string;
    /** A correction of when the learner came in: needs `correction_reason` in the same request (W2.3). */
    time_in?: string;
    temperature_c?: number | null;
    pulse_bpm?: number | null;
    observations?: string | null;
    assessment?: string | null;
    treatment?: string | null;
    outcome?: VisitOutcome | null;
    referred_to?: string | null;
    time_out?: string | null;
    follow_up?: string | null;
  },
): Promise<SickBayVisit> {
  const locked = await tx.query<SickBayVisitRow>(
    `SELECT ${COLS} FROM sick_bay_visits WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
    [input.tenantId, input.visitId],
  );
  const current = locked.rows[0];
  if (!current) throw notFound("Sick bay visit not found");

  if (input.row_version !== undefined && input.row_version !== current.row_version) {
    throw conflict("Sick bay visit was modified by another request (row_version mismatch)");
  }

  const wasDischarged = current.time_out !== null;
  if (wasDischarged) {
    if (input.time_out === null) {
      throw conflict("A discharged sick bay visit cannot be reopened");
    }
    if (!input.correction_reason || input.correction_reason.trim().length < 3) {
      throw conflict("A discharged sick bay visit is final; correction_reason is required to amend");
    }
  }

  // W2.3: changing when the learner came in needs a reason in the same request, discharged or not (a discharged visit has met that
  // rule above, so its 409 comes first). A time equal to the current one, to the millisecond the API shows, is no change at all:
  // a form that sends the whole visit back must not be asked for a reason.
  let timeInChange: string | null = null;
  if (input.time_in !== undefined) {
    const same = await tx.query<{ same: boolean }>(
      `SELECT ($3::timestamptz = time_in OR $3::timestamptz = date_trunc('milliseconds', time_in)) AS same
         FROM sick_bay_visits WHERE tenant_id = $1 AND id = $2`,
      [input.tenantId, input.visitId, input.time_in],
    );
    if (!same.rows[0]!.same) {
      await assertNotInTheFuture(tx, input.time_in, "time_in");
      await assertNotTooOld(tx, input.time_in, "time_in");
      if (!input.correction_reason || input.correction_reason.trim().length < 3) {
        throw validationError("correction_reason (3 characters or more) is required to change time_in");
      }
      const leaves = input.time_out !== undefined ? input.time_out : current.time_out;
      if (leaves !== null && new Date(input.time_in).getTime() > new Date(leaves).getTime()) {
        throw validationError("time_in cannot be after time_out");
      }
      timeInChange = input.time_in;
    }
  }

  const nextComplaint = input.complaint !== undefined ? input.complaint.trim() : current.complaint;
  if (!nextComplaint) throw validationError("complaint is required");
  const nextTemp = input.temperature_c !== undefined ? input.temperature_c : current.temperature_c;
  const nextPulse = input.pulse_bpm !== undefined ? input.pulse_bpm : current.pulse_bpm;
  const nextObservations = input.observations !== undefined ? input.observations : current.observations;
  const nextAssessment = input.assessment !== undefined ? input.assessment : current.assessment;
  const nextTreatment = input.treatment !== undefined ? input.treatment : current.treatment;
  const nextOutcome = input.outcome !== undefined ? input.outcome : current.outcome;
  const nextReferredTo = input.referred_to !== undefined ? input.referred_to : current.referred_to;
  const nextTimeOut = input.time_out !== undefined ? input.time_out : current.time_out;
  const nextFollowUp = input.follow_up !== undefined ? input.follow_up : current.follow_up;
  const nextCorrectionReason =
    input.correction_reason !== undefined ? input.correction_reason?.trim() ?? null : current.correction_reason;

  if (nextOutcome === "hospital" && !nextReferredTo?.trim()) {
    throw validationError("referred_to is required for hospital outcome");
  }

  const changedFields: string[] = [];
  if (input.complaint !== undefined && nextComplaint !== current.complaint) changedFields.push("complaint");
  if (input.temperature_c !== undefined && String(nextTemp ?? "") !== String(current.temperature_c ?? "")) {
    changedFields.push("temperature_c");
  }
  if (input.pulse_bpm !== undefined && nextPulse !== current.pulse_bpm) changedFields.push("pulse_bpm");
  if (input.observations !== undefined && nextObservations !== current.observations) changedFields.push("observations");
  if (input.assessment !== undefined && nextAssessment !== current.assessment) changedFields.push("assessment");
  if (input.treatment !== undefined && nextTreatment !== current.treatment) changedFields.push("treatment");
  if (input.outcome !== undefined && nextOutcome !== current.outcome) changedFields.push("outcome");
  if (input.referred_to !== undefined && nextReferredTo !== current.referred_to) changedFields.push("referred_to");
  if (input.time_out !== undefined && nextTimeOut !== current.time_out) changedFields.push("time_out");
  if (input.follow_up !== undefined && nextFollowUp !== current.follow_up) changedFields.push("follow_up");
  if (timeInChange !== null) changedFields.push("time_in");

  const res = await tx.query<SickBayVisitRow>(
    `UPDATE sick_bay_visits SET
       time_in = COALESCE($15::timestamptz, time_in),
       complaint = $3,
       temperature_c = $4,
       pulse_bpm = $5,
       observations = $6,
       assessment = $7,
       treatment = $8,
       outcome = $9,
       referred_to = $10,
       time_out = $11::timestamptz,
       follow_up = $12,
       correction_reason = $13
     WHERE tenant_id = $1 AND id = $2 AND row_version = $14
     RETURNING ${COLS}`,
    [
      input.tenantId,
      input.visitId,
      nextComplaint,
      nextTemp,
      nextPulse,
      nextObservations,
      nextAssessment,
      nextTreatment,
      nextOutcome,
      nextReferredTo,
      nextTimeOut,
      nextFollowUp,
      nextCorrectionReason,
      current.row_version,
      timeInChange,
    ],
  );
  const row = res.rows[0];
  if (!row) throw conflict("Sick bay visit was modified by another request");
  // N-4: the database consumes the reason into sick_bay_visit_corrections and clears the column so it can never go
  // stale; this response and the audit event carry the reason that was supplied in THIS statement.
  row.correction_reason = nextCorrectionReason;

  await recordSecurityEvent(tx, {
    eventType: wasDischarged ? "health.sick_bay.visit_corrected" : "health.sick_bay.visit_updated",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    ip: input.ip,
    detail: {
      visitId: input.visitId,
      outcome: row.outcome,
      rowVersion: row.row_version,
      changedFields,
      discharged: row.time_out !== null,
      correctionReason: row.correction_reason,
    },
  });
  // W2.4: a visit's outcome that was set or changed by THIS request tells the learner's guardians (docs/SICK-BAY-NOTICES.md), in the
  // same transaction, so either both are saved or neither is. A correction that changes a discharged visit's
  // outcome counts like any other change; an outcome sent back unchanged tells nobody. The database writes the notices through one
  // narrow definer function, so the change succeeds for everyone who may make it (see migration 138).
  if (row.outcome !== null && row.outcome !== current.outcome) {
    await emitSickBayNotices(tx, { tenantId: input.tenantId, visitId: input.visitId, actorUserId: input.actorUserId, ip: input.ip });
  }
  return (await withMedications(tx, input.tenantId, [row]))[0]!;
}

