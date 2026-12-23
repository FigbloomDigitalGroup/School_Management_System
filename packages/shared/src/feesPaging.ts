import { apiFetchFeesExtras, apiTermInvoiceRows } from "./api/feesApi";
import { targetYearLabel } from "./levels";
import type { FeeItem, InvoiceStatus } from "./types";
import { type FeesCollection, type OutstandingRow } from "./adminFees";

/**
 * The Fees page at the size of a real school: the term's figures from two
 * amount columns (not every invoice with its learner and class), the
 * collection list one page at a time, and the term's fee items grouped by
 * band instead of 249 rows down the page.
 */

// ---------------------------------------------------------------- fee items by band

export interface FeeBand {
  key: string;
  label: string;
  items: FeeItem[];
  totalCents: number;
}

/** "Grade 1–3", "PP1", "Form 3": the band a year-group item is shown under. Grades go in threes; anything else is its own band. Playgroup comes first. */
export function feeBandOf(item: Pick<FeeItem, "applies_to" | "level" | "form_level">): { key: string; label: string; order: number } {
  if (item.applies_to !== "form_level" || item.form_level == null) {
    return { key: "everyone", label: "Every learner, boarders and day scholars", order: -1 };
  }
  const label = targetYearLabel(item.level, item.form_level);
  if (item.level === "playgroup") return { key: "playgroup", label, order: 0 };
  const grade = /^Grade (\d+)$/.exec(label);
  if (grade) {
    const n = Number(grade[1]);
    const from = Math.floor((n - 1) / 3) * 3 + 1;
    return { key: `grade-${from}`, label: `Grade ${from}–${from + 2}`, order: 100 + from };
  }
  const pp = /^PP(\d+)$/.exec(label);
  if (pp) return { key: `pp-${pp[1]}`, label, order: Number(pp[1]) };
  return { key: `y-${item.level ?? "x"}-${item.form_level}`, label, order: 200 + item.form_level };
}

/** The term's items under their bands, youngest first, with each band's total. */
export function groupFeeItems(items: FeeItem[]): FeeBand[] {
  const by = new Map<string, FeeBand & { order: number }>();
  for (const it of items) {
    const b = feeBandOf(it);
    const g = by.get(b.key) ?? { key: b.key, label: b.label, order: b.order, items: [], totalCents: 0 };
    g.items.push(it);
    g.totalCents += it.amount_cents;
    by.set(b.key, g);
  }
  return [...by.values()].sort((a, b) => a.order - b.order).map(({ order: _o, ...g }) => g);
}

// ---------------------------------------------------------------- figures

export interface InvoiceAmounts {
  id: string;
  student_id: string;
  total_cents: number;
  paid_cents: number;
  status: InvoiceStatus;
  /**
   * The API read already holds the learner, so the largest balances need no second read.
   */
  api?: { studentName: string; cls: string; chargesCents: number };
}

export interface TermFigures {
  invoices: number;
  billed: number;
  collected: number;
  outstanding: number;
  collectedPct: number;
  paid: number;
  partPaid: number;
  nothingPaid: number;
  owing: number;
  overdue: number;
}

export function termFigures(rows: Pick<InvoiceAmounts, "total_cents" | "paid_cents" | "status">[]): TermFigures {
  const billed = rows.reduce((a, r) => a + r.total_cents, 0);
  const collected = rows.reduce((a, r) => a + r.paid_cents, 0);
  const owingRows = rows.filter((r) => r.status !== "paid");
  return {
    invoices: rows.length,
    billed,
    collected,
    outstanding: rows.reduce((a, r) => a + Math.max(r.total_cents - r.paid_cents, 0), 0),
    collectedPct: billed > 0 ? Math.round((collected / billed) * 100) : 0,
    paid: rows.length - owingRows.length,
    partPaid: owingRows.filter((r) => r.paid_cents > 0).length,
    nothingPaid: owingRows.filter((r) => r.paid_cents === 0).length,
    owing: owingRows.length,
    overdue: rows.filter((r) => r.status === "overdue").length,
  };
}

/** Every invoice of the term, only its amounts and status: one light read for the figures and the largest balances. */
export async function fetchTermAmounts(tenantId: string, termId: string): Promise<InvoiceAmounts[]> {
  return (await apiTermInvoiceRows(tenantId, termId)).map((r) => ({
    id: r.id, student_id: r.learnerId, total_cents: r.total, paid_cents: r.paid, status: r.status,
    api: { studentName: r.studentName, cls: r.cls, chargesCents: r.charges },
  }));
}

/** The n largest balances, with names read for those n learners only. */
export async function fetchLargestBalances(amounts: InvoiceAmounts[], n = 10): Promise<OutstandingRow[]> {
  const top = amounts.filter((r) => r.paid_cents < r.total_cents)
    .sort((a, b) => (b.total_cents - b.paid_cents) - (a.total_cents - a.paid_cents)).slice(0, n);
  if (top.length === 0) return [];
  return top.map((t) => ({
    id: t.id, name: t.api?.studentName ?? "Unknown learner", cls: t.api?.cls ?? "—", billed: t.total_cents, charges: t.api?.chargesCents ?? 0, paid: t.paid_cents,
  }));
}

// ---------------------------------------------------------------- the collection list, a page at a time

export type CollectionFilter = "all" | "paid" | "part_paid" | "nothing_paid" | "owing" | "overdue";

export const COLLECTION_FILTERS: { key: CollectionFilter; label: string }[] = [
  { key: "all", label: "All" },
  { key: "owing", label: "Owing" },
  { key: "overdue", label: "Overdue" },
  { key: "part_paid", label: "Part paid" },
  { key: "nothing_paid", label: "Nothing paid" },
  { key: "paid", label: "Paid" },
];

export interface CollectionRow {
  id: string;
  studentName: string;
  admissionNo: string | null;
  cls: string;
  total: number;
  charges: number;
  paid: number;
  dueOn: string | null;
  status: InvoiceStatus;
}

/**
 * One page of the term's invoices, by learner name, with the total that
 * matches. Search covers the learner's name, admission number and class.
 * `cls` keeps one class: the class name exactly as the rows hold it ("—" for
 * learners with no class).
 */
export async function fetchCollectionPage(tenantId: string, termId: string, opts: { filter: CollectionFilter; query?: string; cls?: string | null; offset: number; limit: number }): Promise<{ rows: CollectionRow[]; total: number }> {
  // The API lists a term's invoices, not one page matched on the server: filter, search and page them here.
  const needle = (opts.query ?? "").trim().toLowerCase();
  const cls = opts.cls ?? null;
  const matches = (await apiTermInvoiceRows(tenantId, termId))
    .filter((r) => cls === null || r.cls === cls)
    .filter((r) => {
      if (opts.filter === "paid") return r.status === "paid";
      if (opts.filter === "owing") return r.status !== "paid";
      if (opts.filter === "overdue") return r.status === "overdue";
      if (opts.filter === "part_paid") return r.status !== "paid" && r.paid > 0;
      if (opts.filter === "nothing_paid") return r.status !== "paid" && r.paid === 0;
      return true;
    })
    .filter((r) => !needle || [r.studentName, r.admissionNo, r.cls].some((s) => s?.toLowerCase().includes(needle)))
    .sort((a, b) => a.studentName.localeCompare(b.studentName) || a.id.localeCompare(b.id));
  return { rows: matches.slice(opts.offset, opts.offset + opts.limit).map(({ learnerId: _l, ...row }) => row), total: matches.length };
  // by learner name: PostgREST orders a parent by a to-one embed's column
}

// ---------------------------------------------------------------- proofs, overpayments, payee

/** What fetchFeesCollection reads besides the invoices: proofs to review, overpayments and the school's payee numbers. */
export async function fetchFeesExtras(tenantId: string, termId: string | null): Promise<Pick<FeesCollection, "overpaid" | "pendingProofs" | "school">> {
  return apiFetchFeesExtras(tenantId, termId);
}
