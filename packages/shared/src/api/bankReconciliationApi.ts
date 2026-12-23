import { apiClient } from "./client";
import type { PaymentReceipt } from "./smsApi";

/**
 * Bank reconciliation on apps/api: import a bank statement, see its lines, match a credit to a payment or an invoice, or ignore a
 * line that is not a fee. Every call goes through the app's one client (`./client`), so it carries the signed-in token and the
 * school, ends the session on a 401, and asks for the password again when the API wants it. Before this file the screen made its
 * own requests and read a token from a place nothing writes, so every call went out signed out and got a 401.
 */

export type BankMatchStatus = "unmatched" | "auto_matched" | "manual_matched" | "ignored";

export interface BankStatement {
  id: string;
  bank_name: string;
  account_number: string;
  statement_from: string | null;
  statement_to: string | null;
  currency: string;
  row_count: number;
  matched_count: number;
  unmatched_count: number;
  status: "open" | "reconciled";
  created_at: string;
}

export interface BankStatementLine {
  id: string;
  line_no: number;
  txn_date: string;
  reference: string | null;
  description: string;
  amount_minor: number;
  direction: "credit" | "debit";
  match_status: BankMatchStatus;
  matched_payment_id: string | null;
  matched_invoice_id: string | null;
  match_note: string | null;
}

export interface BankStatementDetail {
  statement: BankStatement;
  summary: {
    total_credits_minor: number;
    matched_credits_minor: number;
    unmatched_credits_minor: number;
    total_debits_minor: number;
  };
  lines: BankStatementLine[];
}

export interface BankStatementImport {
  bankName: string;
  accountNumber: string;
  /** The statement as CSV text: Date, Reference, Narration, Debit, Credit, Balance. */
  csvText: string;
}

export interface BankLineMatch {
  /** An existing payment to tie the credit to... */
  paymentId?: string;
  /** ...or an invoice to record a new bank payment against. At least one of the two. */
  invoiceId?: string;
  note?: string;
}

interface CallOptions {
  signal?: AbortSignal;
}

const STATEMENTS = "/v1/tenants/{tenantId}/finance/bank-reconciliation/statements" as const;
const STATEMENT = "/v1/tenants/{tenantId}/finance/bank-reconciliation/statements/{statementId}" as const;
const MATCH = "/v1/tenants/{tenantId}/finance/bank-reconciliation/lines/{lineId}/match" as const;
const IGNORE = "/v1/tenants/{tenantId}/finance/bank-reconciliation/lines/{lineId}/ignore" as const;

/** The school's imported statements, newest first (the server's own first page). */
export async function apiListBankStatements(tenantId: string, opts: CallOptions = {}): Promise<BankStatement[]> {
  const res = (await apiClient().get(STATEMENTS, { path: { tenantId }, signal: opts.signal })) as { statements?: BankStatement[] };
  return res.statements ?? [];
}

/** One statement with its totals and its lines. */
export async function apiGetBankStatement(tenantId: string, statementId: string, opts: CallOptions = {}): Promise<BankStatementDetail> {
  return (await apiClient().get(STATEMENT, { path: { tenantId, statementId }, signal: opts.signal })) as unknown as BankStatementDetail;
}

/** Imports a statement; the server matches the fee deposits it can. Throws the API's own error (with its message) when it refuses. */
export async function apiImportBankStatement(tenantId: string, input: BankStatementImport): Promise<BankStatement> {
  const res = (await apiClient().post(STATEMENTS, {
    path: { tenantId },
    body: { bank_name: input.bankName.trim(), account_number: input.accountNumber.trim(), csv_text: input.csvText },
  })) as { statement?: BankStatement };
  if (!res.statement) throw new Error("The server did not return the imported statement.");
  return res.statement;
}

/**
 * Ties one bank credit to a payment, or records a bank payment against an invoice. Recording one sends the parents a receipt
 * (migration 207): the answer says what they were told; null when the line was tied to an existing payment.
 */
export async function apiMatchBankLine(tenantId: string, lineId: string, input: BankLineMatch): Promise<PaymentReceipt | null> {
  const paymentId = input.paymentId?.trim();
  const invoiceId = input.invoiceId?.trim();
  const note = input.note?.trim();
  if (!paymentId && !invoiceId) throw new Error("Name a payment or an invoice to match this line to.");
  const res = (await apiClient().post(MATCH, {
    path: { tenantId, lineId },
    body: { ...(paymentId ? { payment_id: paymentId } : {}), ...(invoiceId ? { invoice_id: invoiceId } : {}), ...(note ? { note } : {}) },
  })) as { receipt?: PaymentReceipt | null };
  return res.receipt ?? null;
}

/** Marks a line that is not a fee deposit as ignored, with the reason. */
export async function apiIgnoreBankLine(tenantId: string, lineId: string, note: string): Promise<void> {
  const reason = note.trim();
  if (reason.length < 3) throw new Error("Give a reason (at least 3 characters) to ignore this line.");
  await apiClient().post(IGNORE, { path: { tenantId, lineId }, body: { note: reason } });
}
