import { newIdempotencyKey } from "../queue";
import { apiClient } from "./client";
import { isApiError } from "./errors";
import { INVOICE_MAX_MINOR, invoiceReasonProblem, invoiceRefusal, type ApiInvoiceView } from "./invoiceActionsApi";
import type { components } from "./schema";

/**
 * A discount on a learner's school fees (apps/api/src/modules/finance/invoiceDiscounts.ts, migration 198) and the Fee discounts report.
 *
 *  - A discount is on one term's invoice: an amount in whole shillings, or a percentage of the invoice's fees (more than 0, at most 100, two
 *    decimals at most; the API rounds the amount to the nearest shilling), with a reason of 3 to 300 characters. The fees are the invoice's fee
 *    lines: charges added on top (uniform, a lost book) are never discounted. The next term is billed in full.
 *  - Giving one needs the Fees area's administer permission (`resource.finance.administer`): school administrators, not the bursar.
 *    `apiInvoiceRights(...).administer` says whether the signed-in person holds it. Reading the report needs `resource.finance.read`.
 *  - Like a new total, it sends the total the person was looking at; the API refuses if it changed meanwhile. It takes an Idempotency-Key.
 *  - A refused discount is said in words (`discountRefusal`), so a screen can show `error.message` as it is.
 */

export type ApiDiscountReport = components["schemas"]["FinanceDiscountReport"];
export type ApiDiscountReportRow = components["schemas"]["FinanceDiscountReportRow"];

/** How the discount is given: an amount in whole shillings (in cents here), or a percentage of the invoice's fees. */
export type DiscountGiven = { amountCents: number } | { percent: number };

/** What a refused discount means to the office, in words; the rest is said as for any change of the invoice (invoiceRefusal). */
export function discountRefusal(err: unknown): never {
  if (isApiError(err) && err.code === "validation_error") {
    const m = err.message;
    if (/more than its fees/i.test(m)) throw new Error("The discounts on this invoice would come to more than its fees. Give a smaller discount.");
    if (/no fees to discount/i.test(m)) throw new Error("This invoice has no fees on it to discount.");
    if (/less than what is already paid/i.test(m)) throw new Error("After the discount the invoice would come to less than the family has already paid. Give a smaller discount.");
    if (/less than the live charges|less than what is paid or charged/i.test(m)) throw new Error("After the discount the invoice would come to less than what is paid or charged on it. Give a smaller discount.");
    if (/less than one shilling/i.test(m)) throw new Error("That percentage of the fees is less than one shilling.");
    if (/percent/i.test(m)) throw new Error("Enter a percentage above 0 and at most 100, with at most two decimals.");
    if (/amount_minor|whole shillings/i.test(m)) throw new Error("Enter the discount in whole shillings.");
  }
  return invoiceRefusal(err);
}

/** Gives a discount on the invoice's fees. `expectedTotalCents` is the total the person was looking at. Gives the invoice as it is now. */
export async function apiGiveInvoiceDiscount(
  tenantId: string, invoiceId: string, input: { expectedTotalCents: number; given: DiscountGiven; reason: string; idempotencyKey?: string },
): Promise<ApiInvoiceView> {
  const given = input.given;
  if ("amountCents" in given) {
    if (!Number.isSafeInteger(given.amountCents) || given.amountCents <= 0 || given.amountCents % 100 !== 0 || given.amountCents > INVOICE_MAX_MINOR) {
      throw new Error("Enter the discount in whole shillings.");
    }
  } else if (!Number.isFinite(given.percent) || given.percent <= 0 || given.percent > 100) {
    throw new Error("Enter a percentage above 0 and at most 100.");
  }
  const bad = invoiceReasonProblem(input.reason, "the discount is being given");
  if (bad) throw new Error(bad);
  try {
    const r = await apiClient().post("/v1/tenants/{tenantId}/finance/invoices/{invoiceId}/discounts", {
      path: { tenantId, invoiceId },
      body: {
        expected_total_minor: input.expectedTotalCents,
        ...("amountCents" in given ? { amount_minor: given.amountCents } : { percent: given.percent }),
        reason: input.reason.trim(),
      },
      tenantId,
      idempotencyKey: input.idempotencyKey ?? newIdempotencyKey(),
    });
    return r.invoice;
  } catch (err) {
    return discountRefusal(err);
  }
}

/** Every discount on a term's live invoices (the Fee discounts report). */
export async function apiDiscountReport(tenantId: string, termId: string): Promise<ApiDiscountReport> {
  const r = await apiClient().get("/v1/tenants/{tenantId}/finance/reports/discounts", { path: { tenantId }, query: { term_id: termId }, tenantId });
  return r.discount_report;
}
