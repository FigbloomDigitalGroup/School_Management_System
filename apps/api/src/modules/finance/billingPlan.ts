import type { Tx } from "../../db/sql.js";
import { AppError, validationError } from "../../http/errors.js";
import { getTermById, type PublicTerm } from "../academics/structure.js";
import { loadActivityBilling } from "./activityFees.js";
import { feeApplies, MAX_AMOUNT_MINOR, toMinor, type FeeScope } from "./money.js";
import { audienceWords, lineOfOrder, loadWaitingOrders, uniformFits, uniformLabel, type PlannedUniformLine, type WaitingUniformOrder } from "./uniformBilling.js";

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
 *      read before resolveAmount, so a non-member is skipped and never reaches it); `transport` bills the learner's stop's fare band price
 *      for their trip type, as THIS term prices it (the band's price for the term where it names one, else its usual price: migration 190),
 *      x the fee's `unit_count` (resolveAmount). Riding (a `learner_transport` row) is the opt-in to a
 *      transport fee. A rider who cannot be priced (no stop, a stop with no band, a band that is switched off, a one-way rider on a
 *      band with no one-way price) is never skipped silently: it is a `problem`, the preview lists it and `billTerm` refuses.
 *   6. waiting uniform orders (uniformOrders.ts, migration 191): when the term is the CURRENT term, each waiting order of the learner is billed once, at
 *      the price list's price today, as a charge and a sale on the new invoice (billTerm, uniformBilling.ts). An order whose item is switched off, or
 *      is not sold to the learner's class, is a `problem` like an unpriced rider: the run refuses until the order is cancelled or the item fixed.
 * A learner already billed for the term is skipped (their orders wait for "bill now"); a sum of zero bills nothing.
 */

export type FeeSource = "fixed" | "transport" | "activity";

/** Something the run cannot price: shown by the preview, and `billTerm` refuses (422) while any is left. `count` is the learners it concerns. */
export interface BillingProblem {
  code: string;
  message: string;
  count: number;
}

export interface PlannedLine {
  fee_item_id: string;
  fee_id: string;
  /** The line's name on the invoice (a transport line is named after the band and the trip). */
  name: string;
  /** The fee's own name (what the preview groups by). */
  fee_name: string;
  amount_minor: number;
  category_id: string | null;
  category_name: string | null;
  category_order: number;
  new_learners_only: boolean;
}

export interface PlannedInvoice {
  learner_id: string;
  lines: PlannedLine[];
  /** The waiting uniform orders this run bills to the learner (rule 6), each as a charge and a sale after the invoice is written. */
  uniform: PlannedUniformLine[];
  /** What the invoice comes to: the fee lines and the uniform. */
  sum: number;
  /** The learner got at least one new_learners_only line: their new-admission tick is cleared once the invoice is written. */
  clears_new_admission: boolean;
}

export interface TermBillingPlan {
  term: PublicTerm;
  toCreate: PlannedInvoice[];
  already_billed: number;
  nothing_to_bill: number;
  /** Anything the run cannot price (transport riders with no price, see above); a non-empty list makes billTerm refuse. */
  problems: BillingProblem[];
}

type ItemRow = {
  id: string;
  fee_id: string;
  name: string;
  amount_minor: string;
  applies_to: FeeScope;
  form_level: number | null;
  /** The level a "one year group" fee names (migration 187); null = every class at that year number. */
  education_level: string | null;
  frequency: "term" | "year";
  new_learners_only: boolean;
  optional: boolean;
  source: FeeSource;
  unit_period: "term" | "month";
  unit_count: number;
  category_id: string | null;
  category_name: string | null;
  category_order: number | null;
};

/** A learner's transport as the planner and the transport report read it: the route, the stop and the stop's fare band. */
export type Rider = {
  learner_id: string;
  trip: "two_way" | "one_way";
  route_id: string;
  route_name: string;
  stop_id: string | null;
  stop_name: string | null;
  band_id: string | null;
  band_name: string | null;
  band_active: boolean | null;
  two_way_minor: string | null;
  one_way_minor: string | null;
};

/** Problems grouped by what has to be fixed (a route's riders with no stop, a stop with no band, a band): one entry names its learners once. */
class ProblemBook {
  private readonly groups = new Map<string, { code: string; subject: string; learners: Map<string, string> }>();
  add(code: string, key: string, subject: string, learner: { id: string; full_name: string }): void {
    const k = `${code}:${key}`;
    let g = this.groups.get(k);
    if (!g) {
      g = { code, subject, learners: new Map() };
      this.groups.set(k, g);
    }
    g.learners.set(learner.id, learner.full_name);
  }
  list(): BillingProblem[] {
    const names = (m: Map<string, string>) => {
      const all = [...m.values()].sort((a, b) => a.localeCompare(b));
      return all.length <= 5 ? all.join(", ") : `${all.slice(0, 5).join(", ")} and ${all.length - 5} more`;
    };
    return [...this.groups.values()]
      .map((g) => ({ code: g.code, message: `${g.subject} (${g.learners.size} learner${g.learners.size === 1 ? "" : "s"}: ${names(g.learners)})`, count: g.learners.size }))
      .sort((a, b) => a.code.localeCompare(b.code) || a.message.localeCompare(b.message));
  }
}

/**
 * Every learner with a transport row, keyed by learner id: the route, the stop and the stop's fare band (read once). The prices are those
 * of `termId`: the term's own price where the band names one for that way of travelling, else the band's usual price (migration 190). With
 * no term (`null`) they are the usual prices.
 */
export async function loadRiders(tx: Tx, tenantId: string, termId: string | null): Promise<Map<string, Rider>> {
  const rows = await tx.query<Rider>(
    `SELECT lt.learner_id, lt.trip, r.id AS route_id, r.name AS route_name, s.id AS stop_id, s.name AS stop_name,
            b.id AS band_id, b.name AS band_name, b.active AS band_active,
            COALESCE(bt.two_way_minor, b.two_way_minor) AS two_way_minor, COALESCE(bt.one_way_minor, b.one_way_minor) AS one_way_minor
       FROM learner_transport lt
       JOIN transport_routes r ON r.tenant_id = lt.tenant_id AND r.id = lt.route_id
       LEFT JOIN route_stops s ON s.tenant_id = lt.tenant_id AND s.id = lt.stop_id
       LEFT JOIN transport_fare_bands b ON b.tenant_id = s.tenant_id AND b.id = s.fare_band_id
       LEFT JOIN transport_fare_band_terms bt ON bt.tenant_id = b.tenant_id AND bt.band_id = b.id AND bt.term_id = $2::uuid
      WHERE lt.tenant_id = $1`,
    [tenantId, termId],
  );
  return new Map(rows.rows.map((r) => [r.learner_id, r]));
}

/**
 * What one unit of a rider's transport costs, or why it cannot be priced: THE rule (a rider with no stop, a stop with no band, a band that
 * is switched off, a one-way rider on a band with no one-way price), used by the planner (billing and its preview) and by the transport
 * report's list of riders with no price, so the two can never disagree. `key` groups riders who share the one thing to fix.
 */
export type RiderPrice =
  | { ok: true; band_name: string; label: "one way" | "two way"; unit_minor: number }
  | { ok: false; code: string; key: string; subject: string };

export function priceRider(r: Rider): RiderPrice {
  const route = `route "${r.route_name}"`;
  if (!r.stop_id) return { ok: false, code: "transport_rider_no_stop", key: r.route_name, subject: `Riders on ${route} have no stop, so their transport cannot be priced` };
  if (!r.band_id) return { ok: false, code: "transport_stop_no_band", key: r.stop_id, subject: `Stop "${r.stop_name}" on ${route} has no fare band` };
  if (!r.band_active) {
    return { ok: false, code: "transport_band_inactive", key: r.band_id, subject: `Fare band "${r.band_name}" is switched off but stops (such as "${r.stop_name}") still use it` };
  }
  const price = r.trip === "one_way" ? r.one_way_minor : r.two_way_minor;
  if (price === null) {
    return { ok: false, code: "transport_no_one_way_price", key: r.band_id, subject: `Fare band "${r.band_name}" has no one-way price but one-way riders are in it` };
  }
  return { ok: true, band_name: r.band_name ?? "", label: r.trip === "one_way" ? "one way" : "two way", unit_minor: toMinor(price) };
}

type Resolved = { kind: "line"; name: string; amount: number } | { kind: "skip" } | { kind: "problem" };

/**
 * The line of one fee item for one learner. `fixed` bills the item's amount. `transport` bills the learner's stop's band price for their
 * trip type x the fee's unit_count; a learner who does not ride is not billed it (skipped, not a problem), and a rider who cannot be priced
 * is recorded in `book` and billed nothing. The line name is "Transport, <band> (two way)" or "(one way)", followed by " x N months"
 * when the fee is billed per month for more than one (docs/handoffs/FEE-STRUCTURE-DESIGN.md, slice 2). `activity` is refused as not
 * available yet, so a fee of that kind written by hand into the database can never be billed at a wrong price.
 */
function resolveAmount(item: ItemRow, learner: { id: string; full_name: string }, riders: Map<string, Rider>, book: ProblemBook): Resolved {
  switch (item.source) {
    case "fixed":
      return { kind: "line", name: item.name, amount: toMinor(item.amount_minor) };
    case "transport": {
      const r = riders.get(learner.id);
      if (!r) return { kind: "skip" };
      const p = priceRider(r);
      if (!p.ok) {
        book.add(p.code, p.key, p.subject, learner);
        return { kind: "problem" };
      }
      const units = item.unit_count > 1 ? ` x ${item.unit_count} ${item.unit_period}s` : "";
      return { kind: "line", name: `Transport, ${p.band_name} (${p.label})${units}`, amount: p.unit_minor * item.unit_count };
    }
    case "activity":
      throw validationError(`The fee "${item.name}" is an activity fee, which is not available yet`);
  }
}

/** The 422 `billTerm` answers while the plan has problems: the first one in the message, every one (code and sentence) in `details`. */
export function billingProblemsError(problems: BillingProblem[]): AppError {
  const first = problems[0]!;
  const more = problems.length > 1 ? ` (and ${problems.length - 1} more)` : "";
  return new AppError(
    422,
    "validation_error",
    `The term cannot be billed yet: ${first.message}${more}`,
    true,
    undefined,
    problems.slice(0, 100).map((p) => ({ field: "problems", code: p.code, message: p.message })),
  );
}

export async function planTermBilling(tx: Tx, input: { tenantId: string; termId: string }): Promise<TermBillingPlan> {
  const term = await getTermById(tx, { tenantId: input.tenantId, termId: input.termId });
  const items = await tx.query<ItemRow>(
    `SELECT i.id, i.fee_id, i.name, i.amount_minor, i.applies_to, i.form_level, i.education_level,
            f.frequency, f.new_learners_only, f.optional, f.source, f.unit_period, f.unit_count, f.category_id,
            c.name AS category_name, COALESCE(c.sort_order, 0) AS category_order
       FROM finance_fee_items i
       JOIN finance_fees f ON f.tenant_id = i.tenant_id AND f.id = i.fee_id
       LEFT JOIN finance_fee_categories c ON c.tenant_id = f.tenant_id AND c.id = f.category_id
      WHERE i.tenant_id = $1 AND i.term_id = $2 AND i.active ORDER BY lower(i.name), i.id`,
    [input.tenantId, input.termId],
  );
  if (items.rowCount === 0) throw validationError("This term has no active fee items to bill");
  const learners = await tx.query<{
    id: string;
    full_name: string;
    boarding: boolean;
    new_admission: boolean;
    form_level: number | null;
    education_level: string | null;
    billed: boolean;
  }>(
    `SELECT l.id, l.full_name, l.boarding, l.new_admission, cls.form_level, cls.education_level,
            EXISTS (SELECT 1 FROM finance_invoices i WHERE i.tenant_id = l.tenant_id AND i.learner_id = l.id
                     AND i.term_id = $3 AND i.voided_at IS NULL) AS billed
       FROM learners l
       LEFT JOIN LATERAL (SELECT c.form_level, c.education_level FROM class_memberships cm
                            JOIN classes c ON c.tenant_id = cm.tenant_id AND c.id = cm.class_id
                           WHERE cm.tenant_id = l.tenant_id AND cm.learner_id = l.id AND cm.active
                             AND cm.academic_year_id = $2
                           LIMIT 1) cls ON true
      WHERE l.tenant_id = $1 AND l.active
      ORDER BY l.id`,
    [input.tenantId, term.academic_year_id, input.termId],
  );

  // rule 5 (transport): every rider with their stop's band, read once when the term bills a transport fee
  const riders = new Map<string, Rider>();
  if (items.rows.some((it) => it.source === "transport")) {
    for (const [id, r] of await loadRiders(tx, input.tenantId, input.termId)) riders.set(id, r);
  }
  const book = new ProblemBook();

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

  // rule 6: the waiting uniform orders, by learner. Only the current term's run bills them (the charges of a sale go to the current term's invoice).
  const uniformOf = new Map<string, WaitingUniformOrder[]>();
  if (term.is_current) {
    for (const o of await loadWaitingOrders(tx, input.tenantId)) {
      const list = uniformOf.get(o.learner_id);
      if (list) list.push(o);
      else uniformOf.set(o.learner_id, [o]);
    }
  }

  const toCreate: PlannedInvoice[] = [];
  let already = 0;
  let nothing = 0;
  for (const learner of learners.rows) {
    if (learner.billed) {
      already++;
      continue;
    }
    const lines: PlannedLine[] = [];
    let unpriced = false;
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
      const resolved = resolveAmount(it, learner, riders, book); // 5
      if (resolved.kind === "skip") continue;
      if (resolved.kind === "problem") {
        unpriced = true;
        continue;
      }
      lines.push({
        fee_item_id: it.id,
        fee_id: it.fee_id,
        name: resolved.name,
        fee_name: it.name,
        amount_minor: resolved.amount,
        category_id: it.category_id,
        category_name: it.category_name,
        category_order: Number(it.category_order ?? 0),
        new_learners_only: it.new_learners_only,
      });
    }
    const uniform: PlannedUniformLine[] = [];
    for (const o of uniformOf.get(learner.id) ?? []) {
      const label = uniformLabel({ name: o.item_name, size_label: o.size_label });
      if (!o.active) {
        book.add("uniform_item_inactive", o.uniform_item_id, `Uniform "${label}" is on order but is switched off on the price list`, learner);
        unpriced = true;
      } else if (!uniformFits(o, learner)) {
        book.add("uniform_item_not_for_learner", o.uniform_item_id, `Uniform "${label}" is on order for learners it is not sold to (it is only sold to ${audienceWords(o)})`, learner);
        unpriced = true;
      } else if (o.price_minor * o.quantity > MAX_AMOUNT_MINOR) {
        book.add("uniform_order_too_large", o.uniform_item_id, `Uniform "${label}" on order comes to more than the largest amount a charge can carry`, learner);
        unpriced = true;
      } else {
        uniform.push(lineOfOrder(o));
      }
    }
    const sum = lines.reduce((acc, l) => acc + l.amount_minor, 0) + uniform.reduce((acc, u) => acc + u.total_minor, 0);
    if (sum === 0) {
      // a learner with an unpriced line is a problem to fix, not "nothing to bill"
      if (!unpriced) nothing++;
      continue;
    }
    toCreate.push({ learner_id: learner.id, lines, uniform, sum, clears_new_admission: lines.some((l) => l.new_learners_only) });
  }
  return { term, toCreate, already_billed: already, nothing_to_bill: nothing, problems: book.list() };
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
  /** The waiting uniform orders the run would bill (they are inside `total_minor`, not in `by_category` / `by_fee`, which are fees). */
  uniform: { learners: number; orders: number; total_minor: number };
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
  problems: BillingProblem[];
}

/** The plan as the preview shows it: the same numbers the run will write, grouped by category and by fee. */
export function previewOf(plan: TermBillingPlan): BillingPreview {
  const cats = new Map<string, BillingPreview["by_category"][number] & { seen: Set<string> }>();
  const fees = new Map<string, BillingPreview["by_fee"][number]>();
  let total = 0;
  let newComers = 0;
  const uniform = { learners: 0, orders: 0, total_minor: 0 };
  for (const inv of plan.toCreate) {
    total += inv.sum;
    if (inv.clears_new_admission) newComers++;
    if (inv.uniform.length > 0) {
      uniform.learners++;
      uniform.orders += inv.uniform.length;
      uniform.total_minor += inv.uniform.reduce((acc, u) => acc + u.total_minor, 0);
    }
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
        fee = { fee_id: line.fee_id, name: line.fee_name, category_id: line.category_id, category_name: line.category_name, category_order: line.category_order, learners: 0, total_minor: 0 };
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
    uniform,
    by_category: [...cats.values()].map(({ seen: _seen, ...c }) => c).sort(byOrder),
    by_fee: [...fees.values()].sort((a, b) => byOrder(a, b) || a.name.localeCompare(b.name) || a.fee_id.localeCompare(b.fee_id)),
    problems: plan.problems,
  };
}
