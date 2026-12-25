import type { Tx } from "../../db/sql.js";
import { conflict, notFound } from "../../http/errors.js";
import { recordSecurityEvent } from "../audit/audit.js";
import { pageQuery, type Page, type PageInput } from "../academics/pagination.js";
import { pgCode } from "../academics/pgError.js";
import { receiptsOfExpenses, type PublicExpenseReceipt } from "./expenseReceipts.js";
import { assertMinorAmount } from "./money.js";
import {
  assertEntryDay,
  changedFields,
  ENTRY_COLS,
  entrySort,
  entryWhere,
  mapEntry,
  mapTotals,
  MAX_NOTE,
  MAX_PARTY,
  MAX_REFERENCE,
  optionalText,
  requiredText,
  TOTALS_COLS,
  type EntryFilters,
  type EntryRow,
  type EntryTotals,
  type PublicEntry,
  type TotalsRow,
} from "./moneyEntries.js";
import type { PaymentMethod } from "./payments.js";

/**
 * Expenses (docs/EXPENSES.md, migration 213): what the school has paid out, and the categories it is filed under.
 *  - An expense is dated the day the money was paid. A bill that is still to be paid is not an expense yet.
 *  - A wrong entry is corrected, or cancelled with a reason: it then leaves every total and stays in the list. Nothing is deleted.
 *  - The list says who recorded, corrected and cancelled each entry (a school cannot read the audit log).
 *  - Every school starts with the same ready-made categories (migration 213) and may rename, add to and archive them. An archived category
 *    takes no new expense; the expenses already under it keep it.
 * Nothing here reads or changes a fee, an invoice or a payment.
 */

export const MAX_EXPENSE_CATEGORIES = 200;
const MAX_CATEGORY_NAME = 60;

// ------------------------------------------------------------------------------------------------ categories

export interface PublicExpenseCategory {
  id: string;
  name: string;
  sort_order: number;
  archived_at: string | null;
}

type CategoryRow = { id: string; name: string; sort_order: number; archived_at: Date | null };
const CATEGORY_COLS = `id, name, sort_order, archived_at`;

function mapCategory(r: CategoryRow): PublicExpenseCategory {
  return { id: r.id, name: r.name, sort_order: r.sort_order, archived_at: r.archived_at ? r.archived_at.toISOString() : null };
}

/** Spaces inside a name count once, so "Food  and drink" and "Food and drink" are one category. */
const cleanCategoryName = (name: string) => requiredText(name.replace(/\s+/g, " "), "name", MAX_CATEGORY_NAME);

/** The school's categories in their order. `archived`: null for all of them. */
export async function listExpenseCategories(tx: Tx, input: { tenantId: string; archived: boolean | null }): Promise<PublicExpenseCategory[]> {
  const res = await tx.query<CategoryRow>(
    `SELECT ${CATEGORY_COLS} FROM finance_expense_categories
      WHERE tenant_id = $1 AND ($2::boolean IS NULL OR (archived_at IS NOT NULL) = $2)
      ORDER BY sort_order, lower(name), id LIMIT ${MAX_EXPENSE_CATEGORIES}`,
    [input.tenantId, input.archived],
  );
  return res.rows.map(mapCategory);
}

/** One category per name, ignoring case. A name held by an archived category is refused too, and the answer says so: that one only needs restoring. */
async function assertCategoryNameFree(tx: Tx, tenantId: string, name: string, exceptId: string | null): Promise<void> {
  const res = await tx.query<CategoryRow>(
    `SELECT ${CATEGORY_COLS} FROM finance_expense_categories WHERE tenant_id = $1 AND lower(btrim(name)) = lower($2) AND id IS DISTINCT FROM $3::uuid`,
    [tenantId, name, exceptId],
  );
  const taken = res.rows[0];
  if (taken) throw conflict(taken.archived_at ? `There is already a category called "${taken.name}", in the archive: restore it instead` : `There is already a category called "${taken.name}"`);
}

export async function createExpenseCategory(tx: Tx, input: { tenantId: string; actorUserId: string; name: string; ip?: string | null }): Promise<PublicExpenseCategory> {
  const name = cleanCategoryName(input.name);
  await assertCategoryNameFree(tx, input.tenantId, name, null);
  const count = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM finance_expense_categories WHERE tenant_id = $1`, [input.tenantId]);
  if ((count.rows[0]?.n ?? 0) >= MAX_EXPENSE_CATEGORIES) throw conflict(`A school has at most ${MAX_EXPENSE_CATEGORIES} expense categories, counting archived ones`);
  let category: PublicExpenseCategory;
  try {
    const res = await tx.query<CategoryRow>(`INSERT INTO finance_expense_categories (tenant_id, name, created_by) VALUES ($1, $2, $3) RETURNING ${CATEGORY_COLS}`, [
      input.tenantId,
      name,
      input.actorUserId,
    ]);
    category = mapCategory(res.rows[0]!);
  } catch (err) {
    // two people added the same name at once: the check above saw neither
    if (pgCode(err) === "23505") throw conflict(`There is already a category called "${name}"`);
    throw err;
  }
  await recordSecurityEvent(tx, {
    eventType: "finance.expense_category.created",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { categoryId: category.id, name: category.name },
    ip: input.ip,
  });
  return category;
}

/** Renames, reorders, archives or restores a category. A rename shows on the expenses already under it too: it is the same category. */
export async function updateExpenseCategory(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; categoryId: string; name?: string; sort_order?: number; archived?: boolean; ip?: string | null },
): Promise<PublicExpenseCategory> {
  // FOR UPDATE: an expense being recorded under it holds FOR SHARE (assertCategoryOpen), so archiving waits for it, or it sees the archive
  const res = await tx.query<CategoryRow>(`SELECT ${CATEGORY_COLS} FROM finance_expense_categories WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [input.tenantId, input.categoryId]);
  if (!res.rows[0]) throw notFound("Expense category not found");
  const current = mapCategory(res.rows[0]);
  const before = { name: current.name, sort_order: current.sort_order, archived: current.archived_at !== null };
  const after = {
    name: input.name === undefined ? before.name : cleanCategoryName(input.name),
    sort_order: input.sort_order ?? before.sort_order,
    archived: input.archived ?? before.archived,
  };
  const changed = changedFields(before, after);
  if (changed.length === 0) return current;
  if (changed.includes("name")) await assertCategoryNameFree(tx, input.tenantId, after.name, input.categoryId);
  let category: PublicExpenseCategory;
  try {
    const out = await tx.query<CategoryRow>(
      `UPDATE finance_expense_categories
          SET name = $3, sort_order = $4, archived_at = CASE WHEN $5::boolean THEN COALESCE(archived_at, now()) END
        WHERE tenant_id = $1 AND id = $2 RETURNING ${CATEGORY_COLS}`,
      [input.tenantId, input.categoryId, after.name, after.sort_order, after.archived],
    );
    category = mapCategory(out.rows[0]!);
  } catch (err) {
    if (pgCode(err) === "23505") throw conflict(`There is already a category called "${after.name}"`);
    throw err;
  }
  const event = !changed.includes("archived")
    ? ({ eventType: "finance.expense_category.updated" } as const)
    : after.archived
      ? ({ eventType: "finance.expense_category.archived" } as const)
      : ({ eventType: "finance.expense_category.restored" } as const);
  await recordSecurityEvent(tx, {
    ...event,
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { categoryId: input.categoryId, changed, from: { name: before.name, sortOrder: before.sort_order }, to: { name: after.name, sortOrder: after.sort_order } },
    ip: input.ip,
  });
  return category;
}

/** A category that may take an expense now. Held until the transaction ends, so it cannot be archived in between. */
async function assertCategoryOpen(tx: Tx, tenantId: string, categoryId: string): Promise<void> {
  const res = await tx.query<{ name: string; archived: boolean }>(
    `SELECT name, archived_at IS NOT NULL AS archived FROM finance_expense_categories WHERE tenant_id = $1 AND id = $2 FOR SHARE`,
    [tenantId, categoryId],
  );
  const category = res.rows[0];
  if (!category) throw notFound("Expense category not found");
  if (category.archived) throw conflict(`The category "${category.name}" is archived: choose another one, or restore it`);
}

// ------------------------------------------------------------------------------------------------ expenses

export interface PublicExpense extends PublicEntry {
  /** The day the money was paid, YYYY-MM-DD. */
  spent_on: string;
  category_id: string;
  /** The category's name now: a rename shows on older expenses too. */
  category_name: string;
  payee: string;
  /** The photos and PDFs kept with it, in the order they were added. */
  receipts: PublicExpenseReceipt[];
}

type ExpenseRow = EntryRow & { spent_on: string; category_id: string; category_name: string; payee: string };

const EXPENSE_SELECT = `
  SELECT e.id, e.spent_on::text AS spent_on, e.category_id, c.name AS category_name, e.payee, ${ENTRY_COLS}
    FROM finance_expenses e
    JOIN finance_expense_categories c ON c.tenant_id = e.tenant_id AND c.id = e.category_id`;

const EXPENSE_SORT = entrySort("expenses_day_desc", "spent_on");

async function mapExpenses(tx: Tx, tenantId: string, rows: ExpenseRow[]): Promise<PublicExpense[]> {
  const receipts = await receiptsOfExpenses(tx, tenantId, rows.map((r) => r.id));
  return rows.map((r) => ({
    ...mapEntry(r), spent_on: r.spent_on, category_id: r.category_id, category_name: r.category_name, payee: r.payee, receipts: receipts.get(r.id) ?? [],
  }));
}

export async function getExpense(tx: Tx, input: { tenantId: string; expenseId: string; lock?: boolean }): Promise<PublicExpense> {
  const res = await tx.query<ExpenseRow>(`${EXPENSE_SELECT} WHERE e.tenant_id = $1 AND e.id = $2${input.lock ? " FOR UPDATE OF e" : ""}`, [input.tenantId, input.expenseId]);
  if (!res.rows[0]) throw notFound("Expense not found");
  return (await mapExpenses(tx, input.tenantId, res.rows))[0]!;
}

export interface ExpenseFilters extends EntryFilters {
  categoryId?: string;
}

/** The school's expenses, newest day first, with the total of everything the filters match (not only this page). */
export async function listExpenses(tx: Tx, input: { tenantId: string; filters: ExpenseFilters; page: PageInput }): Promise<Page<PublicExpense> & { totals: EntryTotals }> {
  const { where, params } = entryWhere(input.tenantId, { day: "spent_on", party: "payee" }, input.filters);
  if (input.filters.categoryId) {
    params.push(input.filters.categoryId);
    where.push(`e.category_id = $${params.length}::uuid`);
  }
  const matching = `WHERE ${where.join(" AND ")}`;
  const out = await pageQuery<ExpenseRow>(tx, `${EXPENSE_SELECT} ${matching}`, params, EXPENSE_SORT, input.page);
  const totals = await tx.query<TotalsRow>(`SELECT ${TOTALS_COLS} FROM finance_expenses e ${matching}`, params);
  return { items: await mapExpenses(tx, input.tenantId, out.rows), page: out.page, totals: mapTotals(totals.rows[0]!) };
}

interface ExpenseContent {
  spent_on: string;
  category_id: string;
  amount_minor: number;
  payee: string;
  method: PaymentMethod;
  reference: string | null;
  note: string | null;
}

/** What an expense says, checked and tidied. The day and the category are checked apart, against the database. */
function cleanContent(input: Omit<ExpenseContent, "reference" | "note"> & { reference?: string | null; note?: string | null }): ExpenseContent {
  assertMinorAmount(input.amount_minor, "amount_minor");
  return {
    spent_on: input.spent_on,
    category_id: input.category_id,
    amount_minor: input.amount_minor,
    payee: requiredText(input.payee, "payee", MAX_PARTY),
    method: input.method,
    reference: optionalText(input.reference, "reference", MAX_REFERENCE),
    note: optionalText(input.note, "note", MAX_NOTE),
  };
}

/** What the audit log keeps of an expense: never who was paid, the reference or the note (they may name a person). */
const auditOf = (e: ExpenseContent) => ({ spentOn: e.spent_on, categoryId: e.category_id, amountMinor: e.amount_minor, method: e.method });

export async function recordExpense(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    spent_on: string;
    category_id: string;
    amount_minor: number;
    payee: string;
    method: PaymentMethod;
    reference?: string | null;
    note?: string | null;
    ip?: string | null;
  },
): Promise<PublicExpense> {
  const e = cleanContent(input);
  await assertEntryDay(tx, input.tenantId, e.spent_on, "spent_on");
  await assertCategoryOpen(tx, input.tenantId, e.category_id);
  const res = await tx.query<{ id: string }>(
    `INSERT INTO finance_expenses (tenant_id, spent_on, category_id, amount_minor, payee, method, reference, note, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [input.tenantId, e.spent_on, e.category_id, e.amount_minor, e.payee, e.method, e.reference, e.note, input.actorUserId],
  );
  const id = res.rows[0]!.id;
  await recordSecurityEvent(tx, {
    eventType: "finance.expense.recorded",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { expenseId: id, ...auditOf(e) },
    ip: input.ip,
  });
  return getExpense(tx, { tenantId: input.tenantId, expenseId: id });
}

/** Corrects an expense: any of its fields. Fields left out stay as they are; `null` empties the reference or the note. */
export async function updateExpense(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; expenseId: string; patch: Partial<ExpenseContent>; ip?: string | null },
): Promise<PublicExpense> {
  const current = await getExpense(tx, { tenantId: input.tenantId, expenseId: input.expenseId, lock: true });
  if (current.voided_at) throw conflict("This expense was cancelled and can no longer be changed");
  const before: ExpenseContent = {
    spent_on: current.spent_on,
    category_id: current.category_id,
    amount_minor: current.amount_minor,
    payee: current.payee,
    method: current.method,
    reference: current.reference,
    note: current.note,
  };
  const after = cleanContent({ ...before, ...input.patch });
  const changed = changedFields(before, after);
  if (changed.length === 0) return current; // saved without a change: nobody corrected anything
  if (changed.includes("spent_on")) await assertEntryDay(tx, input.tenantId, after.spent_on, "spent_on");
  // an expense already under an archived category may still be corrected; it may not be moved into one
  if (changed.includes("category_id")) await assertCategoryOpen(tx, input.tenantId, after.category_id);
  await tx.query(
    `UPDATE finance_expenses
        SET spent_on = $3, category_id = $4, amount_minor = $5, payee = $6, method = $7, reference = $8, note = $9, updated_by = $10
      WHERE tenant_id = $1 AND id = $2`,
    [input.tenantId, input.expenseId, after.spent_on, after.category_id, after.amount_minor, after.payee, after.method, after.reference, after.note, input.actorUserId],
  );
  await recordSecurityEvent(tx, {
    eventType: "finance.expense.updated",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { expenseId: input.expenseId, changed, from: auditOf(before), to: auditOf(after) },
    ip: input.ip,
  });
  return getExpense(tx, { tenantId: input.tenantId, expenseId: input.expenseId });
}

/** Cancels an expense recorded by mistake. Final: it leaves every total and stays in the list with its reason. */
export async function voidExpense(tx: Tx, input: { tenantId: string; actorUserId: string; expenseId: string; reason: string; ip?: string | null }): Promise<PublicExpense> {
  const reason = requiredText(input.reason, "reason", 300, 3);
  const current = await getExpense(tx, { tenantId: input.tenantId, expenseId: input.expenseId, lock: true });
  if (current.voided_at) throw conflict("This expense is already cancelled");
  await tx.query(`UPDATE finance_expenses SET voided_at = now(), voided_by = $3, void_reason = $4 WHERE tenant_id = $1 AND id = $2`, [
    input.tenantId,
    input.expenseId,
    input.actorUserId,
    reason,
  ]);
  await recordSecurityEvent(tx, {
    eventType: "finance.expense.voided",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { expenseId: input.expenseId, ...auditOf(current) },
    ip: input.ip,
  });
  return getExpense(tx, { tenantId: input.tenantId, expenseId: input.expenseId });
}
