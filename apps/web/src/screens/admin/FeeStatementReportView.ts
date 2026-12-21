import { PAYMENT_METHOD_SHORT, formatMoney, type PaymentMethodValue } from "@figbloom/shared";
import type { ReportColumn, ReportSpec } from "../../lib/reportOutput";
import { balanceText, formatReportDate, schoolDateOf } from "./financeReportText";

/**
 * One learner's fee statement: every invoice and every payment across all terms in date order with a running balance, ending in the closing
 * balance. It is what a school hands a parent. Built only from what the API sent for that learner (their invoices, and the successful payments
 * of each invoice): no balance is worked out except the running one, and the closing balance is checked against the invoices' own balances
 * (a statement that does not add up says so rather than printing a number the office cannot stand behind).
 *
 * An invoice is shown once, at its current total, on the day it was billed (extra charges and adjustments are already in that total). A payment
 * is shown on the day it was completed, at what reached the invoice (`applied`); money that could not be applied is named, not hidden.
 */

export interface StatementLearner {
  name: string;
  admissionNo: string;
  /** The learner's class now, when the account can read it. */
  className: string | null;
}

export interface StatementInvoice {
  id: string;
  /** "2026 Term 2". */
  termLabel: string;
  /** When it was billed (an ISO timestamp). */
  createdAt: string;
  dueOn: string;
  totalMinor: number;
  /** The invoice's own balance, as the API derived it: what the statement's closing balance is checked against. */
  balanceMinor: number;
}

export interface StatementPayment {
  id: string;
  invoiceId: string;
  /** When it was completed (else created): an ISO timestamp. */
  at: string;
  method: string;
  reference: string | null;
  mpesaReceipt: string | null;
  amountMinor: number;
  /** What reached the invoice; null when the API did not say (then the whole amount is taken as applied). */
  appliedMinor: number | null;
  unappliedMinor: number | null;
}

export interface StatementEntry {
  /** YYYY-MM-DD, the school's day. */
  date: string;
  kind: "invoice" | "payment";
  description: string;
  reference: string;
  billed: number;
  paid: number;
  /** Running balance after this line: money owed positive, money in the family's favour negative. */
  balance: number;
}

export const methodLabel = (method: string): string => PAYMENT_METHOD_SHORT[method as PaymentMethodValue] ?? method;

export function statementEntries(input: { invoices: readonly StatementInvoice[]; payments: readonly StatementPayment[]; country: string }): StatementEntry[] {
  const { country } = input;
  const termOf = new Map(input.invoices.map((i) => [i.id, i.termLabel]));
  type Raw = Omit<StatementEntry, "balance"> & { at: string; id: string };
  const raw: Raw[] = [
    ...input.invoices.map((i): Raw => ({
      id: i.id,
      at: i.createdAt,
      date: schoolDateOf(i.createdAt),
      kind: "invoice",
      description: `Fees billed, ${i.termLabel}${i.dueOn ? ` (due ${formatReportDate(i.dueOn)})` : ""}`,
      reference: "",
      billed: i.totalMinor,
      paid: 0,
    })),
    ...input.payments.map((p): Raw => {
      const applied = p.appliedMinor ?? p.amountMinor;
      const held = p.unappliedMinor ?? 0;
      const term = termOf.get(p.invoiceId);
      return {
        id: p.id,
        at: p.at,
        date: schoolDateOf(p.at),
        kind: "payment",
        description: `Payment, ${methodLabel(p.method)}${term ? `, ${term}` : ""}${held > 0 ? ` (${formatMoney(held, country)} received above the balance is held, not applied)` : ""}`,
        reference: (p.method === "mpesa" ? p.mpesaReceipt ?? p.reference : p.reference ?? p.mpesaReceipt) ?? "",
        billed: 0,
        paid: applied,
      };
    }),
  ];
  // by day; on one day the invoice comes before the payment made against it; then the moment, then the id so the order never shifts
  raw.sort((a, b) => a.date.localeCompare(b.date) || (a.kind === b.kind ? 0 : a.kind === "invoice" ? -1 : 1) || a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  let balance = 0;
  return raw.map(({ at: _at, id: _id, ...e }) => {
    balance += e.billed - e.paid;
    return { ...e, balance };
  });
}

export interface StatementTotals {
  billed: number;
  paid: number;
  closing: number;
}

export function statementTotals(entries: readonly StatementEntry[]): StatementTotals {
  const billed = entries.reduce((n, e) => n + e.billed, 0);
  const paid = entries.reduce((n, e) => n + e.paid, 0);
  return { billed, paid, closing: billed - paid };
}

export function statementNote(input: {
  invoices: readonly StatementInvoice[];
  entries: readonly StatementEntry[];
  voidedInvoices: number;
  country: string;
}): string {
  const { country } = input;
  const parts = [
    "Each invoice is shown once, at its total now, on the day it was billed. Only payments that went through are listed; attempts that failed, timed out or were cancelled are not. A balance shown as credit is money paid above what was owed.",
  ];
  if (input.voidedInvoices > 0) parts.push(`${input.voidedInvoices} cancelled ${input.voidedInvoices === 1 ? "invoice is" : "invoices are"} left out.`);
  const closing = statementTotals(input.entries).closing;
  const invoiceBalances = input.invoices.reduce((n, i) => n + i.balanceMinor, 0);
  if (input.entries.length > 0 && closing !== invoiceBalances) {
    parts.push(
      `CHECK BEFORE HANDING OUT: this statement adds up to ${balanceText(closing, country)}, but the balances of the invoices themselves add up to ${balanceText(invoiceBalances, country)}. Ask the office to look at it.`,
    );
  }
  return parts.join(" ");
}

export function feeStatementSpec(input: {
  learner: StatementLearner;
  invoices: readonly StatementInvoice[];
  payments: readonly StatementPayment[];
  voidedInvoices: number;
  country: string;
}): ReportSpec<StatementEntry> {
  const { country } = input;
  const money = (m: number) => formatMoney(m, country);
  const entries = statementEntries({ invoices: input.invoices, payments: input.payments, country });
  const t = statementTotals(entries);
  const columns: ReportColumn<StatementEntry>[] = [
    { key: "date", header: "Date", text: (e) => formatReportDate(e.date) },
    { key: "what", header: "Details", text: (e) => e.description },
    { key: "ref", header: "Reference", text: (e) => e.reference },
    { key: "billed", header: "Billed", align: "right", text: (e) => (e.billed > 0 ? money(e.billed) : "") },
    { key: "paid", header: "Paid", align: "right", text: (e) => (e.paid > 0 ? money(e.paid) : "") },
    { key: "balance", header: "Balance", align: "right", text: (e) => balanceText(e.balance, country) },
  ];
  const l = input.learner;
  return {
    title: "Fee statement",
    subtitle: [l.name, `Adm no ${l.admissionNo}`, l.className].filter((s): s is string => !!s && s.trim() !== "").join(" · "),
    columns,
    groups: [{ rows: entries, totals: ["", "Closing balance", "", money(t.billed), money(t.paid), balanceText(t.closing, country)] }],
    note: statementNote({ invoices: input.invoices, entries, voidedInvoices: input.voidedInvoices, country }),
  };
}
