import type { Tx } from "../../db/sql.js";
import { conflict } from "../../http/errors.js";
import { recordSecurityEvent } from "../audit/audit.js";
import { enqueueNotificationEvent, type NotificationChannel } from "../notifications/service.js";
import { sendSms, type SmsItem, type SmsOutcomeStatus, type SmsProvider, type SmsSendResult, type TenantRunner } from "../sms/index.js";
import { buildInvoicePdfForTenant, formatKesMinor, invoiceReference, type InvoicePdfData } from "./invoicePdf.js";

export type InvoiceDeliveryChannel = "in_app" | "push" | "email" | "sms" | "whatsapp";

export interface GuardianRecipient {
  guardianId: string;
  fullName: string;
  email: string | null;
  phone: string | null;
  userId: string | null;
  isPrimaryPayer: boolean;
}

export interface ChannelDispatchOutcome {
  channel: "email" | "sms" | "whatsapp";
  guardianId: string;
  target: string;
  /** `refused_limit` and `invalid_number` only happen to an SMS (the school's monthly limit is used up / not a Kenyan mobile number). */
  status: "sent" | "failed" | "not_configured" | "refused_limit" | "invalid_number";
  provider: string;
  messageId?: string | null;
  error?: string | null;
}

export interface EmailSendRequest {
  to: string;
  subject: string;
  text: string;
  attachment?: { filename: string; contentBase64: string; contentType: string };
}

export interface WhatsAppSendRequest {
  to: string;
  message: string;
}

export interface InvoiceDispatchProviders {
  sendEmail(req: EmailSendRequest): Promise<{ status: "sent" | "failed" | "not_configured"; provider: string; messageId?: string | null; error?: string | null }>;
  sendWhatsApp(req: WhatsAppSendRequest): Promise<{ status: "sent" | "failed" | "not_configured"; provider: string; messageId?: string | null; error?: string | null }>;
}

/**
 * Env-backed dispatcher for the e-mail (Resend) and WhatsApp (webhook / Meta Cloud API) channels. Honest `not_configured` when
 * credentials are absent. The SMS channel is not here: it goes through the SMS service (limit, log, Celcom), see `dispatchExternalInvoiceDeliveries`.
 */
export function invoiceDispatchProvidersFromEnv(env: NodeJS.ProcessEnv = process.env): InvoiceDispatchProviders {
  const resendKey = env.RESEND_API_KEY?.trim();
  const emailFrom = env.EMAIL_FROM?.trim() || "billing@figbloom.co.ke";
  const waWebhookUrl = env.WHATSAPP_WEBHOOK_URL?.trim();
  const waApiToken = env.WHATSAPP_API_TOKEN?.trim();

  return {
    async sendEmail(req) {
      if (!resendKey) return { status: "not_configured", provider: "not_configured" };
      try {
        const res = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${resendKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            from: emailFrom,
            to: [req.to],
            subject: req.subject,
            text: req.text,
            ...(req.attachment
              ? { attachments: [{ filename: req.attachment.filename, content: req.attachment.contentBase64 }] }
              : {}),
          }),
          signal: AbortSignal.timeout(10_000),
        });
        const body = (await res.json().catch(() => ({}))) as { id?: string; message?: string };
        if (res.ok) return { status: "sent", provider: "resend", messageId: body.id ?? null };
        return { status: "failed", provider: "resend", error: body.message ?? `HTTP_${res.status}` };
      } catch {
        return { status: "failed", provider: "resend", error: "network_error" };
      }
    },

    async sendWhatsApp(req) {
      if (!waWebhookUrl) return { status: "not_configured", provider: "not_configured" };
      try {
        const res = await fetch(waWebhookUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(waApiToken ? { Authorization: `Bearer ${waApiToken}` } : {}),
          },
          body: JSON.stringify({ to: req.to, text: req.message }),
          signal: AbortSignal.timeout(10_000),
        });
        const body = (await res.json().catch(() => ({}))) as { id?: string; message_id?: string };
        if (res.ok) return { status: "sent", provider: "whatsapp_webhook", messageId: body.id ?? body.message_id ?? null };
        return { status: "failed", provider: "whatsapp_webhook", error: `HTTP_${res.status}` };
      } catch {
        return { status: "failed", provider: "whatsapp_webhook", error: "network_error" };
      }
    },
  };
}

let testOverrideProviders: InvoiceDispatchProviders | null = null;
export function setInvoiceDispatchProvidersForTesting(p: InvoiceDispatchProviders | null): void {
  testOverrideProviders = p;
}
export function getInvoiceDispatchProviders(): InvoiceDispatchProviders {
  return testOverrideProviders ?? invoiceDispatchProvidersFromEnv();
}

export interface PreparedInvoiceDelivery {
  invoiceId: string;
  reference: string;
  filename: string;
  pdfBase64: string;
  subject: string;
  summaryText: string;
  smsText: string;
  recipients: GuardianRecipient[];
  inAppQueued: number;
  outboxId: string | null;
  channels: InvoiceDeliveryChannel[];
}

export function buildInvoiceMessages(data: InvoicePdfData, customMessage?: string | null): { subject: string; summaryText: string; smsText: string } {
  const inv = data.detail.invoice;
  const ref = invoiceReference(inv.id);
  const total = formatKesMinor(inv.total_minor, inv.currency);
  const balance = formatKesMinor(inv.balance_minor, inv.currency);
  const subject = `${data.schoolName}: Fee Invoice ${ref} (${data.termName}) - ${data.learnerName}`;
  const noteLine = customMessage?.trim() ? `\nNote from school: ${customMessage.trim()}\n` : "";
  const summaryText = [
    `Dear Parent/Guardian,`,
    ``,
    `Please find attached the fee invoice for ${data.learnerName} (Adm: ${data.admissionNo}) for ${data.termName}.`,
    `Invoice Ref: ${ref}`,
    `Total Billed: ${total}`,
    `Balance Due: ${balance}`,
    `Due Date: ${inv.due_on}`,
    noteLine,
    `Use reference ${ref} when making payment via M-Pesa or bank transfer.`,
    ``,
    `Regards,`,
    data.schoolName,
  ]
    .filter((l) => l !== "")
    .join("\n");

  const smsText = `${data.schoolName}: Fee invoice ${ref} for ${data.learnerName} (${data.termName}). Balance: ${balance}, due ${inv.due_on}. Ref: ${ref}.`;
  return { subject, summaryText, smsText };
}

/**
 * Step 1 (inside tenant DB transaction): validates invoice, builds PDF, resolves linked guardians
 * (and any linked user accounts), and enqueues in-app/push notifications via the central outbox.
 */
export async function prepareInvoiceDelivery(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    invoiceId: string;
    channels: InvoiceDeliveryChannel[];
    customMessage?: string | null;
  },
): Promise<PreparedInvoiceDelivery> {
  const { filename, pdf, data } = await buildInvoicePdfForTenant(tx, {
    tenantId: input.tenantId,
    invoiceId: input.invoiceId,
  });
  if (data.detail.invoice.voided_at) {
    throw conflict("Cannot send a voided invoice");
  }

  const gRows = await tx.query<{
    id: string;
    full_name: string;
    email: string | null;
    phone: string | null;
    is_primary_payer: boolean;
  }>(
    `SELECT g.id, g.full_name, g.email, g.phone, gl.is_primary_payer
       FROM guardian_links gl
       JOIN guardians g ON g.tenant_id = gl.tenant_id AND g.id = gl.guardian_id
      WHERE gl.tenant_id = $1 AND gl.learner_id = $2 AND gl.archived_at IS NULL AND g.active
      ORDER BY gl.is_primary_payer DESC, g.full_name`,
    [input.tenantId, data.detail.invoice.learner_id],
  );

  // In-app / push go to the guardians' live parent accounts. guardian_accounts is owner-only, so they come from the narrow definer
  // `finance_invoice_notice_users` (migration 203): (guardian_id, user_id) pairs for THIS invoice, nothing else.
  const notifChannels: NotificationChannel[] = [];
  if (input.channels.includes("in_app")) notifChannels.push("in_app");
  if (input.channels.includes("push")) notifChannels.push("push");

  const userByGuardian = new Map<string, string>();
  if (notifChannels.length > 0 && gRows.rows.length > 0) {
    const accounts = await tx.query<{ guardian_id: string; user_id: string }>(
      `SELECT guardian_id, user_id FROM public.finance_invoice_notice_users($1::uuid) ORDER BY guardian_id, user_id`,
      [input.invoiceId],
    );
    for (const a of accounts.rows) if (!userByGuardian.has(a.guardian_id)) userByGuardian.set(a.guardian_id, a.user_id);
  }

  const recipients: GuardianRecipient[] = gRows.rows.map((r) => ({
    guardianId: r.id,
    fullName: r.full_name,
    email: r.email,
    phone: r.phone,
    userId: userByGuardian.get(r.id) ?? null,
    isPrimaryPayer: r.is_primary_payer,
  }));

  const ref = invoiceReference(input.invoiceId);
  const { subject, summaryText, smsText } = buildInvoiceMessages(data, input.customMessage);

  // Enqueue in-app / push notifications inside the transaction for guardians who have linked accounts (one per account).
  const accountUserIds = [...new Set(recipients.map((r) => r.userId).filter((u): u is string => Boolean(u)))];
  let outboxId: string | null = null;
  let inAppQueued = 0;

  if (notifChannels.length > 0 && accountUserIds.length > 0) {
    const outbox = await enqueueNotificationEvent(tx, {
      tenantId: input.tenantId,
      eventType: "finance.invoice.sent",
      category: "finance",
      idempotencyKey: `invoice-send:${input.invoiceId}:${Date.now()}`,
      recipientUserIds: accountUserIds,
      title: `Fee Invoice ${ref} - ${data.learnerName}`,
      body: smsText,
      channels: notifChannels,
      metadata: {
        invoice_id: input.invoiceId,
        learner_id: data.detail.invoice.learner_id,
        reference: ref,
        balance_minor: data.detail.invoice.balance_minor,
        due_on: data.detail.invoice.due_on,
      },
      createdBy: input.actorUserId,
    });
    outboxId = outbox.outboxId;
    inAppQueued = accountUserIds.length;
  }

  return {
    invoiceId: input.invoiceId,
    reference: ref,
    filename,
    pdfBase64: pdf.toString("base64"),
    subject,
    summaryText,
    smsText,
    recipients,
    inAppQueued,
    outboxId,
    channels: input.channels,
  };
}

export interface InvoiceDispatchContext {
  /** E-mail and WhatsApp senders. Defaults to the environment-backed ones. */
  providers?: InvoiceDispatchProviders;
  /** Opens a tenant transaction for the SMS service (a route passes `smsRunnerForRoute(pool, tenantId, userId)`). */
  runSms: TenantRunner;
  /** The user who sent the invoices (written on the sms_messages rows). */
  createdBy: string | null;
  /** Tests pass a fake Celcom; otherwise the configured one. */
  smsProvider?: SmsProvider;
}

const SMS_STATUS: Record<SmsOutcomeStatus, ChannelDispatchOutcome["status"]> = {
  sent: "sent",
  failed: "failed",
  refused_limit: "refused_limit",
  not_configured: "not_configured",
  invalid_number: "invalid_number",
  duplicate: "failed",
};

function smsOutcome(r: GuardianRecipient, result: SmsSendResult, index: number): ChannelDispatchOutcome {
  const o = result.outcomes[index]!;
  const status = SMS_STATUS[o.status];
  return {
    channel: "sms",
    guardianId: r.guardianId,
    target: r.phone ?? "",
    status,
    // the provider that was asked (the school's own, when it has one): Celcom or Onfon
    provider: status === "sent" || status === "failed" ? (o.provider ?? "celcom") : status === "not_configured" ? "not_configured" : "not_sent",
    messageId: o.providerMessageId,
    error: status === "sent" ? null : o.errorCode,
  };
}

/**
 * Step 2 (OUTSIDE any DB transaction, except the SMS service's own short ones): dispatches external email (with PDF attachment),
 * SMS and WhatsApp messages to each guardian with matching contact info. Every SMS of all the invoices passed is reserved and sent in
 * ONE batch through the SMS service (monthly limit, log, Celcom), so a whole term goes out in a few calls, not one per guardian.
 * Returns one outcome list per prepared invoice, in order.
 */
export async function dispatchExternalInvoiceDeliveries(
  list: PreparedInvoiceDelivery[],
  ctx: InvoiceDispatchContext,
): Promise<ChannelDispatchOutcome[][]> {
  const providers = ctx.providers ?? getInvoiceDispatchProviders();

  // 1. every SMS of the run, one batch
  const items: SmsItem[] = [];
  const itemAt = new Map<string, number>();
  list.forEach((prepared, p) => {
    if (!prepared.channels.includes("sms")) return;
    prepared.recipients.forEach((r, i) => {
      if (!r.phone) return;
      itemAt.set(`${p}:${i}`, items.length);
      items.push({
        purpose: "invoice",
        phone: r.phone,
        text: prepared.smsText,
        // the invoice text already starts with the school's name
        prefixSchool: false,
        guardianId: r.guardianId,
        sourceId: prepared.invoiceId,
      });
    });
  });
  const smsResult: SmsSendResult | null =
    items.length > 0 ? await sendSms(ctx.runSms, items, { createdBy: ctx.createdBy, provider: ctx.smsProvider }) : null;

  // 2. e-mail and WhatsApp, in recipient order, with the SMS outcome in between
  const all: ChannelDispatchOutcome[][] = [];
  for (const [p, prepared] of list.entries()) {
    const outcomes: ChannelDispatchOutcome[] = [];
    for (const [i, r] of prepared.recipients.entries()) {
      if (prepared.channels.includes("email") && r.email) {
        const res = await providers.sendEmail({
          to: r.email,
          subject: prepared.subject,
          text: prepared.summaryText,
          attachment: {
            filename: prepared.filename,
            contentBase64: prepared.pdfBase64,
            contentType: "application/pdf",
          },
        });
        outcomes.push({ channel: "email", guardianId: r.guardianId, target: r.email, ...res });
      }

      const at = itemAt.get(`${p}:${i}`);
      if (smsResult && at !== undefined) outcomes.push(smsOutcome(r, smsResult, at));

      if (prepared.channels.includes("whatsapp") && r.phone) {
        const res = await providers.sendWhatsApp({ to: r.phone, message: prepared.summaryText });
        outcomes.push({ channel: "whatsapp", guardianId: r.guardianId, target: r.phone, ...res });
      }
    }
    all.push(outcomes);
  }
  return all;
}

export async function dispatchExternalInvoiceDelivery(prepared: PreparedInvoiceDelivery, ctx: InvoiceDispatchContext): Promise<ChannelDispatchOutcome[]> {
  return (await dispatchExternalInvoiceDeliveries([prepared], ctx))[0]!;
}

export async function recordInvoiceDeliveryAudit(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    prepared: PreparedInvoiceDelivery;
    outcomes: ChannelDispatchOutcome[];
    ip?: string | null;
  },
): Promise<void> {
  await recordSecurityEvent(tx, {
    eventType: "finance.invoice.sent",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: {
      invoiceId: input.prepared.invoiceId,
      reference: input.prepared.reference,
      channels: input.prepared.channels,
      recipientCount: input.prepared.recipients.length,
      inAppQueued: input.prepared.inAppQueued,
      externalSent: input.outcomes.filter((o) => o.status === "sent").length,
      externalFailed: input.outcomes.filter((o) => o.status === "failed").length,
      externalNotConfigured: input.outcomes.filter((o) => o.status === "not_configured").length,
      // counts only: no phone number or text is ever written to the audit log
      externalRefusedLimit: input.outcomes.filter((o) => o.status === "refused_limit").length,
      externalInvalidNumber: input.outcomes.filter((o) => o.status === "invalid_number").length,
    },
    ip: input.ip,
  });
}
