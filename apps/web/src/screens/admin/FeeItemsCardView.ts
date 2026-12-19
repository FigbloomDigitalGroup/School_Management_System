import type { ApiFee, FeeItem } from "@figbloom/shared";

/**
 * The Fees page's "fee items" card, on the API build: which of the term's fee items count towards what a learner pays EVERY TERM.
 *
 * The card used to add up every item of the term. With the fee structure that is no longer a learner's bill: a once-a-year fee is billed in one
 * term only, a new-comers-only fee once to a learner marked as a new admission, an optional fee only to the learners who chose it, an activity fee
 * only to the members of its activity and a transport fee at the price of the rider's fare band (its item carries 0). So the card sums the regular
 * fees only (a fixed amount, every term, to everyone it is aimed at: the same rule as the Fee structure sheet's "every learner" row) and names
 * what it leaves out, so the figure cannot be mistaken for an invoice. The Bill learners preview is the place for what a term will really bill.
 */

/** Why a fee is not in the regular totals. When more than one applies, the first of these is named. */
export type LeftOutReason = "transport" | "activity" | "optional" | "new_comers" | "yearly";

export const LEFT_OUT_ORDER: readonly LeftOutReason[] = ["new_comers", "yearly", "optional", "activity", "transport"];

const LEFT_OUT_LABEL: Record<LeftOutReason, string> = {
  new_comers: "new comers only",
  yearly: "once a year",
  optional: "optional",
  activity: "billed to the members of its activity",
  transport: "priced by route band",
};

/** Null for a regular fee: a fixed amount, billed every term, not optional, not for new comers only. */
export function leftOutReason(fee: Pick<ApiFee, "source" | "frequency" | "optional" | "new_learners_only">): LeftOutReason | null {
  if (fee.source === "transport") return "transport";
  if (fee.source === "activity") return "activity";
  if (fee.optional) return "optional";
  if (fee.new_learners_only) return "new_comers";
  if (fee.frequency === "year") return "yearly";
  return null;
}

export interface LeftOutGroup {
  reason: LeftOutReason;
  label: string;
  /** Item names, once each, in alphabetical order. */
  names: string[];
}

export interface TermItemSplit {
  /** The items a learner pays every term, to be added up. */
  regular: FeeItem[];
  /** What the totals leave out, in a fixed order; empty when every item is regular. */
  leftOut: LeftOutGroup[];
}

/**
 * Splits the term's items by the fee each belongs to (the fee's item ids are the term's item ids). An item whose fee is not in `fees` cannot be
 * told apart, so it stays regular: every item has a fee, so that is only a fee list read between two changes.
 */
export function splitTermItems(items: readonly FeeItem[], fees: readonly ApiFee[]): TermItemSplit {
  const feeOfItem = new Map<string, ApiFee>();
  for (const fee of fees) for (const it of fee.items) feeOfItem.set(it.id, fee);

  const regular: FeeItem[] = [];
  const names = new Map<LeftOutReason, Set<string>>();
  for (const item of items) {
    const fee = feeOfItem.get(item.id);
    const reason = fee ? leftOutReason(fee) : null;
    if (reason === null) { regular.push(item); continue; }
    const set = names.get(reason) ?? new Set<string>();
    set.add(item.name);
    names.set(reason, set);
  }
  const leftOut = LEFT_OUT_ORDER.filter((r) => names.has(r)).map((reason) => ({
    reason, label: LEFT_OUT_LABEL[reason], names: [...names.get(reason)!].sort((a, b) => a.localeCompare(b)),
  }));
  return { regular, leftOut };
}

/** "Not in these totals: Admission, Interview (new comers only); Diary, Maintenance (once a year)." Empty when nothing is left out. */
export function leftOutNote(groups: readonly LeftOutGroup[]): string {
  if (groups.length === 0) return "";
  return `Not in these totals: ${groups.map((g) => `${g.names.join(", ")} (${g.label})`).join("; ")}.`;
}

/** The title over the year-group table: plain when the table adds up every item, "regular fees" when some are left out. */
export const totalsHeading = (leftOutAny: boolean): string => (leftOutAny ? "What each year group pays each term, regular fees" : "What each year group pays in total");

/** Said under the card when the fee details could not be read: the items are listed, but nothing is added up that might be wrong. */
export const TOTALS_UNKNOWN_NOTE = "Could not read which fees are optional, once a year or for new comers, so no totals are shown. Open Fee structure for the full sheet.";

/** Said in place of "no fee items" when the term has items but none of them is a regular fee. */
export const NO_REGULAR_FEES_NOTE = "Every fee this term is optional, once a year, for new comers only or priced separately, so there is no every-term total.";
