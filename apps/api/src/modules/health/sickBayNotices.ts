import type { Tx } from "../../db/sql.js";
import { recordSecurityEvent } from "../audit/audit.js";
import { enqueueNotificationEvent } from "../notifications/service.js";

/**
 * Telling a learner's guardians about a sick bay visit (W2.4, docs/SICK-BAY-NOTICES.md, migration 138). The Supabase twin is the
 * trigger `sick_bay_visits_notify` (20261101300000_medical.sql): when a visit's outcome is set or changes, and the school's
 * setting covers that outcome (`medical_outcome_notifies`), each guardian who can be reached is told once per outcome.
 *
 * Two copies of the same words, both written in the transaction of the change that caused them, so either the outcome and its notices
 * are all saved or none is:
 *   - the in-app notice: one `medical_notices` row per guardian account, written by the narrow definer function
 *     `medical_notices_emit` (the INSERT policy of 066 would refuse some of the people who may change an outcome);
 *   - ONE push through the central notification engine, push channel only (the in-app copy is the row above, so the engine writes
 *     no second in-app row), with an idempotency key built from the visit and the outcome.
 */

export type NoticeOutcome = "class" | "rest" | "home" | "hospital" | "admitted";

/** The event type the engine files the push under. It is not an audit event kind (the audit kinds are written with `recordSecurityEvent`). */
const PUSH_EVENT_TYPE = "health.sick_bay.guardian_notice";

/** The first word of the learner's name, else "Your child": the notice is addressed to the family, not about a full name. */
export function noticeFirstName(fullName: string | null | undefined): string {
  const first = (fullName ?? "").trim().split(/\s+/)[0] ?? "";
  return first === "" ? "Your child" : first;
}

/** What the learner is doing now, in the Supabase wording. `referredTo` is the hospital or place named on the visit, if any. */
export function noticeWhat(outcome: NoticeOutcome, referredTo: string | null | undefined): string {
  const place = (referredTo ?? "").trim();
  switch (outcome) {
    case "class":
      return "went back to class";
    case "rest":
      return "is resting in the sick bay";
    case "home":
      return "is being sent home. Please arrange to collect them";
    case "hospital":
      return `has been referred to ${place === "" ? "hospital" : place}`;
    case "admitted":
      return `has been admitted${place === "" ? "" : ` at ${place}`}`;
  }
}

/** The title and the body of the notice (and of the push). `time` is HH:MM in the school's time zone. No complaint, no clinical detail. */
export function noticeText(input: {
  fullName: string | null | undefined;
  outcome: NoticeOutcome;
  referredTo: string | null | undefined;
  time: string;
}): { title: string; body: string } {
  const first = noticeFirstName(input.fullName);
  return {
    title: `${first} visited the sick bay`,
    body: `${first} was seen by the school nurse at ${input.time} and ${noticeWhat(input.outcome, input.referredTo)}. Open Health for the details.`,
  };
}

/**
 * Tell the guardians of `visitId` about its current outcome. The caller has already checked `resource.medical.write` and has just
 * updated the visit in THIS transaction (the database function refuses a visit that was not changed in it). Does nothing when the
 * school's setting does not cover the outcome, when the learner has no guardian who can be told, and for every guardian already told
 * about this outcome of this visit. Writes the audit event `health.sick_bay.notices_emitted` only when at least one guardian was
 * newly told. Answers how many.
 */
export async function emitSickBayNotices(
  tx: Tx,
  input: { tenantId: string; visitId: string; actorUserId: string; ip?: string | null },
): Promise<number> {
  const ctx = await tx.query<{
    full_name: string;
    learner_id: string;
    outcome: NoticeOutcome | null;
    referred_to: string | null;
    notifies: boolean;
    seen_at: string;
  }>(
    `SELECT l.full_name, v.learner_id, v.outcome, v.referred_to,
            public.medical_outcome_notifies(s.notify_guardians, v.outcome) AS notifies,
            to_char(v.time_in AT TIME ZONE COALESCE(t.timezone, 'Africa/Nairobi'), 'HH24:MI') AS seen_at
       FROM public.sick_bay_visits v
       JOIN public.learners l ON l.tenant_id = v.tenant_id AND l.id = v.learner_id
       LEFT JOIN public.medical_settings s ON s.tenant_id = v.tenant_id
       LEFT JOIN public.tenants t ON t.id = v.tenant_id
      WHERE v.tenant_id = $1 AND v.id = $2`,
    [input.tenantId, input.visitId],
  );
  const c = ctx.rows[0];
  if (!c || c.outcome === null || !c.notifies) return 0;

  const { title, body } = noticeText({ fullName: c.full_name, outcome: c.outcome, referredTo: c.referred_to, time: c.seen_at });
  const told = await tx.query<{ user_id: string }>(`SELECT public.medical_notices_emit($1::uuid, $2::text, $3::text, $4::text) AS user_id`, [
    input.visitId,
    c.outcome,
    title,
    body,
  ]);
  const users = told.rows.map((r) => r.user_id);
  if (users.length === 0) return 0;

  await recordSecurityEvent(tx, {
    eventType: "health.sick_bay.notices_emitted",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    ip: input.ip,
    detail: { visitId: input.visitId, outcome: c.outcome, guardians: users.length },
  });

  // One push per visit and outcome: the key makes a retry, or a second request with the same outcome, enqueue nothing. Only the
  // guardians newly told are addressed. Ids only in the metadata: the words are the same as the notice (no complaint, no name
  // beyond the child's first word).
  await enqueueNotificationEvent(tx, {
    tenantId: input.tenantId,
    eventType: PUSH_EVENT_TYPE,
    category: "medication",
    idempotencyKey: pushKey(input.visitId, c.outcome),
    recipientUserIds: users,
    title,
    body,
    channels: ["push"],
    metadata: { kind: "sick_bay_visit", visitId: input.visitId, learnerId: c.learner_id, outcome: c.outcome },
    createdBy: input.actorUserId,
  });
  return users.length;
}

/** The engine's idempotency key for the push about one outcome of one visit. */
export function pushKey(visitId: string, outcome: string): string {
  return `sick_bay_visit:${visitId}:${outcome}`;
}
