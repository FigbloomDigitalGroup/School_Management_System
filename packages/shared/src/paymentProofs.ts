import { apiListPaymentProofs, apiSubmitPaymentProof } from "./api/parentPayApi";
import { safeFileName } from "./materials";
import type { ParsedPaymentSms } from "./paymentSms";
import { type UploadableFile } from "./uploads";

/**
 * A family's proof of payment for an invoice (payment_proofs): a photo or
 * PDF of the slip, the confirmation SMS pasted as text
 * (20261027100000_payment_proof_text.sql), or both. The office checks it
 * against the school's own statement before recording the payment. The
 * browser's version is uploadPaymentProof in the web app; the phone apps send
 * the pasted message, a photo or PDF, or both (sendPaymentProof).
 */

export interface PaymentProof {
  id: string;
  invoice_id: string;
  /** Null for a proof that is only a pasted SMS. */
  file_path: string | null;
  file_name: string | null;
  note: string | null;
  status: "pending" | "confirmed" | "rejected";
  uploaded_at: string;
  txn_code: string | null;
  txn_amount_cents: number | null;
  rejection_reason: string | null;
}

export const PAYMENT_PROOF_LABEL: Record<PaymentProof["status"], string> = {
  pending: "Pending review",
  confirmed: "Confirmed",
  rejected: "Rejected",
};

/** Newest first. On the API build they are read off the invoice on the family's fees (apiListPaymentProofs). */
export async function listPaymentProofs(invoiceId: string): Promise<PaymentProof[]> {
  return apiListPaymentProofs(invoiceId);
}

/** Where a proof's file lives: the invoice's own folder, which the database checks. */
export function paymentProofFilePath(tenantId: string, invoiceId: string, fileName: string, now: number = Date.now()): string {
  return `${tenantId}/invoices/${invoiceId}/${now}-${safeFileName(fileName)}`;
}

/** What a family is told on the API build if a file reaches a send: the API keeps no file yet (`paymentProofFiles` is off, so no screen offers one). */
export const PAYMENT_PROOF_FILE_NOT_ON_API = "Sending a photo or PDF of a slip is not available yet. Paste the confirmation message instead.";

/**
 * Sends a proof: the pasted confirmation message (parsed is what
 * parsePaymentSms read from its text), a photo, or both. The database refuses
 * a transaction code already used for this school, and says so in its
 * message; a photo that went up without its proof is taken back out.
 *
 * On the API build it is the pasted message only (`apiSubmitPaymentProof`): the API has no file storage, so a file is refused here
 * rather than dropped, and the server's own refusals (code already recorded or waiting, invoice voided, account not linked) are the
 * error's message.
 */
export async function sendPaymentProof(input: {
  tenantId: string; invoiceId: string; uploadedBy: string; note?: string;
  sms?: { text: string; parsed: ParsedPaymentSms };
  file?: UploadableFile;
}): Promise<void> {
  if (!input.file && !input.sms) throw new Error("Add a photo or paste the confirmation message.");
  if (input.sms && !input.sms.parsed.code) throw new Error("There is no transaction code in that message.");
  if (input.file) throw new Error(PAYMENT_PROOF_FILE_NOT_ON_API);
  return apiSubmitPaymentProof({ invoiceId: input.invoiceId, note: input.note, sms: input.sms! });


}

/** Sends just the pasted confirmation message (no photo). */
export async function sendSmsPaymentProof(input: {
  tenantId: string; invoiceId: string; uploadedBy: string; note?: string;
  text: string; parsed: ParsedPaymentSms;
}): Promise<void> {
  await sendPaymentProof({ tenantId: input.tenantId, invoiceId: input.invoiceId, uploadedBy: input.uploadedBy, note: input.note, sms: { text: input.text, parsed: input.parsed } });
}
