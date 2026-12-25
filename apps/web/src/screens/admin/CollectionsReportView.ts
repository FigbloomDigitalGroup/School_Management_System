import { PAYMENT_METHOD_SHORT, formatMoney, type PaymentMethodValue } from "@figbloom/shared";
import type { ReportColumn, ReportSpec } from "../../lib/reportOutput";
import { addDays, countOf, formatReportDate, paymentReference, schoolDateOf } from "./financeReportText";

/**
 * Collections: the money received between two days. Built from the payments that went through (status "success", the only ones the invoices
 * count as paid), each filed on the school's day it was completed. Two sheets come from the same payments, so their totals cannot disagree:
 * a day-by-method summary (the cash-up sheet) and the list of every payment, grouped by day with a total for each day.
 *
 * The amount is what was received (`amount_minor`). It is the amount that reached the invoice except in the rare case where part of a payment
 * could not be applied; that part is counted as received here and named in the note, so the report never shows less cash than came in.
 */

/** The two days as typed, or as another page's link names them (Income and expenditure opens this one on its own days). Null: not picked. */
export interface PickedDays {
  from: string | null;
  to: string | null;
}
export const NO_DAYS: PickedDays = { from: null, to: null };
export const daysFrom = (params: URLSearchParams): PickedDays => ({ from: params.get("from"), to: params.get("to") });
export const daysParams = (days: PickedDays): URLSearchParams =>
  new URLSearchParams(Object.entries(days).filter((d): d is [string, string] => d[1] !== null));

export interface ReceivedPayment {
  id: string;
  invoiceId: string;
  /** When it was completed (else created): an ISO timestamp. */
  at: string;
  method: string;
  reference: string | null;
  mpesaReceipt: string | null;
  amountMinor: number;
  unappliedMinor: number | null;
}

export interface Payer {
  name: string;
  admissionNo: string;
}

export interface PaymentLine {
  id: string;
  /** YYYY-MM-DD, the school's day. */
  date: string;
  at: string;
  learner: string;
  admissionNo: string;
  method: string;
  reference: string;
  amountMinor: number;
}

export interface DayRow {
  date: string;
  count: number;
  byMethod: Record<string, number>;
  total: number;
}

export interface CollectionsView {
  from: string;
  to: string;
  lines: PaymentLine[];
  days: DayRow[];
  /** The method columns: cash, M-Pesa, bank, cheque first, then any other the API sends. Only methods that were used. */
  methods: string[];
  methodTotals: Record<string, { count: number; amount: number }>;
  count: number;
  total: number;
  /** Money received that could not be applied to an invoice (included in the totals). */
  heldMinor: number;
  /** Payments whose learner could not be named. */
  unnamed: number;
}

export const UNKNOWN_LEARNER = "Unknown learner";
const METHOD_ORDER = ["cash", "mpesa", "bank", "cheque"];
export const methodName = (method: string): string => PAYMENT_METHOD_SHORT[method as PaymentMethodValue] ?? method;

/**
 * Whether a page of payments (newest first, by when they were created) is old enough that nothing further down can fall in the range: every one
 * was created more than a day before it starts. The day of grace is for a payment that was started late on one day and completed after midnight;
 * M-Pesa confirmations arrive within minutes, so a day is far more than needed.
 */
export function pageIsBeforeRange(createdAts: readonly string[], from: string): boolean {
  if (createdAts.length === 0) return true;
  const earliestNeeded = addDays(from, -1);
  return createdAts.every((c) => {
    const day = schoolDateOf(c);
    return day !== "" && day < earliestNeeded;
  });
}

export function collectionsView(input: {
  payments: readonly ReceivedPayment[];
  /** Who an invoice is for, by invoice id. */
  payerByInvoice: ReadonlyMap<string, Payer>;
  from: string;
  to: string;
}): CollectionsView {
  const lines: PaymentLine[] = [];
  let heldMinor = 0;
  for (const p of input.payments) {
    const date = schoolDateOf(p.at);
    if (date === "" || date < input.from || date > input.to) continue;
    const payer = input.payerByInvoice.get(p.invoiceId);
    heldMinor += p.unappliedMinor ?? 0;
    lines.push({
      id: p.id,
      date,
      at: p.at,
      learner: payer?.name ?? UNKNOWN_LEARNER,
      admissionNo: payer?.admissionNo ?? "",
      method: p.method,
      reference: paymentReference(p),
      amountMinor: p.amountMinor,
    });
  }
  lines.sort((a, b) => a.date.localeCompare(b.date) || a.at.localeCompare(b.at) || a.id.localeCompare(b.id));

  const dayMap = new Map<string, DayRow>();
  const methodTotals: CollectionsView["methodTotals"] = {};
  for (const l of lines) {
    const d = dayMap.get(l.date) ?? { date: l.date, count: 0, byMethod: {}, total: 0 };
    d.count += 1;
    d.total += l.amountMinor;
    d.byMethod[l.method] = (d.byMethod[l.method] ?? 0) + l.amountMinor;
    dayMap.set(l.date, d);
    const t = methodTotals[l.method] ?? { count: 0, amount: 0 };
    t.count += 1;
    t.amount += l.amountMinor;
    methodTotals[l.method] = t;
  }
  const used = Object.keys(methodTotals);
  const methods = [...METHOD_ORDER.filter((m) => used.includes(m)), ...used.filter((m) => !METHOD_ORDER.includes(m)).sort()];
  return {
    from: input.from,
    to: input.to,
    lines,
    days: [...dayMap.values()].sort((a, b) => a.date.localeCompare(b.date)),
    methods,
    methodTotals,
    count: lines.length,
    total: lines.reduce((n, l) => n + l.amountMinor, 0),
    heldMinor,
    unnamed: lines.filter((l) => l.learner === UNKNOWN_LEARNER).length,
  };
}

const rangeText = (v: Pick<CollectionsView, "from" | "to">) => (v.from === v.to ? formatReportDate(v.from) : `${formatReportDate(v.from)} to ${formatReportDate(v.to)}`);

/** What was counted, said once for the foot of both sheets. */
export function collectionsNote(v: CollectionsView, country: string): string {
  const parts = [
    "Counts payments that went through (confirmed), on the day they were completed. Payments still waiting, or that failed, timed out or were cancelled, are not counted. Amount is the money received.",
  ];
  if (v.heldMinor > 0) parts.push(`${formatMoney(v.heldMinor, country)} of it could not be applied to an invoice and is held; it is counted here as received.`);
  if (v.unnamed > 0) parts.push(`${countOf(v.unnamed, "payment")} could not be matched to a learner this account can read.`);
  return parts.join(" ");
}

/** "Cash KSh 1,000 (3 payments) · M-Pesa KSh 5,000 (12 payments)". */
export function methodBreakdown(v: CollectionsView, country: string): string {
  return v.methods.map((m) => `${methodName(m)} ${formatMoney(v.methodTotals[m]!.amount, country)} (${countOf(v.methodTotals[m]!.count, "payment")})`).join(" · ");
}

export function collectionsSummarySpec(v: CollectionsView, country: string): ReportSpec<DayRow> {
  const money = (m: number) => formatMoney(m, country);
  const columns: ReportColumn<DayRow>[] = [
    { key: "date", header: "Date", text: (d) => formatReportDate(d.date) },
    { key: "count", header: "Payments", align: "right", text: (d) => String(d.count) },
    ...v.methods.map((m): ReportColumn<DayRow> => ({ key: `m-${m}`, header: methodName(m), align: "right", text: (d) => (d.byMethod[m] ? money(d.byMethod[m]!) : "") })),
    { key: "total", header: "Total", align: "right", text: (d) => money(d.total) },
  ];
  const breakdown = methodBreakdown(v, country);
  return {
    title: "Collections by day",
    subtitle: `${rangeText(v)} · ${countOf(v.count, "payment")}`,
    columns,
    groups: [{
      rows: v.days,
      totals: ["Total", String(v.count), ...v.methods.map((m) => money(v.methodTotals[m]!.amount)), money(v.total)],
    }],
    note: `${breakdown ? `By method: ${breakdown}. ` : ""}${collectionsNote(v, country)}`,
  };
}

export function paymentsListSpec(v: CollectionsView, country: string): ReportSpec<PaymentLine> {
  const money = (m: number) => formatMoney(m, country);
  const columns: ReportColumn<PaymentLine>[] = [
    { key: "adm", header: "Adm no", text: (l) => l.admissionNo },
    { key: "learner", header: "Learner", text: (l) => l.learner },
    { key: "method", header: "Method", text: (l) => methodName(l.method) },
    { key: "ref", header: "Reference", text: (l) => l.reference },
    { key: "amount", header: "Amount", align: "right", text: (l) => money(l.amountMinor) },
  ];
  const byDay = new Map<string, PaymentLine[]>();
  for (const l of v.lines) byDay.set(l.date, [...(byDay.get(l.date) ?? []), l]);
  return {
    title: "Payments received",
    rowNoun: ["payment", "payments"],
    subtitle: `${rangeText(v)} · ${countOf(v.count, "payment")}`,
    columns,
    groups: [...byDay.entries()].map(([date, rows]) => ({
      heading: formatReportDate(date),
      rows,
      totals: ["", countOf(rows.length, "payment"), "", "Day total", money(rows.reduce((n, r) => n + r.amountMinor, 0))],
    })),
    totals: ["", "", "", "", money(v.total)],
    note: collectionsNote(v, country),
  };
}
