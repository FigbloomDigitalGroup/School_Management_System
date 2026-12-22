import { randomUUID } from "node:crypto";
import type { Tx } from "../../db/sql.js";
import { validationError } from "../../http/errors.js";
import { recordSecurityEvent } from "../audit/audit.js";
import { getTermById } from "../academics/structure.js";
import { billingProblemsError, planMissedFees, type BillingProblem, type MissedFeesPlan } from "./billingPlan.js";

/**
 * "Add missed fees" (migration 195): a term is billed, and later the school finds a fee that should be on some invoices and is not: a fee
 * added to the structure after billing, an optional fee chosen after billing, an activity joined or a bus taken after billing, a new comer
 * ticked after billing. Billing skips every learner who already has the term's invoice, so this run puts the missing lines on the invoice
 * they have. WHAT is missing is decided by the one planner (billingPlan.ts `planMissedFees`, the same rules as billing); the preview shows
 * it and writes nothing, the run writes it for the fees the school picked. Lines are written like billing's (name, amount and heading
 * snapshotted; the database derives the total) and carry the run's id, which is what lets the database accept a line on an invoice that
 * already has payments. Nothing paid moves: the balance goes up. A second run adds nothing (the lines are there), and runs queue with
 * billing runs of the same academic year on billing's advisory lock.
 */

/** Learners listed in the preview, and lines not added for a same-named line (the totals always count every one). */
export const MISSED_PREVIEW_LEARNERS = 1000;
export const MISSED_PREVIEW_SAME_NAME = 200;
/** Lines per INSERT. */
const LINE_BATCH = 2000;

export interface MissedFeesPreview {
  term_id: string;
  academic_year_id: string;
  /** Invoices that would gain at least one line. */
  invoices: number;
  lines: number;
  total_minor: number;
  /** Of those invoices, how many already have money paid on them (their balance goes up). */
  paid_invoices: number;
  new_comers_charged: number;
  /** Active learners with no invoice for the term whom billing would bill now ("Bill learners" writes theirs, not this run). */
  not_billed: number;
  by_fee: Array<{
    fee_id: string;
    name: string;
    category_id: string | null;
    category_name: string | null;
    category_order: number;
    learners: number;
    total_minor: number;
  }>;
  learners: Array<{
    learner_id: string;
    full_name: string;
    class_name: string | null;
    invoice_id: string;
    paid_minor: number;
    total_minor: number;
    lines: Array<{ fee_id: string; name: string; category_name: string | null; amount_minor: number }>;
  }>;
  /** More learners than `learners` lists (the totals still count all). */
  learners_cut: boolean;
  /** Lines NOT added because the invoice already has a line of the same name (class or boarding changed after billing?). */
  same_name: Array<{ learner_id: string; full_name: string; class_name: string | null; fee_id: string; name: string; amount_minor: number }>;
  same_name_count: number;
  problems: BillingProblem[];
}

const byClassThenName = <T extends { class_name: string | null; full_name: string; learner_id: string }>(a: T, b: T) =>
  Number(a.class_name === null) - Number(b.class_name === null) ||
  (a.class_name ?? "").localeCompare(b.class_name ?? "", undefined, { numeric: true }) ||
  a.full_name.localeCompare(b.full_name) ||
  a.learner_id.localeCompare(b.learner_id);

export function missedPreviewOf(plan: MissedFeesPlan): MissedFeesPreview {
  const fees = new Map<string, MissedFeesPreview["by_fee"][number]>();
  let total = 0;
  let lines = 0;
  let paid = 0;
  let newComers = 0;
  for (const add of plan.toAdd) {
    total += add.sum;
    lines += add.lines.length;
    if (add.paid_minor > 0) paid++;
    if (add.clears_new_admission) newComers++;
    for (const line of add.lines) {
      let fee = fees.get(line.fee_id);
      if (!fee) {
        fee = { fee_id: line.fee_id, name: line.fee_name, category_id: line.category_id, category_name: line.category_name, category_order: line.category_order, learners: 0, total_minor: 0 };
        fees.set(line.fee_id, fee);
      }
      fee.learners++;
      fee.total_minor += line.amount_minor;
    }
  }
  const learners = plan.toAdd
    .map((a) => ({
      learner_id: a.learner_id,
      full_name: a.full_name,
      class_name: a.class_name,
      invoice_id: a.invoice_id,
      paid_minor: a.paid_minor,
      total_minor: a.sum,
      lines: a.lines.map((l) => ({ fee_id: l.fee_id, name: l.name, category_name: l.category_name, amount_minor: l.amount_minor })),
    }))
    .sort(byClassThenName);
  const sameName = [...plan.sameName].sort((a, b) => byClassThenName(a, b) || a.name.localeCompare(b.name));
  return {
    term_id: plan.term.id,
    academic_year_id: plan.term.academic_year_id,
    invoices: plan.toAdd.length,
    lines,
    total_minor: total,
    paid_invoices: paid,
    new_comers_charged: newComers,
    not_billed: plan.not_billed,
    by_fee: [...fees.values()].sort(
      (a, b) =>
        Number(a.category_name === null) - Number(b.category_name === null) ||
        a.category_order - b.category_order ||
        (a.category_name ?? "").localeCompare(b.category_name ?? "") ||
        a.name.localeCompare(b.name) ||
        a.fee_id.localeCompare(b.fee_id),
    ),
    learners: learners.slice(0, MISSED_PREVIEW_LEARNERS),
    learners_cut: learners.length > MISSED_PREVIEW_LEARNERS,
    same_name: sameName.slice(0, MISSED_PREVIEW_SAME_NAME),
    same_name_count: sameName.length,
    problems: plan.problems,
  };
}

/** The fees a request names must be fees of this school (another school's id looks exactly like an unknown one). */
async function assertSchoolFees(tx: Tx, tenantId: string, feeIds: string[]): Promise<void> {
  const known = await tx.query<{ id: string }>(`SELECT id FROM finance_fees WHERE tenant_id = $1 AND id = ANY($2::uuid[])`, [tenantId, feeIds]);
  if (known.rowCount !== new Set(feeIds).size) throw validationError("fee_ids must be fees of this school");
}

export async function previewMissedFees(tx: Tx, input: { tenantId: string; termId: string; feeIds?: string[] }): Promise<MissedFeesPreview> {
  if (input.feeIds) await assertSchoolFees(tx, input.tenantId, input.feeIds);
  const plan = await planMissedFees(tx, { tenantId: input.tenantId, termId: input.termId, ...(input.feeIds ? { feeIds: new Set(input.feeIds) } : {}) });
  return missedPreviewOf(plan);
}

export interface MissedFeesRunResult {
  missed_fees_run_id: string;
  invoices_changed: number;
  lines_added: number;
  total_minor: number;
  /** Of the invoices changed, how many already had money paid on them (their balance went up). */
  paid_invoices_changed: number;
  /** Lines not added because the invoice already has a line of the same name. */
  same_name_skipped: number;
  /** Learners whose "new admission" tick this run cleared. Present only when more than 0. */
  new_admissions_cleared?: number;
}

/**
 * Add the missing lines of the chosen fees to the term's live invoices. Refused (422, the same words as billing) while a line it would add
 * cannot be priced. An invoice voided while the run plans is left out (its lock is taken before writing).
 */
export async function addMissedFees(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; term_id: string; fee_ids: string[]; ip?: string | null },
): Promise<MissedFeesRunResult> {
  const feeIds = [...new Set(input.fee_ids)];
  await assertSchoolFees(tx, input.tenantId, feeIds);
  const term = await getTermById(tx, { tenantId: input.tenantId, termId: input.term_id });
  // billing's lock: a billing run and a missed-fees run of the same school and academic year never plan at the same time
  await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`finance-billing:${input.tenantId}:${term.academic_year_id}`]);
  const plan = await planMissedFees(tx, { tenantId: input.tenantId, termId: input.term_id, feeIds: new Set(feeIds) });
  if (plan.problems.length > 0) throw billingProblemsError(plan.problems, "The missed fees cannot be added yet");
  const runId = randomUUID();

  // lock the invoices to change, in id order (as every other writer of one invoice locks it), and leave out any voided meanwhile
  const wanted = plan.toAdd.map((a) => a.invoice_id).sort();
  const live = new Set<string>();
  if (wanted.length > 0) {
    const locked = await tx.query<{ id: string }>(
      `SELECT id FROM finance_invoices WHERE tenant_id = $1 AND id = ANY($2::uuid[]) AND voided_at IS NULL ORDER BY id FOR UPDATE`,
      [input.tenantId, wanted],
    );
    for (const r of locked.rows) live.add(r.id);
  }
  const adds = plan.toAdd.filter((a) => live.has(a.invoice_id));

  const rows: { invoice: string[]; item: string[]; name: string[]; amount: number[]; category: Array<string | null>; order: number[] } = {
    invoice: [], item: [], name: [], amount: [], category: [], order: [],
  };
  for (const a of adds) {
    for (const l of a.lines) {
      rows.invoice.push(a.invoice_id);
      rows.item.push(l.fee_item_id);
      rows.name.push(l.name);
      rows.amount.push(l.amount_minor);
      rows.category.push(l.category_name);
      rows.order.push(l.category_order);
    }
  }
  const written = new Map<string, number>(); // invoice -> money added
  let linesAdded = 0;
  for (let from = 0; from < rows.invoice.length; from += LINE_BATCH) {
    const to = from + LINE_BATCH;
    const res = await tx.query<{ invoice_id: string; amount_minor: string }>(
      `INSERT INTO finance_invoice_lines (tenant_id, invoice_id, fee_item_id, name, amount_minor, category_name, category_order, missed_fees_run_id)
       SELECT $1, x.invoice_id, x.fee_item_id, x.name, x.amount_minor, x.category_name, x.category_order, $8
         FROM unnest($2::uuid[], $3::uuid[], $4::text[], $5::bigint[], $6::text[], $7::int[]) WITH ORDINALITY AS x (invoice_id, fee_item_id, name, amount_minor, category_name, category_order, ord)
        ORDER BY x.ord
       ON CONFLICT ON CONSTRAINT finance_invoice_lines_item_uidx DO NOTHING
       RETURNING invoice_id, amount_minor`,
      [
        input.tenantId,
        rows.invoice.slice(from, to),
        rows.item.slice(from, to),
        rows.name.slice(from, to),
        rows.amount.slice(from, to),
        rows.category.slice(from, to),
        rows.order.slice(from, to),
        runId,
      ],
    );
    linesAdded += res.rows.length;
    for (const r of res.rows) written.set(r.invoice_id, (written.get(r.invoice_id) ?? 0) + Number(r.amount_minor));
  }
  let total = 0;
  for (const v of written.values()) total += v;
  const changed = adds.filter((a) => written.has(a.invoice_id));
  const paidChanged = changed.filter((a) => a.paid_minor > 0).length;

  // a new comer charged a new-comers-only fee is not charged it again (the tick is cleared, as billing does)
  let cleared = 0;
  const clear = changed.filter((a) => a.clears_new_admission).map((a) => a.learner_id);
  if (clear.length > 0) {
    const done = await tx.query(`UPDATE learners SET new_admission = false WHERE tenant_id = $1 AND id = ANY($2::uuid[]) AND new_admission`, [input.tenantId, clear]);
    cleared = done.rowCount ?? 0;
  }

  await recordSecurityEvent(tx, {
    eventType: "finance.term.missed_fees_added",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: {
      termId: input.term_id,
      missedFeesRunId: runId,
      feeIds,
      invoicesChanged: changed.length,
      linesAdded,
      totalMinor: total,
      paidInvoicesChanged: paidChanged,
      sameNameSkipped: plan.sameName.length,
      ...(cleared > 0 ? { newAdmissionsCleared: cleared } : {}),
    },
    ip: input.ip,
  });
  return {
    missed_fees_run_id: runId,
    invoices_changed: changed.length,
    lines_added: linesAdded,
    total_minor: total,
    paid_invoices_changed: paidChanged,
    same_name_skipped: plan.sameName.length,
    ...(cleared > 0 ? { new_admissions_cleared: cleared } : {}),
  };
}
