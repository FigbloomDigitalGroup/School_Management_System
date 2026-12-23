import type { Tx } from "../../db/sql.js";
import { describeError, logWarn } from "../../log.js";
import { enqueueNotificationEvent } from "../notifications/service.js";
import { normaliseKenyaPhone, sendSms, type SmsItem, type SmsProvider, type TenantRunner } from "../sms/index.js";
import { getInvoice } from "./invoices.js";
import { getPayment, type PaymentMethod } from "./payments.js";

/**
 * Payment receipts to parents (owner decisions 23 Dec 2026, docs/SMS.md "The four texts", migration 207).
 *
 * When the office records a fee payment (`POST .../finance/payments`, which also confirms a parent's proof) or matches a bank statement
 * line to an invoice (which records a bank payment), the learner's guardians are told:
 *   - a TEXT to each distinct guardian phone on file (purpose `payment`), unless the school turned receipt texts off
 *     (`sms_school_preferences.payment_receipts`, on by default). Each text uses one of the school's monthly texts;
 *   - an IN-APP notice to each live parent account (`finance_invoice_notice_users`, migration 203), whatever the switch says.
 * Online M-Pesa prompts are not included: they are switched off on the API (FIG-1874).
 *
 * Two steps, like the fee invoice: `preparePaymentReceipt` inside the payment's own transaction (reads the payment, learner, guardians
 * and the switch, and enqueues the in-app notice, so the notice exists only if the payment does), then `sendPaymentReceiptTexts`
 * after that transaction has committed (the SMS service opens its own short transactions and never holds one while Celcom is called).
 * A text never makes the payment fail: the payment is already recorded when the texts go.
 */

const METHOD_WORD: Record<PaymentMethod, string> = { mpesa: "M-Pesa", bank: "bank", cash: "cash", cheque: "cheque" };
/** A long bank reference would push the text into a second segment; the office has the full one. */
const REFERENCE_IN_TEXT = 24;

/** 500000 -> "KES 5,000"; 500050 -> "KES 5,000.50". */
export function formatShillingsForText(amountMinor: number): string {
  const whole = amountMinor % 100 === 0;
  const n = (amountMinor / 100).toLocaleString("en-US", { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 });
  return `KES ${n}`;
}

/** "Term 1" + "2027" -> "Term 1 2027"; a term label that already names its year is kept as it is. */
export function receiptTermLabel(termLabel: string | null | undefined, yearLabel: string | null | undefined): string {
  const term = termLabel?.trim() || "This term";
  const year = yearLabel?.trim();
  return year && !term.includes(year) ? `${term} ${year}` : term;
}

export interface ReceiptTextInput {
  amountMinor: number;
  method: PaymentMethod;
  /** The M-Pesa receipt, or the bank / cheque / cash reference; null when there is none. */
  reference: string | null;
  learnerName: string;
  admissionNo: string;
  termLabel: string;
  /** The invoice's balance after this payment. */
  balanceMinor: number;
}

/**
 * The receipt text, WITHOUT the school's name (the SMS service puts "<School>: " in front). For example
 * "Payment of KES 5,000 received for Jane Wanjiru (Adm 1234), M-Pesa QWE12ABC34. Term 1 2027 balance: KES 12,000. Thank you."
 */
export function buildPaymentReceiptText(r: ReceiptTextInput): string {
  const ref = r.reference?.trim() ? r.reference.trim().slice(0, REFERENCE_IN_TEXT) : null;
  const how = ref ? `${METHOD_WORD[r.method]} ${ref}` : METHOD_WORD[r.method];
  const balance = r.balanceMinor <= 0 ? `${r.termLabel} fees are fully paid.` : `${r.termLabel} balance: ${formatShillingsForText(r.balanceMinor)}.`;
  return `Payment of ${formatShillingsForText(r.amountMinor)} received for ${r.learnerName.trim()} (Adm ${r.admissionNo.trim()}), ${how}. ${balance} Thank you.`;
}

export interface PreparedPaymentReceipt {
  paymentId: string;
  invoiceId: string;
  /** The school's switch (`sms_school_preferences.payment_receipts`; no row = on). */
  textsOn: boolean;
  /** One text per distinct guardian phone; empty when the switch is off or no guardian has a phone. */
  items: SmsItem[];
  /** Live guardians of the learner with no phone on file (nobody to text). */
  guardiansWithoutPhone: number;
  /** Parent accounts told in the app (0 when no guardian has a live account). */
  inAppQueued: number;
}

/** Whether the school texts payment receipts (on unless a school administrator turned it off). */
export async function paymentReceiptTextsOn(tx: Tx, tenantId: string): Promise<boolean> {
  const r = await tx.query<{ payment_receipts: boolean }>(`SELECT payment_receipts FROM sms_school_preferences WHERE tenant_id = $1`, [tenantId]);
  return r.rows[0]?.payment_receipts ?? true;
}

/**
 * Step 1, inside the transaction that recorded the payment (the caller has authorised `resource.finance.write`). Builds the texts and
 * enqueues the in-app notice. Nothing for a payment that is not a success.
 */
export async function preparePaymentReceipt(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; paymentId: string },
): Promise<PreparedPaymentReceipt> {
  const payment = await getPayment(tx, { tenantId: input.tenantId, paymentId: input.paymentId });
  const empty: PreparedPaymentReceipt = { paymentId: payment.id, invoiceId: payment.invoice_id, textsOn: false, items: [], guardiansWithoutPhone: 0, inAppQueued: 0 };
  if (payment.status !== "success") return empty;
  const invoice = await getInvoice(tx, { tenantId: input.tenantId, invoiceId: payment.invoice_id });
  if (invoice.voided_at) return empty;

  const learner = (
    await tx.query<{ full_name: string; admission_no: string }>(`SELECT full_name, admission_no FROM learners WHERE tenant_id = $1 AND id = $2`, [
      input.tenantId,
      invoice.learner_id,
    ])
  ).rows[0];
  if (!learner) return empty;
  const term = (
    await tx.query<{ term_label: string | null; year_label: string | null }>(
      `SELECT t.label AS term_label, y.label AS year_label
         FROM academic_terms t
         LEFT JOIN academic_years y ON y.tenant_id = t.tenant_id AND y.id = t.academic_year_id
        WHERE t.tenant_id = $1 AND t.id = $2`,
      [input.tenantId, invoice.term_id],
    )
  ).rows[0];
  const guardians = await tx.query<{ id: string; phone: string | null }>(
    `SELECT g.id, g.phone
       FROM guardian_links gl
       JOIN guardians g ON g.tenant_id = gl.tenant_id AND g.id = gl.guardian_id
      WHERE gl.tenant_id = $1 AND gl.learner_id = $2 AND gl.archived_at IS NULL AND g.active AND g.archived_at IS NULL
      ORDER BY gl.is_primary_payer DESC, g.full_name, g.id`,
    [input.tenantId, invoice.learner_id],
  );
  const textsOn = await paymentReceiptTextsOn(tx, input.tenantId);

  const text = buildPaymentReceiptText({
    amountMinor: payment.amount_minor,
    method: payment.method,
    reference: payment.method === "mpesa" ? payment.mpesa_receipt : payment.reference,
    learnerName: learner.full_name,
    admissionNo: learner.admission_no,
    termLabel: receiptTermLabel(term?.term_label, term?.year_label),
    balanceMinor: invoice.balance_minor,
  });

  // One text per phone: two guardians sharing a number get one text. The dedupe key also makes a retried send safe.
  const items: SmsItem[] = [];
  const seen = new Set<string>();
  let guardiansWithoutPhone = 0;
  for (const g of guardians.rows) {
    if (!g.phone?.trim()) {
      guardiansWithoutPhone++;
      continue;
    }
    const key = normaliseKenyaPhone(g.phone) ?? `guardian:${g.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!textsOn) continue;
    items.push({ purpose: "payment", phone: g.phone, text, guardianId: g.id, sourceId: payment.id, dedupeKey: `payment:${payment.id}:${key}` });
  }

  // In the app: the live parent accounts of the same guardians (one notice per account), through the 203 definer.
  const accounts = await tx.query<{ user_id: string }>(`SELECT DISTINCT user_id FROM public.finance_invoice_notice_users($1::uuid) ORDER BY user_id`, [invoice.id]);
  const userIds = accounts.rows.map((a) => a.user_id);
  let inAppQueued = 0;
  if (userIds.length > 0) {
    await enqueueNotificationEvent(tx, {
      tenantId: input.tenantId,
      eventType: "finance.payment.received",
      category: "finance",
      idempotencyKey: `payment-receipt:${payment.id}`,
      recipientUserIds: userIds,
      title: `Payment received - ${learner.full_name.trim()}`,
      body: text,
      channels: ["in_app", "push"],
      metadata: {
        payment_id: payment.id,
        invoice_id: invoice.id,
        learner_id: invoice.learner_id,
        amount_minor: payment.amount_minor,
        balance_minor: invoice.balance_minor,
        method: payment.method,
      },
      createdBy: input.actorUserId,
    });
    inAppQueued = userIds.length;
  }

  return { paymentId: payment.id, invoiceId: invoice.id, textsOn, items, guardiansWithoutPhone, inAppQueued };
}

/** What the office is told about the receipt (the `receipt` part of the record-payment and bank-match answers). */
export interface PaymentReceiptOutcome {
  /** The school's switch for receipt texts. */
  texts_on: boolean;
  /** Parent accounts told in the app. */
  in_app_queued: number;
  /** Live guardians with no phone on file. */
  guardians_without_phone: number;
  /** The texts: distinct phones asked for, then what happened to them. */
  sms: { phones: number; sent: number; failed: number; refused_limit: number; not_configured: number; invalid_number: number };
}

export interface PaymentReceiptContext {
  /** `smsRunnerForRoute(pool, tenantId, userId)`. */
  runSms: TenantRunner;
  createdBy: string | null;
  /** Tests pass a fake Celcom; otherwise the configured one. */
  provider?: SmsProvider;
}

/**
 * Step 2, AFTER the payment's transaction has committed. Sends the texts through the SMS service (monthly limit, log, Celcom) and says
 * what happened. Never throws: a database error while texting is logged (ids and counts only) and reported as failed texts.
 */
export async function sendPaymentReceiptTexts(prepared: PreparedPaymentReceipt, ctx: PaymentReceiptContext): Promise<PaymentReceiptOutcome> {
  const sms = { phones: prepared.items.length, sent: 0, failed: 0, refused_limit: 0, not_configured: 0, invalid_number: 0 };
  if (prepared.items.length > 0) {
    try {
      const result = await sendSms(ctx.runSms, prepared.items, { createdBy: ctx.createdBy, provider: ctx.provider });
      sms.sent = result.counts.sent;
      sms.failed = result.counts.failed;
      sms.refused_limit = result.counts.refused_limit;
      sms.not_configured = result.counts.not_configured;
      sms.invalid_number = result.counts.invalid_number;
      // `duplicate` (already texted for this payment) is counted in none of these.
    } catch (err) {
      logWarn("payment_receipt_sms_failed", { ...describeError(err), reason: "payment_receipt", outcome: String(prepared.items.length) });
      sms.failed = prepared.items.length;
    }
  }
  return {
    texts_on: prepared.textsOn,
    in_app_queued: prepared.inAppQueued,
    guardians_without_phone: prepared.guardiansWithoutPhone,
    sms,
  };
}
