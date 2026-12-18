import type { Tx } from "../../db/sql.js";
import { conflict, notFound, validationError } from "../../http/errors.js";
import type { PageInfo } from "../../http/pagination.js";
import { pageQuery, type PageInput } from "../academics/pagination.js";
import { recordSecurityEvent } from "../audit/audit.js";
import {
  alreadyInActivityMessage,
  assertActivityFee,
  isOneActivityPerFeeViolation,
  otherActivitiesOfSameFee,
} from "../finance/activityFees.js";
import { assertWholeShillings, toMinor } from "../finance/money.js";

export interface Activity {
  id: string;
  tenant_id: string;
  name: string;
  category: string;
  description: string;
  meeting_schedule: string;
  active: boolean;
  archived_at: string | null;
  created_at: string;
  /** The activity fee (finance_fees, source 'activity') this activity is billed under; null = not billed (migration 185). */
  fee_id: string | null;
  /** The activity's own price in minor units (whole shillings), replacing the fee item's amount for its members; null = the fee item's amount. */
  price_minor: number | null;
}

const COLS = `id, tenant_id, name, category, description, meeting_schedule, active, archived_at, created_at, fee_id, price_minor`;

type ActivityRow = Omit<Activity, "price_minor"> & { price_minor: string | null };
const toActivity = (r: ActivityRow): Activity => ({ ...r, price_minor: r.price_minor === null ? null : toMinor(r.price_minor) });

export async function createActivity(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    name: string;
    category: string;
    description?: string;
    meeting_schedule?: string;
    fee_id?: string | null;
    price_minor?: number | null;
    /** Called (and may refuse) when the request really sets a fee or price: it is money, so the route asks for resource.finance.write here. */
    onMoneyChange?: () => Promise<void>;
  },
): Promise<Activity> {
  const fee_id = input.fee_id ?? null;
  const price_minor = input.price_minor ?? null;
  if (fee_id !== null || price_minor !== null) await input.onMoneyChange?.();
  if (fee_id) await assertActivityFee(tx, input.tenantId, fee_id);
  if (price_minor !== null) {
    if (!fee_id) throw validationError("price_minor needs a fee_id");
    assertWholeShillings(price_minor, "price_minor");
  }
  try {
    const res = await tx.query<ActivityRow>(
      `INSERT INTO activities (tenant_id, name, category, description, meeting_schedule, created_by, fee_id, price_minor)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       RETURNING ${COLS}`,
      [
        input.tenantId,
        input.name.trim(),
        input.category,
        input.description ?? "",
        input.meeting_schedule ?? "",
        input.actorUserId,
        fee_id,
        price_minor,
      ],
    );
    await recordSecurityEvent(tx, {
      eventType: "activities.activity.created",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { activityId: res.rows[0]!.id, ...(fee_id ? { feeId: fee_id, priceMinor: price_minor } : {}) },
    });
    return toActivity(res.rows[0]!);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "23505") throw conflict("An activity with this name already exists");
    throw err;
  }
}

export async function listActivities(
  tx: Tx,
  tenantId: string,
  limit: number,
  rawCursor?: unknown,
): Promise<{ activities: Activity[]; page: PageInfo }> {
  const page: PageInput = { limit, rawCursor };
  const inner = `SELECT ${COLS} FROM activities WHERE tenant_id = $1 AND archived_at IS NULL`;
  const res = await pageQuery<ActivityRow>(
    tx,
    inner,
    [tenantId],
    { name: "activities_active_name_asc", expr: "q.name", type: "text", dir: "asc" },
    page,
  );
  const activities = res.rows.map(({ page_key: _pk, ...rest }) => toActivity(rest));
  return { activities, page: res.page };
}

export async function updateActivity(
  tx: Tx,
  input: {
    tenantId: string;
    activityId: string;
    actorUserId: string;
    name?: string;
    category?: string;
    description?: string;
    meeting_schedule?: string;
    active?: boolean;
    fee_id?: string | null;
    price_minor?: number | null;
    /** Called (and may refuse) when the request really changes the fee or price: it is money, so the route asks for resource.finance.write here. */
    onMoneyChange?: () => Promise<void>;
  },
): Promise<Activity> {
  const assignments: string[] = [];
  const values: unknown[] = [input.tenantId, input.activityId];
  const add = (column: string, value: unknown) => {
    values.push(value);
    assignments.push(`${column} = $${values.length}`);
  };
  if (input.name !== undefined) add("name", input.name.trim());
  if (input.category !== undefined) add("category", input.category);
  if (input.description !== undefined) add("description", input.description.trim());
  if (input.meeting_schedule !== undefined) add("meeting_schedule", input.meeting_schedule.trim());
  if (input.active !== undefined) add("active", input.active);
  // fee and price (money: the route also asks for resource.finance.write). Clearing the fee clears the price with it; a price needs a fee.
  let before: { fee_id: string | null; price_minor: number | null } | null = null;
  if (input.fee_id !== undefined || input.price_minor !== undefined) {
    const cur = await tx.query<{ fee_id: string | null; price_minor: string | null }>(
      `SELECT fee_id, price_minor FROM activities WHERE tenant_id = $1 AND id = $2 AND archived_at IS NULL FOR UPDATE`,
      [input.tenantId, input.activityId],
    );
    if (!cur.rows[0]) throw notFound("Activity not found");
    before = { fee_id: cur.rows[0].fee_id, price_minor: cur.rows[0].price_minor === null ? null : toMinor(cur.rows[0].price_minor) };
    const fee_id = input.fee_id !== undefined ? input.fee_id : before.fee_id;
    const price_minor = input.price_minor !== undefined ? input.price_minor : fee_id === null ? null : before.price_minor;
    if (fee_id !== before.fee_id || price_minor !== before.price_minor) await input.onMoneyChange?.();
    if (fee_id !== null && fee_id !== before.fee_id) await assertActivityFee(tx, input.tenantId, fee_id);
    if (price_minor !== null) {
      if (fee_id === null) throw validationError("price_minor needs a fee_id");
      assertWholeShillings(price_minor, "price_minor");
    }
    if (fee_id !== before.fee_id) add("fee_id", fee_id);
    if (price_minor !== before.price_minor) add("price_minor", price_minor);
  }
  if (assignments.length === 0) {
    // the request named only a fee or price it already has: nothing to write, nothing to audit
    const same = await tx.query<ActivityRow>(`SELECT ${COLS} FROM activities WHERE tenant_id = $1 AND id = $2 AND archived_at IS NULL`, [input.tenantId, input.activityId]);
    if (!same.rows[0]) throw notFound("Activity not found");
    return toActivity(same.rows[0]);
  }
  try {
    const res = await tx.query<ActivityRow>(
      `UPDATE activities SET ${assignments.join(", ")} WHERE tenant_id = $1 AND id = $2 AND archived_at IS NULL
       RETURNING ${COLS}`,
      values,
    );
    if (!res.rows[0]) throw notFound("Activity not found");
    const updated = toActivity(res.rows[0]);
    await recordSecurityEvent(tx, {
      eventType: "activities.activity.updated",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { activityId: input.activityId, fields: assignments.map((x) => x.split(" = ")[0]) },
    });
    if (before && (updated.fee_id !== before.fee_id || updated.price_minor !== before.price_minor)) {
      await recordSecurityEvent(tx, {
        eventType: "activities.activity.fee_changed",
        actorUserId: input.actorUserId,
        tenantId: input.tenantId,
        detail: {
          activityId: input.activityId,
          from: { feeId: before.fee_id, priceMinor: before.price_minor },
          to: { feeId: updated.fee_id, priceMinor: updated.price_minor },
        },
      });
    }
    return updated;
  } catch (err) {
    if ((err as { code?: string }).code === "23505") throw conflict("An activity with this name already exists");
    if (isOneActivityPerFeeViolation(err)) throw conflict("A learner of this activity is already in another activity of that fee");
    throw err;
  }
}

export async function archiveActivity(
  tx: Tx,
  input: { tenantId: string; activityId: string; actorUserId: string },
): Promise<void> {
  const res = await tx.query(
    `UPDATE activities SET archived_at = now(), active = false
      WHERE tenant_id = $1 AND id = $2 AND archived_at IS NULL RETURNING id`,
    [input.tenantId, input.activityId],
  );
  if (!res.rows[0]) throw notFound("Activity not found");
  await recordSecurityEvent(tx, {
    eventType: "activities.activity.archived",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { activityId: input.activityId },
  });
}

export async function addPatron(
  tx: Tx,
  input: { tenantId: string; activityId: string; teacherUserId: string; actorUserId: string },
): Promise<void> {
  const activity = await tx.query(
    `SELECT 1 FROM activities WHERE tenant_id = $1 AND id = $2 AND active = true AND archived_at IS NULL`,
    [input.tenantId, input.activityId],
  );
  if (!activity.rows[0]) throw notFound("Activity not found");

  const membership = await tx.query(
    `SELECT 1 FROM school_memberships WHERE tenant_id = $1 AND user_id = $2 AND archived_at IS NULL AND role IN ('teacher', 'school_admin')`,
    [input.tenantId, input.teacherUserId],
  );
  if (!membership.rows[0]) throw validationError("teacher_user_id must be an active teacher or school admin");
  await tx.query(
    `INSERT INTO activity_patrons (activity_id, tenant_id, teacher_user_id) VALUES ($1,$2,$3)
     ON CONFLICT DO NOTHING`,
    [input.activityId, input.tenantId, input.teacherUserId],
  );
  await recordSecurityEvent(tx, {
    eventType: "activities.patron.added",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { activityId: input.activityId, teacherUserId: input.teacherUserId },
  });
}

export async function listPatrons(
  tx: Tx,
  input: { tenantId: string; activityId: string },
): Promise<Array<{ teacher_user_id: string; full_name: string }>> {
  const activity = await tx.query(`SELECT 1 FROM activities WHERE tenant_id = $1 AND id = $2 AND archived_at IS NULL`, [
    input.tenantId,
    input.activityId,
  ]);
  if (!activity.rows[0]) throw notFound("Activity not found");
  const res = await tx.query<{ teacher_user_id: string; full_name: string }>(
    `SELECT p.teacher_user_id, u.full_name
       FROM activity_patrons p JOIN users u ON u.id = p.teacher_user_id
      WHERE p.tenant_id = $1 AND p.activity_id = $2
      ORDER BY u.full_name, p.teacher_user_id`,
    [input.tenantId, input.activityId],
  );
  return res.rows;
}

export async function removePatron(
  tx: Tx,
  input: { tenantId: string; activityId: string; teacherUserId: string; actorUserId: string },
): Promise<void> {
  const res = await tx.query(
    `DELETE FROM activity_patrons p USING activities a
      WHERE p.tenant_id = $1 AND p.activity_id = $2 AND p.teacher_user_id = $3
        AND a.tenant_id = p.tenant_id AND a.id = p.activity_id AND a.archived_at IS NULL
      RETURNING p.teacher_user_id`,
    [input.tenantId, input.activityId, input.teacherUserId],
  );
  if (!res.rows[0]) throw notFound("Activity patron not found");
  await recordSecurityEvent(tx, {
    eventType: "activities.patron.removed",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { activityId: input.activityId, teacherUserId: input.teacherUserId },
  });
}

export async function addMember(
  tx: Tx,
  input: { tenantId: string; activityId: string; learnerId: string; role?: string | null; actorUserId: string; replace?: boolean },
): Promise<void> {
  const activity = await tx.query(`SELECT 1 FROM activities WHERE tenant_id = $1 AND id = $2 AND active = true AND archived_at IS NULL`, [
    input.tenantId,
    input.activityId,
  ]);
  if (!activity.rows[0]) throw notFound("Activity not found");
  const learner = await tx.query(`SELECT 1 FROM learners WHERE tenant_id = $1 AND id = $2 AND archived_at IS NULL`, [
    input.tenantId,
    input.learnerId,
  ]);
  if (!learner.rows[0]) throw validationError("learner_id must be an active learner");
  // one activity per fee: a learner already in another activity of this activity's fee is not added twice. 409 "already in Ballet, move them
  // instead", or, with replace: true, taken out of that other activity in this same transaction.
  const others = await otherActivitiesOfSameFee(tx, { tenantId: input.tenantId, activityId: input.activityId, learnerId: input.learnerId });
  if (others.length > 0) {
    if (!input.replace) throw conflict(alreadyInActivityMessage(others));
    await tx.query(`DELETE FROM activity_members WHERE tenant_id = $1 AND learner_id = $2 AND activity_id = ANY($3::uuid[])`, [
      input.tenantId,
      input.learnerId,
      others.map((o) => o.id),
    ]);
    for (const o of others) {
      await recordSecurityEvent(tx, {
        eventType: "activities.member.removed",
        actorUserId: input.actorUserId,
        tenantId: input.tenantId,
        detail: { activityId: o.id, learnerId: input.learnerId, movedTo: input.activityId },
      });
    }
  }
  try {
    await tx.query(
      `INSERT INTO activity_members (activity_id, tenant_id, learner_id, role, joined_on)
       VALUES ($1,$2,$3,$4, (now() AT TIME ZONE COALESCE((SELECT t.timezone FROM tenants t WHERE t.id = $2), 'Africa/Nairobi'))::date)
       ON CONFLICT DO NOTHING`,
      [input.activityId, input.tenantId, input.learnerId, input.role ?? null],
    );
  } catch (err) {
    // two requests racing: the database trigger of migration 185 is the final word
    if (isOneActivityPerFeeViolation(err)) throw conflict("This learner is already in another activity of this fee. Move them instead (replace: true).");
    throw err;
  }
  await recordSecurityEvent(tx, {
    eventType: "activities.member.added",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { activityId: input.activityId, learnerId: input.learnerId },
  });
}

export async function listMembers(
  tx: Tx,
  input: { tenantId: string; activityId: string; limit?: number; rawCursor?: unknown },
): Promise<{ members: Array<{ learner_id: string; role: string | null; joined_on: string }>; page: PageInfo }> {
  const activity = await tx.query(`SELECT 1 FROM activities WHERE tenant_id = $1 AND id = $2 AND archived_at IS NULL`, [
    input.tenantId,
    input.activityId,
  ]);
  if (!activity.rows[0]) throw notFound("Activity not found");

  const page: PageInput = { limit: input.limit ?? 50, rawCursor: input.rawCursor };
  const inner = `SELECT learner_id AS id, learner_id, role, joined_on::text AS joined_on
       FROM activity_members
      WHERE tenant_id = $1 AND activity_id = $2`;
  const res = await pageQuery<{ id: string; learner_id: string; role: string | null; joined_on: string }>(
    tx,
    inner,
    [input.tenantId, input.activityId],
    { name: "activity_members_joined_asc", expr: "q.joined_on", type: "date", dir: "asc" },
    page,
  );
  const members = res.rows.map(({ learner_id, role, joined_on }) => ({ learner_id, role, joined_on }));
  return { members, page: res.page };
}

export async function updateMemberRole(
  tx: Tx,
  input: { tenantId: string; activityId: string; learnerId: string; role: string | null; actorUserId: string },
): Promise<void> {
  const res = await tx.query(
    `UPDATE activity_members m SET role = $4
       FROM activities a
      WHERE m.tenant_id = $1 AND m.activity_id = $2 AND m.learner_id = $3
        AND a.tenant_id = m.tenant_id AND a.id = m.activity_id AND a.archived_at IS NULL
      RETURNING m.learner_id`,
    [input.tenantId, input.activityId, input.learnerId, input.role?.trim() || null],
  );
  if (!res.rows[0]) throw notFound("Activity member not found");
  await recordSecurityEvent(tx, {
    eventType: "activities.member.updated",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { activityId: input.activityId, learnerId: input.learnerId },
  });
}

export async function removeMember(
  tx: Tx,
  input: { tenantId: string; activityId: string; learnerId: string; actorUserId: string },
): Promise<void> {
  const res = await tx.query(
    `DELETE FROM activity_members m USING activities a
      WHERE m.tenant_id = $1 AND m.activity_id = $2 AND m.learner_id = $3
        AND a.tenant_id = m.tenant_id AND a.id = m.activity_id AND a.archived_at IS NULL
      RETURNING m.learner_id`,
    [input.tenantId, input.activityId, input.learnerId],
  );
  if (!res.rows[0]) throw notFound("Activity member not found");
  await recordSecurityEvent(tx, {
    eventType: "activities.member.removed",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { activityId: input.activityId, learnerId: input.learnerId },
  });
}
