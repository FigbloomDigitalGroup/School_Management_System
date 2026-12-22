import { DEFAULT_SCHOOL_TIME_ZONE, formatMoney, today } from "@figbloom/shared";

/**
 * Small text helpers the three finance reports share (fee balances, learner statement, collections). Pure, so they are tested
 * (financeReportText.test.ts) and the reports' views stay about the reports.
 */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-03-12" as "12 Mar 2026" (the year is shown: a statement and a payments list cross terms and years). Anything else is returned as it came. */
export function formatReportDate(dateOnly: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec((dateOnly ?? "").trim());
  if (!m) return (dateOnly ?? "").trim();
  const month = MONTHS[Number(m[2]) - 1];
  return month ? `${Number(m[3])} ${month} ${m[1]}` : m[0];
}

/** The calendar day, in the school's own time zone, of a moment the API gave (an ISO timestamp), as YYYY-MM-DD. "" when it is not a moment. */
export function schoolDateOf(iso: string | null | undefined): string {
  if (!iso) return "";
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  return today(DEFAULT_SCHOOL_TIME_ZONE, at);
}

/** A balance a family reads: what is owed as money, money held in their favour as "KSh 500 credit". */
export function balanceText(minor: number, country: string): string {
  return minor < 0 ? `${formatMoney(-minor, country)} credit` : formatMoney(minor, country);
}

/** A count with its noun: "1 learner", "12 learners". */
export function countOf(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

/** Class names in the order a school reads them ("Grade 2" before "Grade 10"); a learner with no class comes last. */
export function compareClassNames(a: string, b: string, noClass: string): number {
  if (a === b) return 0;
  if (a === noClass) return 1;
  if (b === noClass) return -1;
  return a.localeCompare(b, "en", { numeric: true, sensitivity: "base" });
}

/** A date input's value as a real calendar day (YYYY-MM-DD), or null while it is empty or not a day. */
export function readDay(value: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]) ? value.trim() : null;
}

/** The day `n` days from a YYYY-MM-DD day (negative for earlier), as YYYY-MM-DD. */
export function addDays(day: string, n: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return day;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + n)).toISOString().slice(0, 10);
}

/** What the office reads as a payment's reference: an M-Pesa payment's receipt code, else the slip, cheque or receipt-book number. */
export function paymentReference(p: { method: string; reference: string | null; mpesaReceipt: string | null }): string {
  return (p.method === "mpesa" ? p.mpesaReceipt ?? p.reference : p.reference ?? p.mpesaReceipt) ?? "";
}
