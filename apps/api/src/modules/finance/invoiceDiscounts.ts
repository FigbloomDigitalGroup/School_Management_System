import type { Tx } from "../../db/sql.js";
import { conflict, validationError } from "../../http/errors.js";
import { recordSecurityEvent } from "../audit/audit.js";
import { getTermById } from "../academics/structure.js";
import { pgCode } from "../academics/pgError.js";
import { getInvoice, type PublicInvoice } from "./invoices.js";
import { toMinor } from "./money.js";

/**
 * A discount on a learner's school fees (migration 198): one term's invoice, given by a school administrator (`resource.finance.administer`,
 * as "Change total"), as an amount or as a percentage of the invoice's fees, with a reason. It is a change of the invoice's total, so it is
 * written where every change of the total is (finance_invoice_adjustments) and keeps that table's rules (migration 037): append-only, the
 * total the person was looking at must still be the total (409 otherwise), the new total is whole shillings and never below what is paid or
 * charged. It is marked `kind = 'discount'` so the Fee discounts report can list and add up discounts apart from other changes of the total.
 *
 * "The fees" are the invoice's fee lines (lines_minor): everything the term billed from the fee structure, and any missed fee added later,
 * less any line taken off and not put back (migrations 205 and 210, feeRemovals.ts). Charges added on top (uniform, a lost book) are not fees and are never discounted. The discounts on one invoice together never come to more
 * than its fees. One term only: the next term is billed in full.
 */

/** The largest percentage, and the smallest step of one (two decimals: 12.5 or 33.33). */
const MAX_PERCENT_BP = 10_000;

/**
 * The amount of a percentage discount, in minor units: the percentage of the fees, rounded to the nearest whole shilling (half a shilling up).
 * `percentBp` is the percentage in hundredths (1250 = 12.5%). Integer arithmetic only: fees up to 100,000,000,000 minor times 10,000 stay exact.
 */
export function percentOfFeesMinor(feesMinor: number, percentBp: number): number {
  return Math.round((feesMinor * percentBp) / 1_000_000) * 100;
}

/** A percentage as hundredths (12.5 -> 1250), or null when it is not above 0, above 100 or has more than two decimals. */
export function percentToBp(percent: number): number | null {
  if (!Number.isFinite(percent)) return null;
  const bp = Math.round(percent * 100);
  if (Math.abs(percent * 100 - bp) > 1e-6 || bp <= 0 || bp > MAX_PERCENT_BP) return null;
  return bp;
}

export async function giveInvoiceDiscount(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    invoiceId: string;
    expected_total_minor: number;
    amount_minor?: number;
    percent?: number;
    reason: string;
    ip?: string | null;
  },
): Promise<PublicInvoice> {
  const reason = input.reason.trim();
  if (reason.length < 3 || reason.length > 300) throw validationError("reason must be 3–300 characters");
  if ((input.amount_minor === undefined) === (input.percent === undefined)) throw validationError("Give either amount_minor or percent, not both");
  let percentBp: number | null = null;
  if (input.percent !== undefined) {
    percentBp = percentToBp(input.percent);
    if (percentBp === null) throw validationError("percent must be more than 0 and at most 100, with at most two decimals");
  } else if (!Number.isSafeInteger(input.amount_minor) || input.amount_minor! <= 0 || input.amount_minor! % 100 !== 0) {
    throw validationError("amount_minor must be whole shillings, more than zero");
  }

  const current = await getInvoice(tx, { tenantId: input.tenantId, invoiceId: input.invoiceId, lock: true });
  if (current.voided_at) throw conflict("A voided invoice cannot change");
  if (current.total_minor !== input.expected_total_minor) throw conflict("The invoice total changed meanwhile");
  // a fee taken off the invoice (migration 205) is no longer one of its fees, until it is put back (migration 210: a put-back raises the
  // total by exactly what its removal lowered it, so the two cancel out in this sum)
  const takenOff = await tx.query<{ minor: string | null }>(
    `SELECT sum(-delta_minor) AS minor FROM finance_invoice_adjustments WHERE tenant_id = $1 AND invoice_id = $2 AND kind IN ('fee_removed', 'fee_restored')`,
    [input.tenantId, input.invoiceId],
  );
  const fees = current.lines_minor - toMinor(takenOff.rows[0]?.minor ?? "0");
  if (fees <= 0) throw validationError("This invoice has no fees to discount");
  const discount = percentBp === null ? input.amount_minor! : percentOfFeesMinor(fees, percentBp);
  if (discount <= 0) throw validationError("That percentage of the fees is less than one shilling");

  // the invoice row is locked above, so no other discount on it can come in between this sum and the insert
  const earlier = await tx.query<{ minor: string | null }>(
    `SELECT sum(-delta_minor) AS minor FROM finance_invoice_adjustments WHERE tenant_id = $1 AND invoice_id = $2 AND kind = 'discount'`,
    [input.tenantId, input.invoiceId],
  );
  const given = toMinor(earlier.rows[0]?.minor ?? "0");
  if (given + discount > fees) throw validationError("The discounts on this invoice would come to more than its fees");
  const newTotal = current.total_minor - discount;
  if (newTotal < current.paid_minor) throw validationError("After the discount the total would be less than what is already paid");
  if (newTotal < current.charges_minor) throw validationError("After the discount the total would be less than the live charges");

  try {
    await tx.query(
      `INSERT INTO finance_invoice_adjustments (tenant_id, invoice_id, from_total_minor, to_total_minor, delta_minor, reason, created_by, kind, discount_percent)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'discount', $8)`,
      [input.tenantId, input.invoiceId, current.total_minor, newTotal, -discount, reason, input.actorUserId, percentBp === null ? null : (percentBp / 100).toFixed(2)],
    );
  } catch (err) {
    if (pgCode(err) === "FB409") throw conflict("The invoice total changed meanwhile");
    if (pgCode(err) === "23514") throw validationError("After the discount the total would be less than what is paid or charged");
    throw err;
  }
  // the same event as any change of the total, marked as a discount; the reason is free text and stays on the record, not in the audit detail
  await recordSecurityEvent(tx, {
    eventType: "finance.invoice.adjusted",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: {
      invoiceId: input.invoiceId,
      fromTotalMinor: current.total_minor,
      toTotalMinor: newTotal,
      kind: "discount",
      discountMinor: discount,
      ...(percentBp === null ? {} : { discountPercent: percentBp / 100 }),
    },
    ip: input.ip,
  });
  return getInvoice(tx, { tenantId: input.tenantId, invoiceId: input.invoiceId });
}

// ------------------------------------------------------------------------------------------------ the Fee discounts report

export interface DiscountReportRow {
  /** The discount (its finance_invoice_adjustments row). */
  id: string;
  invoice_id: string;
  learner_id: string;
  admission_no: string;
  full_name: string;
  /** The learner's class in the term's academic year (their active membership there, else their latest one); null when they had none. */
  class_name: string | null;
  form_level: number | null;
  /** When it was given, and the school's own day of it. */
  given_at: string;
  given_on: string;
  /** Who gave it: their staff name, else their account name; null when neither has one. */
  given_by: string;
  given_by_name: string | null;
  /** The invoice's fees (its fee lines, less any taken off) now. */
  fees_minor: number;
  discount_minor: number;
  /** The percentage of the fees it was given as; null when it was given as an amount. */
  percent: number | null;
  from_total_minor: number;
  to_total_minor: number;
  reason: string;
}

export interface DiscountReport {
  term_id: string;
  academic_year_id: string;
  /** Every discount on the term's live invoices, by year group and class, then learner, then when it was given. */
  discounts: DiscountReportRow[];
  totals: { discounts: number; learners: number; discount_minor: number };
  /** Discounts on invoices of the term that were voided later: not listed and not in the totals. */
  voided_left_out: number;
}

export async function discountReport(tx: Tx, input: { tenantId: string; termId: string }): Promise<DiscountReport> {
  const term = await getTermById(tx, input);
  const rows = await tx.query<{
    id: string; invoice_id: string; learner_id: string; admission_no: string; full_name: string; class_name: string | null; form_level: number | null;
    given_at: Date; given_on: string; given_by: string; given_by_name: string | null; fees_minor: string; delta_minor: string;
    discount_percent: string | null; from_total_minor: string; to_total_minor: string; reason: string; voided: boolean;
  }>(
    `SELECT a.id, a.invoice_id, inv.learner_id, l.admission_no, l.full_name, cls.name AS class_name, cls.form_level,
            a.created_at AS given_at,
            (a.created_at AT TIME ZONE COALESCE((SELECT tn.timezone FROM tenants tn WHERE tn.id = a.tenant_id), 'Africa/Nairobi'))::date::text AS given_on,
            a.created_by AS given_by,
            COALESCE((SELECT NULLIF(btrim(sm.full_name), '') FROM staff_members sm
                       WHERE sm.tenant_id = a.tenant_id AND sm.user_id = a.created_by
                       ORDER BY (sm.archived_at IS NOT NULL), sm.created_at LIMIT 1),
                     (SELECT NULLIF(btrim(u.full_name), '') FROM users u WHERE u.id = a.created_by)) AS given_by_name,
            inv.lines_minor - COALESCE((SELECT sum(-r.delta_minor) FROM finance_invoice_adjustments r
                                         WHERE r.tenant_id = inv.tenant_id AND r.invoice_id = inv.id AND r.kind IN ('fee_removed', 'fee_restored')), 0) AS fees_minor,
            a.delta_minor, a.discount_percent, a.from_total_minor, a.to_total_minor, a.reason,
            (inv.voided_at IS NOT NULL) AS voided
       FROM finance_invoice_adjustments a
       JOIN finance_invoices inv ON inv.tenant_id = a.tenant_id AND inv.id = a.invoice_id AND inv.term_id = $2
       JOIN learners l ON l.tenant_id = inv.tenant_id AND l.id = inv.learner_id
       LEFT JOIN LATERAL (SELECT c.name, c.form_level FROM class_memberships cm
                            JOIN classes c ON c.tenant_id = cm.tenant_id AND c.id = cm.class_id
                           WHERE cm.tenant_id = inv.tenant_id AND cm.learner_id = inv.learner_id AND cm.academic_year_id = $3
                           ORDER BY cm.active DESC, cm.created_at DESC, cm.id
                           LIMIT 1) cls ON true
      WHERE a.tenant_id = $1 AND a.kind = 'discount'
      ORDER BY cls.form_level NULLS LAST, cls.name NULLS LAST, lower(l.full_name), l.admission_no, a.created_at, a.id`,
    [input.tenantId, term.id, term.academic_year_id],
  );
  const live = rows.rows.filter((r) => !r.voided);
  const discounts: DiscountReportRow[] = live.map((r) => ({
    id: r.id,
    invoice_id: r.invoice_id,
    learner_id: r.learner_id,
    admission_no: r.admission_no,
    full_name: r.full_name,
    class_name: r.class_name,
    form_level: r.form_level === null ? null : Number(r.form_level),
    given_at: r.given_at.toISOString(),
    given_on: r.given_on,
    given_by: r.given_by,
    given_by_name: r.given_by_name,
    fees_minor: toMinor(r.fees_minor),
    discount_minor: -toMinor(r.delta_minor),
    percent: r.discount_percent === null ? null : Number(r.discount_percent),
    from_total_minor: toMinor(r.from_total_minor),
    to_total_minor: toMinor(r.to_total_minor),
    reason: r.reason,
  }));
  return {
    term_id: term.id,
    academic_year_id: term.academic_year_id,
    discounts,
    totals: {
      discounts: discounts.length,
      learners: new Set(discounts.map((d) => d.learner_id)).size,
      discount_minor: discounts.reduce((n, d) => n + d.discount_minor, 0),
    },
    voided_left_out: rows.rows.length - live.length,
  };
}
