import { mayOpenAdminPage, parseShillings, type ActivityRow, type AdminAccess, type ApiFee } from "@figbloom/shared";

/**
 * The logic of the fee side of the Activities screen (Activities.tsx, API build), free of React so it can be tested on its own: which fees an
 * activity can be linked to, what the table says about an activity's fee and price, what a save sends, and what to say when a learner is
 * already in another activity of the same fee. The API decides everything that matters (who may link a fee, that a learner is in one
 * activity per fee, what a member is billed); nothing here works out an amount. Prices are minor units (cents), whole shillings.
 */

/** Said on the screen beside the fee: what linking does, and the one-per-fee rule. */
export const ACTIVITY_FEE_NOTE =
  "Members of the activity are billed the fee, at the price below or else the fee's own amount, the next time the term is billed. A learner can be in only one activity of the same fee.";

/** Said once on the move offer: moving changes the activity, not an invoice already written. */
export const MOVE_INVOICE_NOTE = "Moving a learner does not change an invoice that was already written for the term.";

/** The fees an activity can be billed under: active, not archived, and of the activity kind, by name. */
export function activityFeesOf(fees: readonly ApiFee[]): ApiFee[] {
  return fees
    .filter((f) => f.source === "activity" && f.active && f.archived_at === null)
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id));
}

type Money = (minor: number) => string;

/** What a fee charges in the academic year the fees were read for: "KSh 1,500 a term", "KSh 1,000 to KSh 1,500 a term", or that no amount is set. */
export function feeAmountHint(fee: Pick<ApiFee, "items" | "frequency">, money: Money): string {
  const amounts = fee.items.map((i) => i.amount_minor);
  if (amounts.length === 0) return "No amount set for this year yet";
  const low = Math.min(...amounts);
  const high = Math.max(...amounts);
  const unit = fee.frequency === "one_off" ? "one-off" : fee.frequency === "year" ? "once a year" : "a term";
  return low === high ? `${money(low)} ${unit}` : `${money(low)} to ${money(high)} ${unit}`;
}

/** What the activities table shows in the Fee column. `secondary` is the price line; null when there is nothing more to say. */
export interface ActivityFeeCell {
  billed: boolean;
  primary: string;
  secondary: string | null;
}

/** The Fee column of one activity. With no fee list (not readable, or still loading) a linked activity still says it is billed. */
export function activityFeeCell(activity: Pick<ActivityRow, "feeId" | "priceMinor">, fees: readonly ApiFee[] | null, money: Money): ActivityFeeCell {
  if (!activity.feeId) return { billed: false, primary: "Not billed", secondary: null };
  const fee = fees?.find((f) => f.id === activity.feeId) ?? null;
  const primary = fee ? fee.name : "A fee";
  if (activity.priceMinor !== null && activity.priceMinor !== undefined) return { billed: true, primary, secondary: `${money(activity.priceMinor)} each` };
  return { billed: true, primary, secondary: fee ? `Fee amount: ${feeAmountHint(fee, money)}` : "The fee's amount" };
}

// ---------------------------------------------------------------- the form

/** What the editor holds: the fee chosen ("" = none) and the price as typed ("" = the fee's own amount). */
export interface ActivityFeeForm {
  feeId: string;
  priceText: string;
}

/** The form an activity opens with (a new activity has no fee). */
export function feeFormOf(activity?: Pick<ActivityRow, "feeId" | "priceMinor">): ActivityFeeForm {
  const price = activity?.priceMinor;
  return { feeId: activity?.feeId ?? "", priceText: price === null || price === undefined ? "" : String(price / 100) };
}

/** The API's own ceiling on a price, in minor units. */
const MAX_PRICE_MINOR = 100_000_000_000;

export type ActivityFeePatch = { feeId?: string | null; priceMinor?: number | null };
export type ActivityFeePatchResult = { ok: true; patch: ActivityFeePatch } | { ok: false; message: string };

/**
 * What to send for the fee and the price: nothing when neither changed (so a person without the Fees write right can still change the
 * details), `{ feeId: null, priceMinor: null }` to take the fee away (the price goes with it), else the fee and the price together (`priceMinor` null =
 * charge the fee's own amount). The price is whole shillings above 0 and needs a fee.
 */
export function activityFeePatch(original: Pick<ActivityRow, "feeId" | "priceMinor"> | null, form: ActivityFeeForm): ActivityFeePatchResult {
  const text = form.priceText.trim();
  let price: number | null = null;
  if (text !== "") {
    const parsed = parseShillings(text);
    if (!parsed.ok) return { ok: false, message: parsed.message };
    if (parsed.cents <= 0) return { ok: false, message: "Give the price in whole shillings, more than 0, or leave it blank to charge the fee's own amount." };
    if (parsed.cents > MAX_PRICE_MINOR) return { ok: false, message: "That price is too large." };
    price = parsed.cents;
  }
  const feeId = form.feeId || null;
  if (feeId === null && price !== null) return { ok: false, message: "Choose the fee before giving the activity its own price." };
  const wasFee = original?.feeId ?? null;
  const wasPrice = original?.priceMinor ?? null;
  const nextPrice = feeId === null ? null : price;
  if (feeId === wasFee && nextPrice === wasPrice) return { ok: true, patch: {} };
  if (feeId === null) return { ok: true, patch: { feeId: null, priceMinor: null } };
  return { ok: true, patch: { feeId, priceMinor: nextPrice } };
}

/** The fee and price an activity has once a patch has been saved: what the next save compares against. */
export function appliedFee(original: Pick<ActivityRow, "feeId" | "priceMinor"> | null, patch: ActivityFeePatch): { feeId: string | null; priceMinor: number | null } {
  const was = { feeId: original?.feeId ?? null, priceMinor: original?.priceMinor ?? null };
  if (patch.feeId === undefined && patch.priceMinor === undefined) return was;
  const feeId = patch.feeId === undefined ? was.feeId : patch.feeId;
  return { feeId, priceMinor: feeId === null ? null : patch.priceMinor === undefined ? was.priceMinor : patch.priceMinor };
}

// ---------------------------------------------------------------- one activity per fee

/** What the shared client's ActivityFeeConflictError carries. */
export interface FeeConflictInfo {
  conflicts: ReadonlyArray<{ learnerId: string; inActivities: string | null }>;
  /** How many of the others in the same batch were added before the conflict was reported. */
  added: number;
}

/** What the screen offers after the API refused to add learners who are already in another activity of the same fee. */
export interface MoveOffer {
  heading: string;
  /** One line per learner: who, and where they are now. */
  lines: string[];
  /** Says the others of the batch were added already; null when none were. */
  addedNote: string | null;
  /** The label of the button that adds them again with `replace: true`. */
  moveLabel: string;
  /** The learners to add again with `replace: true`. */
  learnerIds: string[];
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** The offer to move them: "Amina Hassan is already in Ballet." for each, and a Move button for all of them. */
export function moveOffer(info: FeeConflictInfo, nameOf: (learnerId: string) => string, targetName: string): MoveOffer {
  const seen = new Set<string>();
  const rows = info.conflicts
    .filter((c) => (seen.has(c.learnerId) ? false : (seen.add(c.learnerId), true)))
    .map((c) => ({ id: c.learnerId, name: nameOf(c.learnerId), where: c.inActivities ?? "another activity of this fee" }))
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id));
  const n = rows.length;
  return {
    heading: n === 1 ? "1 learner is already in another activity of this fee" : `${n} learners are already in another activity of this fee`,
    lines: rows.map((r) => `${r.name} is already in ${r.where}; move them instead.`),
    addedNote: info.added > 0 ? `The other ${info.added} ${plural(info.added, "learner was", "learners were")} added already.` : null,
    moveLabel: `Move ${n === 1 ? "them" : `${n} learners`} to ${targetName}`,
    learnerIds: rows.map((r) => r.id),
  };
}

/** The toast after a move. */
export function movedMessage(count: number, targetName: string): string {
  return `${count === 1 ? "1 learner" : `${count} learners`} moved to ${targetName}`;
}

/** Whether this access can open the activities report, which sits under the Fees area. */
export function mayOpenActivityReport(access: AdminAccess): boolean {
  return mayOpenAdminPage(access, "admin/fees");
}
