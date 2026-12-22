import type { ApiMissedFeesPreview, ApiMissedFeesRun } from "@figbloom/shared";

/**
 * The logic of the "Add missed fees" window (MissedFees.tsx), free of React so it can be tested on its own. Every figure is the server's:
 * `GET /terms/{termId}/missed-fees-preview` runs the billing planner for the learners billing skips (they already have the term's invoice)
 * and says what their invoices are missing; the window only lists, orders and words it. Amounts are minor units (cents).
 */

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** One fee the school can tick: a fee that is missing from at least one invoice, with how many and how much. */
export interface MissedFeeChoice {
  feeId: string;
  name: string;
  /** The fee's heading on the fee sheet; null = no heading ("Other"). */
  heading: string | null;
  learners: number;
  totalMinor: number;
}

/** The fees to choose from, in the server's order (heading order, then name). */
export function feeChoices(preview: Pick<ApiMissedFeesPreview, "by_fee">): MissedFeeChoice[] {
  return preview.by_fee.map((f) => ({ feeId: f.fee_id, name: f.name, heading: f.category_name, learners: f.learners, totalMinor: f.total_minor }));
}

/** A tick list's next state: the fee added or taken away. A new Set, so React sees the change. */
export function toggled(picked: ReadonlySet<string>, feeId: string, on: boolean): Set<string> {
  const next = new Set(picked);
  if (on) next.add(feeId);
  else next.delete(feeId);
  return next;
}

/** The ticked fees as the request sends them: only fees still offered, in the offered order (so the same choice always asks the same thing). */
export function pickedIds(choices: readonly MissedFeeChoice[], picked: ReadonlySet<string>): string[] {
  return choices.filter((c) => picked.has(c.feeId)).map((c) => c.feeId);
}

export type MissedState =
  /** Nothing is missing from any invoice. */
  | "nothing"
  /** Something is missing; no fee is ticked yet. */
  | "choose"
  /** A line the run would add cannot be priced: the run would be refused. */
  | "problems"
  /** Ready to add. */
  | "ready";

export function missedState(full: Pick<ApiMissedFeesPreview, "by_fee">, picked: readonly string[], selection: Pick<ApiMissedFeesPreview, "invoices" | "problems"> | null): MissedState {
  if (full.by_fee.length === 0) return "nothing";
  if (picked.length === 0 || !selection) return "choose";
  if (selection.problems.length > 0) return "problems";
  return selection.invoices > 0 ? "ready" : "nothing";
}

/** The button: what pressing it adds. */
export function addButtonLabel(lines: number, invoices: number, saving: boolean): string {
  if (saving) return "Adding…";
  if (lines === 0) return "Add fees";
  return `Add ${plural(lines, "fee")} to ${plural(invoices, "invoice")}`;
}

/** The first line of the summary of what the ticked fees add. */
export function willAddLine(s: Pick<ApiMissedFeesPreview, "lines" | "invoices">): string {
  return `${plural(s.lines, "fee")} will be added to ${plural(s.invoices, "invoice")}`;
}

/** Invoices that already have money paid on them: their balance goes up, and nothing paid moves. Null when none. */
export function paidNote(paidInvoices: number): string | null {
  if (paidInvoices === 0) return null;
  return `${plural(paidInvoices, "of these invoices", "of these invoices")} already ${paidInvoices === 1 ? "has" : "have"} money paid on ${paidInvoices === 1 ? "it" : "them"}: the balance goes up, and what was paid stays as it is.`;
}

/** New comers charged a one-off fee have their "new admission" tick cleared, as billing does. Null when none. */
export function newComersNote(n: number): string | null {
  if (n === 0) return null;
  return `${plural(n, "new comer")} will be charged a one-off fee; their "new admission" tick is cleared afterwards, as billing does.`;
}

/** Learners with no invoice for the term: billing's business, not this window's. Null when none. */
export function notBilledNote(n: number): string | null {
  if (n === 0) return null;
  return `${plural(n, "learner")} ${n === 1 ? "has" : "have"} no invoice for this term yet. Bill learners creates ${n === 1 ? "it" : "theirs"}, with every fee.`;
}

/**
 * Lines left out because the invoice already carries a fee of the same name: the mark of a class or day/boarding change after billing,
 * where adding would bill one thing twice. Null when none.
 */
export function sameNameNote(n: number): string | null {
  if (n === 0) return null;
  return `Not added: ${plural(n, "fee")} whose name is already on the learner's invoice (their class or day/boarding status may have changed since billing). If one of them should pay a different amount, change the total on their invoice.`;
}

/** Why the button is off while the server lists a problem. */
export function blockedReason(problems: number): string {
  return problems === 1 ? "Fix this before adding the fees:" : `Fix these ${problems.toLocaleString("en-US")} things before adding the fees:`;
}

/** The toast after a run. */
export function doneMessage(run: Pick<ApiMissedFeesRun, "lines_added" | "invoices_changed" | "total_minor" | "paid_invoices_changed">, termName: string, money: (minor: number) => string): string {
  if (run.lines_added === 0) return `Nothing was added: the invoices for ${termName} already have these fees.`;
  const paid = run.paid_invoices_changed > 0 ? ` ${plural(run.paid_invoices_changed, "of them was", "of them were")} already paid in part or in full; the balance went up.` : "";
  return `Added ${plural(run.lines_added, "fee")} to ${plural(run.invoices_changed, "invoice")} for ${termName} (${money(run.total_minor)}).${paid}`;
}

/** One learner row of the table: who, and what is added to their invoice. */
export interface MissedLearnerRow {
  key: string;
  name: string;
  className: string;
  fees: string;
  totalMinor: number;
  paidMinor: number;
}

export function learnerRows(s: Pick<ApiMissedFeesPreview, "learners">): MissedLearnerRow[] {
  return s.learners.map((l) => ({
    key: l.learner_id,
    name: l.full_name,
    className: l.class_name ?? "No class",
    fees: l.lines.map((x) => x.name).join(", "),
    totalMinor: l.total_minor,
    paidMinor: l.paid_minor,
  }));
}

/** Learners the table leaves out (one learner per invoice; the totals above count them all). Null when none. */
export function moreLearnersNote(invoices: number, shown: number): string | null {
  const hidden = invoices - shown;
  if (hidden <= 0) return null;
  return `and ${plural(hidden, "more learner")} (the totals above count everyone).`;
}
