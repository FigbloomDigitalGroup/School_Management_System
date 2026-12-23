import { randomUUID } from "node:crypto";
import type { Tx } from "../../db/sql.js";
import { conflict } from "../../http/errors.js";
import { recordSecurityEvent } from "../audit/audit.js";
import type { EducationLevel } from "../academics/structure.js";
import { feeApplies, toMinor } from "./money.js";

/**
 * The part of uniform that the billing planner (billingPlan.ts), term billing (invoices.ts `billTerm`) and a uniform sale (uniform.ts
 * `sellUniform`) share, kept free of those modules so none of them imports another in a circle:
 *  - what a price-list item is called, who it is sold to and why a learner is outside that (one wording for a sale and for an order);
 *  - the waiting uniform ORDERS of a school (uniformOrders.ts, migration 191) joined to their price-list item;
 *  - `recordUniformSales`: the one place that writes a sale, i.e. a `finance_charges` row on the learner's invoice plus its
 *    `finance_uniform_sales` row (and marks the order it came from billed). A sale and a billed order are written by exactly this code.
 */

/** A year group in the school's own words, for a refusal: "Playgroup", "PP2", "Grade 4", "Form 3" (the web's `yearLabel`). */
export function yearWords(level: EducationLevel, year: number): string {
  if (level === "playgroup") return "Playgroup";
  if (level === "pre_primary") return `PP${year}`;
  if (level === "secondary") return `Form ${year}`;
  return `Grade ${year}`;
}

/** "Track suit (32-34)", or just the name when the item has no size. */
export function uniformLabel(item: { name: string; size_label: string | null }): string {
  return item.size_label ? `${item.name} (${item.size_label})` : item.name;
}

export interface UniformAudience {
  applies_to: "all" | "form_level";
  form_level: number | null;
  education_level: EducationLevel | null;
}

/** Who an item is sold to, in words: "form level 4" for an item that names a year number only, "Grade 1" for one that names its level too. */
export function audienceWords(item: UniformAudience): string {
  return item.education_level ? yearWords(item.education_level, item.form_level!) : `form level ${item.form_level}`;
}

/**
 * Whether a learner is in the audience of an item: the rule of a fee (`feeApplies`), where a class with no level recorded counts as
 * secondary. A uniform item never depends on boarding.
 */
export function uniformFits(item: UniformAudience, learner: { form_level: number | null; education_level: string | null }): boolean {
  return feeApplies(
    { applies_to: item.applies_to, form_level: item.form_level, education_level: item.education_level },
    { boarding: false, form_level: learner.form_level, education_level: learner.education_level },
  );
}

/** One line of a sale: what goes on the invoice and the sale row that records it. `order_id` is the waiting order it bills, when it comes from one. */
export interface PlannedUniformLine {
  order_id: string | null;
  uniform_item_id: string;
  item_name: string;
  size_label: string | null;
  quantity: number;
  unit_minor: number;
  total_minor: number;
  /** The charge's reason on the invoice: "Uniform: Track suit (32-34) x 1". */
  reason: string;
}

/** A learner's year group in the academic year given: the class they are in (active membership), or nulls when they are in none. */
export async function learnerYearGroup(
  tx: Tx,
  tenantId: string,
  learnerId: string,
  academicYearId: string,
): Promise<{ form_level: number | null; education_level: EducationLevel | null }> {
  const res = await tx.query<{ form_level: number | null; education_level: EducationLevel | null }>(
    `SELECT c.form_level, c.education_level FROM class_memberships cm JOIN classes c ON c.tenant_id = cm.tenant_id AND c.id = cm.class_id
      WHERE cm.tenant_id = $1 AND cm.learner_id = $2 AND cm.active AND cm.academic_year_id = $3 LIMIT 1`,
    [tenantId, learnerId, academicYearId],
  );
  return { form_level: res.rows[0]?.form_level ?? null, education_level: res.rows[0]?.education_level ?? null };
}

// ------------------------------------------------------------------------------------------------ waiting orders

/** A waiting order with the price-list item it asks for, as the planner and the bill-now action read it. */
export interface WaitingUniformOrder {
  order_id: string;
  learner_id: string;
  quantity: number;
  uniform_item_id: string;
  item_name: string;
  size_label: string | null;
  price_minor: number;
  active: boolean;
  applies_to: "all" | "form_level";
  form_level: number | null;
  education_level: EducationLevel | null;
}

type WaitingRow = Omit<WaitingUniformOrder, "price_minor"> & { price_minor: string };

/**
 * Every waiting order of the school (not billed, not cancelled), or of one learner, with its item. Ordered like the price list so the lines of
 * an invoice come out the same way every time. `lock` takes the rows `FOR UPDATE` so a cancel or a second billing waits for this one.
 */
export async function loadWaitingOrders(tx: Tx, tenantId: string, o: { learnerId?: string; lock?: boolean } = {}): Promise<WaitingUniformOrder[]> {
  const params: unknown[] = [tenantId];
  let learner = "";
  if (o.learnerId) {
    params.push(o.learnerId);
    learner = ` AND o.learner_id = $2`;
  }
  const res = await tx.query<WaitingRow>(
    `SELECT o.id AS order_id, o.learner_id, o.quantity, i.id AS uniform_item_id, i.name AS item_name, i.size_label, i.price_minor, i.active,
            i.applies_to, i.form_level, i.education_level
       FROM finance_uniform_orders o
       JOIN finance_uniform_items i ON i.tenant_id = o.tenant_id AND i.id = o.uniform_item_id
      WHERE o.tenant_id = $1 AND o.billed_at IS NULL AND o.cancelled_at IS NULL${learner}
      ORDER BY lower(i.name), lower(i.size_label), o.id${o.lock ? " FOR UPDATE OF o" : ""}`,
    params,
  );
  return res.rows.map((r) => ({ ...r, price_minor: toMinor(r.price_minor) }));
}

/** The line a waiting order bills at today's price. */
export function lineOfOrder(o: WaitingUniformOrder): PlannedUniformLine {
  const total = o.price_minor * o.quantity;
  return {
    order_id: o.order_id,
    uniform_item_id: o.uniform_item_id,
    item_name: o.item_name,
    size_label: o.size_label,
    quantity: o.quantity,
    unit_minor: o.price_minor,
    total_minor: total,
    reason: `Uniform: ${uniformLabel({ name: o.item_name, size_label: o.size_label })} x ${o.quantity}`,
  };
}

// ------------------------------------------------------------------------------------------------ writing sales

/**
 * Write the sales of one learner onto one invoice, in the caller's transaction: per line a `finance_charges` row and its
 * `finance_uniform_sales` row (the invoice total follows by the existing triggers), the two audit events, and, for a line that bills a
 * waiting order, the order marked billed with its sale. Nothing here decides WHETHER a line may be sold (the caller did that); an order
 * that is no longer waiting is a 409, so a sale is never written for an order someone just cancelled or billed.
 */
export async function recordUniformSales(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; learnerId: string; invoiceId: string; lines: PlannedUniformLine[]; ip?: string | null },
): Promise<{ batch_id: string; sale_ids: string[] }> {
  const batchId = randomUUID();
  const saleIds: string[] = [];
  for (const p of input.lines) {
    const charge = await tx.query<{ id: string }>(
      `INSERT INTO finance_charges (tenant_id, invoice_id, amount_minor, reason, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [input.tenantId, input.invoiceId, p.total_minor, p.reason, input.actorUserId],
    );
    const sale = await tx.query<{ id: string }>(
      `INSERT INTO finance_uniform_sales (tenant_id, batch_id, learner_id, invoice_id, uniform_item_id, item_name, size_label, quantity, unit_minor, total_minor, charge_id, sold_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
      [input.tenantId, batchId, input.learnerId, input.invoiceId, p.uniform_item_id, p.item_name, p.size_label, p.quantity, p.unit_minor, p.total_minor, charge.rows[0]!.id, input.actorUserId],
    );
    const saleId = sale.rows[0]!.id;
    saleIds.push(saleId);
    if (p.order_id) {
      const done = await tx.query(
        `UPDATE finance_uniform_orders SET billed_at = now(), sale_id = $3 WHERE tenant_id = $1 AND id = $2 AND billed_at IS NULL AND cancelled_at IS NULL`,
        [input.tenantId, p.order_id, saleId],
      );
      if (done.rowCount !== 1) throw conflict("A uniform order changed while it was being billed; try again");
    }
    // the charge is also an ordinary charge on the invoice, so it is audited as one, and as a uniform sale
    await recordSecurityEvent(tx, {
      eventType: "finance.charge.added",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { invoiceId: input.invoiceId, chargeId: charge.rows[0]!.id, amountMinor: p.total_minor, uniformSaleId: saleId },
      ip: input.ip,
    });
    await recordSecurityEvent(tx, {
      eventType: "finance.uniform.sold",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: {
        uniformSaleId: saleId,
        batchId,
        learnerId: input.learnerId,
        invoiceId: input.invoiceId,
        chargeId: charge.rows[0]!.id,
        uniformItemId: p.uniform_item_id,
        itemName: p.item_name,
        sizeLabel: p.size_label,
        quantity: p.quantity,
        unitMinor: p.unit_minor,
        totalMinor: p.total_minor,
        ...(p.order_id ? { uniformOrderId: p.order_id } : {}),
      },
      ip: input.ip,
    });
  }
  return { batch_id: batchId, sale_ids: saleIds };
}
