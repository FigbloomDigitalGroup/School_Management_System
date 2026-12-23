import { formatMoney, type CollectionRow } from "@figbloom/shared";
import type { ReportColumn, ReportGroup, ReportSpec } from "../../lib/reportOutput";
import { compareClassNames, countOf, formatReportDate } from "./financeReportText";

/**
 * Fee balances (arrears) for one term: every invoice of the term, a table per class, the largest balance first, with the class's totals and
 * the grand total. It is built from the SAME rows the Fees page lists (fetchCollectionPage: billed, paid, due date and status as the API
 * derived them), and the balance is the Fees page's own: billed less paid, never below nothing. Nothing here decides what "overdue" means:
 * the status is the one the API sent. One row per invoice (a learner has one invoice a term).
 */

export const NO_CLASS = "No class";

export interface BalanceRow {
  /** The invoice the row is: a learner's name on the screen opens it. */
  invoiceId: string;
  admissionNo: string;
  name: string;
  /** The class the row is listed under ("No class" for none). */
  cls: string;
  billed: number;
  paid: number;
  /** Billed less paid, never negative (as the Fees page's Balance column). */
  balance: number;
  /** Paid above billed: kept out of the balance and said in the status. */
  overpaid: number;
  dueOn: string | null;
  status: CollectionRow["status"];
}

export const balanceOf = (r: Pick<CollectionRow, "total" | "paid">): number => Math.max(r.total - r.paid, 0);

/** The Fees page's words for where an invoice stands, plus an overpayment when there is one. */
export function statusLabel(r: Pick<BalanceRow, "status" | "paid" | "billed" | "overpaid">, country: string): string {
  if (r.status === "paid") return r.overpaid > 0 ? `Paid · overpaid by ${formatMoney(r.overpaid, country)}` : "Paid";
  if (r.status === "overdue") return r.paid > 0 ? "Overdue · part paid" : "Overdue";
  return r.paid > 0 ? "Part paid" : "Nothing paid";
}

/** The class an invoice is listed under: its learner's class now, "No class" for none. */
export const balanceClassOf = (r: Pick<CollectionRow, "cls">): string => (r.cls.trim() === "" || r.cls === "—" ? NO_CLASS : r.cls);

function toRow(r: CollectionRow): BalanceRow {
  return {
    invoiceId: r.id,
    admissionNo: r.admissionNo ?? "",
    name: r.studentName,
    cls: balanceClassOf(r),
    billed: r.total,
    paid: r.paid,
    balance: balanceOf(r),
    overpaid: Math.max(r.paid - r.total, 0),
    dueOn: r.dueOn,
    status: r.status,
  };
}

/** Largest balance first; learners with the same balance by name, then by admission number so the order never shifts between prints. */
const bySize = (a: BalanceRow, b: BalanceRow) => b.balance - a.balance || a.name.localeCompare(b.name) || a.admissionNo.localeCompare(b.admissionNo);

export interface BalanceGroup {
  cls: string;
  rows: BalanceRow[];
  billed: number;
  paid: number;
  balance: number;
}

/**
 * The invoices as one group per class (classes in the order a school reads them), each largest balance first. `onlyOwing` leaves out those with
 * nothing to pay; `onlyClass` keeps one class (as balanceClassOf names it).
 */
export function balanceGroups(rows: readonly CollectionRow[], onlyOwing: boolean, onlyClass: string | null = null): BalanceGroup[] {
  const byClass = new Map<string, BalanceRow[]>();
  for (const r of rows) {
    const row = toRow(r);
    if (onlyOwing && row.balance <= 0) continue;
    if (onlyClass !== null && row.cls !== onlyClass) continue;
    byClass.set(row.cls, [...(byClass.get(row.cls) ?? []), row]);
  }
  return [...byClass.entries()]
    .sort(([a], [b]) => compareClassNames(a, b, NO_CLASS))
    .map(([cls, list]) => {
      const sorted = [...list].sort(bySize);
      return {
        cls,
        rows: sorted,
        billed: sorted.reduce((n, r) => n + r.billed, 0),
        paid: sorted.reduce((n, r) => n + r.paid, 0),
        balance: sorted.reduce((n, r) => n + r.balance, 0),
      };
    });
}

/** What the page says above the table: how many invoices there are, how many owe, and what is owed in all. */
export function balancesSummary(rows: readonly CollectionRow[]): { invoices: number; owing: number; outstanding: number } {
  return {
    invoices: rows.length,
    owing: rows.filter((r) => balanceOf(r) > 0).length,
    outstanding: rows.reduce((n, r) => n + balanceOf(r), 0),
  };
}

export const FEE_BALANCES_NOTE =
  "Billed, paid and balance are for the term's invoice only, as on the Fees page. The balance is billed less paid and is never below nothing: an overpayment is named under Status, not taken off another learner's balance. Class is the learner's class now. Learners not on the active roll, or whose names this account cannot read, show as Unknown learner.";

export function feeBalancesSpec(input: {
  rows: readonly CollectionRow[];
  onlyOwing: boolean;
  /** One class (as balanceClassOf names it), or null for every class. */
  onlyClass?: string | null;
  country: string;
  yearLabel: string;
  termLabel: string;
}): ReportSpec<BalanceRow> {
  const { country } = input;
  const money = (m: number) => formatMoney(m, country);
  const columns: ReportColumn<BalanceRow>[] = [
    { key: "adm", header: "Adm no", text: (r) => r.admissionNo },
    { key: "name", header: "Learner", text: (r) => r.name },
    { key: "billed", header: "Billed", align: "right", text: (r) => money(r.billed) },
    { key: "paid", header: "Paid", align: "right", text: (r) => money(r.paid) },
    { key: "balance", header: "Balance", align: "right", text: (r) => money(r.balance) },
    { key: "due", header: "Due", text: (r) => formatReportDate(r.dueOn) },
    { key: "status", header: "Status", text: (r) => statusLabel(r, country) },
  ];
  const groups = balanceGroups(input.rows, input.onlyOwing, input.onlyClass ?? null);
  const specGroups: ReportGroup<BalanceRow>[] = groups.map((g) => ({
    heading: g.cls,
    rows: g.rows,
    totals: ["", countOf(g.rows.length, "learner"), money(g.billed), money(g.paid), money(g.balance), "", ""],
  }));
  const billed = groups.reduce((n, g) => n + g.billed, 0);
  const paid = groups.reduce((n, g) => n + g.paid, 0);
  const balance = groups.reduce((n, g) => n + g.balance, 0);
  return {
    title: "Fee balances",
    rowNoun: ["learner", "learners"],
    subtitle: `${input.yearLabel} ${input.termLabel}${input.onlyClass ? ` · ${input.onlyClass}` : ""}${input.onlyOwing ? " · learners who owe" : " · all learners billed"}`.trim(),
    columns,
    groups: specGroups,
    totals: ["", "", money(billed), money(paid), money(balance), "", ""],
    note: FEE_BALANCES_NOTE,
  };
}
