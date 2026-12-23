import type { Tx } from "../../db/sql.js";
import { getTermById } from "../academics/structure.js";
import { loadRiders, priceRider, type Rider } from "./billingPlan.js";
import { lineNotTakenOffSql } from "./feeRemovals.js";
import { toMinor, type InvoiceStatus } from "./money.js";

/**
 * The transport report (docs/handoffs/FEE-STRUCTURE-DESIGN.md, slice 2): per route and per fare band, how many learners ride, what the term
 * BILLED for transport (the live, not voided, invoice lines of transport fees that were not taken off, migration 205), and the status of those learners' invoices; plus the riders
 * who cannot be priced. Payments settle an invoice, not a line, so there is no paid figure per route or band: the only paid information is
 * the status of the whole invoice of each learner billed for transport (which also covers the rest of that invoice).
 *
 * A billed learner is placed under the route and band they are in NOW (a line carries neither), so a rider who changed stop after billing is
 * reported under the new one; a learner billed for transport who no longer rides is reported under a null route. The unpriced list uses the
 * planner's own rule (`priceRider`), never a copy of it.
 */

export interface TransportInvoiceCounts {
  paid: number;
  part_paid: number;
  unpaid: number;
  overdue: number;
}

export interface TransportReportFigures {
  /** Active learners who ride now. */
  riders: number;
  /** Learners with a live invoice for the term that has at least one transport line. */
  billed_learners: number;
  /** Sum of those transport lines, in minor units. Charges and adjustments are not included. */
  billed_minor: number;
  /** The status of those learners' invoices (the whole invoice, not the transport lines). */
  invoices: TransportInvoiceCounts;
}

export interface TransportReportRow extends TransportReportFigures {
  /** Null: the learners were billed for transport but no longer ride. */
  route_id: string | null;
  route_name: string | null;
  /** Null: a rider with no stop, or at a stop with no band (and, with a null route, a learner who no longer rides). */
  band_id: string | null;
  band_name: string | null;
}

export interface TransportReportUnpricedRider {
  learner_id: string;
  admission_no: string;
  full_name: string;
  route_id: string;
  route_name: string;
  stop_id: string | null;
  stop_name: string | null;
  band_id: string | null;
  band_name: string | null;
  trip: "two_way" | "one_way";
  /** The planner's problem code (transport_rider_no_stop, transport_stop_no_band, transport_band_inactive, transport_no_one_way_price). */
  code: string;
  message: string;
}

export interface TransportReport {
  term_id: string;
  academic_year_id: string;
  totals: TransportReportFigures;
  by_route_band: TransportReportRow[];
  by_route: Array<TransportReportFigures & { route_id: string | null; route_name: string | null }>;
  by_band: Array<TransportReportFigures & { band_id: string | null; band_name: string | null }>;
  /** Every active rider who cannot be priced now, whether or not a transport fee exists. */
  unpriced_count: number;
  /** The first UNPRICED_LIMIT of them by route, then name. */
  unpriced_riders: TransportReportUnpricedRider[];
}

export const UNPRICED_LIMIT = 500;

type Acc = TransportReportFigures & { learners: Set<string> };
const fresh = (): Acc => ({ riders: 0, billed_learners: 0, billed_minor: 0, invoices: { paid: 0, part_paid: 0, unpaid: 0, overdue: 0 }, learners: new Set() });
const strip = ({ learners: _learners, ...figures }: Acc): TransportReportFigures => figures;
const nullLast = (a: string | null, b: string | null) => Number(a === null) - Number(b === null) || (a ?? "").localeCompare(b ?? "");

export async function transportReport(tx: Tx, input: { tenantId: string; termId: string }): Promise<TransportReport> {
  const term = await getTermById(tx, { tenantId: input.tenantId, termId: input.termId });
  const riders = await loadRiders(tx, input.tenantId, term.id); // the term's own prices where a band has them (migration 190)
  const people = new Map<string, { admission_no: string; full_name: string; active: boolean }>();
  if (riders.size > 0) {
    const rows = await tx.query<{ id: string; admission_no: string; full_name: string; active: boolean }>(
      `SELECT id, admission_no, full_name, active FROM learners WHERE tenant_id = $1 AND id = ANY($2::uuid[])`,
      [input.tenantId, [...riders.keys()]],
    );
    for (const r of rows.rows) people.set(r.id, r);
  }
  // one row per live invoice of the term that has transport lines; the status is the SQL rule (the school's local date), never a client's
  const billed = await tx.query<{ learner_id: string; status: InvoiceStatus; billed_minor: string }>(
    `SELECT inv.learner_id, sum(ln.amount_minor) AS billed_minor,
            finance_invoice_status(inv.total_minor, inv.paid_minor, inv.due_on, finance_school_today(inv.tenant_id)) AS status
       FROM finance_invoice_lines ln
       JOIN finance_invoices inv ON inv.tenant_id = ln.tenant_id AND inv.id = ln.invoice_id AND inv.voided_at IS NULL AND ${lineNotTakenOffSql("ln")}
       JOIN finance_fee_items fi ON fi.tenant_id = ln.tenant_id AND fi.id = ln.fee_item_id
       JOIN finance_fees f ON f.tenant_id = fi.tenant_id AND f.id = fi.fee_id AND f.source = 'transport'
      WHERE ln.tenant_id = $1 AND inv.term_id = $2
      GROUP BY inv.id, inv.learner_id, inv.total_minor, inv.paid_minor, inv.due_on, inv.tenant_id`,
    [input.tenantId, input.termId],
  );

  const names = { route: new Map<string, string>(), band: new Map<string, string>() };
  const rows = new Map<string, Acc & { route_id: string | null; band_id: string | null }>();
  const routes = new Map<string, Acc>();
  const bands = new Map<string, Acc>();
  const total = fresh();
  const place = (r: Rider | undefined): Array<Acc> => {
    const routeId = r?.route_id ?? null;
    const bandId = r?.band_id ?? null;
    if (r) {
      names.route.set(r.route_id, r.route_name);
      if (r.band_id) names.band.set(r.band_id, r.band_name ?? "");
    }
    const k = `${routeId ?? ""}|${bandId ?? ""}`;
    if (!rows.has(k)) rows.set(k, { ...fresh(), route_id: routeId, band_id: bandId });
    if (!routes.has(routeId ?? "")) routes.set(routeId ?? "", fresh());
    if (!bands.has(bandId ?? "")) bands.set(bandId ?? "", fresh());
    return [rows.get(k)!, routes.get(routeId ?? "")!, bands.get(bandId ?? "")!, total];
  };

  const unpriced: TransportReportUnpricedRider[] = [];
  for (const [learnerId, r] of riders) {
    const who = people.get(learnerId);
    if (!who?.active) continue; // like the planner, an archived learner is not billed and is not a rider
    for (const a of place(r)) a.riders++;
    const p = priceRider(r);
    if (!p.ok) {
      unpriced.push({
        learner_id: learnerId,
        admission_no: who.admission_no,
        full_name: who.full_name,
        route_id: r.route_id,
        route_name: r.route_name,
        stop_id: r.stop_id,
        stop_name: r.stop_name,
        band_id: r.band_id,
        band_name: r.band_name,
        trip: r.trip,
        code: p.code,
        message: p.subject,
      });
    }
  }
  unpriced.sort((a, b) => a.route_name.localeCompare(b.route_name) || a.full_name.localeCompare(b.full_name) || a.learner_id.localeCompare(b.learner_id));

  for (const inv of billed.rows) {
    const amount = toMinor(inv.billed_minor);
    for (const a of place(riders.get(inv.learner_id))) {
      a.billed_minor += amount;
      a.invoices[inv.status]++;
      a.learners.add(inv.learner_id);
      a.billed_learners = a.learners.size;
    }
  }

  const routeName = (id: string | null) => (id === null ? null : (names.route.get(id) ?? null));
  const bandName = (id: string | null) => (id === null ? null : (names.band.get(id) ?? null));
  return {
    term_id: term.id,
    academic_year_id: term.academic_year_id,
    totals: strip(total),
    by_route_band: [...rows.values()]
      .map((a) => ({ route_id: a.route_id, route_name: routeName(a.route_id), band_id: a.band_id, band_name: bandName(a.band_id), ...strip(a) }))
      .sort((a, b) => nullLast(a.route_name, b.route_name) || nullLast(a.band_name, b.band_name)),
    by_route: [...routes.entries()]
      .map(([id, a]) => ({ route_id: id || null, route_name: routeName(id || null), ...strip(a) }))
      .sort((a, b) => nullLast(a.route_name, b.route_name)),
    by_band: [...bands.entries()]
      .map(([id, a]) => ({ band_id: id || null, band_name: bandName(id || null), ...strip(a) }))
      .sort((a, b) => nullLast(a.band_name, b.band_name)),
    unpriced_count: unpriced.length,
    unpriced_riders: unpriced.slice(0, UNPRICED_LIMIT),
  };
}
