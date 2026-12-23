import { randomUUID } from "node:crypto";
import type { Tx } from "../../db/sql.js";
import { conflict, notFound, validationError } from "../../http/errors.js";
import { recordSecurityEvent } from "../audit/audit.js";
import { getTermById } from "../academics/structure.js";
import { pageQuery, type Page, type PageInput } from "../academics/pagination.js";
import { pgCode } from "../academics/pgError.js";
import { assertWholeShillings, balanceMinor, CURRENCY, toMinor, type InvoiceStatus } from "./money.js";
import { billingProblemsError, lockBillingRuns, planTermBilling } from "./billingPlan.js";
import { recordUniformSales } from "./uniformBilling.js";
import { lineNotTakenOffSql } from "./feeRemovals.js";

export interface PublicInvoice {
  id: string;
  tenantId: string;
  learner_id: string;
  term_id: string;
  currency: typeof CURRENCY;
  due_on: string;
  lines_minor: number;
  charges_minor: number;
  adjustments_minor: number;
  total_minor: number;
  paid_minor: number;
  balance_minor: number;
  /** 0 except for legacy or tampered rows: since the overpayment policy an invoice is never credited beyond its total. */
  overpaid_minor: number;
  /** Money confirmed for this invoice that could not be applied to it (sum of its payments' unapplied amounts). */
  unapplied_minor: number;
  status: InvoiceStatus | "voided";
  billing_run_id: string | null;
  created_at: string;
  voided_at: string | null;
  void_reason: string | null;
}

type Row = {
  id: string;
  tenant_id: string;
  learner_id: string;
  term_id: string;
  due_on: string;
  lines_minor: string;
  charges_minor: string;
  adjustments_minor: string;
  total_minor: string;
  paid_minor: string;
  unapplied_minor: string;
  status: InvoiceStatus;
  billing_run_id: string | null;
  created_at: Date;
  voided_at: Date | null;
  void_reason: string | null;
};

// Status is derived by the SQL rule with the school's local date: never stored, never computed by the client.
const COLS = `i.id, i.tenant_id, i.learner_id, i.term_id, i.due_on::text AS due_on, i.lines_minor, i.charges_minor,
  i.adjustments_minor, i.total_minor, i.paid_minor,
  COALESCE((SELECT sum(p.unapplied_minor) FROM finance_payments p WHERE p.tenant_id = i.tenant_id AND p.invoice_id = i.id AND p.status = 'success'), 0) AS unapplied_minor,
  finance_invoice_status(i.total_minor, i.paid_minor, i.due_on, finance_school_today(i.tenant_id)) AS status,
  i.billing_run_id, i.created_at, i.voided_at, i.void_reason`;

export function mapInvoice(row: Row): PublicInvoice {
  const total = toMinor(row.total_minor);
  const paid = toMinor(row.paid_minor);
  return {
    id: row.id,
    tenantId: row.tenant_id,
    learner_id: row.learner_id,
    term_id: row.term_id,
    currency: CURRENCY,
    due_on: row.due_on,
    lines_minor: toMinor(row.lines_minor),
    charges_minor: toMinor(row.charges_minor),
    adjustments_minor: toMinor(row.adjustments_minor),
    total_minor: total,
    paid_minor: paid,
    balance_minor: balanceMinor(total, paid),
    overpaid_minor: Math.max(paid - total, 0),
    unapplied_minor: toMinor(row.unapplied_minor),
    status: row.voided_at ? "voided" : row.status,
    billing_run_id: row.billing_run_id,
    created_at: row.created_at.toISOString(),
    voided_at: row.voided_at ? row.voided_at.toISOString() : null,
    void_reason: row.void_reason,
  };
}

export async function getInvoice(tx: Tx, input: { tenantId: string; invoiceId: string; lock?: boolean }): Promise<PublicInvoice> {
  const res = await tx.query<Row>(
    `SELECT ${COLS} FROM finance_invoices i WHERE i.tenant_id = $1 AND i.id = $2${input.lock ? " FOR UPDATE" : ""}`,
    [input.tenantId, input.invoiceId],
  );
  if (!res.rows[0]) throw notFound("Invoice not found");
  return mapInvoice(res.rows[0]);
}

export async function listInvoices(
  tx: Tx,
  input: { tenantId: string; termId?: string; learnerId?: string; status?: InvoiceStatus | "voided"; page: PageInput },
): Promise<Page<PublicInvoice>> {
  const params: unknown[] = [input.tenantId];
  const where = ["i.tenant_id = $1"];
  if (input.termId) {
    params.push(input.termId);
    where.push(`i.term_id = $${params.length}`);
  }
  if (input.learnerId) {
    params.push(input.learnerId);
    where.push(`i.learner_id = $${params.length}`);
  }
  let inner = `SELECT ${COLS} FROM finance_invoices i WHERE ${where.join(" AND ")}`;
  if (input.status) {
    params.push(input.status);
    inner = `SELECT * FROM (SELECT x.*, CASE WHEN x.voided_at IS NOT NULL THEN 'voided' ELSE x.status END AS shown FROM (${inner}) x) y WHERE y.shown = $${params.length}`;
  }
  const out = await pageQuery<Row>(
    tx,
    inner,
    params,
    { name: "invoices", expr: "q.created_at", type: "timestamptz", dir: "desc" },
    input.page,
  );
  return { items: out.rows.map(mapInvoice), page: out.page };
}

/** The heading a line without a category is shown under (invoice view, PDF). It is always the last group. */
export const OTHER_HEADING = "Other";

/**
 * The order lines are read in everywhere (invoice detail, the PDF, the family fee reads): the category headings in the school's own order
 * (the `category_order` snapshotted at billing), lines without a category last, then by name. `alias` is the table alias of the lines.
 */
export function invoiceLineOrderSql(alias: string): string {
  return `(${alias}.category_name IS NULL), ${alias}.category_order, ${alias}.category_name, ${alias}.name, ${alias}.id`;
}

/** Group lines that are already in `invoiceLineOrderSql` order under their heading (null = no category: shown as "Other"). */
export function groupInvoiceLines<T extends { category_name?: string | null }>(lines: T[]): Array<{ heading: string | null; lines: T[] }> {
  const groups: Array<{ heading: string | null; lines: T[] }> = [];
  for (const line of lines) {
    const heading = line.category_name ?? null;
    const last = groups[groups.length - 1];
    if (last && last.heading === heading) last.lines.push(line);
    else groups.push({ heading, lines: [line] });
  }
  return groups;
}

export interface InvoiceDetail {
  invoice: PublicInvoice;
  /**
   * In heading order (see invoiceLineOrderSql). `category_name` is the heading at billing time, null when the fee had none. Both fields
   * are always set by getInvoiceDetail; they are optional in the type only so a hand-built detail (a test fixture) still type-checks.
   * `missed_fees_run_id` (migration 195) names the "Add missed fees" run that added the line after billing; null when it was billed with
   * the invoice. Optional in the type for the same reason.
   */
  lines: Array<{ id: string; fee_item_id: string; name: string; amount_minor: number; category_name?: string | null; category_order?: number; missed_fees_run_id?: string | null }>;
  charges: Array<{
    id: string;
    inventory_issue_id: string | null;
    amount_minor: number;
    reason: string;
    created_by: string;
    created_at: string;
    voided_at: string | null;
    void_reason: string | null;
  }>;
  /**
   * `kind` (migration 198) is "discount" for a discount on the fees (invoiceDiscounts.ts), "fee_removed" for a fee taken off (migration 205,
   * feeRemovals.ts; `removed_line_id` names the line in `lines`), "fee_restored" for a fee put back (migration 210; `restores_adjustment_id`
   * names the removal it reverses, another of these changes, and `restored_line_id` that removal's line), null for any other change of the
   * total; `discount_percent` is the percentage of the fees a discount was given as, null when given as an amount. A line is taken off while
   * a removal names it that no put-back reverses. All are always set by getInvoiceDetail; optional in the type only so a hand-built detail
   * (a test fixture) still type-checks.
   */
  adjustments: Array<{
    id: string;
    from_total_minor: number;
    to_total_minor: number;
    delta_minor: number;
    reason: string;
    created_by: string;
    created_at: string;
    kind?: "discount" | "fee_removed" | "fee_restored" | null;
    discount_percent?: number | null;
    removed_line_id?: string | null;
    restores_adjustment_id?: string | null;
    restored_line_id?: string | null;
  }>;
}

export async function getInvoiceDetail(tx: Tx, input: { tenantId: string; invoiceId: string }): Promise<InvoiceDetail> {
  const invoice = await getInvoice(tx, input);
  const lines = await tx.query<{ id: string; fee_item_id: string; name: string; amount_minor: string; category_name: string | null; category_order: number; missed_fees_run_id: string | null }>(
    `SELECT l.id, l.fee_item_id, l.name, l.amount_minor, l.category_name, l.category_order, l.missed_fees_run_id
       FROM finance_invoice_lines l WHERE l.tenant_id = $1 AND l.invoice_id = $2 ORDER BY ${invoiceLineOrderSql("l")}`,
    [input.tenantId, input.invoiceId],
  );
  const charges = await tx.query<{
    id: string; inventory_issue_id: string | null; amount_minor: string; reason: string; created_by: string; created_at: Date; voided_at: Date | null; void_reason: string | null;
  }>(
    `SELECT id, inventory_issue_id, amount_minor, reason, created_by, created_at, voided_at, void_reason
       FROM finance_charges WHERE tenant_id = $1 AND invoice_id = $2 ORDER BY created_at, id`,
    [input.tenantId, input.invoiceId],
  );
  const adjustments = await tx.query<{
    id: string; from_total_minor: string; to_total_minor: string; delta_minor: string; reason: string; created_by: string; created_at: Date;
    kind: "discount" | "fee_removed" | "fee_restored" | null; discount_percent: string | null; removed_line_id: string | null;
    restores_adjustment_id: string | null; restored_line_id: string | null;
  }>(
    // created_at is the transaction's time, so the changes one fee-removal (or put-back) run writes share it; each of those moves the total
    // on from where the one before left it, lowering it (the highest "from" first) or raising it (the lowest first), so the list reads as the
    // chain it is
    `SELECT a.id, a.from_total_minor, a.to_total_minor, a.delta_minor, a.reason, a.created_by, a.created_at, a.kind, a.discount_percent,
            a.removed_line_id, a.restores_adjustment_id, r.removed_line_id AS restored_line_id
       FROM finance_invoice_adjustments a
       LEFT JOIN finance_invoice_adjustments r ON r.tenant_id = a.tenant_id AND r.id = a.restores_adjustment_id
      WHERE a.tenant_id = $1 AND a.invoice_id = $2
      ORDER BY a.created_at, CASE WHEN a.delta_minor < 0 THEN -a.from_total_minor ELSE a.from_total_minor END, a.id`,
    [input.tenantId, input.invoiceId],
  );
  return {
    invoice,
    lines: lines.rows.map((l) => ({
      id: l.id,
      fee_item_id: l.fee_item_id,
      name: l.name,
      amount_minor: toMinor(l.amount_minor),
      category_name: l.category_name,
      category_order: Number(l.category_order),
      missed_fees_run_id: l.missed_fees_run_id,
    })),
    charges: charges.rows.map((c) => ({
      id: c.id,
      inventory_issue_id: c.inventory_issue_id,
      amount_minor: toMinor(c.amount_minor),
      reason: c.reason,
      created_by: c.created_by,
      created_at: c.created_at.toISOString(),
      voided_at: c.voided_at ? c.voided_at.toISOString() : null,
      void_reason: c.void_reason,
    })),
    adjustments: adjustments.rows.map((a) => ({
      id: a.id,
      from_total_minor: toMinor(a.from_total_minor),
      to_total_minor: toMinor(a.to_total_minor),
      delta_minor: toMinor(a.delta_minor),
      reason: a.reason,
      created_by: a.created_by,
      created_at: a.created_at.toISOString(),
      kind: a.kind,
      discount_percent: a.discount_percent === null ? null : Number(a.discount_percent),
      removed_line_id: a.removed_line_id,
      restores_adjustment_id: a.restores_adjustment_id,
      restored_line_id: a.restored_line_id,
    })),
  };
}

/** Invoices written per INSERT by billTerm (their lines follow in one INSERT): bounds the size of one statement, not the transaction. */
const BILLING_BATCH = 500;

export interface BillingRunResult {
  billing_run_id: string;
  created: number;
  already_billed: number;
  nothing_to_bill: number;
  total_minor: number;
  /** Learners whose "new admission" tick this run cleared (they were charged a new-comers-only fee). Present only when more than 0. */
  new_admissions_cleared?: number;
  /** Waiting uniform orders this run put on invoices as uniform sales (migration 191). Present only when more than 0. */
  uniform_orders_billed?: number;
}

/**
 * Bill a term (legacy bill_term + planTermBilling, now computed by the SERVER). WHAT each learner owes is decided by the one planner
 * (billingPlan.ts planTermBilling, reads only, shared with the billing preview): the term's active fee items that apply to the learner
 * (all / boarders / day / form level of the learner's class in the term's academic year), subject to the fee's own rules (new comers
 * only, optional by choice, once a year). A learner already billed for the term is skipped; a zero total creates no invoice. Invoices
 * carry snapshot lines (name, amount and the fee's category heading); the database derives the total from them. Concurrent runs cannot
 * double-bill (unique live invoice per learner and term; runs of one academic year also queue on an advisory lock so a yearly fee is
 * billed once even when two terms are billed at the same moment). A learner who got a new-comers-only line has their "new admission"
 * tick cleared in the same transaction, so the one-off fee is not charged again. For the CURRENT term the learner's waiting uniform orders
 * (uniformOrders.ts) are written after their invoice as the same charge and sale a uniform sale writes, and marked billed.
 */
export async function billTerm(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; term_id: string; due_on: string; ip?: string | null; /** Invoices per INSERT; tests only (default BILLING_BATCH). */ batchSize?: number },
): Promise<BillingRunResult> {
  const term = await getTermById(tx, { tenantId: input.tenantId, termId: input.term_id });
  // Held to commit: a second run of the same school and academic year plans only after this one has written (or rolled back), and so
  // does a run of another academic year of the school (a one-off fee is billed once ever).
  await lockBillingRuns(tx, input.tenantId, term.academic_year_id);
  const plan = await planTermBilling(tx, { tenantId: input.tenantId, termId: input.term_id });
  // Never skip silently: an invoice already written cannot gain a line later by billing again, so a rider who cannot be priced
  // (transport: no stop, no band, no one-way price) stops the whole run with a 422 that lists them, and nothing is written.
  if (plan.problems.length > 0) throw billingProblemsError(plan.problems);
  const runId = randomUUID();
  let already = plan.already_billed;
  const nothing = plan.nothing_to_bill;
  // Write in batches: one INSERT for a batch of invoices and one for their lines, instead of one round trip per invoice and per
  // line (a school of 1,200 learners took 47 s that way, over the web client's 30 s timeout). Same transaction, same rows, same
  // triggers (the database still derives every total from the lines). Rows go in learner-id order, the order the one-by-one loop
  // used, so two concurrent runs queue on each other's unique keys and never deadlock.
  let created = 0;
  let totalMinor = 0;
  let cleared = 0;
  let uniformBilled = 0;
  const size = Math.max(1, Math.floor(input.batchSize ?? BILLING_BATCH));
  for (let from = 0; from < plan.toCreate.length; from += size) {
    const batch = plan.toCreate.slice(from, from + size);
    const inserted = await tx.query<{ id: string; learner_id: string }>(
      `INSERT INTO finance_invoices (tenant_id, learner_id, term_id, due_on, billing_run_id, created_by)
       SELECT $1, u.learner_id, $3, $4::date, $5, $6
         FROM unnest($2::uuid[]) WITH ORDINALITY AS u (learner_id, ord)
        ORDER BY u.ord
       ON CONFLICT (tenant_id, learner_id, term_id) WHERE voided_at IS NULL DO NOTHING
       RETURNING id, learner_id`,
      [input.tenantId, batch.map((p) => p.learner_id), input.term_id, input.due_on, runId, input.actorUserId],
    );
    // A learner billed by a run that committed after our read has no row back: counted as already billed, no lines written.
    const invoiceOf = new Map(inserted.rows.map((r) => [r.learner_id, r.id]));
    already += batch.length - inserted.rowCount!;
    const lines: { invoice: string[]; item: string[]; name: string[]; amount: number[]; category: Array<string | null>; order: number[] } = {
      invoice: [], item: [], name: [], amount: [], category: [], order: [],
    };
    const clear: string[] = [];
    for (const p of batch) {
      const invoiceId = invoiceOf.get(p.learner_id);
      if (!invoiceId) continue;
      for (const line of p.lines) {
        lines.invoice.push(invoiceId);
        lines.item.push(line.fee_item_id);
        lines.name.push(line.name);
        lines.amount.push(line.amount_minor);
        lines.category.push(line.category_name);
        lines.order.push(line.category_order);
      }
      if (p.clears_new_admission) clear.push(p.learner_id);
      created++;
      totalMinor += p.sum;
      if (p.uniform.length > 0) {
        // the orders are read again under a lock: one cancelled since the plan was read is not billed (and not counted)
        const waiting = await tx.query<{ id: string }>(
          `SELECT id FROM finance_uniform_orders WHERE tenant_id = $1 AND id = ANY($2::uuid[]) AND billed_at IS NULL AND cancelled_at IS NULL ORDER BY id FOR UPDATE`,
          [input.tenantId, p.uniform.map((u) => u.order_id)],
        );
        const stillWaiting = new Set(waiting.rows.map((r) => r.id));
        const billed = p.uniform.filter((u) => u.order_id !== null && stillWaiting.has(u.order_id));
        totalMinor -= p.uniform.reduce((acc, u) => acc + u.total_minor, 0) - billed.reduce((acc, u) => acc + u.total_minor, 0);
        if (billed.length > 0) {
          await recordUniformSales(tx, { tenantId: input.tenantId, actorUserId: input.actorUserId, learnerId: p.learner_id, invoiceId, lines: billed, ip: input.ip });
          uniformBilled += billed.length;
        }
      }
    }
    if (lines.invoice.length > 0) {
      await tx.query(
        `INSERT INTO finance_invoice_lines (tenant_id, invoice_id, fee_item_id, name, amount_minor, category_name, category_order)
         SELECT $1, x.invoice_id, x.fee_item_id, x.name, x.amount_minor, x.category_name, x.category_order
           FROM unnest($2::uuid[], $3::uuid[], $4::text[], $5::bigint[], $6::text[], $7::int[]) WITH ORDINALITY AS x (invoice_id, fee_item_id, name, amount_minor, category_name, category_order, ord)
          ORDER BY x.ord`,
        [input.tenantId, lines.invoice, lines.item, lines.name, lines.amount, lines.category, lines.order],
      );
    }
    if (clear.length > 0) {
      const done = await tx.query(`UPDATE learners SET new_admission = false WHERE tenant_id = $1 AND id = ANY($2::uuid[]) AND new_admission`, [input.tenantId, clear]);
      cleared += done.rowCount ?? 0;
    }
  }
  await recordSecurityEvent(tx, {
    eventType: "finance.term.billed",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: {
      termId: input.term_id,
      billingRunId: runId,
      created,
      alreadyBilled: already,
      nothingToBill: nothing,
      totalMinor,
      ...(cleared > 0 ? { newAdmissionsCleared: cleared } : {}),
      ...(uniformBilled > 0 ? { uniformOrdersBilled: uniformBilled } : {}),
    },
    ip: input.ip,
  });
  // `new_admissions_cleared` is only present when it is more than 0, so an answer for a term with no new comers is exactly what it always was.
  return {
    billing_run_id: runId,
    created,
    already_billed: already,
    nothing_to_bill: nothing,
    total_minor: totalMinor,
    ...(cleared > 0 ? { new_admissions_cleared: cleared } : {}),
    ...(uniformBilled > 0 ? { uniform_orders_billed: uniformBilled } : {}),
  };
}

export async function setDueDate(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; invoiceId: string; due_on: string; ip?: string | null },
): Promise<PublicInvoice> {
  const current = await getInvoice(tx, { ...input, lock: true });
  if (current.voided_at) throw conflict("A voided invoice cannot change");
  await tx.query(`UPDATE finance_invoices SET due_on = $3::date WHERE tenant_id = $1 AND id = $2`, [input.tenantId, input.invoiceId, input.due_on]);
  await recordSecurityEvent(tx, {
    eventType: "finance.invoice.due_date_changed",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { invoiceId: input.invoiceId, from: current.due_on, to: input.due_on },
    ip: input.ip,
  });
  return getInvoice(tx, input);
}

/** Legacy "delete an invoice nothing hangs off" becomes a final, audited void that keeps the record. */
export async function voidInvoice(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; invoiceId: string; reason: string; ip?: string | null },
): Promise<PublicInvoice> {
  const reason = input.reason.trim();
  if (reason.length < 3 || reason.length > 300) throw validationError("reason must be 3–300 characters");
  const current = await getInvoice(tx, { ...input, lock: true });
  if (current.voided_at) throw conflict("This invoice is already voided");
  try {
    await tx.query(
      `UPDATE finance_invoices SET voided_at = now(), voided_by = $3, void_reason = $4 WHERE tenant_id = $1 AND id = $2`,
      [input.tenantId, input.invoiceId, input.actorUserId, reason],
    );
  } catch (err) {
    if (pgCode(err) === "23514") throw conflict("An invoice with payments, live charges or payment proofs cannot be voided");
    throw err;
  }
  await recordSecurityEvent(tx, {
    eventType: "finance.invoice.voided",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { invoiceId: input.invoiceId, totalMinor: current.total_minor },
    ip: input.ip,
  });
  return getInvoice(tx, input);
}

/** Legacy charge_learner: an extra line on the learner's CURRENT-term invoice (no invoice is created). */
export async function addCharge(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; invoiceId: string; amount_minor: number; reason: string; inventory_issue_id?: string; ip?: string | null },
): Promise<PublicInvoice> {
  assertWholeShillings(input.amount_minor, "amount_minor");
  const reason = input.reason.trim();
  if (reason.length < 1 || reason.length > 200) throw validationError("reason must be 1–200 characters");
  const current = await getInvoice(tx, { ...input, lock: true });
  if (current.voided_at) throw conflict("A voided invoice cannot change");
  const term = await tx.query<{ is_current: boolean }>(`SELECT is_current FROM academic_terms WHERE tenant_id = $1 AND id = $2`, [
    input.tenantId,
    current.term_id,
  ]);
  if (!term.rows[0]?.is_current) throw conflict("Charges are added to the learner's current-term invoice only");
  if (input.inventory_issue_id) {
    const issue = await tx.query<{ learner_id: string | null; status: string }>(
      `SELECT learner_id, status FROM inventory_issues WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
      [input.tenantId, input.inventory_issue_id],
    );
    const row = issue.rows[0];
    if (!row) throw notFound("Inventory issue not found");
    if (row.status !== "lost" && row.status !== "damaged") throw conflict("Only lost or damaged inventory issues can be charged");
    if (!row.learner_id || row.learner_id !== current.learner_id) throw validationError("The inventory issue learner must match the invoice learner");
    const existing = await tx.query(
      `SELECT 1 FROM finance_charges WHERE tenant_id = $1 AND inventory_issue_id = $2 AND voided_at IS NULL`,
      [input.tenantId, input.inventory_issue_id],
    );
    if (existing.rows[0]) throw conflict("This inventory issue already has an active charge");
  }
  const charge = await tx.query<{ id: string }>(
    `INSERT INTO finance_charges (tenant_id, invoice_id, amount_minor, reason, created_by, inventory_issue_id)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [input.tenantId, input.invoiceId, input.amount_minor, reason, input.actorUserId, input.inventory_issue_id ?? null],
  );
  await recordSecurityEvent(tx, {
    eventType: "finance.charge.added",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { invoiceId: input.invoiceId, chargeId: charge.rows[0]!.id, amountMinor: input.amount_minor, ...(input.inventory_issue_id ? { inventoryIssueId: input.inventory_issue_id } : {}) },
    ip: input.ip,
  });
  return getInvoice(tx, input);
}

export async function voidCharge(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; invoiceId: string; chargeId: string; reason: string; ip?: string | null },
): Promise<PublicInvoice> {
  const reason = input.reason.trim();
  if (reason.length < 3 || reason.length > 300) throw validationError("reason must be 3–300 characters");
  const charge = await tx.query<{ voided_at: Date | null; amount_minor: string }>(
    `SELECT voided_at, amount_minor FROM finance_charges WHERE tenant_id = $1 AND id = $2 AND invoice_id = $3 FOR UPDATE`,
    [input.tenantId, input.chargeId, input.invoiceId],
  );
  if (!charge.rows[0]) throw notFound("Charge not found");
  if (charge.rows[0].voided_at) throw conflict("This charge is already voided");
  try {
    await tx.query(
      `UPDATE finance_charges SET voided_at = now(), voided_by = $3, void_reason = $4 WHERE tenant_id = $1 AND id = $2`,
      [input.tenantId, input.chargeId, input.actorUserId, reason],
    );
  } catch (err) {
    if (pgCode(err) === "23514") throw conflict("This charge is already paid for and cannot be voided");
    throw err;
  }
  await recordSecurityEvent(tx, {
    eventType: "finance.charge.voided",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { invoiceId: input.invoiceId, chargeId: input.chargeId, amountMinor: toMinor(charge.rows[0].amount_minor) },
    ip: input.ip,
  });
  return getInvoice(tx, input);
}

/**
 * Legacy adjust_invoice_total: set a new total with a reason (a waiver, a bursary or a correction; a discount on the fees has its own
 * action since migration 198, giveInvoiceDiscount in invoiceDiscounts.ts, written to the same table). The new total is whole shillings, at least what is
 * paid and at least the live charges. `expected_total_minor` guards against a concurrent change.
 */
export async function adjustInvoiceTotal(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    invoiceId: string;
    expected_total_minor: number;
    new_total_minor: number;
    reason: string;
    ip?: string | null;
  },
): Promise<PublicInvoice> {
  const reason = input.reason.trim();
  if (reason.length < 3 || reason.length > 300) throw validationError("reason must be 3–300 characters");
  if (!Number.isSafeInteger(input.new_total_minor) || input.new_total_minor < 0 || input.new_total_minor % 100 !== 0) {
    throw validationError("new_total_minor must be whole shillings, zero or more");
  }
  const current = await getInvoice(tx, { ...input, lock: true });
  if (current.voided_at) throw conflict("A voided invoice cannot change");
  if (current.total_minor !== input.expected_total_minor) throw conflict("The invoice total changed meanwhile");
  if (input.new_total_minor === current.total_minor) throw validationError("The new total is the same as the current total");
  if (input.new_total_minor < current.paid_minor) throw validationError("The new total cannot be less than what is already paid");
  if (input.new_total_minor < current.charges_minor) throw validationError("The new total cannot be less than the live charges");
  try {
    await tx.query(
      `INSERT INTO finance_invoice_adjustments (tenant_id, invoice_id, from_total_minor, to_total_minor, delta_minor, reason, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [input.tenantId, input.invoiceId, current.total_minor, input.new_total_minor, input.new_total_minor - current.total_minor, reason, input.actorUserId],
    );
  } catch (err) {
    if (pgCode(err) === "FB409") throw conflict("The invoice total changed meanwhile");
    if (pgCode(err) === "23514") throw validationError("The new total cannot be less than what is paid or charged");
    throw err;
  }
  await recordSecurityEvent(tx, {
    eventType: "finance.invoice.adjusted",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { invoiceId: input.invoiceId, fromTotalMinor: current.total_minor, toTotalMinor: input.new_total_minor },
    ip: input.ip,
  });
  return getInvoice(tx, input);
}

/**
 * Edit a fee on an invoice (migration 209): one fee line gets a new amount, in whole shillings above zero, and the invoice's totals follow (the
 * database recomputes them). Owner decision 23 Dec 2026: no reason is asked for and the old amount is not kept anywhere the school sees; the
 * line simply shows the new amount. It is not a change of the total (adjustInvoiceTotal) and is not listed with them. The security log records
 * that the line was edited, by whom and when, without either amount.
 *
 * Refused: a voided invoice, a line taken off the invoice now (migration 205; a fee put back, migration 210, may be edited again), a total
 * afterwards below what is paid or below the live charges, the same amount again, and an `expected_amount_minor` that is no longer the line's
 * amount (someone else edited it meanwhile: 409).
 */
export async function changeInvoiceLineAmount(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    invoiceId: string;
    lineId: string;
    expected_amount_minor: number;
    amount_minor: number;
    ip?: string | null;
  },
): Promise<PublicInvoice> {
  assertWholeShillings(input.amount_minor, "amount_minor");
  if (input.amount_minor <= 0) throw validationError("amount_minor must be whole shillings above zero");
  const current = await getInvoice(tx, { ...input, lock: true });
  if (current.voided_at) throw conflict("A voided invoice cannot change");
  const line = await tx.query<{ amount_minor: string; taken_off: boolean }>(
    `SELECT l.amount_minor,
            NOT ${lineNotTakenOffSql("l")} AS taken_off
       FROM finance_invoice_lines l WHERE l.tenant_id = $1 AND l.invoice_id = $2 AND l.id = $3 FOR NO KEY UPDATE OF l`,
    [input.tenantId, input.invoiceId, input.lineId],
  );
  const row = line.rows[0];
  if (!row) throw notFound("Invoice line not found");
  if (row.taken_off) throw conflict("This fee was taken off the invoice, so its amount cannot change");
  const before = toMinor(row.amount_minor);
  if (before !== input.expected_amount_minor) throw conflict("The fee's amount changed meanwhile");
  if (input.amount_minor === before) throw validationError("The new amount is the same as the current amount");
  const newTotal = current.total_minor - before + input.amount_minor;
  if (newTotal < current.paid_minor) throw validationError("The new amount would leave the invoice below what is already paid");
  if (newTotal < current.charges_minor) throw validationError("The new amount would leave the invoice below the live charges");
  try {
    await tx.query(`UPDATE finance_invoice_lines SET amount_minor = $4 WHERE tenant_id = $1 AND invoice_id = $2 AND id = $3`, [
      input.tenantId,
      input.invoiceId,
      input.lineId,
      input.amount_minor,
    ]);
  } catch (err) {
    if (pgCode(err) === "23514") throw validationError("The new amount would leave the invoice below what is paid or charged");
    throw err;
  }
  await recordSecurityEvent(tx, {
    eventType: "finance.invoice.line_amount_changed",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { invoiceId: input.invoiceId, lineId: input.lineId },
    ip: input.ip,
  });
  return getInvoice(tx, input);
}

/**
 * Cutover Point 1: Create a single-learner opening-balance invoice on a target term (typically a dedicated
 * non-current prior-year "Opening Balances" term so Term 1 billing runs cleanly without skipping the learner).
 * Inserts the invoice + an initial charge inside one transaction so triggers compute `charges_minor` and `total_minor`.
 */
export async function createOpeningBalanceInvoice(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    learnerId: string;
    termId: string;
    amountMinor: number;
    dueOn: string;
    reason?: string;
    ip?: string | null;
  },
): Promise<PublicInvoice> {
  assertWholeShillings(input.amountMinor, "amount_minor");
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0 || input.amountMinor > 100_000_000_000) {
    throw validationError("amount_minor must be a positive whole-shilling amount");
  }
  const reason = (input.reason ?? "Opening balance carried forward from 2026").trim();
  if (reason.length < 1 || reason.length > 200) {
    throw validationError("reason must be 1–200 characters");
  }

  const learner = await tx.query<{ id: string; active: boolean; archived_at: Date | null }>(
    `SELECT id, active, archived_at FROM learners WHERE tenant_id = $1 AND id = $2 FOR SHARE`,
    [input.tenantId, input.learnerId],
  );
  const l = learner.rows[0];
  if (!l) throw notFound("Learner not found");
  if (!l.active || l.archived_at) throw conflict("Cannot record an opening balance for an archived learner");

  const term = await getTermById(tx, { tenantId: input.tenantId, termId: input.termId });
  if (!term) throw notFound("Academic term not found");

  const existing = await tx.query<{ id: string }>(
    `SELECT id FROM finance_invoices
      WHERE tenant_id = $1 AND learner_id = $2 AND term_id = $3 AND voided_at IS NULL
      LIMIT 1`,
    [input.tenantId, input.learnerId, input.termId],
  );
  if (existing.rows[0]) {
    throw conflict("An active invoice already exists for this learner in the target term");
  }

  const inv = await tx.query<{ id: string }>(
    `INSERT INTO finance_invoices (tenant_id, learner_id, term_id, currency, due_on, created_by)
     VALUES ($1, $2, $3, $4, $5::date, $6)
     RETURNING id`,
    [input.tenantId, input.learnerId, input.termId, CURRENCY, input.dueOn, input.actorUserId],
  );
  const invoiceId = inv.rows[0]!.id;

  await tx.query(
    `INSERT INTO finance_charges (tenant_id, invoice_id, amount_minor, reason, created_by)
     VALUES ($1, $2, $3, $4, $5)`,
    [input.tenantId, invoiceId, input.amountMinor, reason, input.actorUserId],
  );

  await recordSecurityEvent(tx, {
    eventType: "finance.opening_balance.created",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { invoiceId, learnerId: input.learnerId, termId: input.termId, amountMinor: input.amountMinor },
    ip: input.ip,
  });

  return getInvoice(tx, { tenantId: input.tenantId, invoiceId });
}
