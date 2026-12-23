import { UNIFORM_SALE_MAX_QUANTITY, type ApiUniformItem, type ApiUniformSale } from "@figbloom/shared";

/**
 * The logic of the Sell uniform window (UniformSale.tsx), free of React so it can be tested on its own: the quantities picked, what they come to,
 * what a sale sends, when a retry may reuse the same Idempotency-Key, and a learner's list of sales. No amount is ever typed or worked out as
 * a price here: each line's amount is the price list's price times the quantity, shown so the person can see the total, and the API works it out
 * again from the list.
 */

/** What was picked: item id -> quantity (only items with a quantity of 1 or more are in it). */
export type QuantityDraft = ReadonlyMap<string, number>;

export const EMPTY_DRAFT: QuantityDraft = new Map();

/** A quantity as typed into the box: whole, from 0 (none) to the largest the API takes. Anything that is not a number is 0. */
export function quantityFrom(text: string): number {
  const n = Math.floor(Number(text.trim()));
  if (!Number.isFinite(n) || n < 1) return 0;
  return Math.min(n, UNIFORM_SALE_MAX_QUANTITY);
}

/** The draft with one item's quantity set from what was typed (0 or blank removes it). */
export function withQuantity(draft: QuantityDraft, itemId: string, text: string): QuantityDraft {
  const next = new Map(draft);
  const q = quantityFrom(text);
  if (q === 0) next.delete(itemId); else next.set(itemId, q);
  return next;
}

/** The draft with one item's quantity raised or lowered by one, within 0 to the largest. */
export function bumped(draft: QuantityDraft, itemId: string, by: 1 | -1): QuantityDraft {
  return withQuantity(draft, itemId, String((draft.get(itemId) ?? 0) + by));
}

export interface SaleLine {
  item: ApiUniformItem;
  quantity: number;
  /** The price list's price times the quantity, in cents: what the sale's charge will be. */
  totalMinor: number;
}

/** What the draft sells, in the order of the list shown. An item that is no longer on the list is left out (its quantity cannot be sold). */
export function draftLines(draft: QuantityDraft, items: readonly ApiUniformItem[]): SaleLine[] {
  return items
    .filter((i) => i.active && (draft.get(i.id) ?? 0) > 0)
    .map((item) => ({ item, quantity: draft.get(item.id)!, totalMinor: item.price_minor * draft.get(item.id)! }));
}

export const lineCount = (lines: readonly SaleLine[]): number => lines.reduce((n, l) => n + l.quantity, 0);
export const lineTotal = (lines: readonly SaleLine[]): number => lines.reduce((n, l) => n + l.totalMinor, 0);

/** What the sale button says: what is about to go on the invoice. */
export function sellLabel(lines: readonly SaleLine[], money: (cents: number) => string): string {
  return lines.length === 0 ? "Choose items to sell" : `Add ${money(lineTotal(lines))} to the invoice`;
}

/** "3 items, KSh 6,800" for the line under the picker. */
export function draftSummary(lines: readonly SaleLine[], money: (cents: number) => string): string {
  if (lines.length === 0) return "Nothing chosen yet.";
  const n = lineCount(lines);
  return `${n.toLocaleString()} item${n === 1 ? "" : "s"}, ${money(lineTotal(lines))}`;
}

/** The request body's lines (what `apiSellUniform` takes). */
export function saleRequestLines(lines: readonly SaleLine[]): { uniformItemId: string; quantity: number }[] {
  return lines.map((l) => ({ uniformItemId: l.item.id, quantity: l.quantity }));
}

// ---------------------------------------------------------------- retrying safely

export interface SaleKey { fingerprint: string; key: string }

/** One string for what a sale would send, so two sales with the same lines are recognised as the same. */
export function saleFingerprint(learnerId: string, lines: readonly SaleLine[]): string {
  return `${learnerId}|${lines.map((l) => `${l.item.id}x${l.quantity}`).sort().join(",")}`;
}

/**
 * The Idempotency-Key for the sale about to be sent: the previous one when nothing was changed since (a double click, a retry after the network
 * dropped: the API answers the same lines instead of selling twice), a new one as soon as the learner or the lines change.
 */
export function keyForSale(previous: SaleKey | null, fingerprint: string, makeKey: () => string): SaleKey {
  return previous && previous.fingerprint === fingerprint ? previous : { fingerprint, key: makeKey() };
}

// ---------------------------------------------------------------- what a refusal asks the office to do

/** A second sentence for a refusal that has a next step, or null. */
export function refusalHint(message: string): string | null {
  if (/^Bill the term for this learner first/i.test(message)) return "Use Bill learners at the top of the Fees page, then sell the uniform again.";
  if (/no longer on the price list/i.test(message)) return "Pick the item again from the list.";
  return null;
}

// ---------------------------------------------------------------- the learner's sales

export interface SaleRow {
  id: string;
  /** "Track suit (32-34)", as sold. */
  label: string;
  quantity: number;
  unitMinor: number;
  totalMinor: number;
  /** The day it was sold or cancelled, as the API stamped it (ISO). */
  soldAt: string;
  cancelled: boolean;
  cancelReason: string | null;
  /** A live sale can be cancelled; a cancelled one cannot be cancelled again. */
  canVoid: boolean;
}

/** The learner's sales as rows, newest first as the API sends them, with the name and size they were SOLD under (a snapshot, not today's list). */
export function saleRows(sales: readonly ApiUniformSale[]): SaleRow[] {
  return sales.map((s) => ({
    id: s.id,
    label: s.size_label ? `${s.item_name} (${s.size_label})` : s.item_name,
    quantity: s.quantity,
    unitMinor: s.unit_minor,
    totalMinor: s.total_minor,
    soldAt: s.created_at,
    cancelled: s.voided_at !== null,
    cancelReason: s.void_reason,
    canVoid: s.voided_at === null,
  }));
}

/** What the learner's live sales come to, in cents. */
export function liveSalesTotal(rows: readonly SaleRow[]): number {
  return rows.filter((r) => !r.cancelled).reduce((n, r) => n + r.totalMinor, 0);
}

/** The line above the list of sales. */
export function salesSummary(rows: readonly SaleRow[], money: (cents: number) => string): string {
  if (rows.length === 0) return "No uniform has been sold to this learner yet.";
  const live = rows.filter((r) => !r.cancelled).length;
  const cancelled = rows.length - live;
  const base = `${live.toLocaleString()} sale${live === 1 ? "" : "s"}, ${money(liveSalesTotal(rows))} on the invoice`;
  return cancelled > 0 ? `${base}, ${cancelled.toLocaleString()} cancelled.` : `${base}.`;
}

/** The message after a sale: how much went on the invoice and where the invoice stands now. */
export function soldMessage(lines: readonly SaleLine[], invoiceTotalMinor: number, money: (cents: number) => string): string {
  return `${money(lineTotal(lines))} added to the invoice, which now comes to ${money(invoiceTotalMinor)}.`;
}

/** The message after cancelling a sale. */
export function voidedMessage(label: string, invoiceTotalMinor: number, money: (cents: number) => string): string {
  return `${label} cancelled. The invoice now comes to ${money(invoiceTotalMinor)}.`;
}

// ---------------------------------------------------------------- only the learner's own year group's uniform

/** The class as the Fees page shows it, or null when the learner has none ("—" or empty). */
const classOf = (cls: string): string | null => (cls.trim() === "" || cls.trim() === "—" ? null : cls.trim());

/**
 * The line above the items: the window lists only what this learner can be sold (the API's `learner_id` filter: items for every learner and
 * items for the learner's year group, from their class this year; the same rule the sale itself keeps).
 */
export function learnerItemsNote(cls: string): string {
  const c = classOf(cls);
  return c
    ? `Only the uniform sold to ${c}'s year group and to every learner is shown.`
    : "This learner is not in a class this year, so only the uniform sold to every learner is shown.";
}

/** What the window says when it has no item to show: nothing for this learner, or nothing on the price list at all. */
export function noItemsText(cls: string, priceListHasItems: boolean): string {
  if (!priceListHasItems) return "Nothing is on the uniform price list yet. Add the items the school sells under Uniform prices on the Fees page.";
  const c = classOf(cls);
  return c
    ? `None of the uniform on sale is for ${c}'s year group or for every learner. Under Uniform prices on the Fees page, set who each item is for.`
    : "None of the uniform on sale is for every learner, and this learner is not in a class this year. Put them in a class, or set who an item is for under Uniform prices.";
}
