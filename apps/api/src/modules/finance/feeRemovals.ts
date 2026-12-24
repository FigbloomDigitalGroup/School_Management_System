import type { Tx } from "../../db/sql.js";
import { conflict, validationError } from "../../http/errors.js";
import { recordSecurityEvent } from "../audit/audit.js";
import { getTermById } from "../academics/structure.js";
import { pgCode } from "../academics/pgError.js";
import { toMinor } from "./money.js";

/**
 * "Take a fee off invoices" (migration 205): a fee reached a term's invoices that should not be on them, most often an optional fee billed to
 * every learner before it was marked optional. This takes the chosen fee lines off the invoices they are on, in one run, instead of one
 * "Change total" per learner.
 *
 * Since migration 212 (owner decision, 24 Dec 2026: "Delete it for good") a fee comes off by deleting its line: the invoice, its printout and
 * PDF, the family's Fees screens and the reports show it nowhere, the total drops by exactly the line's amount, and nothing on the invoice says
 * it was ever billed. The database guards the deletion: the invoice is locked and not voided, and the total without the line is never below
 * what is paid or the live charges. So a fee is never taken off where the family has already paid more than the invoice would then come to:
 * that learner is listed, not changed, and the office settles it.
 *
 * The preview writes nothing: every fee with a line on the term's live invoices, and for the fees asked, each such line with its learner, what
 * the invoice has paid and whether the learner chose the fee (an optional fee's choice). The run takes the lines the office ticked; it checks
 * each again under the invoices' locks and says which it left and why.
 *
 * A fee taken off counts as never billed, so it can be billed again: "Add missed fees" offers it to every learner the billing rules give it to
 * (an optional fee: those who chose it), a yearly fee is billed again by a later term of the year, and a one-off fee again.
 *
 * Before migration 212 a line came off as a row in finance_invoice_adjustments (`kind = 'fee_removed'`, naming the line) and stayed on the
 * invoice; "Put a fee back" (restoreFeeLines, migration 210) reversed such a row with a `kind = 'fee_restored'` one. Migration 212 removed every
 * such line and both kinds of row from the live invoices, and the database lets only the table's owner write a removal any more, so on a live
 * invoice no line is taken off the old way and there is nothing to put back. The old reading (`lineNotTakenOffSql`, the preview's `removed`
 * figures, the put-back) stays for the endpoints' answers and for voided invoices, which are final and kept exactly as they were.
 */

/**
 * SQL that is true while the adjustment `alias` (a fee taken off) has not been put back (migration 210).
 */
const notPutBackSql = (alias: string): string =>
  `NOT EXISTS (SELECT 1 FROM finance_invoice_adjustments put_back WHERE put_back.tenant_id = ${alias}.tenant_id AND put_back.restores_adjustment_id = ${alias}.id)`;

/**
 * SQL that is true while the invoice line `alias` is not taken off: it has no removal that was not put back. Every report of what a term
 * BILLED per fee, heading, activity or route reads lines through it, so a fee taken off is not counted as billed, and a fee put back is.
 */
export const lineNotTakenOffSql = (alias: string): string =>
  `NOT EXISTS (SELECT 1 FROM finance_invoice_adjustments taken_off WHERE taken_off.tenant_id = ${alias}.tenant_id AND taken_off.removed_line_id = ${alias}.id AND ${notPutBackSql("taken_off")})`;

/** A LEFT JOIN condition for `adj` on the removal of line `lineIdSql` that is in force (not put back): at most one such row per line. */
const liveRemovalOn = (adj: string, lineIdSql: string): string =>
  `${adj}.tenant_id = $1 AND ${adj}.removed_line_id = ${lineIdSql} AND ${notPutBackSql(adj)}`;

/** The most lines one preview lists and one run takes. */
export const FEE_REMOVAL_MAX_LINES = 5000;

/** Why a line cannot be taken off (or was not, in a run). */
export type FeeRemovalBlock = "removed" | "paid" | "charges" | "not_whole";
export type FeeRemovalSkip = FeeRemovalBlock | "voided";

export interface FeeRemovalFee {
  fee_id: string;
  name: string;
  /** The fee's heading now (null when it has none), and its order. */
  category_name: string | null;
  category_order: number;
  applies_to: string;
  form_level: number | null;
  education_level: string | null;
  optional: boolean;
  frequency: string;
  source: string;
  /** Lines of this fee on the term's live invoices, taken off or not. */
  lines: number;
  /** Of those, how many are taken off now (a line put back, migration 210, is not). */
  removed: number;
  /** Of those not taken off, how many belong to a learner who chose this fee. */
  chose: number;
  /** What the lines not yet taken off come to. */
  total_minor: number;
}

export interface FeeRemovalLine {
  line_id: string;
  invoice_id: string;
  learner_id: string;
  admission_no: string;
  full_name: string;
  /** The learner's class in the term's academic year (their active membership there, else their latest one); null when none. */
  class_name: string | null;
  form_level: number | null;
  fee_id: string;
  /** The line as billed: its name, heading and amount. */
  name: string;
  category_name: string | null;
  amount_minor: number;
  invoice_total_minor: number;
  paid_minor: number;
  charges_minor: number;
  /** The learner chose this fee (an optional fee's choice, finance_fee_choices). */
  chose: boolean;
  /** Null when it can be taken off now; else why not. */
  blocked: FeeRemovalBlock | null;
  /** When it was taken off, and the reason given; null when it is on the invoice (never taken off, or put back since). */
  removed_at: string | null;
  removed_reason: string | null;
}

export interface FeeRemovalPreview {
  term_id: string;
  academic_year_id: string;
  fees: FeeRemovalFee[];
  /** The lines of the fees asked for (`fee_ids`), by year group and class, then learner; empty when none was asked for. */
  lines: FeeRemovalLine[];
  /** More lines than `lines` lists (the totals still count every one). */
  lines_cut: boolean;
  totals: {
    lines: number;
    /** Lines that can be taken off now, what they come to, and how many of them belong to a learner who chose the fee. */
    can_remove: number;
    can_remove_minor: number;
    can_remove_chose: number;
    /** Lines that cannot be taken off: the invoice is paid (or charged) beyond what it would come to, or the amount is not whole shillings. */
    blocked: number;
    removed: number;
  };
}

/** Why a line cannot come off an invoice whose total, paid and charges are these. */
export function blockOf(amountMinor: number, inv: { total_minor: number; paid_minor: number; charges_minor: number }): Exclude<FeeRemovalBlock, "removed"> | null {
  const after = inv.total_minor - amountMinor;
  if (after < inv.paid_minor) return "paid";
  if (after < inv.charges_minor) return "charges";
  if (amountMinor % 100 !== 0 || after % 100 !== 0) return "not_whole";
  return null;
}

const LIVE_LINES = `
  SELECT ln.id AS line_id, ln.invoice_id, ln.name, ln.amount_minor, ln.category_name, ln.category_order, fi.fee_id,
         inv.learner_id, inv.total_minor, inv.paid_minor, inv.charges_minor
    FROM finance_invoice_lines ln
    JOIN finance_invoices inv ON inv.tenant_id = ln.tenant_id AND inv.id = ln.invoice_id AND inv.term_id = $2 AND inv.voided_at IS NULL
    JOIN finance_fee_items fi ON fi.tenant_id = ln.tenant_id AND fi.id = ln.fee_item_id
   WHERE ln.tenant_id = $1`;

/** The fees a request names must be fees of this school (another school's id looks exactly like an unknown one). */
async function assertSchoolFees(tx: Tx, tenantId: string, feeIds: string[]): Promise<void> {
  const known = await tx.query<{ id: string }>(`SELECT id FROM finance_fees WHERE tenant_id = $1 AND id = ANY($2::uuid[])`, [tenantId, feeIds]);
  if (known.rowCount !== new Set(feeIds).size) throw validationError("fee_ids must be fees of this school");
}

export async function previewFeeRemoval(tx: Tx, input: { tenantId: string; termId: string; feeIds?: string[] }): Promise<FeeRemovalPreview> {
  const term = await getTermById(tx, { tenantId: input.tenantId, termId: input.termId });
  const feeIds = input.feeIds ? [...new Set(input.feeIds)] : [];
  if (feeIds.length > 0) await assertSchoolFees(tx, input.tenantId, feeIds);

  const fees = await tx.query<{
    fee_id: string; name: string; category_name: string | null; category_order: number | null; applies_to: string; form_level: number | null;
    education_level: string | null; optional: boolean; frequency: string; source: string; lines: number; removed: number; chose: number; total_minor: string;
  }>(
    `WITH live AS (${LIVE_LINES})
     SELECT f.id AS fee_id, f.name, cat.name AS category_name, cat.sort_order AS category_order, f.applies_to, f.form_level, f.education_level,
            f.optional, f.frequency, f.source,
            count(*)::int AS lines,
            count(a.id)::int AS removed,
            (count(*) FILTER (WHERE a.id IS NULL AND fc.learner_id IS NOT NULL))::int AS chose,
            COALESCE(sum(ln.amount_minor) FILTER (WHERE a.id IS NULL), 0) AS total_minor
       FROM live ln
       JOIN finance_fees f ON f.tenant_id = $1 AND f.id = ln.fee_id
       LEFT JOIN finance_fee_categories cat ON cat.tenant_id = f.tenant_id AND cat.id = f.category_id
       LEFT JOIN finance_invoice_adjustments a ON ${liveRemovalOn("a", "ln.line_id")}
       LEFT JOIN finance_fee_choices fc ON fc.tenant_id = $1 AND fc.learner_id = ln.learner_id AND fc.fee_id = ln.fee_id
      GROUP BY f.id, f.name, cat.name, cat.sort_order, f.applies_to, f.form_level, f.education_level, f.optional, f.frequency, f.source
      ORDER BY (cat.name IS NULL), cat.sort_order, cat.name, lower(f.name), f.form_level NULLS FIRST, f.id`,
    [input.tenantId, term.id],
  );

  let lines: FeeRemovalLine[] = [];
  if (feeIds.length > 0) {
    const rows = await tx.query<{
      line_id: string; invoice_id: string; learner_id: string; admission_no: string; full_name: string; class_name: string | null; form_level: number | null;
      fee_id: string; name: string; category_name: string | null; amount_minor: string; total_minor: string; paid_minor: string; charges_minor: string;
      chose: boolean; removed_at: Date | null; removed_reason: string | null;
    }>(
      `WITH live AS (${LIVE_LINES})
       SELECT ln.line_id, ln.invoice_id, ln.learner_id, l.admission_no, l.full_name, cls.name AS class_name, cls.form_level,
              ln.fee_id, ln.name, ln.category_name, ln.amount_minor, ln.total_minor, ln.paid_minor, ln.charges_minor,
              (fc.learner_id IS NOT NULL) AS chose, a.created_at AS removed_at, a.reason AS removed_reason
         FROM live ln
         JOIN learners l ON l.tenant_id = $1 AND l.id = ln.learner_id
         LEFT JOIN LATERAL (SELECT c.name, c.form_level FROM class_memberships cm
                              JOIN classes c ON c.tenant_id = cm.tenant_id AND c.id = cm.class_id
                             WHERE cm.tenant_id = $1 AND cm.learner_id = ln.learner_id AND cm.academic_year_id = $3
                             ORDER BY cm.active DESC, cm.created_at DESC, cm.id
                             LIMIT 1) cls ON true
         LEFT JOIN finance_invoice_adjustments a ON ${liveRemovalOn("a", "ln.line_id")}
         LEFT JOIN finance_fee_choices fc ON fc.tenant_id = $1 AND fc.learner_id = ln.learner_id AND fc.fee_id = ln.fee_id
        WHERE ln.fee_id = ANY($4::uuid[])
        ORDER BY cls.form_level NULLS LAST, cls.name NULLS LAST, lower(l.full_name), l.admission_no, ln.category_order, lower(ln.name), ln.line_id`,
      [input.tenantId, term.id, term.academic_year_id, feeIds],
    );
    lines = rows.rows.map((r) => {
      const amount = toMinor(r.amount_minor);
      const inv = { total_minor: toMinor(r.total_minor), paid_minor: toMinor(r.paid_minor), charges_minor: toMinor(r.charges_minor) };
      return {
        line_id: r.line_id,
        invoice_id: r.invoice_id,
        learner_id: r.learner_id,
        admission_no: r.admission_no,
        full_name: r.full_name,
        class_name: r.class_name,
        form_level: r.form_level === null ? null : Number(r.form_level),
        fee_id: r.fee_id,
        name: r.name,
        category_name: r.category_name,
        amount_minor: amount,
        invoice_total_minor: inv.total_minor,
        paid_minor: inv.paid_minor,
        charges_minor: inv.charges_minor,
        chose: r.chose,
        blocked: r.removed_at ? "removed" : blockOf(amount, inv),
        removed_at: r.removed_at ? r.removed_at.toISOString() : null,
        removed_reason: r.removed_reason,
      };
    });
  }

  const can = lines.filter((l) => l.blocked === null);
  return {
    term_id: term.id,
    academic_year_id: term.academic_year_id,
    fees: fees.rows.map((f) => ({
      fee_id: f.fee_id,
      name: f.name,
      category_name: f.category_name,
      category_order: f.category_order === null ? 0 : Number(f.category_order),
      applies_to: f.applies_to,
      form_level: f.form_level === null ? null : Number(f.form_level),
      education_level: f.education_level,
      optional: f.optional,
      frequency: f.frequency,
      source: f.source,
      lines: f.lines,
      removed: f.removed,
      chose: f.chose,
      total_minor: toMinor(f.total_minor),
    })),
    lines: lines.slice(0, FEE_REMOVAL_MAX_LINES),
    lines_cut: lines.length > FEE_REMOVAL_MAX_LINES,
    totals: {
      lines: lines.length,
      can_remove: can.length,
      can_remove_minor: can.reduce((n, l) => n + l.amount_minor, 0),
      can_remove_chose: can.filter((l) => l.chose).length,
      blocked: lines.filter((l) => l.blocked !== null && l.blocked !== "removed").length,
      removed: lines.filter((l) => l.blocked === "removed").length,
    },
  };
}

export interface FeeRemovalRunResult {
  invoices_changed: number;
  lines_removed: number;
  /** What came off the invoices in all. */
  total_minor: number;
  /** Of the invoices changed, how many already had money paid on them (their balance went down). */
  paid_invoices_changed: number;
  /** Lines asked for and left on their invoice, with why. */
  skipped: Array<{ line_id: string; invoice_id: string; learner_id: string; full_name: string; name: string; amount_minor: number; why: FeeRemovalSkip }>;
}

/**
 * Take the chosen lines off the term's invoices for good: each line is deleted (migration 212), and its invoice's total drops by exactly its
 * amount. Every line must be a fee line on an invoice of this term (else 400, nothing written; a line taken off already is no longer one). Each
 * line is checked again once its invoice is locked; a line on a voided invoice, one a removal of the old kind still names (before migration
 * 212; only the table's owner can write one now), or one that would take the total below what is paid or charged, is left on and listed.
 *
 * `reason` is still asked for and checked (3-300 characters), as the endpoint has always asked; nothing keeps it, since nothing of the fee
 * stays on the invoice.
 */
export async function removeFeeLines(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; term_id: string; line_ids: string[]; reason: string; ip?: string | null },
): Promise<FeeRemovalRunResult> {
  const reason = input.reason.trim();
  if (reason.length < 3 || reason.length > 300) throw validationError("reason must be 3–300 characters");
  const lineIds = [...new Set(input.line_ids)];
  if (lineIds.length === 0) throw validationError("line_ids must name at least one fee line");
  if (lineIds.length > FEE_REMOVAL_MAX_LINES) throw validationError(`line_ids takes at most ${FEE_REMOVAL_MAX_LINES} lines`);
  const term = await getTermById(tx, { tenantId: input.tenantId, termId: input.term_id });
  // billing's lock: a billing run, a missed-fees run and this never work on the same academic year at the same moment
  await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`finance-billing:${input.tenantId}:${term.academic_year_id}`]);

  const owners = await tx.query<{ invoice_id: string }>(
    `SELECT DISTINCT ln.invoice_id FROM finance_invoice_lines ln
       JOIN finance_invoices inv ON inv.tenant_id = ln.tenant_id AND inv.id = ln.invoice_id AND inv.term_id = $2
      WHERE ln.tenant_id = $1 AND ln.id = ANY($3::uuid[])`,
    [input.tenantId, term.id, lineIds],
  );
  // lock the invoices in id order (as every other writer of one invoice locks it), then read what they are now
  const invoiceIds = owners.rows.map((r) => r.invoice_id).sort();
  if (invoiceIds.length > 0) {
    await tx.query(`SELECT id FROM finance_invoices WHERE tenant_id = $1 AND id = ANY($2::uuid[]) ORDER BY id FOR UPDATE`, [input.tenantId, invoiceIds]);
  }
  const rows = await tx.query<{
    line_id: string; invoice_id: string; learner_id: string; full_name: string; name: string; amount_minor: string; category_order: number;
    total_minor: string; paid_minor: string; charges_minor: string; voided: boolean; removed: boolean; fee_id: string;
  }>(
    `SELECT ln.id AS line_id, ln.invoice_id, inv.learner_id, l.full_name, ln.name, ln.amount_minor, ln.category_order,
            inv.total_minor, inv.paid_minor, inv.charges_minor, (inv.voided_at IS NOT NULL) AS voided, fi.fee_id,
            NOT ${lineNotTakenOffSql("ln")} AS removed
       FROM finance_invoice_lines ln
       JOIN finance_invoices inv ON inv.tenant_id = ln.tenant_id AND inv.id = ln.invoice_id AND inv.term_id = $2
       JOIN finance_fee_items fi ON fi.tenant_id = ln.tenant_id AND fi.id = ln.fee_item_id
       JOIN learners l ON l.tenant_id = inv.tenant_id AND l.id = inv.learner_id
      WHERE ln.tenant_id = $1 AND ln.id = ANY($3::uuid[])
      ORDER BY ln.invoice_id, ln.category_order, lower(ln.name), ln.id`,
    [input.tenantId, term.id, lineIds],
  );
  if (rows.rows.length !== lineIds.length) throw validationError("line_ids must be fee lines on this term's invoices");

  // plan per invoice, in order, against the invoice's running total (the database checks each line the same way as it deletes it)
  const skipped: FeeRemovalRunResult["skipped"] = [];
  const planned: string[] = [];
  const running = new Map<string, number>();
  const paidInvoices = new Set<string>();
  const feeIds = new Set<string>();
  let total = 0;
  for (const r of rows.rows) {
    const amount = toMinor(r.amount_minor);
    const skip = (why: FeeRemovalSkip) =>
      skipped.push({ line_id: r.line_id, invoice_id: r.invoice_id, learner_id: r.learner_id, full_name: r.full_name, name: r.name, amount_minor: amount, why });
    if (r.voided) { skip("voided"); continue; }
    if (r.removed) { skip("removed"); continue; }
    const now = running.get(r.invoice_id) ?? toMinor(r.total_minor);
    const block = blockOf(amount, { total_minor: now, paid_minor: toMinor(r.paid_minor), charges_minor: toMinor(r.charges_minor) });
    if (block) { skip(block); continue; }
    planned.push(r.line_id);
    running.set(r.invoice_id, now - amount);
    if (toMinor(r.paid_minor) > 0) paidInvoices.add(r.invoice_id);
    feeIds.add(r.fee_id);
    total += amount;
  }

  let removed = 0;
  if (planned.length > 0) {
    try {
      const res = await tx.query(`DELETE FROM finance_invoice_lines WHERE tenant_id = $1 AND id = ANY($2::uuid[])`, [input.tenantId, planned]);
      removed = res.rowCount ?? 0;
    } catch (err) {
      // the invoices are locked and read after locking, so these mean another writer got past the locks (23514: the guard; 23503: a change
      // of the total names the line, which only a removal of the old kind does, and only the table's owner can write one now): nothing is written
      const code = pgCode(err);
      if (code === "23514" || code === "23503") throw conflict("An invoice changed while the fees were being taken off. Nothing was changed: try again.");
      throw err;
    }
    // every planned line was read under its invoice's lock in this transaction, so each is deleted; anything else is a fault, not a skip
    if (removed !== planned.length) throw conflict("An invoice changed while the fees were being taken off. Nothing was changed: try again.");
  }

  const changed = running.size;
  await recordSecurityEvent(tx, {
    eventType: "finance.term.fees_removed",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    // who took which fees off how many invoices, and when; no amount, as for an edited fee (migration 209): nothing of the fee is kept
    detail: {
      termId: term.id,
      feeIds: [...feeIds].sort(),
      invoicesChanged: changed,
      linesRemoved: removed,
      paidInvoicesChanged: paidInvoices.size,
      skipped: skipped.length,
    },
    ip: input.ip,
  });
  return { invoices_changed: changed, lines_removed: removed, total_minor: total, paid_invoices_changed: paidInvoices.size, skipped };
}

export interface FeeRestoreRunResult {
  invoices_changed: number;
  lines_restored: number;
  /** What went back on the invoices in all. */
  total_minor: number;
  /** Lines asked for and not put back, with why: it is not taken off (never was, or was put back already), or its invoice is voided. */
  skipped: Array<{ line_id: string; invoice_id: string; learner_id: string; full_name: string; name: string; amount_minor: number; why: "not_removed" | "voided" }>;
}

/**
 * "Put a fee back" (migration 210): the chosen lines, taken off the term's invoices earlier, go back on. One change of the total per line,
 * marked `fee_restored`, naming the removal it reverses and raising the total by exactly what that removal took off, with the office's reason.
 * Raising a total is never blocked by what is paid or charged, so the only lines left are those not taken off now (never taken off, or put
 * back already) and those on an invoice voided meanwhile; they are listed. Every line must be a fee line on an invoice of this term (else 400,
 * nothing written). Naturally idempotent: a line put back is no longer taken off, so a second run leaves it and lists it.
 *
 * The line counts as billed again everywhere a line taken off did not (reports, the family's Fees screen, the discount's fees, the PDF), and
 * it may be taken off again later. A discount given while it was off keeps its shillings.
 */
export async function restoreFeeLines(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; term_id: string; line_ids: string[]; reason: string; ip?: string | null },
): Promise<FeeRestoreRunResult> {
  const reason = input.reason.trim();
  if (reason.length < 3 || reason.length > 300) throw validationError("reason must be 3–300 characters");
  const lineIds = [...new Set(input.line_ids)];
  if (lineIds.length === 0) throw validationError("line_ids must name at least one fee line");
  if (lineIds.length > FEE_REMOVAL_MAX_LINES) throw validationError(`line_ids takes at most ${FEE_REMOVAL_MAX_LINES} lines`);
  const term = await getTermById(tx, { tenantId: input.tenantId, termId: input.term_id });
  // billing's lock, as taking a fee off takes it: a billing run, a missed-fees run, a removal and this never work on one academic year at once
  await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`finance-billing:${input.tenantId}:${term.academic_year_id}`]);

  const owners = await tx.query<{ invoice_id: string }>(
    `SELECT DISTINCT ln.invoice_id FROM finance_invoice_lines ln
       JOIN finance_invoices inv ON inv.tenant_id = ln.tenant_id AND inv.id = ln.invoice_id AND inv.term_id = $2
      WHERE ln.tenant_id = $1 AND ln.id = ANY($3::uuid[])`,
    [input.tenantId, term.id, lineIds],
  );
  // lock the invoices in id order (as every other writer of one invoice locks it), then read what they are now
  const invoiceIds = owners.rows.map((r) => r.invoice_id).sort();
  if (invoiceIds.length > 0) {
    await tx.query(`SELECT id FROM finance_invoices WHERE tenant_id = $1 AND id = ANY($2::uuid[]) ORDER BY id FOR UPDATE`, [input.tenantId, invoiceIds]);
  }
  const rows = await tx.query<{
    line_id: string; invoice_id: string; learner_id: string; full_name: string; name: string; amount_minor: string;
    total_minor: string; voided: boolean; fee_id: string; removal_id: string | null; removed_minor: string | null;
  }>(
    `SELECT ln.id AS line_id, ln.invoice_id, inv.learner_id, l.full_name, ln.name, ln.amount_minor,
            inv.total_minor, (inv.voided_at IS NOT NULL) AS voided, fi.fee_id, a.id AS removal_id, -a.delta_minor AS removed_minor
       FROM finance_invoice_lines ln
       JOIN finance_invoices inv ON inv.tenant_id = ln.tenant_id AND inv.id = ln.invoice_id AND inv.term_id = $2
       JOIN finance_fee_items fi ON fi.tenant_id = ln.tenant_id AND fi.id = ln.fee_item_id
       JOIN learners l ON l.tenant_id = inv.tenant_id AND l.id = inv.learner_id
       LEFT JOIN finance_invoice_adjustments a ON ${liveRemovalOn("a", "ln.id")}
      WHERE ln.tenant_id = $1 AND ln.id = ANY($3::uuid[])
      ORDER BY ln.invoice_id, ln.category_order, lower(ln.name), ln.id`,
    [input.tenantId, term.id, lineIds],
  );
  if (rows.rows.length !== lineIds.length) throw validationError("line_ids must be fee lines on this term's invoices");

  // plan per invoice against its running total; the k-th line put back on each invoice goes in round k (one row per invoice per statement)
  const skipped: FeeRestoreRunResult["skipped"] = [];
  const rounds: Array<{ invoice: string[]; removal: string[]; from: number[]; to: number[] }> = [];
  const running = new Map<string, number>();
  const taken = new Map<string, number>(); // invoice -> lines planned
  const feeIds = new Set<string>();
  let total = 0;
  for (const r of rows.rows) {
    const amount = r.removed_minor === null ? toMinor(r.amount_minor) : toMinor(r.removed_minor);
    const skip = (why: "not_removed" | "voided") =>
      skipped.push({ line_id: r.line_id, invoice_id: r.invoice_id, learner_id: r.learner_id, full_name: r.full_name, name: r.name, amount_minor: amount, why });
    if (r.voided) { skip("voided"); continue; }
    if (r.removal_id === null) { skip("not_removed"); continue; }
    const now = running.get(r.invoice_id) ?? toMinor(r.total_minor);
    const k = taken.get(r.invoice_id) ?? 0;
    const round = (rounds[k] ??= { invoice: [], removal: [], from: [], to: [] });
    round.invoice.push(r.invoice_id);
    round.removal.push(r.removal_id);
    round.from.push(now);
    round.to.push(now + amount);
    running.set(r.invoice_id, now + amount);
    taken.set(r.invoice_id, k + 1);
    feeIds.add(r.fee_id);
    total += amount;
  }

  let restored = 0;
  for (const round of rounds) {
    try {
      const res = await tx.query(
        `INSERT INTO finance_invoice_adjustments (tenant_id, invoice_id, from_total_minor, to_total_minor, delta_minor, reason, created_by, kind, restores_adjustment_id)
         SELECT $1, x.invoice_id, x.from_total, x.to_total, x.to_total - x.from_total, $6, $7, 'fee_restored', x.removal_id
           FROM unnest($2::uuid[], $3::uuid[], $4::bigint[], $5::bigint[]) AS x (invoice_id, removal_id, from_total, to_total)`,
        [input.tenantId, round.invoice, round.removal, round.from, round.to, reason, input.actorUserId],
      );
      restored += res.rowCount ?? 0;
    } catch (err) {
      // the invoices are locked and read after locking, so these mean another writer got past the locks: nothing is written
      const code = pgCode(err);
      if (code === "FB409" || code === "23514" || code === "23505") throw conflict("An invoice changed while the fees were being put back. Nothing was changed: try again.");
      throw err;
    }
  }

  const changed = taken.size;
  await recordSecurityEvent(tx, {
    eventType: "finance.term.fees_restored",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: {
      termId: term.id,
      feeIds: [...feeIds].sort(),
      invoicesChanged: changed,
      linesRestored: restored,
      totalMinor: total,
      skipped: skipped.length,
    },
    ip: input.ip,
  });
  return { invoices_changed: changed, lines_restored: restored, total_minor: total, skipped };
}
