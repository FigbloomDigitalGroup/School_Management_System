import { newIdempotencyKey } from "../queue";
import { apiClient } from "./client";
import { isApiError } from "./errors";
import type { components } from "./schema";
import { permissionCodes } from "./sessionApi";

/**
 * Working on one learner's invoice from the Fees page (apps/api/src/modules/finance/invoices.ts): reading it with its lines and charges, changing
 * its due date, adding a charge, changing its total, editing the amount of one of its fees, and voiding it. Cancelling a charge is `apiVoidFeeCharge` (feeChargesApi.ts), which is
 * shared with the Inventory screen.
 *
 *  - The due date needs the Fees area's write permission (`resource.finance.write`); the charge, the new total, a fee's new amount and the void
 *    need its administer permission (`resource.finance.administer`). `apiInvoiceRights` says which the signed-in person holds, so a screen shows only what will work.
 *  - Money is in minor units (cents) as the API sends it. A charge and a new total are whole shillings, checked before anything is sent.
 *  - The charge, the new total and the void take an Idempotency-Key. A screen keeps the same key while a request is unchanged (a retry after
 *    no answer came) and makes a new one for the next request, so one click is one change.
 *  - A void is final: the invoice stays on record, marked void with the reason. Billing the term again then makes a new invoice for that learner
 *    from the fee structure as it is then.
 *  - A refused request is said in words (`invoiceRefusal`), so a screen can show `error.message` as it is.
 */

export type ApiInvoiceDetail = components["schemas"]["FinanceInvoiceDetail"];
export type ApiInvoiceView = components["schemas"]["FinanceInvoice"];
export type ApiInvoiceLine = components["schemas"]["FinanceInvoiceLine"];
export type ApiInvoiceCharge = components["schemas"]["FinanceCharge"];
export type ApiInvoiceAdjustment = components["schemas"]["FinanceAdjustment"];

/** The API's largest amount, in minor units. */
export const INVOICE_MAX_MINOR = 100_000_000_000;
/** The words a charge's reason can have (1 to 200 characters) and the reason for any other change (3 to 300). */
export const INVOICE_CHARGE_REASON_MAX = 200;
export const INVOICE_REASON_MIN = 3;
export const INVOICE_REASON_MAX = 300;

export interface InvoiceRights {
  /** Change the due date (`resource.finance.write`). */
  changeDueDate: boolean;
  /** Add a charge, cancel a charge, change the total, edit a fee's amount and void the invoice (`resource.finance.administer`). */
  administer: boolean;
}

/** What the signed-in person may do to an invoice. A person the API refuses the permission list to may do nothing. */
export async function apiInvoiceRights(tenantId: string): Promise<InvoiceRights> {
  try {
    const codes = await permissionCodes(tenantId);
    return { changeDueDate: codes.includes("resource.finance.write"), administer: codes.includes("resource.finance.administer") };
  } catch (err) {
    if (isApiError(err) && err.code === "forbidden") return { changeDueDate: false, administer: false };
    throw err;
  }
}

/** What a refused invoice change means to the office, in words; anything else is passed on as it is (the API writes its messages for people). */
export function invoiceRefusal(err: unknown): never {
  if (isApiError(err)) {
    const m = err.message;
    if (err.code === "forbidden") throw new Error("You don't have permission to change invoices. Ask someone who manages Fees to do it.");
    if (err.code === "not_found") throw new Error("That invoice or charge could not be found. Close this window, refresh the page and try again.");
    if (err.code === "idempotency_key_reused") throw new Error("That request was already sent with different contents. Close this window and start again.");
    if (err.code === "conflict") {
      if (/voided invoice cannot change/i.test(m)) throw new Error("This invoice has been voided, so it can't be changed.");
      if (/invoice is already voided/i.test(m)) throw new Error("This invoice was already voided. Refresh the page to see it.");
      if (/payments, live charges or payment proofs/i.test(m)) {
        throw new Error("An invoice with a payment, a charge on it or a payment proof can't be voided.");
      }
      if (/current-term/i.test(m)) throw new Error("Charges go on the current term's invoice, and this invoice is not for the current term.");
      if (/already paid for/i.test(m)) throw new Error("The family has already paid this charge, so it can't be cancelled.");
      if (/charge is already voided/i.test(m)) throw new Error("That charge was already cancelled. Refresh to see it.");
      if (/fee's amount changed meanwhile/i.test(m)) {
        throw new Error("Someone changed this fee's amount while this window was open. It has been read again. Check it and try again.");
      }
      if (/taken off the invoice/i.test(m)) throw new Error("This fee was taken off the invoice, so its amount can't be changed.");
      if (/total changed meanwhile/i.test(m)) {
        throw new Error("The invoice total changed while this window was open: a payment, a charge or another change came in. It has been read again. Check the figures and try again.");
      }
    }
    if (err.code === "validation_error") {
      if (/same as the current total/i.test(m)) throw new Error("That is the invoice's total already. Enter a different total.");
      if (/same as the current amount/i.test(m)) throw new Error("That is the fee's amount already. Enter a different amount.");
      if (/new amount would leave the invoice below what is already paid/i.test(m)) {
        throw new Error("The invoice would then come to less than what the family has already paid. Enter a larger amount.");
      }
      if (/new amount would leave the invoice below the live charges/i.test(m)) {
        throw new Error("The invoice would then come to less than the charges on it. Enter a larger amount.");
      }
      if (/new amount would leave the invoice below what is paid or charged/i.test(m)) {
        throw new Error("The invoice would then come to less than what is paid or charged on it. Enter a larger amount.");
      }
      if (/amount_minor must be whole shillings/i.test(m)) throw new Error("Enter the fee's amount in whole shillings, above 0.");
      if (/less than what is already paid/i.test(m)) throw new Error("The new total can't be less than what the family has already paid.");
      if (/less than the live charges/i.test(m)) throw new Error("The new total can't be less than the charges on the invoice. Cancel a charge first if it should come off.");
      if (/less than what is paid or charged/i.test(m)) throw new Error("The new total can't be less than what is paid or charged on the invoice.");
      if (/whole shillings/i.test(m)) throw new Error("Enter the new total in whole shillings.");
    }
  }
  throw err;
}

/** The reason for a change, trimmed, or a sentence saying what is wrong with it. */
export function invoiceReasonProblem(reason: string, what: string): string | null {
  const text = reason.trim();
  if (text.length < INVOICE_REASON_MIN) return `Say why ${what}, in at least ${INVOICE_REASON_MIN} characters.`;
  if (text.length > INVOICE_REASON_MAX) return `The reason can be at most ${INVOICE_REASON_MAX} characters.`;
  return null;
}

/** The invoice with its lines (under their headings), charges (cancelled ones included) and total adjustments. */
export async function apiFetchInvoiceDetail(tenantId: string, invoiceId: string): Promise<ApiInvoiceDetail> {
  return apiClient().get("/v1/tenants/{tenantId}/finance/invoices/{invoiceId}", { path: { tenantId, invoiceId }, tenantId });
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Whether `text` is a real calendar day written YYYY-MM-DD. */
export function isCalendarDay(text: string): boolean {
  if (!DAY.test(text)) return false;
  const [y, m, d] = text.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

/** Changes when the invoice is due (a voided invoice cannot change). Gives the invoice as it is now. */
export async function apiSetInvoiceDueDate(tenantId: string, invoiceId: string, dueOn: string): Promise<ApiInvoiceView> {
  if (!isCalendarDay(dueOn)) throw new Error("Choose the date the invoice is due.");
  try {
    const r = await apiClient().put("/v1/tenants/{tenantId}/finance/invoices/{invoiceId}/due-date", {
      path: { tenantId, invoiceId },
      body: { due_on: dueOn },
      tenantId,
    });
    return r.invoice;
  } catch (err) {
    return invoiceRefusal(err);
  }
}

/**
 * Adds an extra charge (an amount and what it is for) to the invoice. The API accepts it on the current term's invoice only. The charge is not
 * linked to a hand-out here (that is the Inventory screen's own charge). Gives the invoice as it is now.
 */
export async function apiAddInvoiceCharge(
  tenantId: string, invoiceId: string, input: { amountCents: number; reason: string; idempotencyKey?: string },
): Promise<ApiInvoiceView> {
  if (!Number.isSafeInteger(input.amountCents) || input.amountCents <= 0 || input.amountCents % 100 !== 0 || input.amountCents > INVOICE_MAX_MINOR) {
    throw new Error("Enter the amount to charge, in whole shillings.");
  }
  const reason = input.reason.trim();
  if (!reason) throw new Error("Say what the charge is for.");
  if (reason.length > INVOICE_CHARGE_REASON_MAX) throw new Error(`What the charge is for can be at most ${INVOICE_CHARGE_REASON_MAX} characters.`);
  try {
    const r = await apiClient().post("/v1/tenants/{tenantId}/finance/invoices/{invoiceId}/charges", {
      path: { tenantId, invoiceId },
      body: { amount_minor: input.amountCents, reason },
      tenantId,
      idempotencyKey: input.idempotencyKey ?? newIdempotencyKey(),
    });
    return r.invoice;
  } catch (err) {
    return invoiceRefusal(err);
  }
}

/**
 * Sets the invoice's total to a new whole-shilling amount, with a reason (a waiver, a discount or a correction). `expectedTotalCents` is the total
 * the person was looking at: the API refuses if it changed meanwhile, so another change is never overwritten. Gives the invoice as it is now.
 */
export async function apiChangeInvoiceTotal(
  tenantId: string, invoiceId: string, input: { expectedTotalCents: number; newTotalCents: number; reason: string; idempotencyKey?: string },
): Promise<ApiInvoiceView> {
  const { expectedTotalCents, newTotalCents } = input;
  if (!Number.isSafeInteger(newTotalCents) || newTotalCents < 0 || newTotalCents % 100 !== 0 || newTotalCents > INVOICE_MAX_MINOR) {
    throw new Error("Enter the new total in whole shillings.");
  }
  const bad = invoiceReasonProblem(input.reason, "the total is being changed");
  if (bad) throw new Error(bad);
  try {
    const r = await apiClient().post("/v1/tenants/{tenantId}/finance/invoices/{invoiceId}/adjustments", {
      path: { tenantId, invoiceId },
      body: { expected_total_minor: expectedTotalCents, new_total_minor: newTotalCents, reason: input.reason.trim() },
      tenantId,
      idempotencyKey: input.idempotencyKey ?? newIdempotencyKey(),
    });
    return r.invoice;
  } catch (err) {
    return invoiceRefusal(err);
  }
}

/**
 * Edit a fee on an invoice (migration 209): one fee line gets a new amount, in whole shillings above 0, and the invoice's totals follow. No reason is
 * asked for and the old amount is not kept: the line simply shows the new one (owner decision, 23 Dec 2026). `expectedAmountCents` is the amount the
 * person was looking at: the API refuses if someone changed it meanwhile. The API also refuses a voided invoice, a fee taken off the invoice, and an
 * amount that would leave the invoice below what is paid or charged. School administrators only (`InvoiceRights.administer`). Gives the invoice as it
 * is now.
 */
export async function apiChangeInvoiceLineAmount(
  tenantId: string, invoiceId: string, lineId: string, input: { expectedAmountCents: number; newAmountCents: number; idempotencyKey?: string },
): Promise<ApiInvoiceView> {
  const { expectedAmountCents, newAmountCents } = input;
  if (!Number.isSafeInteger(newAmountCents) || newAmountCents <= 0 || newAmountCents % 100 !== 0 || newAmountCents > INVOICE_MAX_MINOR) {
    throw new Error("Enter the fee's amount in whole shillings, above 0.");
  }
  if (newAmountCents === expectedAmountCents) throw new Error("That is the fee's amount already. Enter a different amount.");
  try {
    const r = await apiClient().post("/v1/tenants/{tenantId}/finance/invoices/{invoiceId}/lines/{lineId}/amount", {
      path: { tenantId, invoiceId, lineId },
      body: { expected_amount_minor: expectedAmountCents, amount_minor: newAmountCents },
      tenantId,
      idempotencyKey: input.idempotencyKey ?? newIdempotencyKey(),
    });
    return r.invoice;
  } catch (err) {
    return invoiceRefusal(err);
  }
}

/**
 * Voids the invoice: final, the record is kept and marked void with the reason. The API refuses an invoice that has a payment, a charge on it or
 * a payment proof. Gives the voided invoice.
 */
export async function apiVoidInvoice(tenantId: string, invoiceId: string, input: { reason: string; idempotencyKey?: string }): Promise<ApiInvoiceView> {
  const bad = invoiceReasonProblem(input.reason, "the invoice is being voided");
  if (bad) throw new Error(bad);
  try {
    const r = await apiClient().post("/v1/tenants/{tenantId}/finance/invoices/{invoiceId}/void", {
      path: { tenantId, invoiceId },
      body: { reason: input.reason.trim() },
      tenantId,
      idempotencyKey: input.idempotencyKey ?? newIdempotencyKey(),
    });
    return r.invoice;
  } catch (err) {
    return invoiceRefusal(err);
  }
}
