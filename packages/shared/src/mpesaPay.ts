import { apiFetchMpesaPromptAvailable, apiFetchPaymentMethods, apiPayWithMpesa } from "./api/parentPayApi";
import { onApi } from "./backend";
import { supabase } from "./supabase";
import { EdgeError, invokeEdge } from "./edge";
import { PAYMENT_FAILURES } from "./fees";
import type { Payment } from "./types";

/**
 * Paying a fee by M-Pesa, from a parent's or learner's phone or browser.
 *
 * The one rule: this code never decides that a payment worked. The
 * mpesa-stk-push function creates a *pending* payment and asks Safaricom to
 * raise the PIN prompt; only Safaricom's callback, confirmed by mpesa-callback
 * against Daraja, can set it to success. Here we ask for the prompt, then read
 * the payment row until it settles. So "received" on screen always means the
 * database says it was.
 */

export type PaymentFailure = keyof typeof PAYMENT_FAILURES;

export type PayResult =
  /** Safaricom confirmed it. The invoice has already moved. */
  | { kind: "success"; receipt: string | null }
  /** It did not go through, and no money left the account (the reason's copy in PAYMENT_FAILURES says so). */
  | { kind: "failed"; reason: PaymentFailure }
  /** We stopped waiting without an answer. The payment may still arrive; do not tell the payer it failed, or to pay again. */
  | { kind: "unconfirmed" }
  /** Online M-Pesa isn't available for this school (or right now). Nothing was sent; pay by the school's own details instead. */
  | { kind: "unavailable" }
  /** The request was refused before any prompt was sent (wrong amount, not this person's invoice, ...). Nothing was sent. */
  | { kind: "rejected"; message: string };

export interface PayInput {
  invoiceId: string;
  amountCents: number;
  /** 2547XXXXXXXX / 2541XXXXXXXX, from normaliseMsisdn(). */
  msisdn: string;
  /** The child the invoice is for. The API reads the payment back from the child's own fees; without it, the parent's children are searched for the invoice. */
  learnerId?: string;
}

export interface PayOptions {
  /** Called once the prompt has been sent: the payer should now look at their phone. */
  onPrompted?: () => void;
  /** Stops waiting (the screen was closed). payWithMpesa then rejects with an AbortError; the payment itself carries on. */
  signal?: AbortSignal;
  /** How often to look at the payment, and how long to keep looking. Safaricom's prompt itself lasts about a minute. */
  intervalMs?: number;
  timeoutMs?: number;
}

const START_TIMEOUT_MS = 30_000;
/**
 * While waiting, once the prompt is this old, ask mpesa-stk-push to "check" the
 * payment every CHECK_EVERY_MS: it asks Daraja and settles a payment the callback
 * couldn't confirm (Daraja's sandbox throttles that query), exactly as the
 * callback would. Spaced out so the checks don't add to the throttling.
 */
const CHECK_AFTER_MS = 25_000;
const CHECK_EVERY_MS = 15_000;
const CHECK_TIMEOUT_MS = 25_000;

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

type PaymentRow = Pick<Payment, "status" | "failure_reason" | "mpesa_receipt">;

/** null while the payment is still pending. */
export function outcomeOf(row: PaymentRow): Exclude<PayResult, { kind: "unavailable" | "rejected" }> | null {
  switch (row.status) {
    case "success":
      return { kind: "success", receipt: row.mpesa_receipt };
    case "failed":
    case "cancelled":
    case "timeout": {
      const fallback: PaymentFailure = row.status === "failed" ? "unreachable" : row.status;
      const reason = row.failure_reason && row.failure_reason in PAYMENT_FAILURES ? (row.failure_reason as PaymentFailure) : fallback;
      return { kind: "failed", reason };
    }
    default:
      return null;
  }
}

/** Asks for the prompt, then waits for Safaricom's answer to appear on the payment row. */
export async function payWithMpesa(input: PayInput, options: PayOptions = {}): Promise<PayResult> {
  if (onApi()) return apiPayWithMpesa(input, options);
  const { onPrompted, signal, intervalMs = 3000, timeoutMs = 90_000 } = options;

  let paymentId: string;
  try {
    const started = await invokeEdge<{ payment_id?: string }>(
      "mpesa-stk-push",
      { invoice_id: input.invoiceId, amount_cents: input.amountCents, msisdn: input.msisdn },
      { timeoutMs: START_TIMEOUT_MS },
    );
    if (!started?.payment_id) return { kind: "rejected", message: "The payment could not be started. Try again." };
    paymentId = started.payment_id;
  } catch (err) {
    // 503: the function says M-Pesa isn't set up for this school, or the gateway has nothing behind it.
    if (err instanceof EdgeError && err.status === 503) return { kind: "unavailable" };
    return { kind: "rejected", message: err instanceof Error ? err.message : "The payment could not be started. Try again." };
  }

  onPrompted?.();

  const promptedAt = Date.now();
  const deadline = promptedAt + timeoutMs;
  let lastCheck = -Infinity;
  for (;;) {
    await sleep(intervalMs, signal);
    if (Date.now() - promptedAt >= CHECK_AFTER_MS && Date.now() - lastCheck >= CHECK_EVERY_MS) {
      lastCheck = Date.now();
      // Best effort: whatever it answers, the payment row below is what counts.
      await invokeEdge("mpesa-stk-push", { action: "check", payment_id: paymentId }, { timeoutMs: CHECK_TIMEOUT_MS, signal }).catch(() => undefined);
      if (signal?.aborted) throw aborted();
    }
    // A lookup that fails (no signal for a moment) is not an answer: keep waiting.
    const { data } = await supabase()
      .from("payments")
      .select("status, failure_reason, mpesa_receipt")
      .eq("id", paymentId)
      .maybeSingle<PaymentRow>();
    const outcome = data ? outcomeOf(data) : null;
    if (outcome) return outcome;
    if (Date.now() >= deadline) return { kind: "unconfirmed" };
  }
}

/**
 * What the pay button should show, from the capability and the school's own answer. `backendOffers` is `parentCapabilities().mpesaPrompt` (or the student's):
 * whether this backend can send a prompt at all. Supabase decides by that alone, so its button is right the first time it is drawn and never changes. The API
 * decides per school: until `fetchMpesaPromptAvailable` has answered (`answer` null or undefined) the family is shown "How to pay", the safe default, and
 * `known` is false so a screen can wait before it opens the pay dialog. A failed answer is passed as false.
 */
export function mpesaPromptState(backendOffers: boolean, answer: boolean | null | undefined): { offered: boolean; known: boolean } {
  if (!backendOffers) return { offered: false, known: true };
  if (!onApi()) return { offered: true, known: true };
  if (answer === null || answer === undefined) return { offered: false, known: false };
  return { offered: answer, known: true };
}

/**
 * Whether this school can send its families an M-Pesa prompt: the capability, and on the API build the school's own connection (it must have connected its
 * own paybill and tested it; `apiFetchMpesaPromptAvailable`). Supabase has one platform-wide setup, so the capability is the whole answer there (a school
 * that is not set up still answers 503 to the attempt, and the pay dialog says so). A backend that does not offer prompts at all is false without a call.
 */
export async function fetchMpesaPromptAvailable(tenantId: string, backendOffers: boolean): Promise<boolean> {
  if (!backendOffers) return false;
  if (onApi()) return apiFetchMpesaPromptAvailable(tenantId);
  return true;
}

export interface PaymentMethods {
  paybill: string | null;
  /** The account number to give with the paybill. API build only (apps/api migration 181); absent on Supabase. */
  paybillAccount?: string | null;
  till: string | null;
  bank: string | null;
  notes: string | null;
}

/** The school's own ways to pay (paybill, till, bank, a note), as set in admin Settings. null when none are set. On the API build they come from the school record (apiFetchPaymentMethods). */
export async function fetchPaymentMethods(tenantId: string): Promise<PaymentMethods | null> {
  if (onApi()) return apiFetchPaymentMethods(tenantId);
  const { data } = await supabase()
    .from("tenants")
    .select("payment_paybill, payment_till, payment_bank_details, payment_notes")
    .eq("id", tenantId)
    .maybeSingle<{ payment_paybill: string | null; payment_till: string | null; payment_bank_details: string | null; payment_notes: string | null }>();
  if (!data) return null;
  const methods = { paybill: data.payment_paybill, till: data.payment_till, bank: data.payment_bank_details, notes: data.payment_notes };
  return methods.paybill || methods.till || methods.bank ? methods : null;
}
