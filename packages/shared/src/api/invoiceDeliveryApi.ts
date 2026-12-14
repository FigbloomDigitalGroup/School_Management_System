import { apiClient } from "./client";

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

function sendBody(input: InvoiceSend): { channels: DeliveryChannel[]; custom_message?: string } {
  if (input.channels.length === 0) throw new Error("Select at least one delivery channel.");
  const note = input.customMessage?.trim();
  return { channels: [...input.channels], ...(note ? { custom_message: note } : {}) };
}

/** One invoice as a PDF file. */
export async function apiDownloadInvoicePdf(tenantId: string, invoiceId: string): Promise<Blob> {
  return apiClient().getBlob(PDF, { path: { tenantId, invoiceId } });
}

/** Sends one invoice to the learner's parents on the chosen channels. */
export async function apiSendInvoice(tenantId: string, invoiceId: string, input: InvoiceSend): Promise<void> {
  await apiClient().post(SEND_ONE, { path: { tenantId, invoiceId }, body: sendBody(input) });
}

/** Sends every unpaid invoice of a term to the parents on the chosen channels. */
export async function apiSendTermInvoices(tenantId: string, termId: string, input: InvoiceSend): Promise<void> {
  await apiClient().post(SEND_TERM, { path: { tenantId, termId }, body: sendBody(input) });
}
