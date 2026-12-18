import type { ApiTransportReport } from "@figbloom/shared";

/**
 * The logic of the Transport report (TransportReport.tsx), free of React so it can be tested on its own. The report is the server's
 * (`GET /reports/transport?term_id=`): per route and fare band, the riders, the learners billed for transport, the billed total and the status
 * of those learners' invoices, plus the riders the server cannot price. This file only labels, orders and words it; no figure is worked out
 * here. Amounts are minor units (cents).
 */

/** Said on the screen, once: the figures are what was billed, and "paid" is only ever the status of a whole invoice. */
export const TRANSPORT_BILLED_NOTE =
  "This shows what was billed for transport. A payment settles an invoice, not a single line, so paid, part paid, unpaid and overdue count the whole invoice of each learner billed.";

export interface InvoiceCounts { paid: number; partPaid: number; unpaid: number; overdue: number }

export interface ReportRow extends InvoiceCounts {
  key: string;
  route: string;
  band: string;
  /** Active learners who ride now. */
  riders: number;
  /** Learners with a live invoice for the term that has at least one transport line. */
  billedLearners: number;
  billedMinor: number;
}

export interface UnpricedRider {
  learnerId: string;
  name: string;
  admissionNo: string;
  route: string;
  stop: string;
  band: string;
  trip: string;
  code: string;
  /** The server's own sentence for why. */
  why: string;
}

export interface TransportReportView {
  totals: InvoiceCounts & { riders: number; billedLearners: number; billedMinor: number };
  rows: ReportRow[];
  unpriced: UnpricedRider[];
  /** How many riders cannot be priced (the list holds at most the first 500). */
  unpricedCount: number;
  /** The list is shorter than the count. */
  unpricedTruncated: boolean;
  /** Nobody rides and nobody was billed for transport: nothing to show but the note. */
  empty: boolean;
  /** At least one learner was billed for transport this term. */
  anyBilled: boolean;
}

/** A route that is null: learners billed this term who no longer ride. */
export const NO_LONGER_RIDING = "No longer riding";
export const NO_BAND = "No fare band";

const counts = (i: ApiTransportReport["totals"]["invoices"]): InvoiceCounts => ({ paid: i.paid, partPaid: i.part_paid, unpaid: i.unpaid, overdue: i.overdue });

export function tripText(trip: "two_way" | "one_way"): string {
  return trip === "one_way" ? "One way" : "Two way";
}

/** The report as the screen shows it, in the server's order (route name, then band name, null last). */
export function reportView(report: ApiTransportReport): TransportReportView {
  const rows = report.by_route_band.map((r): ReportRow => ({
    key: `${r.route_id ?? "none"}:${r.band_id ?? "none"}`,
    route: r.route_name ?? NO_LONGER_RIDING,
    band: r.band_id === null && r.band_name === null ? (r.route_id === null ? "—" : NO_BAND) : r.band_name ?? NO_BAND,
    riders: r.riders,
    billedLearners: r.billed_learners,
    billedMinor: r.billed_minor,
    ...counts(r.invoices),
  }));
  const unpriced = report.unpriced_riders.map((u): UnpricedRider => ({
    learnerId: u.learner_id,
    name: u.full_name,
    admissionNo: u.admission_no,
    route: u.route_name,
    stop: u.stop_name ?? "No stop",
    band: u.band_name ?? NO_BAND,
    trip: tripText(u.trip),
    code: u.code,
    why: u.message,
  }));
  const t = report.totals;
  return {
    totals: { riders: t.riders, billedLearners: t.billed_learners, billedMinor: t.billed_minor, ...counts(t.invoices) },
    rows,
    unpriced,
    unpricedCount: report.unpriced_count,
    unpricedTruncated: report.unpriced_count > unpriced.length,
    empty: t.riders === 0 && t.billed_learners === 0 && rows.length === 0 && report.unpriced_count === 0,
    anyBilled: t.billed_learners > 0,
  };
}

const plural = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** The line over the table: who rides, who was billed. */
export function reportSummary(view: Pick<TransportReportView, "totals" | "empty" | "anyBilled">, termLabel: string): string {
  if (view.empty) return "Nobody rides a school bus yet, and nobody has been billed for transport.";
  const riders = plural(view.totals.riders, "learner rides", "learners ride");
  if (!view.anyBilled) return `${riders}. Nobody has been billed for transport for ${termLabel} yet.`;
  return `${riders}. ${plural(view.totals.billedLearners, "learner", "learners")} billed for transport for ${termLabel}.`;
}

/** The warning over the list of riders with no price. Null when there are none. */
export function unpricedHeading(view: Pick<TransportReportView, "unpricedCount" | "unpricedTruncated" | "unpriced">): string | null {
  if (view.unpricedCount === 0) return null;
  const head = `${plural(view.unpricedCount, "rider cannot", "riders cannot")} be priced, so billing a term is refused until ${view.unpricedCount === 1 ? "this is" : "these are"} fixed.`;
  return view.unpricedTruncated ? `${head} The first ${view.unpriced.length.toLocaleString()} are listed.` : head;
}
