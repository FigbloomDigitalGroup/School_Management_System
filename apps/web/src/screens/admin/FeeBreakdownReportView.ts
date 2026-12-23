import { countryProfile } from "@figbloom/shared";
import type { ReportColumn, ReportGroup, ReportSpec } from "../../lib/reportOutput";
import { OTHER_HEADING } from "../../lib/feeLineGroups";
import { compareClassNames, countOf } from "./financeReportText";
import { takenOffLineIds } from "./InvoiceActionsView";

/**
 * Fee breakdown for one term: every learner billed, a row each, with what their invoice charged for each fee (or each fee heading), the charges
 * and total changes added after billing, the total billed, paid and the balance. A table per class. It is built from the term's live invoices
 * and each invoice's own lines, so a learner's fee columns, charges and adjustments always add up to their total billed (the database holds
 * total = lines + charges + adjustments). Paid is for the whole invoice: a payment settles an invoice, not a line, so there is no paid figure
 * per fee. Pure, so it is tested (FeeBreakdownReportView.test.ts); the reads are in financeReportData.ts.
 */

export const NO_CLASS = "No class";

export type BreakdownMode = "fee" | "category";

export interface BreakdownLine {
  feeItemId: string;
  /** The name on the invoice line (a transport line names the band and the trip). */
  name: string;
  amount: number;
  categoryName: string | null;
  categoryOrder: number;
}

/** One live invoice of the term with its lines, as financeReportData reads it. */
export interface BreakdownInvoice {
  id: string;
  admissionNo: string;
  name: string;
  /** The learner's class now ("—" or "" when they have none). */
  cls: string;
  lines: BreakdownLine[];
  /** Live charges added to the invoice after billing (lost books, a uniform issue). */
  charges: number;
  /** The signed sum of the total changes recorded on the invoice. */
  adjustments: number;
  total: number;
  paid: number;
}

export interface BreakdownColumn {
  key: string;
  header: string;
}

export interface BreakdownRow {
  /** The invoice the row is: a learner's name on the screen opens it. */
  invoiceId: string;
  admissionNo: string;
  name: string;
  /** The class the row is listed under ("No class" for none). */
  cls: string;
  /** Amount per column key; a fee the learner was not billed is absent. */
  amounts: Map<string, number>;
  charges: number;
  adjustments: number;
  total: number;
  paid: number;
  /** Billed less paid, never below nothing (as the Fees page and the fee balances report). */
  balance: number;
}

export interface BreakdownGroup {
  cls: string;
  rows: BreakdownRow[];
}

/** The learner and class a breakdown row names: the Fees page's own row for the invoice (financeReportData reads it). */
export interface BreakdownWho {
  id: string;
  admissionNo: string;
  name: string;
  cls: string;
}

/** The parts of the API's invoice read (invoice, lines and the changes of the total) a breakdown row is made from. */
export interface BreakdownDetail {
  invoice: { charges_minor: number; adjustments_minor: number; total_minor: number; paid_minor: number };
  lines: ReadonlyArray<{ id: string; fee_item_id: string; name: string; amount_minor: number; category_name?: string | null; category_order?: number }>;
  /**
   * `removed_line_id` (migration 205) names the line a fee taken off took off, and `restores_adjustment_id` (migration 210) the removal a fee
   * put back reverses (by the removal's `id`); they may be missing from a hand-built change.
   */
  adjustments: ReadonlyArray<{ id?: string; removed_line_id?: string | null; restores_adjustment_id?: string | null }>;
}

/**
 * One invoice as a breakdown row is made from it. A fee taken off an invoice (migration 205) stays among the invoice's lines, billed, and one
 * change of the total takes its amount off again (the invoice's adjustments figure holds that negative amount). It is not billed, so it is not in
 * a fee column: the line is left out and its amount goes back into the adjustments figure, which keeps the fee columns, charges and adjustments
 * adding up to the total billed.
 */
export function breakdownInvoiceOf(who: BreakdownWho, d: BreakdownDetail): BreakdownInvoice {
  const takenOff = takenOffLineIds(d.adjustments);
  const billed = d.lines.filter((l) => !takenOff.has(l.id));
  const takenOffMinor = d.lines.reduce((n, l) => n + (takenOff.has(l.id) ? l.amount_minor : 0), 0);
  return {
    id: who.id,
    admissionNo: who.admissionNo,
    name: who.name,
    cls: who.cls,
    lines: billed.map((l) => ({
      feeItemId: l.fee_item_id,
      name: l.name,
      amount: l.amount_minor,
      categoryName: l.category_name ?? null,
      categoryOrder: l.category_order ?? 0,
    })),
    charges: d.invoice.charges_minor,
    adjustments: d.invoice.adjustments_minor + takenOffMinor,
    total: d.invoice.total_minor,
    paid: d.invoice.paid_minor,
  };
}

const headingOf = (l: Pick<BreakdownLine, "categoryName">): string | null => {
  const t = l.categoryName?.trim();
  return t ? t : null;
};

/** A heading's identity: its order and its name together, as the Fees page groups lines (feeLineGroups); lines with no heading are "other". */
const headingKey = (l: Pick<BreakdownLine, "categoryName" | "categoryOrder">): string => {
  const t = headingOf(l);
  return t === null ? "other" : `${l.categoryOrder}:${t}`;
};

/**
 * The fee a line belongs to, by name: the term's fee item it was billed from (`feeNameOf`), else the line's own name. A transport line is named
 * after its band ("Transport, Zone A (two way)") but its fee item is the transport fee, so every rider lands in the one Transport column; the
 * year-group items of one fee share the fee's name, so Grade 1's and Grade 6's tuition are one Tuition column.
 */
const feeNameOfLine = (l: BreakdownLine, feeNameOf: ReadonlyMap<string, string>): string => (feeNameOf.get(l.feeItemId) ?? l.name).trim() || l.name;

function columnOf(l: BreakdownLine, mode: BreakdownMode, feeNameOf: ReadonlyMap<string, string>): { key: string; name: string; heading: string | null; order: number } {
  const heading = headingOf(l);
  const order = heading === null ? Number.POSITIVE_INFINITY : l.categoryOrder;
  if (mode === "category") return { key: `h:${headingKey(l)}`, name: heading ?? OTHER_HEADING, heading, order };
  const name = feeNameOfLine(l, feeNameOf);
  return { key: `f:${headingKey(l)}:${name.toLowerCase()}`, name, heading, order };
}

/**
 * The fee columns of the report, in the school's heading order (heading order, then heading name, lines with no heading last), each heading's
 * fees by name. In "category" mode a column is a heading. A fee name found under two headings is told apart by its heading in brackets.
 */
export function breakdownColumns(invoices: readonly BreakdownInvoice[], mode: BreakdownMode, feeNameOf: ReadonlyMap<string, string>): BreakdownColumn[] {
  const cols = new Map<string, { key: string; name: string; heading: string | null; order: number }>();
  for (const inv of invoices) for (const l of inv.lines) {
    const c = columnOf(l, mode, feeNameOf);
    if (!cols.has(c.key)) cols.set(c.key, c);
  }
  const list = [...cols.values()].sort(
    (a, b) => a.order - b.order || (a.heading ?? "").localeCompare(b.heading ?? "") || a.name.localeCompare(b.name, "en", { numeric: true }),
  );
  if (mode === "category") {
    // a school that has not used headings has one column: call it what it is
    if (list.length === 1 && list[0]!.heading === null) return [{ key: list[0]!.key, header: "Fees" }];
    return list.map((c) => ({ key: c.key, header: c.name }));
  }
  const headingsOfName = new Map<string, Set<string>>();
  for (const c of list) {
    const n = c.name.toLowerCase();
    headingsOfName.set(n, (headingsOfName.get(n) ?? new Set()).add(c.heading ?? OTHER_HEADING));
  }
  return list.map((c) => ({
    key: c.key,
    header: (headingsOfName.get(c.name.toLowerCase())?.size ?? 0) > 1 ? `${c.name} (${c.heading ?? OTHER_HEADING})` : c.name,
  }));
}

export const classOf = (inv: Pick<BreakdownInvoice, "cls">): string => (inv.cls.trim() === "" || inv.cls.trim() === "—" ? NO_CLASS : inv.cls.trim());

/** The classes the invoices are in, in the order a school reads them, "No class" last: the report's class choice. */
export function breakdownClasses(invoices: readonly BreakdownInvoice[]): string[] {
  return [...new Set(invoices.map(classOf))].sort((a, b) => compareClassNames(a, b, NO_CLASS));
}

function toRow(inv: BreakdownInvoice, mode: BreakdownMode, feeNameOf: ReadonlyMap<string, string>): BreakdownRow {
  const amounts = new Map<string, number>();
  for (const l of inv.lines) {
    const { key } = columnOf(l, mode, feeNameOf);
    amounts.set(key, (amounts.get(key) ?? 0) + l.amount);
  }
  return {
    invoiceId: inv.id,
    admissionNo: inv.admissionNo,
    name: inv.name,
    cls: classOf(inv),
    amounts,
    charges: inv.charges,
    adjustments: inv.adjustments,
    total: inv.total,
    paid: inv.paid,
    balance: Math.max(inv.total - inv.paid, 0),
  };
}

/** A table per class (classes in reading order, "No class" last), learners by name then admission number. `onlyClass` keeps one class. */
export function breakdownGroups(
  invoices: readonly BreakdownInvoice[],
  mode: BreakdownMode,
  feeNameOf: ReadonlyMap<string, string>,
  onlyClass: string | null = null,
): BreakdownGroup[] {
  const byClass = new Map<string, BreakdownRow[]>();
  for (const inv of invoices) {
    const cls = classOf(inv);
    if (onlyClass !== null && cls !== onlyClass) continue;
    byClass.set(cls, [...(byClass.get(cls) ?? []), toRow(inv, mode, feeNameOf)]);
  }
  return [...byClass.entries()]
    .sort(([a], [b]) => compareClassNames(a, b, NO_CLASS))
    .map(([cls, rows]) => ({
      cls,
      rows: [...rows].sort((a, b) => a.name.localeCompare(b.name) || a.admissionNo.localeCompare(b.admissionNo, "en", { numeric: true })),
    }));
}

/**
 * A sum of money as a figure with no currency in front (the currency is named once, in the subtitle): "12,500", "-1,000", "12,500.50" when it
 * has cents. A sheet with a dozen money columns cannot afford "KSh" in every cell, and a spreadsheet reads the plain figure as a number.
 */
export function amountText(minor: number, country: string): string {
  const { currencyDecimals } = countryProfile(country);
  const decimals = minor % 100 !== 0 ? Math.max(currencyDecimals, 2) : currencyDecimals;
  return (minor / 100).toLocaleString("en-KE", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

export const FEE_BREAKDOWN_NOTE =
  "Each fee column is what the learner's invoice for the term charged for that fee. Other charges are those added to an invoice after billing; adjustments are changes made to an invoice's total (a fee taken off an invoice is not in its fee column). The fee columns, other charges and adjustments add up to Total billed. Paid is for the whole invoice: a payment settles an invoice, not a fee, so no paid figure exists per fee. Balance is billed less paid, never below nothing. Class is the learner's class now. Cancelled invoices are left out.";

export function feeBreakdownSpec(input: {
  invoices: readonly BreakdownInvoice[];
  feeNameOf: ReadonlyMap<string, string>;
  mode: BreakdownMode;
  onlyClass: string | null;
  country: string;
  yearLabel: string;
  termLabel: string;
}): ReportSpec<BreakdownRow> {
  const { country, mode, feeNameOf } = input;
  const amt = (m: number) => amountText(m, country);
  const feeCols = breakdownColumns(input.invoices, mode, feeNameOf);
  const groups = breakdownGroups(input.invoices, mode, feeNameOf, input.onlyClass);
  const shown = groups.flatMap((g) => g.rows);
  // the two after-billing columns only when an invoice of the term has one: most terms have neither
  const withCharges = input.invoices.some((i) => i.charges !== 0);
  const withAdjustments = input.invoices.some((i) => i.adjustments !== 0);

  const figure = (key: string, header: string, value: (r: BreakdownRow) => number | undefined) => ({ key, header, value });
  const figures = [
    ...feeCols.map((c) => figure(c.key, c.header, (r) => r.amounts.get(c.key))),
    ...(withCharges ? [figure("charges", "Other charges", (r) => r.charges)] : []),
    ...(withAdjustments ? [figure("adjustments", "Adjustments", (r) => r.adjustments)] : []),
    figure("total", "Total billed", (r) => r.total),
    figure("paid", "Paid", (r) => r.paid),
    figure("balance", "Balance", (r) => r.balance),
  ];
  const columns: ReportColumn<BreakdownRow>[] = [
    { key: "adm", header: "Adm no", text: (r) => r.admissionNo },
    { key: "name", header: "Learner", text: (r) => r.name },
    ...figures.map((f): ReportColumn<BreakdownRow> => ({
      key: f.key,
      header: f.header,
      align: "right",
      text: (r) => {
        const v = f.value(r);
        // a fee the learner was not billed is a blank cell, not a nought: the two mean different things on a breakdown
        return v === undefined ? "" : amt(v);
      },
    })),
  ];
  const sumOf = (rows: readonly BreakdownRow[]) => figures.map((f) => amt(rows.reduce((n, r) => n + (f.value(r) ?? 0), 0)));
  const specGroups: ReportGroup<BreakdownRow>[] = groups.map((g) => ({
    heading: g.cls,
    rows: g.rows,
    totals: ["", countOf(g.rows.length, "learner"), ...sumOf(g.rows)],
  }));
  const currency = countryProfile(country).currencySymbol;
  return {
    title: "Fee breakdown",
    rowNoun: ["learner", "learners"],
    subtitle: [
      `${input.yearLabel} ${input.termLabel}`.trim(),
      input.onlyClass ?? "all classes",
      mode === "category" ? "by fee heading" : "by fee",
      `amounts in ${currency}`,
    ].join(" · "),
    columns,
    groups: specGroups,
    // the sheet writes these as one line ("Total · School fees: 112,500 · ..."): the learner count is in the class lines and above the table
    totals: ["", "", ...sumOf(shown)],
    note: FEE_BREAKDOWN_NOTE,
    dense: true,
    landscape: true,
  };
}

/** What the page says above the table: how many learners are listed and what was billed, paid and is owed in all. */
export function breakdownSummary(groups: readonly BreakdownGroup[]): { learners: number; billed: number; paid: number; balance: number } {
  const rows = groups.flatMap((g) => g.rows);
  return {
    learners: rows.length,
    billed: rows.reduce((n, r) => n + r.total, 0),
    paid: rows.reduce((n, r) => n + r.paid, 0),
    balance: rows.reduce((n, r) => n + r.balance, 0),
  };
}

/** Invoices whose lines, charges and adjustments do not add up to their total (the database forbids it; a non-empty list means a stale read). */
export function invoicesNotAddingUp(invoices: readonly BreakdownInvoice[]): number {
  return invoices.filter((i) => i.lines.reduce((n, l) => n + l.amount, 0) + i.charges + i.adjustments !== i.total).length;
}
