import type { PayInput, PayOptions, PayResult, PaymentMethods } from "../mpesaPay";
import { outcomeOf } from "../mpesaPay";
import type { PaymentProof } from "../paymentProofs";
import type { ParsedPaymentSms } from "../paymentSms";
import { newIdempotencyKey } from "../queue";
import { apiClient } from "./client";
import { isApiError, userMessage } from "./errors";
import { apiFetchChildFees, apiFetchChildren, familyTenantId } from "./parentApi";
import type { components } from "./schema";

/**
 * Paying a fee by M-Pesa from a parent's account on apps/api (the API side of `payWithMpesa`).
 *
 * `POST .../finance/mpesa/prompts` asks the server for the prompt; it is allowed for a parent whose live account link reaches the
 * invoice's child (any other caller is a 403). Nothing here decides that a payment worked: only the provider's confirmation makes
 * the payment `success`, and this reads the payment back until it says so. A parent may not read `GET /finance/payments/{id}` (that is
 * the office's), so the payment is read from the child's own fees (`/me/children/{learnerId}/fees`), which lists it with its status.
 */

const START_TIMEOUT_MS = 30_000;

function aborted(): Error {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(aborted()); return; }
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    function onAbort() { clearTimeout(timer); reject(aborted()); }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

type FamilyInvoice = components["schemas"]["FamilyInvoice"];

/** The invoice and the child it belongs to, found among the caller's own children (a learner's is themselves); null when none of them has it. */
async function findInvoice(invoiceId: string): Promise<{ learnerId: string; invoice: FamilyInvoice } | null> {
  for (const child of await apiFetchChildren()) {
    const invoice = (await apiFetchChildFees(child.learner_id)).find((i) => i.id === invoiceId);
    if (invoice) return { learnerId: child.learner_id, invoice };
  }
  return null;
}

/** The child the invoice belongs to, when the caller did not say. */
async function learnerOfInvoice(invoiceId: string): Promise<string | null> {
  return (await findInvoice(invoiceId))?.learnerId ?? null;
}

export async function apiPayWithMpesa(input: PayInput, options: PayOptions = {}): Promise<PayResult> {
  const { onPrompted, signal, intervalMs = 3000, timeoutMs = 90_000 } = options;
  const tenantId = familyTenantId();

  let paymentId: string;
  try {
    const started = await apiClient().post("/v1/tenants/{tenantId}/finance/mpesa/prompts", {
      path: { tenantId }, body: { invoice_id: input.invoiceId, amount_minor: input.amountCents, msisdn: input.msisdn }, tenantId, timeoutMs: START_TIMEOUT_MS,
    });
    paymentId = started.payment.id;
  } catch (err) {
    // 503: M-Pesa is not set up for the school, or is down: pay by the school's own details instead.
    if (isApiError(err) && err.status === 503) return { kind: "unavailable" };
    // 502: the provider refused the prompt and the payment is recorded as failed. No money moved.
    if (isApiError(err) && err.status === 502) return { kind: "failed", reason: "unreachable" };
    return { kind: "rejected", message: userMessage(err) || "The payment could not be started. Try again." };
  }

  onPrompted?.();

  const learnerId = input.learnerId ?? (await learnerOfInvoice(input.invoiceId).catch(() => null));
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await sleep(intervalMs, signal);
    // A lookup that fails (no signal for a moment) is not an answer: keep waiting.
    const invoices = learnerId ? await apiFetchChildFees(learnerId).catch(() => null) : null;
    const payment = invoices?.flatMap((i) => i.payments).find((p) => p.id === paymentId);
    const outcome = payment ? outcomeOf({ status: payment.status, failure_reason: payment.failure_reason, mpesa_receipt: payment.mpesa_receipt }) : null;
    if (outcome) return outcome;
    if (Date.now() >= deadline) return { kind: "unconfirmed" };
  }
}

// ---------------------------------------------------------------- a payment proof, pasted

/** What the API accepts as a transaction code (`FinanceSubmitProofRequest.txn_code`). Every code `parsePaymentSms` reads fits it. */
const TXN_CODE = /^[A-Za-z0-9][A-Za-z0-9.-]{3,40}$/;
const SMS_MIN = 10;
const SMS_MAX = 2000;
const NOTE_MAX = 500;

/**
 * Sends a family's proof of payment from the confirmation message they pasted: `POST .../finance/proofs`, a fresh idempotency key per call.
 * A parent may send it for a child they are linked to, a learner for their own invoice (anyone else is a 403 with the same words, and so
 * is an invoice that does not exist); the server decides which, from the sign-in, and records who sent it. The proof is a pasted message only: the API
 * keeps no file (no object storage yet), so none is sent here, and the caller must not offer one (`paymentProofFiles`). The school's
 * statement is still checked by the office, which confirms a proof only by recording its payment.
 *
 * The server's refusals are written for people and are used as they are: the invoice is voided, the code is already recorded as a
 * payment, the same code is already waiting for review (409), the account is not linked to the learner (403). What the screen could
 * already know is said before anything is sent. Nothing is sent without a transaction code: it is what the office looks up.
 */
export async function apiSubmitPaymentProof(input: {
  invoiceId: string;
  note?: string;
  sms: { text: string; parsed: ParsedPaymentSms };
}): Promise<void> {
  const text = input.sms.text.trim();
  const p = input.sms.parsed;
  if (!p.code) throw new Error("There is no transaction code in that message.");
  if (!TXN_CODE.test(p.code)) throw new Error("The transaction code in that message is not one the school can accept. Check you pasted the whole confirmation message.");
  if (text.length < SMS_MIN) throw new Error("That message is too short to be a payment confirmation. Paste the whole message.");
  if (text.length > SMS_MAX) throw new Error(`That message is too long (${SMS_MAX} characters at most). Paste only the confirmation message.`);
  const note = input.note?.trim();
  if (note && note.length > NOTE_MAX) throw new Error(`The note is too long (${NOTE_MAX} characters at most).`);

  const tenantId = familyTenantId();
  const body: components["schemas"]["FinanceSubmitProofRequest"] = {
    invoice_id: input.invoiceId,
    sms_text: text,
    txn_source: p.source,
    txn_code: p.code,
    ...(note ? { note } : {}),
    ...(p.amountCents !== null && p.amountCents > 0 ? { txn_amount_minor: p.amountCents } : {}),
    ...(p.paidAt ? { txn_at: p.paidAt } : {}),
    ...(p.payee ? { txn_payee: p.payee.slice(0, 120) } : {}),
    ...(p.payeeNumber ? { txn_payee_number: p.payeeNumber.slice(0, 30) } : {}),
    ...(p.account ? { txn_account: p.account.slice(0, 60) } : {}),
  };
  try {
    await apiClient().post("/v1/tenants/{tenantId}/finance/proofs", { path: { tenantId }, body, tenantId, idempotencyKey: newIdempotencyKey() });
  } catch (err) {
    // The form shows `.message`; the API's own words for a refusal, ours for the failures that have none (offline, timed out).
    throw new Error(isApiError(err) ? userMessage(err) : err instanceof Error ? err.message : "The proof could not be sent.");
  }
}

// ---------------------------------------------------------------- the school's own ways to pay

/**
 * The school's paybill, till, bank details and note for payers: the API side of `fetchPaymentMethods`.
 *
 * They are five fields of the school record itself (`GET /v1/tenants/{tenantId}`: `paymentPaybill`, `paymentPaybillAccount`, `paymentTill`,
 * `paymentBankDetails`, `paymentNotes`), which the API gives to every member who may read the school (a parent, a learner, the bursar); only a full school
 * administrator may change them. Nothing here asks for the school profile, which a parent may not read. The record is read fresh each
 * time, not from the session's kept copy: a payer must never be shown a paybill the school has since changed.
 *
 * As on Supabase: null when the school has set no paybill, till or bank (a note alone is not a way to pay), and null when the school
 * cannot be read by this person (403 or 404, the way row security hides the row). Any other failure (offline, a server error) is thrown.
 */
export async function apiFetchPaymentMethods(tenantId: string): Promise<PaymentMethods | null> {
  let record;
  try {
    record = await apiClient().get("/v1/tenants/{tenantId}", { path: { tenantId }, tenantId });
  } catch (err) {
    if (isApiError(err) && (err.code === "forbidden" || err.code === "not_found")) return null;
    throw err;
  }
  const methods = {
    paybill: record.paymentPaybill ?? null,
    // An API from before migration 181 sends no such key: read as no account number.
    paybillAccount: record.paymentPaybillAccount ?? null,
    till: record.paymentTill ?? null,
    bank: record.paymentBankDetails ?? null,
    notes: record.paymentNotes ?? null,
  };
  return methods.paybill || methods.till || methods.bank ? methods : null;
}

/**
 * Whether the school can send this family an M-Pesa payment prompt: `mpesaPromptAvailable` on the school record (`GET /v1/tenants/{tenantId}`), which is
 * true only once the school has connected its OWN paybill and tested the connection (apps/api/docs/MPESA-SCHOOL-CONNECTION.md). It is a plain yes or no,
 * readable by every member who may read the school. Read fresh each time, like the school's ways to pay, so a school that has just connected or
 * disconnected is not shown a stale button.
 *
 * False when the API does not say (an older API has no such field), and false when this person cannot read the school (403 or 404). Any other failure
 * (offline, a server error) is thrown; the screens treat that as "not offered", which is the safe answer: the family is shown how to pay by paybill.
 */
export async function apiFetchMpesaPromptAvailable(tenantId: string): Promise<boolean> {
  try {
    const record = await apiClient().get("/v1/tenants/{tenantId}", { path: { tenantId }, tenantId });
    return record.mpesaPromptAvailable === true;
  } catch (err) {
    if (isApiError(err) && (err.code === "forbidden" || err.code === "not_found")) return false;
    throw err;
  }
}

/**
 * The payment proofs already sent for one invoice, newest first: the API side of `listPaymentProofs`, which the phone's Payment proof
 * card reads when it opens and again after each send.
 *
 * The API has no read of one invoice's proofs: they come with the invoice on the child's fees (`GET .../me/children/{learnerId}/fees`,
 * the `proofs` of each invoice), so the invoice is found among the caller's own children, as the M-Pesa read-back does. An invoice that
 * is not one of theirs has no proofs for them: an empty list, as Supabase's row security gives. Read fresh every time, so a proof just
 * sent is in the list.
 *
 * Differences from Supabase: a proof never carries a stored file here (`file_path` is null; the API keeps the file's name only), and
 * `uploaded_at` is the API's `created_at`.
 */
export async function apiListPaymentProofs(invoiceId: string): Promise<PaymentProof[]> {
  const found = await findInvoice(invoiceId);
  if (!found) return [];
  return found.invoice.proofs
    .map((p): PaymentProof => ({
      id: p.id, invoice_id: invoiceId, file_path: null, file_name: p.file_name, note: p.note, status: p.status, uploaded_at: p.created_at,
      txn_code: p.txn_code, txn_amount_cents: p.txn_amount_minor, rejection_reason: p.rejection_reason,
    }))
    .sort((a, b) => b.uploaded_at.localeCompare(a.uploaded_at));
}
