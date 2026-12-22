import type { Tx } from "../../db/sql.js";
import { AppError, conflict, notFound, validationError } from "../../http/errors.js";
import { recordSecurityEvent } from "../audit/audit.js";
import { pageQuery, type Page, type PageInput } from "../academics/pagination.js";
import type { EducationLevel } from "../academics/structure.js";
import { pgCode } from "../academics/pgError.js";
import { toMinor } from "./money.js";
import { sellUniform, type SoldUniform } from "./uniform.js";
import { audienceWords, loadWaitingOrders, uniformFits, uniformLabel, yearWords } from "./uniformBilling.js";

/**
 * Uniform orders (migration 191): uniform chosen for a learner before it is billed.
 *  - An order is a learner, a price-list item (item and size are one row there) and a quantity. It WAITS until it is billed once or cancelled.
 *  - It is billed by the next "Bill term" run for the current term (billingPlan.ts rule 6, invoices.ts `billTerm`), or at once by `billUniformOrdersNow`
 *    for a learner who already has an invoice. Both write exactly what a uniform sale writes (uniformBilling.ts `recordUniformSales`), so the
 *    invoice, the uniform report and voiding a sale are unchanged.
 *  - The order carries no price: it is read from the price list when the order is billed, and the sale keeps a copy.
 *  - Staff with the Finance write right (the bursar and the administrator) choose; there is no parent or learner side to this.
 */

const MAX_ORDER_LINES = 30;
const MAX_QUANTITY = 20;

/** A refusal of a request that is well formed but cannot be done in the current state. */
function unprocessable(message: string): AppError {
  return new AppError(422, "validation_error", message);
}

export type UniformOrderStatus = "waiting" | "billed" | "cancelled";

export interface PublicUniformOrder {
  id: string;
  learner_id: string;
  admission_no: string;
  learner_name: string;
  /** The learner's class in their latest year, or null when they have none. */
  class_name: string | null;
  uniform_item_id: string;
  item_name: string;
  size_label: string | null;
  quantity: number;
  /** A waiting order: the price list's price today. A billed one: the price it was sold at. */
  unit_minor: number;
  total_minor: number;
  /** Whether the item is still sold (a waiting order for a switched-off item stops the term being billed). */
  item_active: boolean;
  status: UniformOrderStatus;
  created_at: string;
  billed_at: string | null;
  /** The sale that put a billed order on an invoice. */
  sale_id: string | null;
  cancelled_at: string | null;
  /** The learner has a live invoice for the current term, so a waiting order is only billed by "bill now" (a term run skips them). */
  invoiced_this_term: boolean;
}

type OrderRow = {
  id: string;
  learner_id: string;
  admission_no: string;
  learner_name: string;
  class_name: string | null;
  uniform_item_id: string;
  item_name: string;
  size_label: string | null;
  quantity: number;
  unit_minor: string;
  item_active: boolean;
  billed_at: Date | null;
  sale_id: string | null;
  cancelled_at: Date | null;
  created_at: Date;
  invoiced_this_term: boolean;
};

const ORDER_SELECT = `SELECT o.id, o.learner_id, l.admission_no, l.full_name AS learner_name, cls.name AS class_name, o.uniform_item_id,
       COALESCE(s.item_name, i.name) AS item_name, CASE WHEN s.id IS NOT NULL THEN s.size_label ELSE i.size_label END AS size_label,
       o.quantity, COALESCE(s.unit_minor, i.price_minor) AS unit_minor, i.active AS item_active,
       o.billed_at, o.sale_id, o.cancelled_at, o.created_at,
       EXISTS (SELECT 1 FROM finance_invoices inv JOIN academic_terms t ON t.tenant_id = inv.tenant_id AND t.id = inv.term_id AND t.is_current
                WHERE inv.tenant_id = o.tenant_id AND inv.learner_id = o.learner_id AND inv.voided_at IS NULL) AS invoiced_this_term
  FROM finance_uniform_orders o
  JOIN learners l ON l.tenant_id = o.tenant_id AND l.id = o.learner_id
  JOIN finance_uniform_items i ON i.tenant_id = o.tenant_id AND i.id = o.uniform_item_id
  LEFT JOIN finance_uniform_sales s ON s.tenant_id = o.tenant_id AND s.id = o.sale_id
  LEFT JOIN LATERAL (SELECT c.name FROM class_memberships cm
                       JOIN classes c ON c.tenant_id = cm.tenant_id AND c.id = cm.class_id
                       JOIN academic_years y ON y.tenant_id = cm.tenant_id AND y.id = cm.academic_year_id
                      WHERE cm.tenant_id = o.tenant_id AND cm.learner_id = o.learner_id AND cm.active
                      ORDER BY y.starts_on DESC LIMIT 1) cls ON true`;

function statusOf(r: Pick<OrderRow, "billed_at" | "cancelled_at">): UniformOrderStatus {
  return r.billed_at ? "billed" : r.cancelled_at ? "cancelled" : "waiting";
}

function mapOrder(r: OrderRow): PublicUniformOrder {
  const unit = toMinor(r.unit_minor);
  return {
    id: r.id,
    learner_id: r.learner_id,
    admission_no: r.admission_no,
    learner_name: r.learner_name,
    class_name: r.class_name,
    uniform_item_id: r.uniform_item_id,
    item_name: r.item_name,
    size_label: r.size_label,
    quantity: r.quantity,
    unit_minor: unit,
    total_minor: unit * r.quantity,
    item_active: r.item_active,
    status: statusOf(r),
    created_at: r.created_at.toISOString(),
    billed_at: r.billed_at ? r.billed_at.toISOString() : null,
    sale_id: r.sale_id,
    cancelled_at: r.cancelled_at ? r.cancelled_at.toISOString() : null,
    invoiced_this_term: r.invoiced_this_term,
  };
}

async function getOrder(tx: Tx, tenantId: string, orderId: string): Promise<PublicUniformOrder> {
  const res = await tx.query<OrderRow>(`${ORDER_SELECT} WHERE o.tenant_id = $1 AND o.id = $2`, [tenantId, orderId]);
  if (!res.rows[0]) throw notFound("Uniform order not found");
  return mapOrder(res.rows[0]);
}

/** The waiting orders of one learner, in price-list order. */
export async function listWaitingOrdersOf(tx: Tx, input: { tenantId: string; learnerId: string }): Promise<PublicUniformOrder[]> {
  const res = await tx.query<OrderRow>(
    `${ORDER_SELECT} WHERE o.tenant_id = $1 AND o.learner_id = $2 AND o.billed_at IS NULL AND o.cancelled_at IS NULL ORDER BY lower(i.name), lower(i.size_label), o.id`,
    [input.tenantId, input.learnerId],
  );
  return res.rows.map(mapOrder);
}

/** Orders, newest first. `status` narrows to waiting, billed or cancelled ones; null is all of them. */
export async function listUniformOrders(
  tx: Tx,
  input: { tenantId: string; learnerId?: string; status: UniformOrderStatus | null; page: PageInput },
): Promise<Page<PublicUniformOrder>> {
  const params: unknown[] = [input.tenantId];
  const where = ["o.tenant_id = $1"];
  if (input.learnerId) {
    params.push(input.learnerId);
    where.push(`o.learner_id = $${params.length}`);
  }
  if (input.status === "waiting") where.push("o.billed_at IS NULL AND o.cancelled_at IS NULL");
  else if (input.status === "billed") where.push("o.billed_at IS NOT NULL");
  else if (input.status === "cancelled") where.push("o.cancelled_at IS NOT NULL");
  const out = await pageQuery<OrderRow>(tx, `${ORDER_SELECT} WHERE ${where.join(" AND ")}`, params, { name: "uniform_orders", expr: "q.created_at", type: "timestamptz", dir: "desc" }, input.page);
  return { items: out.rows.map(mapOrder), page: out.page };
}

export interface OrderLineInput {
  uniform_item_id: string;
  quantity: number;
}

/** One learner's orders are changed and billed one request at a time. */
async function lockLearnerOrders(tx: Tx, tenantId: string, learnerId: string): Promise<void> {
  await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`uniform-orders:${tenantId}:${learnerId}`]);
}

/**
 * Say what uniform a learner is to be billed: `lines` is the WHOLE set of waiting orders after the call (an item missing from it is cancelled,
 * an item already waiting takes the new quantity, a new item is added; an empty list cancels everything waiting). A line that does not change
 * is left alone. A new or changed line must be a price-list item that is switched on and sold to the learner's class this year, which is the
 * rule of a sale, so a mistake is refused here and not found when the term is billed.
 */
export async function putLearnerUniformOrders(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; learner_id: string; lines: OrderLineInput[]; ip?: string | null },
): Promise<PublicUniformOrder[]> {
  if (input.lines.length > MAX_ORDER_LINES) throw validationError(`lines must hold at most ${MAX_ORDER_LINES} items`);
  const wanted = new Map<string, number>();
  for (const line of input.lines) {
    if (!Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > MAX_QUANTITY) throw validationError(`quantity must be a whole number from 1 to ${MAX_QUANTITY}`);
    if (wanted.has(line.uniform_item_id)) throw validationError("an item may appear once; raise its quantity instead");
    wanted.set(line.uniform_item_id, line.quantity);
  }

  const learner = await tx.query<{ id: string; full_name: string; active: boolean }>(`SELECT id, full_name, active FROM learners WHERE tenant_id = $1 AND id = $2`, [input.tenantId, input.learner_id]);
  if (!learner.rows[0]) throw notFound("Learner not found");
  await lockLearnerOrders(tx, input.tenantId, input.learner_id);
  const waiting = await loadWaitingOrders(tx, input.tenantId, { learnerId: input.learner_id, lock: true });
  const waitingByItem = new Map(waiting.map((o) => [o.uniform_item_id, o]));

  const toAdd: OrderLineInput[] = [];
  const toChange: Array<{ order_id: string; quantity: number }> = [];
  for (const [itemId, quantity] of wanted) {
    const have = waitingByItem.get(itemId);
    if (!have) toAdd.push({ uniform_item_id: itemId, quantity });
    else if (have.quantity !== quantity) toChange.push({ order_id: have.order_id, quantity });
  }
  const toCancel = waiting.filter((o) => !wanted.has(o.uniform_item_id));

  // new and changed lines: the item is on the price list, switched on, and sold to this learner (the rule of a sale)
  const checked = [...toAdd.map((l) => l.uniform_item_id), ...toChange.map((c) => waiting.find((o) => o.order_id === c.order_id)!.uniform_item_id)];
  if (checked.length > 0) {
    if (!learner.rows[0].active) throw conflict("An archived learner cannot have uniform ordered");
    const term = await tx.query<{ academic_year_id: string }>(`SELECT academic_year_id FROM academic_terms WHERE tenant_id = $1 AND is_current ORDER BY starts_on DESC, id LIMIT 1`, [input.tenantId]);
    if (!term.rows[0]) throw unprocessable("The school has no current term, so uniform cannot be ordered yet");
    const items = await tx.query<{
      id: string;
      name: string;
      size_label: string | null;
      active: boolean;
      applies_to: "all" | "form_level";
      form_level: number | null;
      education_level: EducationLevel | null;
    }>(`SELECT id, name, size_label, active, applies_to, form_level, education_level FROM finance_uniform_items WHERE tenant_id = $1 AND id = ANY($2::uuid[])`, [input.tenantId, checked]);
    const byId = new Map(items.rows.map((r) => [r.id, r]));
    const level = await tx.query<{ form_level: number | null; education_level: EducationLevel | null }>(
      `SELECT c.form_level, c.education_level FROM class_memberships cm JOIN classes c ON c.tenant_id = cm.tenant_id AND c.id = cm.class_id
        WHERE cm.tenant_id = $1 AND cm.learner_id = $2 AND cm.active AND cm.academic_year_id = $3 LIMIT 1`,
      [input.tenantId, input.learner_id, term.rows[0].academic_year_id],
    );
    const formLevel = level.rows[0]?.form_level ?? null;
    const classLevel = level.rows[0]?.education_level ?? null;
    for (const id of checked) {
      const item = byId.get(id);
      if (!item) throw notFound("Uniform item not found");
      const label = uniformLabel(item);
      if (!item.active) throw unprocessable(`${label} is no longer on the price list`);
      if (!uniformFits(item, { form_level: formLevel, education_level: classLevel })) {
        const here = formLevel === null ? "not in a class this year" : item.education_level ? `in ${yearWords(classLevel ?? "secondary", formLevel)}` : `in form level ${formLevel}`;
        throw unprocessable(
          item.applies_to === "form_level" ? `${label} is only sold to ${audienceWords(item)}, and ${learner.rows[0].full_name} is ${here}` : `${label} is not sold to ${learner.rows[0].full_name}`,
        );
      }
    }
  }

  try {
    for (const l of toAdd) {
      await tx.query(`INSERT INTO finance_uniform_orders (tenant_id, learner_id, uniform_item_id, quantity, created_by) VALUES ($1, $2, $3, $4, $5)`, [
        input.tenantId,
        input.learner_id,
        l.uniform_item_id,
        l.quantity,
        input.actorUserId,
      ]);
    }
  } catch (err) {
    if (pgCode(err) === "23505") throw conflict("This learner's uniform was changed by someone else; read it again");
    throw err;
  }
  for (const c of toChange) {
    await tx.query(`UPDATE finance_uniform_orders SET quantity = $3 WHERE tenant_id = $1 AND id = $2`, [input.tenantId, c.order_id, c.quantity]);
  }
  for (const o of toCancel) {
    await tx.query(`UPDATE finance_uniform_orders SET cancelled_at = now(), cancelled_by = $3 WHERE tenant_id = $1 AND id = $2`, [input.tenantId, o.order_id, input.actorUserId]);
  }
  if (toAdd.length + toChange.length + toCancel.length > 0) {
    await recordSecurityEvent(tx, {
      eventType: "finance.uniform.orders_changed",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { learnerId: input.learner_id, added: toAdd.length, changed: toChange.length, cancelled: toCancel.length },
      ip: input.ip,
    });
  }
  return listWaitingOrdersOf(tx, { tenantId: input.tenantId, learnerId: input.learner_id });
}

/** Cancel one waiting order. A billed order is not cancelled: its sale is voided instead (the existing void). */
export async function cancelUniformOrder(tx: Tx, input: { tenantId: string; actorUserId: string; orderId: string; ip?: string | null }): Promise<PublicUniformOrder> {
  const found = await tx.query<{ learner_id: string; billed_at: Date | null; cancelled_at: Date | null }>(
    `SELECT learner_id, billed_at, cancelled_at FROM finance_uniform_orders WHERE tenant_id = $1 AND id = $2`,
    [input.tenantId, input.orderId],
  );
  if (!found.rows[0]) throw notFound("Uniform order not found");
  await lockLearnerOrders(tx, input.tenantId, found.rows[0].learner_id);
  // read again under the lock: a bill-now or a term run that was ahead of us has already decided
  const row = await tx.query<{ billed_at: Date | null; cancelled_at: Date | null }>(
    `SELECT billed_at, cancelled_at FROM finance_uniform_orders WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
    [input.tenantId, input.orderId],
  );
  if (row.rows[0]!.billed_at) throw conflict("This uniform order is already billed; void its sale instead");
  if (row.rows[0]!.cancelled_at) throw conflict("This uniform order is already cancelled");
  await tx.query(`UPDATE finance_uniform_orders SET cancelled_at = now(), cancelled_by = $3 WHERE tenant_id = $1 AND id = $2`, [input.tenantId, input.orderId, input.actorUserId]);
  const order = await getOrder(tx, input.tenantId, input.orderId);
  await recordSecurityEvent(tx, {
    eventType: "finance.uniform.order_cancelled",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { uniformOrderId: order.id, learnerId: order.learner_id, uniformItemId: order.uniform_item_id, quantity: order.quantity },
    ip: input.ip,
  });
  return order;
}

/**
 * Bill a learner's waiting orders now, onto the learner's live invoice for the current term: for a learner a term run skipped because they were
 * already invoiced. It is a sale of the same lines (`sellUniform`, so the same checks and the same refusals: bill the term first when there is no
 * invoice, an item switched off, an item not sold to the learner's class) and each order is marked billed with its sale. All or nothing.
 */
export async function billUniformOrdersNow(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; learner_id: string; ip?: string | null },
): Promise<SoldUniform> {
  const known = await tx.query(`SELECT 1 FROM learners WHERE tenant_id = $1 AND id = $2`, [input.tenantId, input.learner_id]);
  if (known.rowCount === 0) throw notFound("Learner not found");
  await lockLearnerOrders(tx, input.tenantId, input.learner_id);
  const waiting = await loadWaitingOrders(tx, input.tenantId, { learnerId: input.learner_id, lock: true });
  if (waiting.length === 0) throw unprocessable("This learner has no uniform waiting to be billed");
  return sellUniform(tx, {
    tenantId: input.tenantId,
    actorUserId: input.actorUserId,
    learner_id: input.learner_id,
    lines: waiting.map((o) => ({ uniform_item_id: o.uniform_item_id, quantity: o.quantity })),
    orders: new Map(waiting.map((o) => [o.uniform_item_id, o.order_id])),
    ip: input.ip,
  });
}
