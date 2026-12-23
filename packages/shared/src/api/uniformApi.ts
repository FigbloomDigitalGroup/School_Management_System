import { newIdempotencyKey } from "../queue";
import { apiClient } from "./client";
import { isApiError } from "./errors";
import { API_PAGE_LIMIT, listAllPages } from "./paging";
import type { components } from "./schema";

/**
 * Uniform on apps/api (docs/handoffs/FEE-STRUCTURE-DESIGN.md, slice 4): the school's price list, sales that go on a learner's invoice
 * as a charge, voiding a sale, and the uniform report.
 *
 *  - Amounts come ONLY from the price list. A sale names a price list item and a quantity, never an amount.
 *  - A sale needs the learner's live invoice for the current term; without one the API refuses with "Bill the term for this learner
 *    first" (422). That, an item that is no longer on the list, and an item aimed at another year group are said in words
 *    (`uniformRefusal`), so a screen can show `error.message` as it is.
 *  - Money is in minor units (cents) as the API sends it. Inputs take cents; whole shillings are checked before anything is sent.
 *  - Selling takes an Idempotency-Key. A screen that keeps the same key for one open sale dialog can retry a double click or a dropped
 *    connection without selling twice: the API answers the same lines.
 *  - Stock is not tracked.
 *  - Uniform ORDERS (migration 191): uniform chosen for a learner before it is billed. Staff say what a learner is to have; it is billed once, by the
 *    next Bill term run for the current term, or at once by `apiBillUniformOrders` for a learner who already has an invoice this term.
 */

export type ApiUniformItem = components["schemas"]["FinanceUniformItem"];
export type ApiUniformSale = components["schemas"]["FinanceUniformSale"];
export type ApiUniformSold = components["schemas"]["FinanceUniformSold"];
export type ApiUniformVoided = components["schemas"]["FinanceUniformVoided"];
export type ApiUniformReport = components["schemas"]["FinanceUniformReport"];
export type ApiSaleInvoice = components["schemas"]["FinanceInvoice"];
export type ApiUniformOrder = components["schemas"]["FinanceUniformOrder"];
export type ApiUniformOrderStatus = ApiUniformOrder["status"];

/** The most lines one sale can have, and the most of one item (the API's limits). */
export const UNIFORM_SALE_MAX_LINES = 30;
export const UNIFORM_SALE_MAX_QUANTITY = 20;
/** The API's largest amount, in minor units. */
export const UNIFORM_MAX_PRICE_MINOR = 100_000_000_000;

function tenantIdOrThrow(tenantId?: string): string {
  const id = tenantId ?? apiClient().activeTenant();
  if (!id) throw new Error("No active school selected.");
  return id;
}

/** What a refused uniform request means to the office, in words; anything else is passed on as it is (the API writes its messages for people). */
export function uniformRefusalText(err: unknown): string | null {
  if (!isApiError(err)) return null;
  const m = err.message;
  if (err.code === "forbidden") return "You can't sell uniform or change the uniform prices. Ask someone who manages Fees to do it.";
  if (err.code === "idempotency_key_reused") return "That request was already sent with different contents. Close this window and start again.";
  if (err.code === "not_found") {
    if (/learner/i.test(m)) return "That learner could not be found. Refresh the page and try again.";
    if (/sale/i.test(m)) return "That uniform sale could not be found. Refresh the page and try again.";
    return "That uniform item could not be found. Refresh the page and try again.";
  }
  if (err.code === "conflict") {
    if (/already voided/i.test(m)) return "That uniform sale was already cancelled. Refresh to see it.";
    if (/order is already billed/i.test(m)) return "That uniform was already billed to the family. Cancel its sale instead.";
    if (/order is already cancelled/i.test(m)) return "That uniform order was already cancelled. Refresh to see it.";
    if (/archived learner/i.test(m)) return "This learner is archived, so uniform cannot be ordered for them.";
    if (/changed by someone else/i.test(m) || /changed while it was being billed/i.test(m)) return "Someone else changed this learner's uniform at the same moment. Refresh and try again.";
    if (/already paid for/i.test(m)) return "The family has already paid past what would remain on the invoice, so this sale can't be cancelled.";
    if (/already on the price list/i.test(m)) return "That item and size is already on the price list for the same learners.";
    if (/at most \d+ items/i.test(m)) return "The price list is full. Take items off it before adding more.";
  }
  if (err.code === "validation_error") {
    if (/Bill the term for this learner first/i.test(m)) {
      return "Bill the term for this learner first. Uniform is added to the learner's invoice for the current term, and this learner has none yet.";
    }
    if (/no longer on the price list/i.test(m)) return `${m}. Refresh the price list and choose again.`;
    if (/no uniform waiting/i.test(m)) return "This learner has no uniform waiting to be billed. Refresh to see what is left.";
    if (/no current term/i.test(m)) return "The school has no current term yet. Set one before ordering uniform.";
  }
  return null;
}

/** Throws the words for a refusal, or the error itself when it is not one the office needs explained. */
export function uniformRefusal(err: unknown): never {
  const text = uniformRefusalText(err);
  if (text) throw new Error(text, { cause: err });
  throw err;
}

// ---------------------------------------------------------------- the price list

export interface NewUniformItem {
  name: string;
  /** The size this price is for ("32-34"); blank or null when the item has one size. */
  sizeLabel?: string | null;
  /** Whole shillings, in cents (more than 0). */
  priceCents: number;
  appliesTo: ApiUniformItem["applies_to"];
  /** Required with `appliesTo: "form_level"`; the year group number, 1 to 12. */
  formLevel?: number | null;
  /**
   * With `formLevel`: the level of the year group, so the item is sold to that level's classes only ("Grade 1" and not Playgroup, PP1 or Form 1,
   * which are all year 1). Null or left out: every class at that year number, whatever its level (what every item made before levels means).
   * A change of who it is for that names no level clears it.
   */
  educationLevel?: ApiUniformItem["education_level"];
}

function priceProblem(cents: number): string | null {
  if (!Number.isSafeInteger(cents) || cents <= 0) return "Enter a price of more than 0.";
  if (cents % 100 !== 0) return "Enter the price in whole shillings.";
  if (cents > UNIFORM_MAX_PRICE_MINOR) return "That price is too large.";
  return null;
}

function itemBody(input: Partial<NewUniformItem>) {
  const size = input.sizeLabel === undefined ? undefined : input.sizeLabel === null ? null : input.sizeLabel.trim() || null;
  return {
    ...(input.name === undefined ? {} : { name: input.name.trim() }),
    ...(size === undefined ? {} : { size_label: size }),
    ...(input.priceCents === undefined ? {} : { price_minor: input.priceCents }),
    ...(input.appliesTo === undefined ? {} : { applies_to: input.appliesTo }),
    ...(input.formLevel === undefined ? {} : { form_level: input.formLevel }),
    ...(input.educationLevel === undefined ? {} : { education_level: input.educationLevel }),
  };
}

/**
 * The price list, by name and size. `active: true` lists only what can be sold now, `false` only what was taken off the list. `learnerId` keeps only
 * what that learner may be sold: the items for every learner and those for the learner's own year group this year (what a sale to them accepts).
 */
export async function apiListUniformItems(opts: { active?: boolean; learnerId?: string } = {}, tenantId?: string): Promise<ApiUniformItem[]> {
  const tid = tenantIdOrThrow(tenantId);
  const query = {
    ...(opts.active === undefined ? {} : { active: opts.active }),
    ...(opts.learnerId ? { learner_id: opts.learnerId } : {}),
  };
  const r = await apiClient().get("/v1/tenants/{tenantId}/finance/uniform/items", {
    path: { tenantId: tid },
    ...(Object.keys(query).length === 0 ? {} : { query }),
    tenantId: tid,
  });
  return r.uniform_items;
}

export async function apiCreateUniformItem(input: NewUniformItem, tenantId?: string): Promise<ApiUniformItem> {
  const tid = tenantIdOrThrow(tenantId);
  if (!input.name.trim()) throw new Error("Give the item a name.");
  const bad = priceProblem(input.priceCents);
  if (bad) throw new Error(bad);
  try {
    const r = await apiClient().post("/v1/tenants/{tenantId}/finance/uniform/items", {
      path: { tenantId: tid },
      body: { ...itemBody(input), name: input.name.trim(), price_minor: input.priceCents, applies_to: input.appliesTo },
      tenantId: tid,
    });
    return r.uniform_item;
  } catch (err) {
    return uniformRefusal(err);
  }
}

/** Changes an item; `active: false` takes it off the list (an item is never deleted). A new price applies to later sales only. */
export async function apiUpdateUniformItem(
  id: string,
  change: Partial<NewUniformItem> & { active?: boolean },
  tenantId?: string,
): Promise<ApiUniformItem> {
  const tid = tenantIdOrThrow(tenantId);
  if (change.name !== undefined && !change.name.trim()) throw new Error("Give the item a name.");
  if (change.priceCents !== undefined) {
    const bad = priceProblem(change.priceCents);
    if (bad) throw new Error(bad);
  }
  try {
    const r = await apiClient().patch("/v1/tenants/{tenantId}/finance/uniform/items/{itemId}", {
      path: { tenantId: tid, itemId: id },
      body: { ...itemBody(change), ...(change.active === undefined ? {} : { active: change.active }) },
      tenantId: tid,
    });
    return r.uniform_item;
  } catch (err) {
    return uniformRefusal(err);
  }
}

// ---------------------------------------------------------------- sales

/**
 * An invoice as it is now (its learner, term, total, paid and balance): what the Sell uniform window shows and sells onto. The Fees page lists
 * invoices, and a sale names a learner, so the window reads the invoice of the row it was opened from to find who it is for.
 */
export async function apiFetchInvoiceForSale(invoiceId: string, tenantId?: string): Promise<ApiSaleInvoice> {
  const tid = tenantIdOrThrow(tenantId);
  const r = await apiClient().get("/v1/tenants/{tenantId}/finance/invoices/{invoiceId}", { path: { tenantId: tid, invoiceId }, tenantId: tid });
  return r.invoice;
}

export interface UniformSaleFilter {
  learnerId?: string;
  invoiceId?: string;
  termId?: string;
  /** `true`: only cancelled sales, `false`: only live ones. */
  voided?: boolean;
}

/** Uniform sales, newest first (every page). */
export async function apiListUniformSales(filter: UniformSaleFilter = {}, tenantId?: string): Promise<ApiUniformSale[]> {
  const tid = tenantIdOrThrow(tenantId);
  return listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/finance/uniform/sales", {
      path: { tenantId: tid },
      query: {
        ...(filter.learnerId ? { learner_id: filter.learnerId } : {}),
        ...(filter.invoiceId ? { invoice_id: filter.invoiceId } : {}),
        ...(filter.termId ? { term_id: filter.termId } : {}),
        ...(filter.voided === undefined ? {} : { voided: filter.voided }),
        limit: API_PAGE_LIMIT,
        cursor,
      },
      tenantId: tid,
    });
    return { items: r.uniform_sales, page: r.page };
  });
}

export interface UniformSaleInput {
  learnerId: string;
  /** One line per item (an item at most once: raise its quantity instead), 1 to 30 lines, a quantity of 1 to 20 each. */
  lines: ReadonlyArray<{ uniformItemId: string; quantity: number }>;
  /** Keep the same key for one open sale window so a retry cannot sell twice. A new one is made when none is given. */
  idempotencyKey?: string;
}

/** What is wrong with a sale before it is sent, in words, or null. */
export function uniformSaleProblem(input: Pick<UniformSaleInput, "lines">): string | null {
  if (input.lines.length === 0) return "Choose at least one item.";
  if (input.lines.length > UNIFORM_SALE_MAX_LINES) return `A sale can have at most ${UNIFORM_SALE_MAX_LINES} items.`;
  const seen = new Set<string>();
  for (const line of input.lines) {
    if (seen.has(line.uniformItemId)) return "An item can be on a sale once. Raise its quantity instead.";
    seen.add(line.uniformItemId);
    if (!Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > UNIFORM_SALE_MAX_QUANTITY) {
      return `The quantity of each item is a whole number from 1 to ${UNIFORM_SALE_MAX_QUANTITY}.`;
    }
  }
  return null;
}

/**
 * Sells uniform: one charge and one sale per line, put on the learner's live invoice for the current term in one step. Gives the sales
 * and the invoice as it is now. Refused in words when the learner has no invoice this term yet, an item was taken off the list, or an
 * item is aimed at another year group.
 */
export async function apiSellUniform(input: UniformSaleInput, tenantId?: string): Promise<ApiUniformSold> {
  const tid = tenantIdOrThrow(tenantId);
  const bad = uniformSaleProblem(input);
  if (bad) throw new Error(bad);
  try {
    return await apiClient().post("/v1/tenants/{tenantId}/finance/uniform/sales", {
      path: { tenantId: tid },
      body: { learner_id: input.learnerId, lines: input.lines.map((l) => ({ uniform_item_id: l.uniformItemId, quantity: l.quantity })) },
      tenantId: tid,
      idempotencyKey: input.idempotencyKey ?? newIdempotencyKey(),
    });
  } catch (err) {
    return uniformRefusal(err);
  }
}

/** Cancels a sale (kept, marked cancelled); the invoice total comes down by what it added. Refused once the family has paid past what would remain. */
export async function apiVoidUniformSale(saleId: string, reason: string, tenantId?: string): Promise<ApiUniformVoided> {
  const tid = tenantIdOrThrow(tenantId);
  const text = reason.trim();
  if (text.length < 3) throw new Error("Say why the sale is being cancelled, in at least 3 characters.");
  if (text.length > 300) throw new Error("The reason for cancelling can be at most 300 characters.");
  try {
    return await apiClient().post("/v1/tenants/{tenantId}/finance/uniform/sales/{saleId}/void", {
      path: { tenantId: tid, saleId },
      body: { reason: text },
      tenantId: tid,
    });
  } catch (err) {
    return uniformRefusal(err);
  }
}

// ---------------------------------------------------------------- orders (chosen before billing)

export interface UniformOrderFilter {
  learnerId?: string;
  /** `waiting`: not billed and not cancelled. Left out: every order. */
  status?: ApiUniformOrderStatus;
}

/** Uniform orders, newest first (every page). A waiting order shows the price list's price today; a billed one the price it was sold at. */
export async function apiListUniformOrders(filter: UniformOrderFilter = {}, tenantId?: string): Promise<ApiUniformOrder[]> {
  const tid = tenantIdOrThrow(tenantId);
  return listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/finance/uniform/orders", {
      path: { tenantId: tid },
      query: {
        ...(filter.learnerId ? { learner_id: filter.learnerId } : {}),
        ...(filter.status ? { status: filter.status } : {}),
        limit: API_PAGE_LIMIT,
        cursor,
      },
      tenantId: tid,
    });
    return { items: r.uniform_orders, page: r.page };
  });
}

export interface UniformOrderInput {
  learnerId: string;
  /**
   * The WHOLE set of waiting orders the learner is to have afterwards: an item left out is cancelled, an item already waiting takes the new
   * quantity, a new item is added. An empty list cancels everything waiting. One line per item, 30 lines at most, a quantity of 1 to 20 each.
   */
  lines: ReadonlyArray<{ uniformItemId: string; quantity: number }>;
}

/** What is wrong with a set of orders before it is sent, in words, or null (an empty set is fine: it clears the learner's waiting uniform). */
export function uniformOrderProblem(input: Pick<UniformOrderInput, "lines">): string | null {
  if (input.lines.length > UNIFORM_SALE_MAX_LINES) return `A learner can have at most ${UNIFORM_SALE_MAX_LINES} items on order.`;
  return input.lines.length === 0 ? null : uniformSaleProblem(input);
}

/** Says what uniform a learner is to be billed. Nothing goes on an invoice yet. Gives the learner's waiting orders as they are now. */
export async function apiPutUniformOrders(input: UniformOrderInput, tenantId?: string): Promise<ApiUniformOrder[]> {
  const tid = tenantIdOrThrow(tenantId);
  const bad = uniformOrderProblem(input);
  if (bad) throw new Error(bad);
  try {
    const r = await apiClient().put("/v1/tenants/{tenantId}/finance/uniform/orders/learners/{learnerId}", {
      path: { tenantId: tid, learnerId: input.learnerId },
      body: { lines: input.lines.map((l) => ({ uniform_item_id: l.uniformItemId, quantity: l.quantity })) },
      tenantId: tid,
    });
    return r.uniform_orders;
  } catch (err) {
    return uniformRefusal(err);
  }
}

/**
 * Bills what is waiting for a learner onto their live invoice for the current term, now: for a learner a term run skipped because they were
 * already invoiced. Gives the sales and the invoice as it is now. Refused in words when nothing is waiting or the learner has no invoice yet.
 * Keep the same key for one click so a retry cannot bill twice.
 */
export async function apiBillUniformOrders(learnerId: string, opts: { idempotencyKey?: string } = {}, tenantId?: string): Promise<ApiUniformSold> {
  const tid = tenantIdOrThrow(tenantId);
  try {
    return await apiClient().post("/v1/tenants/{tenantId}/finance/uniform/orders/learners/{learnerId}/bill", {
      path: { tenantId: tid, learnerId },
      tenantId: tid,
      idempotencyKey: opts.idempotencyKey ?? newIdempotencyKey(),
    });
  } catch (err) {
    return uniformRefusal(err);
  }
}

/** Cancels one waiting order. A billed order is not cancelled this way: its sale is cancelled instead. */
export async function apiCancelUniformOrder(orderId: string, tenantId?: string): Promise<ApiUniformOrder> {
  const tid = tenantIdOrThrow(tenantId);
  try {
    const r = await apiClient().post("/v1/tenants/{tenantId}/finance/uniform/orders/{orderId}/cancel", { path: { tenantId: tid, orderId }, tenantId: tid });
    return r.uniform_order;
  } catch (err) {
    return uniformRefusal(err);
  }
}

// ---------------------------------------------------------------- report

/**
 * What a date range sold: quantity and revenue per item and size and per learner (live sales only), and how many sales were cancelled.
 * `from` and `to` are calendar days (YYYY-MM-DD), inclusive, each optional. Revenue is what was put on invoices, not what was paid.
 */
export async function apiFetchUniformReport(range: { from?: string | null; to?: string | null } = {}, tenantId?: string): Promise<ApiUniformReport> {
  const tid = tenantIdOrThrow(tenantId);
  const r = await apiClient().get("/v1/tenants/{tenantId}/finance/reports/uniform", {
    path: { tenantId: tid },
    query: { ...(range.from ? { from: range.from } : {}), ...(range.to ? { to: range.to } : {}) },
    tenantId: tid,
  });
  return r.uniform_report;
}
