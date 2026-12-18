import type { ApiUniformReport } from "@figbloom/shared";
import { UNIFORM_INVOICE_NOTE } from "./UniformPricesView";

/**
 * The logic of the Uniform report screen (UniformReport.tsx), free of React so it can be tested on its own: the date range and what is wrong with
 * it, the report's rows in reading order, and the words. The figures are the server's (`GET .../reports/uniform`); nothing is added up here
 * except the footer lines a person reads.
 */

/** Said under the report: it is what was put on invoices, not what was paid. */
export const REPORT_NOTE =
  "Revenue is what was added to invoices as uniform. A payment settles an invoice, not a single charge, so there is no paid figure for uniform. "
  + "Cancelled sales are counted apart and are not in the quantities and revenue. " + UNIFORM_INVOICE_NOTE;

export interface DateRange { from: string; to: string }

export const ALL_TIME: DateRange = { from: "", to: "" };

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** What is wrong with the range typed, or null. Both ends are optional; a blank end is open. */
export function rangeProblem(range: DateRange): string | null {
  const from = range.from.trim();
  const to = range.to.trim();
  if (from !== "" && !DAY.test(from)) return "Pick the start date from the calendar.";
  if (to !== "" && !DAY.test(to)) return "Pick the end date from the calendar.";
  if (from !== "" && to !== "" && from > to) return "The start date must be on or before the end date.";
  return null;
}

/** The first and last day of the month a day (YYYY-MM-DD) falls in. */
export function monthOf(day: string): DateRange {
  const m = /^(\d{4})-(\d{2})-\d{2}$/.exec(day);
  if (!m) return ALL_TIME;
  const last = new Date(Number(m[1]), Number(m[2]), 0).getDate();
  return { from: `${m[1]}-${m[2]}-01`, to: `${m[1]}-${m[2]}-${String(last).padStart(2, "0")}` };
}

function dayWords(day: string): string {
  const d = new Date(`${day}T00:00:00`);
  return Number.isFinite(d.getTime()) ? d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : day;
}

/** The range in words, to follow "sold": "between 1 May 2026 and 31 May 2026", "from 1 May 2026", "up to 31 May 2026", or "so far". */
export function rangeWords(range: { from: string | null; to: string | null }): string {
  if (range.from && range.to) return `between ${dayWords(range.from)} and ${dayWords(range.to)}`;
  if (range.from) return `from ${dayWords(range.from)}`;
  if (range.to) return `up to ${dayWords(range.to)}`;
  return "so far";
}

export interface ItemRow { key: string; label: string; quantity: number; revenueMinor: number }
export interface LearnerRow { learnerId: string; name: string; admissionNo: string; quantity: number; revenueMinor: number }

export interface ReportView {
  /** Nothing was sold, and nothing was cancelled, in the range. */
  empty: boolean;
  totalQuantity: number;
  totalRevenueMinor: number;
  voidedSales: number;
  voidedMinor: number;
  items: ItemRow[];
  learners: LearnerRow[];
}

const byText = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });

/** The report's rows in reading order: items by name then size, learners by name. */
export function reportView(report: ApiUniformReport): ReportView {
  const items = report.by_item
    .map((r) => ({
      key: `${r.uniform_item_id}`,
      name: r.item_name,
      size: r.size_label ?? "",
      label: r.size_label ? `${r.item_name} (${r.size_label})` : r.item_name,
      quantity: r.quantity,
      revenueMinor: r.revenue_minor,
    }))
    .sort((a, b) => byText(a.name, b.name) || byText(a.size, b.size) || a.key.localeCompare(b.key))
    .map(({ key, label, quantity, revenueMinor }) => ({ key, label, quantity, revenueMinor }));
  const learners = report.by_learner
    .map((r) => ({ learnerId: r.learner_id, name: r.full_name, admissionNo: r.admission_no, quantity: r.quantity, revenueMinor: r.revenue_minor }))
    .sort((a, b) => byText(a.name, b.name) || a.learnerId.localeCompare(b.learnerId));
  return {
    empty: report.total_quantity === 0 && report.voided_sales === 0 && items.length === 0 && learners.length === 0,
    totalQuantity: report.total_quantity,
    totalRevenueMinor: report.total_revenue_minor,
    voidedSales: report.voided_sales,
    voidedMinor: report.voided_minor,
    items,
    learners,
  };
}

/** The line above the tables. */
export function reportSummary(view: ReportView, range: { from: string | null; to: string | null }, money: (cents: number) => string): string {
  const when = rangeWords(range);
  if (view.empty) return `No uniform was sold ${when}.`;
  const n = view.totalQuantity;
  const sold = `Sold ${when}: ${n.toLocaleString()} item${n === 1 ? "" : "s"}, ${money(view.totalRevenueMinor)} added to invoices.`;
  return view.voidedSales > 0 ? `${sold} ${cancelledText(view, money)}` : sold;
}

/** "2 sales were cancelled (KSh 5,600 in all)." */
export function cancelledText(view: Pick<ReportView, "voidedSales" | "voidedMinor">, money: (cents: number) => string): string {
  const n = view.voidedSales;
  if (n === 0) return "No sale was cancelled.";
  return `${n.toLocaleString()} sale${n === 1 ? " was" : "s were"} cancelled (${money(view.voidedMinor)} in all).`;
}
