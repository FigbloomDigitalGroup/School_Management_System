import type { Tx } from "../../db/sql.js";
import { conflict, validationError } from "../../http/errors.js";
import { personName } from "./moneyEntries.js";

/**
 * Receipts on an expense (docs/EXPENSES.md, migration 215): photos and PDFs in the school's file storage, of the owner type `expense_receipt`,
 * that name the expense as their owner. They are sent, opened and removed through the storage endpoints (docs/STORAGE-OWNER-TYPES.md); this file
 * lists them on the expense, and says when an expense takes one or lets one go.
 *  - An expense keeps at most MAX_EXPENSE_RECEIPTS. A bill of many pages is one PDF.
 *  - A cancelled expense is final: its receipts stay with it and can still be opened, and none is added or removed.
 */

export const MAX_EXPENSE_RECEIPTS = 5;

export interface PublicExpenseReceipt {
  /** The stored file's id, which the storage endpoints take. */
  id: string;
  file_name: string;
  content_type: string;
  byte_size: number;
  added_at: string;
  added_by_name: string | null;
}

type ReceiptRow = { id: string; expense_id: string; original_filename: string; content_type: string; byte_size: string; created_at: Date; added_by_name: string | null };

/** The receipts of these expenses, by expense, in the order they were added. A file still on its way up, and one removed again, is not a receipt. */
export async function receiptsOfExpenses(tx: Tx, tenantId: string, expenseIds: readonly string[]): Promise<Map<string, PublicExpenseReceipt[]>> {
  const byExpense = new Map<string, PublicExpenseReceipt[]>();
  if (expenseIds.length === 0) return byExpense;
  const res = await tx.query<ReceiptRow>(
    `SELECT e.id, e.owner_resource_id AS expense_id, e.original_filename, e.content_type, e.byte_size, e.created_at, ${personName("uploaded_by")} AS added_by_name
       FROM storage_objects e
      WHERE e.tenant_id = $1 AND e.owner_resource_type = 'expense_receipt' AND e.owner_resource_id = ANY($2::uuid[]) AND e.status = 'available'
      ORDER BY e.created_at, e.id`,
    [tenantId, expenseIds],
  );
  for (const r of res.rows) {
    const receipt: PublicExpenseReceipt = {
      id: r.id,
      file_name: r.original_filename,
      content_type: r.content_type,
      byte_size: Number(r.byte_size),
      added_at: r.created_at.toISOString(),
      added_by_name: r.added_by_name,
    };
    byExpense.set(r.expense_id, [...(byExpense.get(r.expense_id) ?? []), receipt]);
  }
  return byExpense;
}

/**
 * Whether the expense takes a receipt, or lets one go, now. The expense is held until the transaction ends, so of two receipts that arrive
 * together at the limit only one gets in, and an expense being cancelled is waited for.
 */
export async function assertExpenseTakesReceipts(tx: Tx, input: { tenantId: string; expenseId: string; adding: boolean }): Promise<void> {
  const res = await tx.query<{ cancelled: boolean }>(`SELECT voided_at IS NOT NULL AS cancelled FROM finance_expenses WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [
    input.tenantId,
    input.expenseId,
  ]);
  const expense = res.rows[0];
  if (!expense) throw validationError("owner_resource_id must name an expense of this school");
  if (expense.cancelled) throw conflict("This expense was cancelled: its receipts can no longer be changed");
  if (!input.adding) return;
  const kept = await receiptsOfExpenses(tx, input.tenantId, [input.expenseId]);
  if ((kept.get(input.expenseId)?.length ?? 0) >= MAX_EXPENSE_RECEIPTS) throw conflict(`An expense keeps at most ${MAX_EXPENSE_RECEIPTS} receipts: remove one first`);
}
