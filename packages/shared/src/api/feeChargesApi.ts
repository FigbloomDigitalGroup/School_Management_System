import type { FeeCharge } from "../feeCharges";
import { apiClient } from "./client";
import { isApiError } from "./errors";
import { apiFetchTenantCurrentTerm } from "./feesApi";
import { listApiIssues } from "./inventoryApi";
import { API_PAGE_LIMIT, listAllPages } from "./paging";
import { activeTenantId } from "./peopleApi";
import { settlePool } from "./pool";
import type { components } from "./schema";
import { permissionCodes } from "./sessionApi";

/**
 * Charging a learner's family for a lost or damaged hand-out, on apps/api: the API side of feeCharges.ts (W1.7,
 * apps/api/docs/INVENTORY-ISSUES-FEES.md).
 *
 * Handled here rather than in the screens:
 *  - The API's `POST /finance/invoices/{invoiceId}/charges` wants the invoice, not the learner, so it is looked up first: the learner's invoice for the
 *    current term (`GET /finance/invoices?learnerId=&termId=`). No invoice yet is said in words (the term has to be billed first).
 *  - The route answers with the invoice, not the charge, so `apiChargeLearner` returns the invoice's id.
 *  - A charge is cancelled with `POST .../charges/{chargeId}/void`, which needs the invoice too: the charge read by
 *    `apiFetchIssueCharges` carries its `invoiceId`.
 *  - The link from a charge to its hand-out is `inventory_issue_id` on the charge, in `GET /finance/invoices/{invoiceId}`. There is
 *    no list of charges by hand-out, so `apiFetchIssueCharges` reads the invoices of the learners who have a lost or damaged
 *    item (one list each, then the detail of those invoices that carry a charge), a few at a time.
 *  - Charging, and reading the invoices to show what is charged, need the Fees area (`resource.finance.administer` and `.read`).
 *    `apiCanChargeToFees` says whether the signed-in person has both, so a person without them is not shown a button that always
 *    fails; a refusal that still comes back is said in words.
 */

type ApiInvoice = components["schemas"]["FinanceInvoice"];
type ApiCharge = components["schemas"]["FinanceCharge"];

/** Invoice reads in flight at once when looking for the charges that belong to hand-outs. */
export const CHARGE_LOOKUP_CONCURRENCY = 4;

export function feeChargeFromApi(c: ApiCharge, invoice: Pick<ApiInvoice, "id" | "learner_id">): FeeCharge {
  return {
    id: c.id,
    invoiceId: invoice.id,
    studentId: invoice.learner_id,
    amountCents: c.amount_minor,
    reason: c.reason,
    // `?? null` keeps an API that does not send the link readable
    issueId: c.inventory_issue_id ?? null,
    createdAt: c.created_at,
    voidedAt: c.voided_at ?? null,
    voidReason: c.void_reason ?? null,
  };
}

/** Whether the signed-in person may charge families and see what has been charged: the Fees area's read and administer permissions. */
export async function apiCanChargeToFees(tenantId: string): Promise<boolean> {
  try {
    const codes = await permissionCodes(tenantId);
    return codes.includes("resource.finance.read") && codes.includes("resource.finance.administer");
  } catch (err) {
    if (isApiError(err) && err.code === "forbidden") return false;
    throw err;
  }
}

function listLearnerInvoices(tenantId: string, learnerId: string, termId?: string): Promise<ApiInvoice[]> {
  return listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/finance/invoices", {
      path: { tenantId },
      query: { learnerId, ...(termId ? { termId } : {}), limit: API_PAGE_LIMIT, cursor },
      tenantId,
    });
    return { items: r.invoices, page: r.page };
  });
}

/**
 * The charges standing against hand-outs, by issue: the Inventory screen's "Charged" marks. Only lost and damaged issues of learners
 * can carry one, so only those learners' invoices are read (every term, as a charge stays on the term it was made in). A person
 * without the Fees area is refused by the invoices, and gets no marks rather than an error.
 */
export async function apiFetchIssueCharges(tenantId: string): Promise<Map<string, FeeCharge>> {
  const out = new Map<string, FeeCharge>();
  try {
    const [lost, damaged] = await Promise.all([listApiIssues(tenantId, "lost"), listApiIssues(tenantId, "damaged")]);
    const chargeable = [...lost, ...damaged].filter((r) => r.learner_id);
    if (chargeable.length === 0) return out;
    const issueIds = new Set(chargeable.map((r) => r.id));
    const learnerIds = [...new Set(chargeable.map((r) => r.learner_id!))];

    const lists = await settlePool(learnerIds, CHARGE_LOOKUP_CONCURRENCY, (learnerId) => listLearnerInvoices(tenantId, learnerId));
    const failed = lists.find((r) => !r.ok);
    if (failed && !failed.ok) throw failed.error;
    // `charges_minor` is the live charges, so an invoice with none has nothing to read
    const withCharges = lists.flatMap((r) => (r.ok ? r.value : [])).filter((i) => i.status !== "voided" && i.charges_minor > 0);

    const details = await settlePool(withCharges, CHARGE_LOOKUP_CONCURRENCY, async (invoice) =>
      ({ invoice, detail: await apiClient().get("/v1/tenants/{tenantId}/finance/invoices/{invoiceId}", { path: { tenantId, invoiceId: invoice.id }, tenantId }) }));
    const failedDetail = details.find((r) => !r.ok);
    if (failedDetail && !failedDetail.ok) throw failedDetail.error;
    for (const d of details) {
      if (!d.ok) continue;
      for (const c of d.value.detail.charges) {
        if (c.voided_at || !c.inventory_issue_id || !issueIds.has(c.inventory_issue_id)) continue;
        out.set(c.inventory_issue_id, feeChargeFromApi(c, d.value.invoice));
      }
    }
    return out;
  } catch (err) {
    if (isApiError(err) && err.code === "forbidden") return new Map();
    throw err;
  }
}

/** What a refused charge or cancel means to the office, in words; anything else is passed on as it is. */
export function chargeRefusal(err: unknown): never {
  if (isApiError(err)) {
    const m = err.message;
    if (err.code === "forbidden") throw new Error("You can't add or cancel fee charges. Ask someone who manages Fees to do it.");
    if (err.code === "not_found") throw new Error("That hand-out or charge could not be found. Refresh the page and try again.");
    if (err.code === "conflict") {
      if (/already has an active charge/i.test(m)) throw new Error("This item has already been charged to the family. Refresh to see the charge.");
      if (/only lost or damaged/i.test(m)) throw new Error("Only an item marked lost, or returned damaged, can be charged to fees.");
      if (/current-term/i.test(m)) throw new Error("Charges go on the current term's invoice, and this learner's invoice is not for the current term.");
      if (/already paid for/i.test(m)) throw new Error("The family has already paid this charge, so it can't be cancelled.");
      if (/already voided/i.test(m)) throw new Error("That charge was already cancelled. Refresh to see it.");
    }
    if (err.code === "validation_error" && /learner must match/i.test(m)) {
      throw new Error("Only a learner's lost or damaged item can be charged, and it must be on that learner's own invoice.");
    }
  }
  throw err;
}

/** Adds a charge to the learner's invoice for the current term. Returns the invoice's id (the route answers with the invoice). */
export async function apiChargeLearner(input: { studentId: string; amountCents: number; reason: string; issueId?: string | null }): Promise<string> {
  const tenantId = activeTenantId();
  if (!Number.isSafeInteger(input.amountCents) || input.amountCents <= 0 || input.amountCents % 100 !== 0) {
    throw new Error("Enter the amount to charge, in whole shillings.");
  }
  const reason = input.reason.trim();
  if (!reason) throw new Error("Say what the charge is for.");
  if (reason.length > 200) throw new Error("What the charge is for can be at most 200 characters.");

  const term = await apiFetchTenantCurrentTerm(tenantId);
  if (!term) throw new Error("No term is marked as the current one, so there is no invoice to charge. Set the current term first.");
  const invoice = (await listLearnerInvoices(tenantId, input.studentId, term.id)).find((i) => i.status !== "voided");
  if (!invoice) throw new Error("This learner has no invoice for the current term yet. Bill the term under Fees first, then charge.");

  try {
    await apiClient().post("/v1/tenants/{tenantId}/finance/invoices/{invoiceId}/charges", {
      path: { tenantId, invoiceId: invoice.id },
      body: { amount_minor: input.amountCents, reason, ...(input.issueId ? { inventory_issue_id: input.issueId } : {}) },
      tenantId,
    });
  } catch (err) {
    chargeRefusal(err);
  }
  return invoice.id;
}

/**
 * Cancels a charge (kept, marked cancelled); the invoice total comes down by its amount. The API needs the invoice the charge is on.
 * `idempotencyKey` is sent only when given (the invoice window keeps one per click), so a call without it is the call it always was.
 */
export async function apiVoidFeeCharge(chargeId: string, reason: string, invoiceId?: string, idempotencyKey?: string): Promise<void> {
  const tenantId = activeTenantId();
  const text = reason.trim();
  if (text.length < 3) throw new Error("Say why the charge is being cancelled, in at least 3 characters.");
  if (text.length > 300) throw new Error("The reason for cancelling can be at most 300 characters.");
  if (!invoiceId) throw new Error("Which invoice that charge is on is not known. Refresh the page and try again.");
  try {
    await apiClient().post("/v1/tenants/{tenantId}/finance/invoices/{invoiceId}/charges/{chargeId}/void", {
      path: { tenantId, invoiceId, chargeId },
      body: { reason: text },
      tenantId,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
  } catch (err) {
    chargeRefusal(err);
  }
}
