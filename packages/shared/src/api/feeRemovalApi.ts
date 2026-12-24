import { apiClient } from "./client";
import { isApiError } from "./errors";
import { BILL_TERM_TIMEOUT_MS, forgetTermData } from "./feesApi";
import { invoiceReasonProblem } from "./invoiceActionsApi";
import type { components } from "./schema";

/**
 * "Take a fee off" (apps/api/src/modules/finance/feeRemovals.ts, migration 205): a fee reached a term's invoices that should not be on them
 * (most often an optional fee billed to every learner before it was marked optional), and this takes the chosen fee lines off in one run.
 *
 *  - The preview writes nothing. Without fee ids it lists every fee that has a line on the term's live invoices; with them it also lists each
 *    line of those fees, with its learner, what the invoice has paid, whether the learner chose the fee, and whether it can come off now
 *    (`blocked` says why not). Reading it needs the Fees area's read permission (`resource.finance.read`).
 *  - The run sends the lines the person ticked and a reason of 3 to 300 characters; no amount is sent, the API works every one out again under
 *    the invoices' locks and lists the lines it left on (`skipped`, with why). It needs the Fees area's administer permission
 *    (`resource.finance.administer`, as Change total does): school administrators, not the bursar. `apiInvoiceRights(...).administer` says
 *    whether the signed-in person holds it. A line taken off already is not on the invoice any more, so a second run of the same lines is
 *    refused (400, said in words) and changes nothing.
 *  - Since migration 212 (owner decision, 24 Dec 2026) the line is deleted: nothing of the fee stays on the invoice, its total goes down by
 *    the line's amount, and the fee counts as never billed, so "Add missed fees" offers it again where the billing rules give it. The reason
 *    the API still requires is kept nowhere.
 *  - A refused request is said in words (`feeRemovalRefusal`), so a screen can show `error.message` as it is.
 *
 * "Put a fee back" (migration 210) undid a fee taken off before migration 212, when the line stayed on the invoice: `apiRestoreFees` put the
 * ticked lines with `blocked: "removed"` back on. Migration 212 removed every fee taken off for good, so a live invoice has nothing left to
 * put back; the call stays for the endpoint, and no screen uses it.
 */

export type ApiFeeRemovalPreview = components["schemas"]["FinanceFeeRemovalPreview"];
export type ApiFeeRemovalFee = components["schemas"]["FinanceFeeRemovalFee"];
export type ApiFeeRemovalLine = components["schemas"]["FinanceFeeRemovalLine"];
export type ApiFeeRemovalRun = components["schemas"]["FinanceFeeRemovalRun"];
export type ApiFeeRestoreRun = components["schemas"]["FinanceFeeRestoreRun"];

/** The most lines one preview lists and one run takes off. */
export const FEE_REMOVAL_MAX_LINES = 5000;

/** What a refused "Take a fee off" means to the office, in words; anything else is passed on as it is (the API writes its messages for people). */
export function feeRemovalRefusal(err: unknown): never {
  if (isApiError(err)) {
    const m = err.message;
    if (err.code === "forbidden") throw new Error("Only a school administrator can take a fee off invoices.");
    if (err.code === "not_found") throw new Error("That term could not be found. Close this window, refresh the page and try again.");
    if (err.code === "conflict") throw new Error("An invoice changed while the fees were being taken off. Nothing was changed: try again.");
    if (err.code === "validation_error") {
      if (/fee_ids must be fees of this school/i.test(m)) throw new Error("One of those fees could not be found. Close this window, refresh the page and try again.");
      if (/must be fee lines on this term/i.test(m)) throw new Error("Some of the chosen fees are not on this term's invoices any more. The list has been read again: check it and try again.");
      if (/reason must be/i.test(m)) throw new Error("Say why the fee is being taken off, in 3 to 300 characters.");
      if (/takes at most/i.test(m)) throw new Error("At most 5,000 fees can be taken off in one go. Take off fewer, then run it again.");
    }
  }
  throw err;
}

/**
 * Every fee with a line on the term's live invoices and, for `feeIds`, each of those fees' lines and whether it can come off (at most 5,000
 * lines are listed; `lines_cut` says there were more). Writes nothing.
 */
export async function apiFetchFeeRemovalPreview(termId: string, feeIds: string[] | undefined, tenantId: string): Promise<ApiFeeRemovalPreview> {
  const ids = feeIds ? [...new Set(feeIds)] : [];
  try {
    const r = await apiClient().get("/v1/tenants/{tenantId}/finance/terms/{termId}/fee-removal-preview", {
      path: { tenantId, termId },
      ...(ids.length > 0 ? { query: { fee_ids: ids.join(",") } } : {}),
      tenantId,
    });
    return r.fee_removal_preview;
  } catch (err) {
    return feeRemovalRefusal(err);
  }
}

/**
 * Takes the chosen fee lines off the term's invoices, with the reason (the API checks each line again and says which it left on, and why). As
 * long as a billing run may take.
 */
export async function apiRemoveFees(input: { termId: string; lineIds: readonly string[]; reason: string }, tenantId: string): Promise<ApiFeeRemovalRun> {
  const lineIds = [...new Set(input.lineIds)];
  if (lineIds.length === 0) throw new Error("Tick at least one fee to take off.");
  if (lineIds.length > FEE_REMOVAL_MAX_LINES) throw new Error("Take off at most 5,000 fees at a time.");
  const bad = invoiceReasonProblem(input.reason, "the fee is being taken off");
  if (bad) throw new Error(bad);
  try {
    const r = await apiClient().post("/v1/tenants/{tenantId}/finance/fee-removals", {
      path: { tenantId },
      body: { term_id: input.termId, line_ids: lineIds, reason: input.reason.trim() },
      tenantId,
      timeoutMs: BILL_TERM_TIMEOUT_MS,
    });
    forgetTermData();
    return r.fee_removal;
  } catch (err) {
    return feeRemovalRefusal(err);
  }
}

/** What a refused "Put a fee back" means to the office, in words; anything else is passed on as it is. */
export function feeRestoreRefusal(err: unknown): never {
  if (isApiError(err)) {
    const m = err.message;
    if (err.code === "forbidden") throw new Error("Only a school administrator can put a fee back on invoices.");
    if (err.code === "not_found") throw new Error("That term could not be found. Close this window, refresh the page and try again.");
    if (err.code === "conflict") throw new Error("An invoice changed while the fees were being put back. Nothing was changed: try again.");
    if (err.code === "validation_error") {
      if (/must be fee lines on this term/i.test(m)) throw new Error("Some of the chosen fees are not on this term's invoices any more. The list has been read again: check it and try again.");
      if (/reason must be/i.test(m)) throw new Error("Say why the fee is being put back, in 3 to 300 characters.");
      if (/takes at most/i.test(m)) throw new Error("At most 5,000 fees can be put back in one go. Put back fewer, then run it again.");
    }
  }
  throw err;
}

/**
 * Puts the chosen fee lines, taken off the term's invoices earlier, back on, with the reason (the API checks each line again and says which
 * it left, and why). As long as a billing run may take.
 */
export async function apiRestoreFees(input: { termId: string; lineIds: readonly string[]; reason: string }, tenantId: string): Promise<ApiFeeRestoreRun> {
  const lineIds = [...new Set(input.lineIds)];
  if (lineIds.length === 0) throw new Error("Tick at least one fee to put back.");
  if (lineIds.length > FEE_REMOVAL_MAX_LINES) throw new Error("Put back at most 5,000 fees at a time.");
  const bad = invoiceReasonProblem(input.reason, "the fee is being put back");
  if (bad) throw new Error(bad);
  try {
    const r = await apiClient().post("/v1/tenants/{tenantId}/finance/fee-restorations", {
      path: { tenantId },
      body: { term_id: input.termId, line_ids: lineIds, reason: input.reason.trim() },
      tenantId,
      timeoutMs: BILL_TERM_TIMEOUT_MS,
    });
    forgetTermData();
    return r.fee_restoration;
  } catch (err) {
    return feeRestoreRefusal(err);
  }
}
