import type { Tx } from "../../db/sql.js";
import { conflict, notFound } from "../../http/errors.js";
import {
  getAttendanceSettings,
  upsertAfternoonRegister,
  upsertMorningRegister,
  type AttendanceSession,
} from "../academics/attendance.js";
import { recordSecurityEvent } from "../audit/audit.js";
import { getSickBayVisit, type SickBayVisit } from "./sickBay.js";

/**
 * Marking the register from a sick bay visit (docs/SICK-BAY-VISIT.md, W2.3): a port of `medical_mark_attendance`
 * (20261106000200_afternoon_attendance.sql, the latest definition). A learner sent home, referred to hospital or admitted is
 * marked excused or absent for that school day in the register, with a note that says why, and the visit remembers that it was done.
 *
 * Who may do it is decided by the route (`resource.medical.write`): the nurse needs no attendance area for this one learner-day.
 * The register write itself reuses `upsertMorningRegister` / `upsertAfternoonRegister` (and so their checks, their newest-wins
 * rule and their `attendance.register.upserted` audit event), under the tenant's row security like every other API write.
 */

export const MARKS = ["excused", "absent"] as const;
export type SickBayMark = (typeof MARKS)[number];

/** The register entry's note, by the visit's outcome (the Supabase text). */
const NOTE: Record<string, string> = {
  home: "Sick bay: sent home",
  hospital: "Sick bay: referred to hospital",
  admitted: "Sick bay: admitted",
};

/** From this school time the afternoon register is the one a moment belongs to, if the school takes one (Supabase attendance_session_at; the web's AFTERNOON_STARTS). */
export const AFTERNOON_STARTS = "12:00";

/**
 * The reason the finality guard (migration 066/137) is given when the register mark is stamped on a DISCHARGED visit. The stamp
 * is not a clinical correction, but the guard counts every statement that touches a discharged visit as one and records it,
 * attributed, in the append-only correction history: this is the line that history shows.
 */
export const STAMP_REASON = "Marked in the register from the sick bay";

export interface VisitRegisterResult {
  taken_on: string;
  sessions: AttendanceSession[];
  mark: SickBayMark;
}

interface Plan {
  learnerId: string;
  outcome: string | null;
  discharged: boolean;
  day: string;
  attendanceMark: SickBayMark | null;
  afternoonNow: boolean;
}

/** The visit's facts that decide the register entry: its learner and outcome, the school day it is about and whether that moment is from 12:00. */
async function plan(tx: Tx, tenantId: string, visitId: string, lock: boolean): Promise<Plan> {
  const res = await tx.query<{
    learner_id: string;
    outcome: string | null;
    discharged: boolean;
    day: string;
    pm: boolean;
    attendance_mark: SickBayMark | null;
  }>(
    `SELECT v.learner_id, v.outcome, v.time_out IS NOT NULL AS discharged, v.attendance_mark,
            (coalesce(v.time_out, v.time_in) AT TIME ZONE z.tz)::date::text AS day,
            ((coalesce(v.time_out, v.time_in) AT TIME ZONE z.tz)::time >= time '${AFTERNOON_STARTS}') AS pm
       FROM sick_bay_visits v
      CROSS JOIN LATERAL (SELECT COALESCE((SELECT t.timezone FROM tenants t WHERE t.id = v.tenant_id), 'Africa/Nairobi') AS tz) z
      WHERE v.tenant_id = $1 AND v.id = $2${lock ? " FOR UPDATE OF v" : ""}`,
    [tenantId, visitId],
  );
  const row = res.rows[0];
  if (!row) throw notFound("Sick bay visit not found");
  return {
    learnerId: row.learner_id,
    outcome: row.outcome,
    discharged: row.discharged,
    day: row.day,
    attendanceMark: row.attendance_mark,
    afternoonNow: row.pm,
  };
}

/** The registers this visit is written to: the morning's if the moment is before 12:00 or the school takes no afternoon register; the afternoon's whenever the school takes one (a morning mark is carried into it). */
function sessionsFor(pm: boolean, afternoonEnabled: boolean): AttendanceSession[] {
  const session: AttendanceSession = afternoonEnabled && pm ? "afternoon" : "morning";
  const out: AttendanceSession[] = [];
  if (session === "morning") out.push("morning");
  if (session === "afternoon" || afternoonEnabled) out.push("afternoon");
  return out;
}

export async function markVisitAttendance(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; visitId: string; mark: SickBayMark; ip?: string | null },
): Promise<{ visit: SickBayVisit; register: VisitRegisterResult }> {
  const p = await plan(tx, input.tenantId, input.visitId, true);
  if (p.outcome === null || !(p.outcome in NOTE)) {
    throw conflict("Only a learner sent home, referred to hospital or admitted is marked from the sick bay.");
  }
  const settings = await getAttendanceSettings(tx, { tenantId: input.tenantId });
  const sessions = sessionsFor(p.afternoonNow, settings.afternoon_enabled);

  // The learner must be in a class, and a term must cover the day; the entry is filed under the class the learner was in for that term's year.
  const inClass = await tx.query(
    `SELECT 1 FROM class_memberships WHERE tenant_id = $1 AND learner_id = $2 AND active = true LIMIT 1`,
    [input.tenantId, p.learnerId],
  );
  if (!inClass.rows[0]) throw conflict("This learner is not in a class.");
  const term = await tx.query<{ id: string; academic_year_id: string }>(
    `SELECT id, academic_year_id FROM academic_terms
      WHERE tenant_id = $1 AND $2::date BETWEEN starts_on AND ends_on AND archived_at IS NULL
      ORDER BY is_current DESC, starts_on DESC LIMIT 1`,
    [input.tenantId, p.day],
  );
  if (!term.rows[0]) throw conflict(`No term at this school covers ${p.day}.`);
  const klass = await tx.query<{ class_id: string }>(
    `SELECT class_id FROM class_memberships
      WHERE tenant_id = $1 AND learner_id = $2 AND academic_year_id = $3
      ORDER BY active DESC, created_at DESC LIMIT 1`,
    [input.tenantId, p.learnerId, term.rows[0].academic_year_id],
  );
  if (!klass.rows[0]) throw conflict(`This learner was not in a class in the term that covers ${p.day}.`);

  for (const session of sessions) {
    const write = session === "morning" ? upsertMorningRegister : upsertAfternoonRegister;
    const done = await write(tx, {
      tenantId: input.tenantId,
      actorUserId: input.actorUserId,
      learner_id: p.learnerId,
      class_id: klass.rows[0].class_id,
      term_id: term.rows[0].id,
      taken_on: p.day,
      mark: input.mark,
      note: NOTE[p.outcome],
      ip: input.ip,
    });
    // Newest wins: an entry made after this transaction began would be kept and this mark dropped. Say so, and undo everything.
    if (done.outcome === "stale_ignored") throw conflict("The register for this learner was changed a moment ago. Try again.");
  }

  await tx.query(
    `UPDATE sick_bay_visits SET attendance_mark = $3, attendance_marked_at = now(), correction_reason = $4
      WHERE tenant_id = $1 AND id = $2`,
    [input.tenantId, input.visitId, input.mark, p.discharged ? STAMP_REASON : null],
  );
  await recordSecurityEvent(tx, {
    eventType: "health.sick_bay.attendance_marked",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    ip: input.ip,
    detail: { visitId: input.visitId, learnerId: p.learnerId, mark: input.mark, sessions, takenOn: p.day },
  });
  const visit = (await getSickBayVisit(tx, input.tenantId, input.visitId))!;
  return { visit, register: { taken_on: p.day, sessions, mark: input.mark } };
}

/**
 * What a replayed request answers: the visit as it is now, and the register entry worked out again from the visit and the school's
 * current settings. null when the visit has no mark (the original did not complete).
 */
export async function readVisitAttendance(
  tx: Tx,
  tenantId: string,
  visitId: string,
): Promise<{ visit: SickBayVisit; register: VisitRegisterResult } | null> {
  const visit = await getSickBayVisit(tx, tenantId, visitId);
  if (!visit) return null;
  const p = await plan(tx, tenantId, visitId, false);
  if (p.attendanceMark === null) return null;
  const settings = await getAttendanceSettings(tx, { tenantId });
  return { visit, register: { taken_on: p.day, sessions: sessionsFor(p.afternoonNow, settings.afternoon_enabled), mark: p.attendanceMark } };
}
