import type { ApiFeeStructureReport } from "@figbloom/shared";

/**
 * The logic of the Billed per fee report (FeeStructureReport.tsx), free of React so it can be tested on its own. The report is the server's
 * (`GET /reports/fee-structure?term_id=`, read from the term's live invoice lines): per heading and per fee, the learners billed and the
 * billed total. This file only orders, matches and words it; no figure is worked out here. Amounts are minor units (cents).
 */

/** Said on the screen, once: the figures are what was billed, because a payment settles an invoice and not a single fee line. */
export const BILLED_NOTE = "This shows what was billed. A payment settles an invoice, not a single fee line, so there is no paid figure for a fee.";

export interface ReportFeeRow {
  feeId: string;
  name: string;
  learners: number;
  totalMinor: number;
}

export interface ReportSection {
  key: string;
  title: string;
  /** Null (and the total) only for a heading the report's by-heading list did not carry: its fees are shown, no figure is made up. */
  learners: number | null;
  totalMinor: number | null;
  fees: ReportFeeRow[];
}

export interface ReportView {
  /** Learners with a live invoice for the term that has at least one fee line. */
  learnersBilled: number;
  totalMinor: number;
  sections: ReportSection[];
  /** Nothing was billed for the term: no learner has a fee line. */
  empty: boolean;
}

const OTHER = "Other";

/** A heading is its order and its name together, as the lines were billed: a rename does not rewrite an old invoice. */
const keyOf = (name: string | null, order: number) => (name === null ? "other" : `${order}:${name}`);

/**
 * The report as the screen shows it: a section per heading in the school's order (the order on the lines), the heading-less group
 * ("Other") last, each with its fees by name. A fee is put under the heading its lines were billed under.
 */
export function reportView(report: ApiFeeStructureReport): ReportView {
  const sections = new Map<string, ReportSection & { order: number; other: boolean }>();
  for (const c of report.by_category) {
    const key = keyOf(c.category_name, c.category_order);
    sections.set(key, { key, title: c.category_name ?? OTHER, learners: c.learners, totalMinor: c.total_minor, fees: [], order: c.category_order, other: c.category_name === null });
  }
  for (const f of report.by_fee) {
    const key = keyOf(f.category_name, f.category_order);
    const section = sections.get(key) ?? { key, title: f.category_name ?? OTHER, learners: null, totalMinor: null, fees: [], order: f.category_order, other: f.category_name === null };
    section.fees.push({ feeId: f.fee_id, name: f.name, learners: f.learners, totalMinor: f.total_minor });
    sections.set(key, section);
  }
  const ordered = [...sections.values()]
    .sort((a, b) => Number(a.other) - Number(b.other) || a.order - b.order || a.title.localeCompare(b.title))
    .map((s): ReportSection => ({
      key: s.key, title: s.title, learners: s.learners, totalMinor: s.totalMinor,
      fees: [...s.fees].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.feeId.localeCompare(b.feeId)),
    }));
  return { learnersBilled: report.learners_billed, totalMinor: report.total_minor, sections: ordered, empty: report.learners_billed === 0 && ordered.length === 0 };
}

/** The line under the heading of the figures: who and how much, or that nothing was billed. */
export function reportSummary(view: Pick<ReportView, "learnersBilled" | "empty">, termLabel: string): string {
  if (view.empty) return `Nobody has been billed for ${termLabel} yet.`;
  const n = view.learnersBilled;
  return `${n.toLocaleString()} learner${n === 1 ? "" : "s"} billed for ${termLabel}.`;
}
