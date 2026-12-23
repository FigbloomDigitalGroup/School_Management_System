import type { ApiUniformOrder } from "@figbloom/shared";
import { UNIFORM_SALE_MAX_QUANTITY } from "@figbloom/shared";
import { itemLabel } from "./UniformPricesView";
import type { QuantityDraft } from "./UniformSaleView";

/**
 * The logic of the Uniform orders screen (UniformOrders.tsx), free of React so it can be tested on its own: the waiting orders grouped by
 * learner, what a learner's draft changes, when an order is billed, and the words for each outcome. The rules are the API's
 * (migration 191, apps/api uniformOrders.ts); nothing is decided here that the server does not also check. Prices are the price list's today:
 * an order carries none, and the API reads the price again when the order is billed.
 */

export const ORDERS_NOTE =
  "Choose the uniform a learner is to be billed. It is added to their invoice once: with the next Bill term run for the current term, or straight away for a learner who already has an invoice this term. Prices come from Uniform prices at the time it is billed.";

/** The orders of one learner that are waiting to be billed. */
export interface OrderGroup {
  learnerId: string;
  name: string;
  admissionNo: string;
  className: string | null;
  orders: ApiUniformOrder[];
  /** At today's prices, in cents. */
  totalMinor: number;
  /** The learner already has a live invoice for the current term, so only "Add to invoice now" bills these. */
  invoicedThisTerm: boolean;
  /** An item on the list is switched off: the term cannot be billed until the order is changed. */
  hasSwitchedOff: boolean;
}

const byItem = (a: ApiUniformOrder, b: ApiUniformOrder) =>
  itemLabel({ name: a.item_name, size_label: a.size_label }).toLowerCase().localeCompare(itemLabel({ name: b.item_name, size_label: b.size_label }).toLowerCase()) || a.id.localeCompare(b.id);

/** Waiting orders grouped by learner, learners by name. Orders that are not waiting are left out. */
export function orderGroups(orders: readonly ApiUniformOrder[]): OrderGroup[] {
  const groups = new Map<string, OrderGroup>();
  for (const o of orders) {
    if (o.status !== "waiting") continue;
    const g = groups.get(o.learner_id) ?? {
      learnerId: o.learner_id, name: o.learner_name, admissionNo: o.admission_no, className: o.class_name, orders: [], totalMinor: 0,
      invoicedThisTerm: o.invoiced_this_term, hasSwitchedOff: false,
    };
    g.orders.push(o);
    g.totalMinor += o.total_minor;
    g.hasSwitchedOff = g.hasSwitchedOff || !o.item_active;
    groups.set(o.learner_id, g);
  }
  return [...groups.values()]
    .map((g) => ({ ...g, orders: [...g.orders].sort(byItem) }))
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.admissionNo.localeCompare(b.admissionNo, undefined, { numeric: true }));
}

/** "Track suit (32-34) × 1, Shirt × 2". */
export function groupSummary(g: Pick<OrderGroup, "orders">): string {
  return g.orders.map((o) => `${itemLabel({ name: o.item_name, size_label: o.size_label })} × ${o.quantity}`).join(", ");
}

/** What happens to this learner's order, in the office's words. */
export function groupStatus(g: Pick<OrderGroup, "invoicedThisTerm" | "hasSwitchedOff">): string {
  if (g.hasSwitchedOff) return "An item is switched off. Change the order, or the term cannot be billed.";
  return g.invoicedThisTerm
    ? "Already invoiced this term: add it to the invoice now."
    : "Billed with the next Bill term run.";
}

/** The learner's waiting orders as the quantities shown in the picker (item id -> quantity). */
export function draftFromOrders(orders: readonly ApiUniformOrder[], learnerId: string): QuantityDraft {
  const draft = new Map<string, number>();
  for (const o of orders) if (o.status === "waiting" && o.learner_id === learnerId) draft.set(o.uniform_item_id, o.quantity);
  return draft;
}

/** Whether the picker holds something other than what the learner already has waiting. */
export function draftChanged(draft: QuantityDraft, orders: readonly ApiUniformOrder[], learnerId: string): boolean {
  const saved = draftFromOrders(orders, learnerId);
  if (saved.size !== draft.size) return true;
  for (const [id, q] of draft) if (saved.get(id) !== q) return true;
  return false;
}

/** What the Save button says. */
export function saveLabel(draft: QuantityDraft, orders: readonly ApiUniformOrder[], learnerId: string, saving: boolean): string {
  if (saving) return "Saving…";
  if (!draftChanged(draft, orders, learnerId)) return "Nothing changed";
  return draft.size === 0 ? "Clear this learner's uniform" : "Save uniform order";
}

/** The sentence after a save: what the learner will be billed and when. */
export function savedMessage(name: string, itemCount: number, totalMinor: number, invoicedThisTerm: boolean, money: (cents: number) => string): string {
  if (itemCount === 0) return `${name} has no uniform waiting to be billed.`;
  const what = `${itemCount.toLocaleString()} item${itemCount === 1 ? "" : "s"}, ${money(totalMinor)} at today's prices`;
  return invoicedThisTerm
    ? `Saved for ${name}: ${what}. They already have an invoice this term, so use Add to invoice now to bill it.`
    : `Saved for ${name}: ${what}. It is billed with the next Bill term run.`;
}

/** The sentence after "Add to invoice now". */
export function billedMessage(name: string, itemCount: number, invoiceTotalMinor: number, money: (cents: number) => string): string {
  return `Added ${itemCount.toLocaleString()} uniform item${itemCount === 1 ? "" : "s"} to ${name}'s invoice. The invoice is now ${money(invoiceTotalMinor)}.`;
}

/** The sentence after cancelling one order. */
export function cancelledMessage(label: string, name: string): string {
  return `${label} is no longer on order for ${name}.`;
}

/** A next step for a refusal, or null (the API's own words are shown first). */
export function orderHint(message: string): string | null {
  if (/^Bill the term for this learner first/i.test(message)) return "Use Bill learners at the top of the Fees page. The order is billed with that run, so it does not need saving again.";
  if (/no longer on the price list/i.test(message)) return "Take it off this learner's order, or switch the item back on under Uniform prices.";
  if (/only sold to|not sold to/i.test(message)) return "Pick an item that is sold to this learner's year group.";
  return null;
}

/** The most of one item the API takes (the picker's limit). */
export const ORDER_MAX_QUANTITY = UNIFORM_SALE_MAX_QUANTITY;
