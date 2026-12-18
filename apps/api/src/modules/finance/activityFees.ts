import type { Tx } from "../../db/sql.js";
import { conflict, validationError } from "../../http/errors.js";
import type { PlannedLine } from "./billingPlan.js";
import { toMinor } from "./money.js";

/**
 * Activity fees (docs/handoffs/FEE-STRUCTURE-DESIGN.md, slice 3). A fee with `source = 'activity'` (e.g. "Activity fee", default price
 * 1,500 in its items) is billed to every learner who is a member of an activity linked to that fee (`activities.fee_id`), subject to the
 * fee's own audience and rules; the learner picks ONE activity of the fee (a database trigger refuses a second one).
 *
 *   amount = the activity's own price (`activities.price_minor`), else the fee item's amount of the term being billed
 *   line   = "<fee name>, <activity name>", e.g. "Activity fee, Karate"
 *
 * Only an ACTIVE, not archived activity bills its members (a closed club stops charging). A learner in no activity of the fee is not billed
 * that fee. A learner who joins after the term was billed is NOT billed automatically: the planner skips a learner who already has the
 * term's invoice, and a charge can be added by hand.
 */

export interface ActivityFeeItem {
  id: string;
  fee_id: string;
  name: string;
  amount_minor: string;
  category_id: string | null;
  category_name: string | null;
  category_order: number | null;
  new_learners_only: boolean;
}

export interface ActivityBilling {
  /** The invoice line for `learnerId` under the activity fee item `item`, or null when the learner is in no activity of that fee. */
  plannedLine(item: ActivityFeeItem, learnerId: string): PlannedLine | null;
}

type Membership = { activity_id: string; activity_name: string; price_minor: string | null };

/** Read once per plan: who belongs to which billable activity of the given fees. Reads only. */
export async function loadActivityBilling(tx: Tx, tenantId: string, feeIds: string[]): Promise<ActivityBilling> {
  const byLearnerFee = new Map<string, Membership>();
  if (feeIds.length > 0) {
    const rows = await tx.query<{ learner_id: string; fee_id: string; activity_id: string; activity_name: string; price_minor: string | null }>(
      `SELECT m.learner_id, a.fee_id, a.id AS activity_id, a.name AS activity_name, a.price_minor
         FROM activity_members m
         JOIN activities a ON a.tenant_id = m.tenant_id AND a.id = m.activity_id
        WHERE m.tenant_id = $1 AND a.fee_id = ANY($2::uuid[]) AND a.active AND a.archived_at IS NULL
        ORDER BY lower(a.name), a.id`,
      [tenantId, feeIds],
    );
    // one activity per fee is enforced by the database; if two ever existed the first by name is used, so the plan is stable
    for (const r of rows.rows) {
      const key = `${r.learner_id}:${r.fee_id}`;
      if (!byLearnerFee.has(key)) byLearnerFee.set(key, { activity_id: r.activity_id, activity_name: r.activity_name, price_minor: r.price_minor });
    }
  }
  return {
    plannedLine(item, learnerId) {
      const m = byLearnerFee.get(`${learnerId}:${item.fee_id}`);
      if (!m) return null;
      return {
        fee_item_id: item.id,
        fee_id: item.fee_id,
        name: `${item.name}, ${m.activity_name}`,
        fee_name: item.name,
        amount_minor: toMinor(m.price_minor ?? item.amount_minor),
        category_id: item.category_id,
        category_name: item.category_name,
        category_order: Number(item.category_order ?? 0),
        new_learners_only: item.new_learners_only,
      };
    },
  };
}

/** The fee an activity is linked to must be an active 'activity' fee of the school (another school's fee id looks exactly like a missing one). */
export async function assertActivityFee(tx: Tx, tenantId: string, feeId: string): Promise<void> {
  const res = await tx.query<{ active: boolean }>(`SELECT active FROM finance_fees WHERE tenant_id = $1 AND id = $2 AND source = 'activity'`, [tenantId, feeId]);
  if (!res.rows[0]) throw validationError("fee_id must be an activity fee of this school");
  if (!res.rows[0].active) throw conflict("That fee is archived");
}

/** The other activities of the same fee that the learner is already in (empty for an activity without a fee). */
export async function otherActivitiesOfSameFee(
  tx: Tx,
  input: { tenantId: string; activityId: string; learnerId: string },
): Promise<Array<{ id: string; name: string }>> {
  const res = await tx.query<{ id: string; name: string }>(
    `SELECT o.id, o.name
       FROM activities a
       JOIN activity_members m ON m.tenant_id = a.tenant_id AND m.learner_id = $3
       JOIN activities o ON o.tenant_id = m.tenant_id AND o.id = m.activity_id AND o.fee_id = a.fee_id AND o.id <> a.id
      WHERE a.tenant_id = $1 AND a.id = $2 AND a.fee_id IS NOT NULL
      ORDER BY lower(o.name), o.id`,
    [input.tenantId, input.activityId, input.learnerId],
  );
  return res.rows;
}

/** The message of the 409 for a learner who is already in another activity of the fee. */
export function alreadyInActivityMessage(others: Array<{ name: string }>): string {
  return `This learner is already in ${others.map((o) => o.name).join(" and ")}, which is charged the same fee. Move them instead (replace: true).`;
}

/** A 23514 raised by the one-activity-per-fee triggers of migration 185 (and not by any other check). */
export function isOneActivityPerFeeViolation(err: unknown): boolean {
  const e = err as { code?: string; constraint?: string };
  return e.code === "23514" && e.constraint === "activity_members_one_per_fee";
}
