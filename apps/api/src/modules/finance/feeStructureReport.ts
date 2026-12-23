import type { Tx } from "../../db/sql.js";
import { getTermById } from "../academics/structure.js";
import { lineNotTakenOffSql } from "./feeRemovals.js";
import { toMinor } from "./money.js";

/**
 * The fee structure report (docs/handoffs/FEE-STRUCTURE-DESIGN.md, slice 1): what a term BILLED, per category heading and per fee, read
 * from the live (not voided) invoice lines. Payments settle an invoice, not a line, so there is no "paid" per category or fee here: a
 * report can only say what was billed. Headings are the snapshot on each line (a category renamed or re-ordered after billing does not
 * change what was billed under it); lines whose fee had no category are reported under a null heading ("Other"), last. A line taken off its
 * invoice (migration 205, feeRemovals.ts) is not counted: it is no longer billed.
 */

export interface FeeStructureReportCategory {
  category_name: string | null;
  category_order: number;
  /** Learners with at least one live line under this heading. */
  learners: number;
  total_minor: number;
}

export interface FeeStructureReportFee extends FeeStructureReportCategory {
  fee_id: string;
  /** The fee's name now (a line keeps the name it was billed with, in the invoice). */
  name: string;
}

export interface FeeStructureReport {
  term_id: string;
  academic_year_id: string;
  /** Learners with a live invoice for the term that has at least one fee line. */
  learners_billed: number;
  /** Sum of every live fee line of the term: charges and adjustments added to an invoice later are NOT in it. */
  total_minor: number;
  by_category: FeeStructureReportCategory[];
  by_fee: FeeStructureReportFee[];
}

const LIVE_LINES = `FROM finance_invoice_lines ln
  JOIN finance_invoices inv ON inv.tenant_id = ln.tenant_id AND inv.id = ln.invoice_id AND inv.voided_at IS NULL AND ${lineNotTakenOffSql("ln")}`;

export async function feeStructureReport(tx: Tx, input: { tenantId: string; termId: string }): Promise<FeeStructureReport> {
  const term = await getTermById(tx, { tenantId: input.tenantId, termId: input.termId });
  const totals = await tx.query<{ learners: number; total_minor: string | null }>(
    `SELECT count(DISTINCT inv.learner_id)::int AS learners, COALESCE(sum(ln.amount_minor), 0) AS total_minor
       ${LIVE_LINES} WHERE ln.tenant_id = $1 AND inv.term_id = $2`,
    [input.tenantId, input.termId],
  );
  const cats = await tx.query<{ category_name: string | null; category_order: number; learners: number; total_minor: string }>(
    `SELECT ln.category_name, min(ln.category_order) AS category_order, count(DISTINCT inv.learner_id)::int AS learners, sum(ln.amount_minor) AS total_minor
       ${LIVE_LINES} WHERE ln.tenant_id = $1 AND inv.term_id = $2
      GROUP BY ln.category_name
      ORDER BY (ln.category_name IS NULL), min(ln.category_order), ln.category_name`,
    [input.tenantId, input.termId],
  );
  // a fee moved to another heading while the term was being billed appears once under each heading, each with its own numbers
  const fees = await tx.query<{ fee_id: string; name: string; category_name: string | null; category_order: number; learners: number; total_minor: string }>(
    `SELECT fi.fee_id, f.name, ln.category_name, min(ln.category_order) AS category_order, count(DISTINCT inv.learner_id)::int AS learners, sum(ln.amount_minor) AS total_minor
       ${LIVE_LINES}
       JOIN finance_fee_items fi ON fi.tenant_id = ln.tenant_id AND fi.id = ln.fee_item_id
       JOIN finance_fees f ON f.tenant_id = fi.tenant_id AND f.id = fi.fee_id
      WHERE ln.tenant_id = $1 AND inv.term_id = $2
      GROUP BY fi.fee_id, f.name, ln.category_name
      ORDER BY (ln.category_name IS NULL), min(ln.category_order), ln.category_name, lower(f.name), fi.fee_id`,
    [input.tenantId, input.termId],
  );
  return {
    term_id: term.id,
    academic_year_id: term.academic_year_id,
    learners_billed: totals.rows[0]?.learners ?? 0,
    total_minor: toMinor(totals.rows[0]?.total_minor ?? "0"),
    by_category: cats.rows.map((r) => ({ category_name: r.category_name, category_order: Number(r.category_order), learners: r.learners, total_minor: toMinor(r.total_minor) })),
    by_fee: fees.rows.map((r) => ({
      fee_id: r.fee_id,
      name: r.name,
      category_name: r.category_name,
      category_order: Number(r.category_order),
      learners: r.learners,
      total_minor: toMinor(r.total_minor),
    })),
  };
}
