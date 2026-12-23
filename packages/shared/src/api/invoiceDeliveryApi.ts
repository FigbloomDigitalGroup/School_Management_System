import { apiClient } from "./client";
import { isApiError } from "./errors";
import type { components } from "./schema";
import { permissionCodes } from "./sessionApi";

/**
 * Sending fee invoices to parents and downloading an invoice as a PDF, on apps/api. Every call goes through the app's one client
 * (`./client`): the signed-in token, the school, sign-out on a 401 and the password prompt all come with it. The screen used to
 * make these requests itself with a token it read from a place nothing writes, so they all went out signed out.
 */

export type DeliveryChannel = "in_app" | "push" | "email" | "sms" | "whatsapp";

export interface InvoiceSend {
  channels: DeliveryChannel[];
  /** A note added to the message. Left out when empty. */
  customMessage?: string;
}

const PDF = "/v1/tenants/{tenantId}/finance/invoices/{invoiceId}/pdf" as const;
const SEND_ONE = "/v1/tenants/{tenantId}/finance/invoices/{invoiceId}/send" as const;
const SEND_TERM = "/v1/tenants/{tenantId}/finance/terms/{termId}/invoices/send" as const;

/**
 * A whole term's send reads, builds and sends up to 500 invoices in one request, so it can run far longer than the client's usual 30 s. The
 * load balancer in front of the API gives up at 120 s, so this waits just under that. It is sent once: a send that got no answer may have gone,
 * and the screen says so instead of offering to repeat it.
 */
export const TERM_SEND_TIMEOUT_MS = 115_000;

function sendBody(input: InvoiceSend): { channels: DeliveryChannel[]; custom_message?: string } {
  if (input.channels.length === 0) throw new Error("Select at least one delivery channel.");
  const note = input.customMessage?.trim();
  return { channels: [...input.channels], ...(note ? { custom_message: note } : {}) };
}

/** The Fees area's write permission: what both send endpoints need (`resource.finance.write`, the same as changing an invoice's due date). */
const SEND_PERMISSION = "resource.finance.write";

/**
 * May the signed-in person send invoices to parents? A screen shows its "Send to parents" button only when this is true. A person the API refuses the
 * permission list to may not; any other failure is passed on. Everything the API decides still happens on the API.
 */
export async function apiMaySendInvoices(tenantId: string): Promise<boolean> {
  try {
    return (await permissionCodes(tenantId)).includes(SEND_PERMISSION);
  } catch (err) {
    if (isApiError(err) && err.code === "forbidden") return false;
    throw err;
  }
}

/** One invoice as a PDF file. */
export async function apiDownloadInvoicePdf(tenantId: string, invoiceId: string): Promise<Blob> {
  return apiClient().getBlob(PDF, { path: { tenantId, invoiceId } });
}

/** How many messages on one channel ended each way. Only `sms` can be `refusedLimit` or `invalidNumber`. */
export interface ChannelCounts {
  sent: number;
  failed: number;
  notConfigured: number;
  refusedLimit: number;
  invalidNumber: number;
}

export type ExternalChannel = "email" | "sms" | "whatsapp";

/**
 * What really happened to a send, from the API's answer. One invoice: the count of each outcome for every channel that was tried.
 * A whole term: the API gives totals across e-mail, text and WhatsApp only, so `byChannel` is null and `total` is all there is.
 */
export interface InvoiceSendResult {
  scope: "invoice" | "term";
  /** Invoices the send covered: 1, or how many unpaid invoices the term had. */
  invoices: number;
  /** Parents the one invoice went to (null for a term: the API does not say). */
  recipients: number | null;
  /** In-app notifications queued. */
  inAppQueued: number;
  byChannel: Partial<Record<ExternalChannel, ChannelCounts>> | null;
  total: ChannelCounts;
}

const NONE = (): ChannelCounts => ({ sent: 0, failed: 0, notConfigured: 0, refusedLimit: 0, invalidNumber: 0 });

type InvoiceDelivery = components["schemas"]["FinanceInvoiceDeliveryResponse"]["delivery"];
type TermDelivery = components["schemas"]["FinanceTermInvoiceDeliveryResponse"]["bulk_delivery"];

/** Counts the per-recipient outcomes of one invoice, by channel. */
export function invoiceResultFrom(delivery: InvoiceDelivery): InvoiceSendResult {
  const byChannel: Partial<Record<ExternalChannel, ChannelCounts>> = {};
  const total = NONE();
  for (const o of delivery.external_outcomes ?? []) {
    const c = (byChannel[o.channel] ??= NONE());
    const key = o.status === "sent" ? "sent" : o.status === "failed" ? "failed" : o.status === "not_configured" ? "notConfigured" : o.status === "refused_limit" ? "refusedLimit" : "invalidNumber";
    c[key] += 1;
    total[key] += 1;
  }
  return { scope: "invoice", invoices: 1, recipients: delivery.recipients_count, inAppQueued: delivery.in_app_queued, byChannel, total };
}

/** The totals of a whole term's send. */
export function termResultFrom(bulk: TermDelivery): InvoiceSendResult {
  return {
    scope: "term",
    invoices: bulk.invoices_processed,
    recipients: null,
    inAppQueued: bulk.in_app_queued,
    byChannel: null,
    total: {
      sent: bulk.external_sent,
      failed: bulk.external_failed,
      notConfigured: bulk.external_not_configured,
      refusedLimit: bulk.external_refused_limit,
      invalidNumber: bulk.external_invalid_number,
    },
  };
}

/** Sends one invoice to the learner's parents on the chosen channels, and says what happened on each. */
export async function apiSendInvoice(tenantId: string, invoiceId: string, input: InvoiceSend): Promise<InvoiceSendResult> {
  const r = await apiClient().post(SEND_ONE, { path: { tenantId, invoiceId }, body: sendBody(input) });
  return invoiceResultFrom(r.delivery);
}

/** Sends every unpaid invoice of a term to the parents on the chosen channels, and says what happened in total. */
export async function apiSendTermInvoices(tenantId: string, termId: string, input: InvoiceSend): Promise<InvoiceSendResult> {
  const r = await apiClient().post(SEND_TERM, { path: { tenantId, termId }, body: sendBody(input), timeoutMs: TERM_SEND_TIMEOUT_MS });
  return termResultFrom(r.bulk_delivery);
}
