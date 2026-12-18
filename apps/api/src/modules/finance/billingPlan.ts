import type { Tx } from "../../db/sql.js";
import { validationError } from "../../http/errors.js";
import { getTermById, type PublicTerm } from "../academics/structure.js";
import { loadActivityBilling } from "./activityFees.js";
import { feeApplies, toMinor, type FeeScope } from "./money.js";

/**
 * The ONE billing planner (docs/handoffs/FEE-STRUCTURE-DESIGN.md, "Billing"): it reads and never writes. `billTerm`
 * (invoices.ts) writes what it plans and `GET /terms/{termId}/billing-preview` shows it, so a preview can never disagree
 * with the run that follows it.
 *
 * For learner L, term T (academic year Y), each ACTIVE item I of fee F:
 *   1. audience: feeApplies(I, L) (all / boarders / day / form level of L's class in Y)
 *   2. F.new_learners_only requires L.new_admission
 *   3. F.optional requires a choice (L, F)
 *   4. F.frequency = 'year' is skipped when L already has a live (not voided) invoice LINE for F in any term of Y
 *   5. F.source: `fixed` bills I.amount_minor; `activity` bills the members of an activity of the fee at the activity's price (activityFees.ts,
 *      read before resolveAmount, so a non-member is skipped and never reaches it); `transport` is resolved by a later slice (resolveAmount)
 * A learner already billed for the term is skipped; a sum of zero bills nothing.
 */

export type FeeSource = "fixed" | "transport" | "activity";

export interface PlannedLine {
  fee_item_id: string;
  fee_id: string;
  name: string;
  amount_minor: number;
  category_id: string | null;
  category_name: string | null;
  category_order: number;
  new_learners_only: boolean;
  /** The fee's own name when the line is named after something else too (an activity fee line: "Activity fee, Karate"); the report and the preview name the fee by it. */
  fee_name?: string;
}

export interface PlannedInvoice {
  learner_id: string;
  lines: PlannedLine[];
  sum: number;
  /** The learner got at least one new_learners_only line: their new-admission tick is cleared once the invoice is written. */
  clears_new_admission: boolean;
}

export interface TermBillingPlan {
  term: PublicTerm;
  toCreate: PlannedInvoice[];
  already_billed: number;
  nothing_to_bill: number;
  /** Anything the run cannot price. Empty in slice 1 (only `fixed` fees exist); a non-empty list makes billTerm refuse. */
  problems: Array<{ code: string; message: string; count: number }>;
}

type ItemRow = {
  id: string;
  fee_id: string;
  name: string;
  amount_minor: string;
  applies_to: FeeScope;
  form_level: number | null;
  frequency: "term" | "year";
  new_learners_only: boolean;
  optional: boolean;
  source: FeeSource;
  category_id: string | null;
  category_name: string | null;
  category_order: number | null;
};

/**
 * The amount of one fee item for one learner. Slice 1 implements `fixed`; transport (slice 2) and activity (slice 3) are refused
 * as not available yet, so a fee of those kinds written by hand into the database can never be billed at a wrong price.
 */
function resolveAmount(item: ItemRow, _learner: { id: string }): number {
  switch (item.source) {
    case "fixed":
      return toMinor(item.amount_minor);
    case "transport":
    case "activity":
      throw validationError(`The fee "${item.name}" is a ${item.source} fee, which is not available yet`);
  }
}

export async function planTermBilling(tx: Tx, input: { tenantId: string; termId: string }): Promise<TermBillingPlan> {
  const term = await getTermById(tx, { tenantId: input.tenantId, termId: input.termId });
  const items = await tx.query<ItemRow>(
    `SELECT i.id, i.fee_id, i.name, i.amount_minor, i.applies_to, i.form_level,
            f.frequency, f.new_learners_only, f.optional, f.source, f.category_id,
            c.name AS category_name, COALESCE(c.sort_order, 0) AS category_order
       FROM finance_fee_items i
       JOIN finance_fees f ON f.tenant_id = i.tenant_id AND f.id = i.fee_id
       LEFT JOIN finance_fee_categories c ON c.tenant_id = f.tenant_id AND c.id = f.category_id
      WHERE i.tenant_id = $1 AND i.term_id = $2 AND i.active ORDER BY lower(i.name), i.id`,
    [input.tenantId, input.termId],
  );
  if (items.rowCount === 0) throw validationError("This term has no active fee items to bill");
  const learners = await tx.query<{ id: string; boarding: boolean; new_admission: boolean; form_level: number | null; billed: boolean }>(
    `SELECT l.id, l.boarding, l.new_admission,
            (SELECT c.form_level FROM class_memberships cm
               JOIN classes c ON c.tenant_id = cm.tenant_id AND c.id = cm.class_id
              WHERE cm.tenant_id = l.tenant_id AND cm.learner_id = l.id AND cm.active
                AND cm.academic_year_id = $2
              LIMIT 1) AS form_level,
            EXISTS (SELECT 1 FROM finance_invoices i WHERE i.tenant_id = l.tenant_id AND i.learner_id = l.id
                     AND i.term_id = $3 AND i.voided_at IS NULL) AS billed
       FROM learners l
      WHERE l.tenant_id = $1 AND l.active
      ORDER BY l.id`,
    [input.tenantId, term.academic_year_id, input.termId],
  );

  // rule 3: who chose which optional fee (only the fees this term bills)
  const optionalFeeIds = [...new Set(items.rows.filter((it) => it.optional).map((it) => it.fee_id))];
  const chosen = new Set<string>();
  if (optionalFeeIds.length > 0) {
    const rows = await tx.query<{ learner_id: string; fee_id: string }>(
      `SELECT learner_id, fee_id FROM finance_fee_choices WHERE tenant_id = $1 AND fee_id = ANY($2::uuid[])`,
      [input.tenantId, optionalFeeIds],
    );
    for (const r of rows.rows) chosen.add(`${r.learner_id}:${r.fee_id}`);
  }
  // rule 4: a yearly fee already on a live invoice of the learner in ANY term of this academic year
  const yearlyFeeIds = [...new Set(items.rows.filter((it) => it.frequency === "year").map((it) => it.fee_id))];
  const billedThisYear = new Set<string>();
  if (yearlyFeeIds.length > 0) {
    const rows = await tx.query<{ learner_id: string; fee_id: string }>(
      `SELECT DISTINCT inv.learner_id, fi.fee_id
         FROM finance_invoice_lines ln
         JOIN finance_invoices inv ON inv.tenant_id = ln.tenant_id AND inv.id = ln.invoice_id AND inv.voided_at IS NULL
         JOIN academic_terms t ON t.tenant_id = inv.tenant_id AND t.id = inv.term_id
         JOIN finance_fee_items fi ON fi.tenant_id = ln.tenant_id AND fi.id = ln.fee_item_id
        WHERE ln.tenant_id = $1 AND t.academic_year_id = $2 AND fi.fee_id = ANY($3::uuid[])`,
      [input.tenantId, term.academic_year_id, yearlyFeeIds],
    );
    for (const r of rows.rows) billedThisYear.add(`${r.learner_id}:${r.fee_id}`);
  }

  // rule 5, activity fees (slice 3, activityFees.ts): who is a member of which activity of the fees this term bills
  const activityBilling = await loadActivityBilling(tx, input.tenantId, [...new Set(items.rows.filter((it) => it.source === "activity").map((it) => it.fee_id))]);

  const toCreate: PlannedInvoice[] = [];
  let already = 0;
  let nothing = 0;
  for (const learner of learners.rows) {
    if (learner.billed) {
      already++;
      continue;
    }
    const lines: PlannedLine[] = [];
    for (const it of items.rows) {
      if (!feeApplies(it, learner)) continue; // 1
      if (it.new_learners_only && !learner.new_admission) continue; // 2
      if (it.optional && !chosen.has(`${learner.id}:${it.fee_id}`)) continue; // 3
      if (it.frequency === "year" && billedThisYear.has(`${learner.id}:${it.fee_id}`)) continue; // 4
      if (it.source === "activity") {
        // 5, activity: billed only to a member of an activity of the fee, at that activity's price (else the item's amount)
        const line = activityBilling.plannedLine(it, learner.id);
        if (line) lines.push(line);
        continue;
      }
      lines.push({
        fee_item_id: it.id,
        fee_id: it.fee_id,
        name: it.name,
        amount_minor: resolveAmount(it, learner), // 5
        category_id: it.category_id,
        category_name: it.category_name,
        category_order: Number(it.category_order ?? 0),
        new_learners_only: it.new_learners_only,
      });
    }
    const sum = lines.reduce((acc, l) => acc + l.amount_minor, 0);
    if (sum === 0) {
      nothing++;
      continue;
    }
    toCreate.push({ learner_id: learner.id, lines, sum, clears_new_admission: lines.some((l) => l.new_learners_only) });
  }
  return { term, toCreate, already_billed: already, nothing_to_bill: nothing, problems: [] };
}

export interface BillingPreview {
  term_id: string;
  academic_year_id: string;
  /** Invoices a run would create now. */
  would_create: number;
  already_billed: number;
  nothing_to_bill: number;
  total_minor: number;
  /** Learners who would get at least one new-comers-only fee (their new-admission tick is cleared by the run). */
  new_comers_charged: number;
  by_category: Array<{ category_id: string | null; category_name: string | null; category_order: number; learners: number; total_minor: number }>;
  by_fee: Array<{
    fee_id: string;
    name: string;
    category_id: string | null;
    category_name: string | null;
    category_order: number;
    learners: number;
    total_minor: number;
  }>;
  problems: Array<{ code: string; message: string; count: number }>;
}

/** The plan as the preview shows it: the same numbers the run will write, grouped by category and by fee. */
export function previewOf(plan: TermBillingPlan): BillingPreview {
  const cats = new Map<string, BillingPreview["by_category"][number] & { seen: Set<string> }>();
  const fees = new Map<string, BillingPreview["by_fee"][number]>();
  let total = 0;
  let newComers = 0;
  for (const inv of plan.toCreate) {
    total += inv.sum;
    if (inv.clears_new_admission) newComers++;
    for (const line of inv.lines) {
      const ck = line.category_id ?? "";
      let cat = cats.get(ck);
      if (!cat) {
        cat = { category_id: line.category_id, category_name: line.category_name, category_order: line.category_order, learners: 0, total_minor: 0, seen: new Set() };
        cats.set(ck, cat);
      }
      if (!cat.seen.has(inv.learner_id)) {
        cat.seen.add(inv.learner_id);
        cat.learners++;
      }
      cat.total_minor += line.amount_minor;
      let fee = fees.get(line.fee_id);
      if (!fee) {
        fee = { fee_id: line.fee_id, name: line.fee_name ?? line.name, category_id: line.category_id, category_name: line.category_name, category_order: line.category_order, learners: 0, total_minor: 0 };
        fees.set(line.fee_id, fee);
      }
      fee.learners++;
      fee.total_minor += line.amount_minor;
    }
  }
  const byOrder = <T extends { category_order: number; category_name: string | null }>(a: T, b: T) =>
    Number(a.category_name === null) - Number(b.category_name === null) || a.category_order - b.category_order || (a.category_name ?? "").localeCompare(b.category_name ?? "");
  return {
    term_id: plan.term.id,
    academic_year_id: plan.term.academic_year_id,
    would_create: plan.toCreate.length,
    already_billed: plan.already_billed,
    nothing_to_bill: plan.nothing_to_bill,
    total_minor: total,
    new_comers_charged: newComers,
    by_category: [...cats.values()].map(({ seen: _seen, ...c }) => c).sort(byOrder),
    by_fee: [...fees.values()].sort((a, b) => byOrder(a, b) || a.name.localeCompare(b.name) || a.fee_id.localeCompare(b.fee_id)),
    problems: plan.problems,
  };
}
