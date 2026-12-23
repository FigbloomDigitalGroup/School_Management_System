import type { Tx } from "../../db/sql.js";
import { PermanentJobError } from "../../worker/runtime.js";

/**
 * The in-app notice to a learner's parents when the morning register says the learner is absent today
 * (owner decision 23 Dec 2026: the register notice is in the app, never a text; docs/SMS.md).
 *
 * Two halves:
 *  - `enqueueAbsenceNotice` runs inside the register write (same transaction). It queues job
 *    `attendance.absence_notice` to run ABSENCE_NOTICE_DELAY_MINUTES later, so a teacher who marked the wrong
 *    learner has time to correct it. Marking the learner present again does not delete the job: it re-checks.
 *  - `runAbsenceNotice` is the worker handler. It tells the guardians only if, at run time, the learner's morning
 *    mark for that day is still `absent` and that day is still the school's today.
 *
 * Idempotency: job key `absence:<learner>:<date>` (one job per learner per day, however often the register is saved,
 * from the app or replayed by the phone app's offline queue) and the notification key `absence:<learner>:<date>`
 * (one notice per learner per day even if the job ran twice).
 */

export const ABSENCE_NOTICE_JOB_TYPE = "attendance.absence_notice";
export const ABSENCE_NOTICE_DELAY_MINUTES = 10;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** The key of both the job and the notification of one learner's absence on one day. */
export function absenceNoticeKey(learnerId: string, takenOn: string): string {
  return `absence:${learnerId}:${takenOn}`;
}

/**
 * Queue the notice job when `takenOn` is the school's own today. A register for another day (the phone app replaying an
 * earlier day's register, or a correction of last week) queues nothing: a parent is told about today, not about the past.
 * Returns true when a job was queued by this call.
 */
export async function enqueueAbsenceNotice(
  tx: Tx,
  input: { tenantId: string; learnerId: string; takenOn: string; actorUserId: string | null },
): Promise<boolean> {
  const day = await tx.query<{ today: string }>(`SELECT public.finance_school_today($1)::text AS today`, [input.tenantId]);
  if (day.rows[0]?.today !== input.takenOn) return false;
  const res = await tx.query(
    `INSERT INTO jobs (tenant_id, job_type, payload, idempotency_key, run_after, enqueued_by_user_id)
     VALUES ($1, $2, $3::jsonb, $4, now() + make_interval(mins => $5), $6)
     ON CONFLICT (tenant_id, job_type, idempotency_key) DO NOTHING`,
    [
      input.tenantId,
      ABSENCE_NOTICE_JOB_TYPE,
      JSON.stringify({ learnerId: input.learnerId, takenOn: input.takenOn }),
      absenceNoticeKey(input.learnerId, input.takenOn),
      ABSENCE_NOTICE_DELAY_MINUTES,
      input.actorUserId,
    ],
  );
  return (res.rowCount ?? 0) > 0;
}

/** "Tue 23 Dec" for a plain calendar date (no time zone is involved: the date is the school's own). */
export function absenceNoticeDate(takenOn: string): string {
  const d = new Date(`${takenOn}T00:00:00Z`);
  const day = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).format(d);
  return day.replace(",", "");
}

export function absenceNoticeText(fullName: string, takenOn: string): { title: string; body: string } {
  const first = fullName.trim().split(/\s+/)[0] || "Your child";
  return {
    title: "Absent today",
    body: `${first} was marked absent today (${absenceNoticeDate(takenOn)}). If this is unexpected, please contact the school.`,
  };
}

export type AbsenceNoticeOutcome = "told" | "nothing_to_send";

/**
 * The worker handler's body, inside one fenced tenant transaction. `nothing_to_send` covers every case where a parent must
 * not be told: the mark was corrected, the day has passed, nobody has an account, or they were already told.
 */
export async function runAbsenceNotice(
  tx: Tx,
  input: { tenantId: string; payload: Record<string, unknown> },
): Promise<{ outcome: AbsenceNoticeOutcome; told: number }> {
  const learnerId = input.payload.learnerId;
  const takenOn = input.payload.takenOn;
  if (typeof learnerId !== "string" || !UUID_RE.test(learnerId)) throw new PermanentJobError("invalid_payload");
  if (typeof takenOn !== "string" || !DATE_RE.test(takenOn)) throw new PermanentJobError("invalid_payload");

  // Tenant RLS: a payload naming another school's learner finds nothing and fails permanently, never notifies.
  const learner = await tx.query<{ full_name: string }>(`SELECT full_name FROM learners WHERE tenant_id = $1 AND id = $2`, [input.tenantId, learnerId]);
  const who = learner.rows[0];
  if (!who) throw new PermanentJobError("learner_not_visible");

  const state = await tx.query<{ absent: boolean; today: string }>(
    `SELECT EXISTS (SELECT 1 FROM attendance WHERE tenant_id = $1 AND learner_id = $2 AND taken_on = $3::date AND mark = 'absent') AS absent,
            public.finance_school_today($1)::text AS today`,
    [input.tenantId, learnerId, takenOn],
  );
  const s = state.rows[0];
  if (!s?.absent || s.today !== takenOn) return { outcome: "nothing_to_send", told: 0 };

  const { title, body } = absenceNoticeText(who.full_name, takenOn);
  // One narrow definer function (migration 201): it re-checks the two conditions above, finds the guardians' live accounts and
  // writes the notification engine's outbox row and its dispatch job. The engine then delivers: in-app always, push by each
  // parent's own preference (the `attendance` category follows the absence_today flag).
  const res = await tx.query<{ told: number }>(`SELECT public.attendance_absence_notice_emit($1::uuid, $2::date, $3, $4) AS told`, [learnerId, takenOn, title, body]);
  const told = res.rows[0]?.told ?? 0;
  return { outcome: told > 0 ? "told" : "nothing_to_send", told };
}
