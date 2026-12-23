import { formatMoney, type ApiDiscountReport, type ApiDiscountReportRow } from "@figbloom/shared";
import type { ReportColumn, ReportGroup, ReportSpec } from "../../lib/reportOutput";
import { compareClassNames, countOf, formatReportDate } from "./financeReportText";

/**
 * The Fee discounts report for one term (admin/fee-discounts): every discount given on the term's invoices (the invoice window's "Give a
 * discount", migration 198), a table per class, with who gave it, the invoice's fees, the discount and its percentage of the fees, what the
 * invoice came to before and after, and the reason; class totals and the term's total. The rows are the API's own (financeDiscountReport):
 * only discounts, never other changes of the total, and none on an invoice that was voided later. Pure, so it is tested on its own.
 */

export const NO_CLASS = "No class";

export const FEE_DISCOUNTS_NOTE =
  "A discount comes off one term's school fees, on that term's invoice; charges added on top (uniform, a lost book) are not discounted. Fees are the invoice's fee lines now. Before and after are what the invoice came to just before and just after the discount. Changes made with Change total are not discounts and are not listed. Discounts on invoices that were voided later are left out. Class is the learner's class in that academic year.";

/** "10%" or "12.5%" for a discount given as a percentage; "" for one given as an amount. */
export function percentText(percent: number | null): string {
  return percent === null ? "" : `${Number(percent.toFixed(2))}%`;
}

export interface DiscountGroup {
  cls: string;
  rows: ApiDiscountReportRow[];
  discount: number;
}

/** The discounts as one group per class, classes in the order a school reads them, as the API ordered them inside a class (learner, then when). */
export function discountGroups(rows: readonly ApiDiscountReportRow[]): DiscountGroup[] {
  const byClass = new Map<string, ApiDiscountReportRow[]>();
  for (const r of rows) {
    const cls = r.class_name?.trim() ? r.class_name : NO_CLASS;
    byClass.set(cls, [...(byClass.get(cls) ?? []), r]);
  }
  return [...byClass.entries()]
    .sort(([a], [b]) => compareClassNames(a, b, NO_CLASS))
    .map(([cls, list]) => ({ cls, rows: list, discount: list.reduce((n, r) => n + r.discount_minor, 0) }));
}

/** What the page says above the table. */
export function discountsSummary(report: Pick<ApiDiscountReport, "totals">, termLabel: string, country: string): string {
  const t = report.totals;
  if (t.discounts === 0) return `No discounts have been given on ${termLabel}'s invoices.`;
  return `${countOf(t.discounts, "discount")} given to ${countOf(t.learners, "learner")} on ${termLabel}'s invoices: ${formatMoney(t.discount_minor, country)} in all.`;
}

/** The line about discounts on invoices that were voided later, or null when there were none. */
export function voidedNote(report: Pick<ApiDiscountReport, "voided_left_out">): string | null {
  const n = report.voided_left_out;
  if (n === 0) return null;
  return `${countOf(n, "discount")} on ${n === 1 ? "an invoice" : "invoices"} that ${n === 1 ? "was" : "were"} voided later ${n === 1 ? "is" : "are"} left out.`;
}

export function feeDiscountsSpec(input: { report: ApiDiscountReport; country: string; yearLabel: string; termLabel: string }): ReportSpec<ApiDiscountReportRow> {
  const money = (m: number) => formatMoney(m, input.country);
  const columns: ReportColumn<ApiDiscountReportRow>[] = [
    { key: "adm", header: "Adm no", text: (r) => r.admission_no },
    { key: "name", header: "Learner", text: (r) => r.full_name },
    { key: "given", header: "Given on", text: (r) => formatReportDate(r.given_on) },
    { key: "fees", header: "Fees", align: "right", text: (r) => money(r.fees_minor) },
    { key: "discount", header: "Discount", align: "right", text: (r) => money(r.discount_minor) },
    { key: "pct", header: "% of fees", align: "right", text: (r) => percentText(r.percent ?? null) },
    { key: "before", header: "Before", align: "right", text: (r) => money(r.from_total_minor) },
    { key: "after", header: "After", align: "right", text: (r) => money(r.to_total_minor) },
    { key: "reason", header: "Reason", text: (r) => r.reason },
    { key: "by", header: "Given by", text: (r) => r.given_by_name ?? "" },
  ];
  const groups = discountGroups(input.report.discounts);
  const specGroups: ReportGroup<ApiDiscountReportRow>[] = groups.map((g) => ({
    heading: g.cls,
    rows: g.rows,
    totals: ["", countOf(new Set(g.rows.map((r) => r.learner_id)).size, "learner"), "", "", money(g.discount), "", "", "", "", ""],
  }));
  const t = input.report.totals;
  return {
    title: "Fee discounts",
    subtitle: `${input.yearLabel} ${input.termLabel}`.trim(),
    columns,
    groups: specGroups,
    totals: ["", countOf(t.learners, "learner"), countOf(t.discounts, "discount"), "", money(t.discount_minor), "", "", "", "", ""],
    note: FEE_DISCOUNTS_NOTE,
    rowNoun: ["discount", "discounts"],
    dense: true,
    landscape: true,
  };
}
