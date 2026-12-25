import type { Tx } from "../../db/sql.js";
import { notFound, validationError } from "../../http/errors.js";
import { getAcademicYearById } from "../academics/structure.js";
import { recordSecurityEvent } from "../audit/audit.js";
import { toMinor } from "./money.js";
import { personName } from "./moneyEntries.js";

/**
 * The expense budget (docs/EXPENSES.md, migration 214): what the school means to spend under each category in an academic year, beside what it
 * has spent. A budget is a plan: it may be changed or taken away at any time, it stops no expense, and nothing is worked out from it but the
 * difference. What was spent is counted by the same query as the income and expenditure report, so the two always agree.
 */

export interface CategorySpending {
  category_id: string;
  /** The category's name now. */
  category_name: string;
  archived: boolean;
  /** Expenses that are not cancelled. */
  count: number;
  amount_minor: number;
  /** What the school means to spend under it in the academic year; null when it has not said, or when the days are not those of a year. */
  budget_minor: number | null;
}

/**
 * What was spent under each category between two days, both included. Every category that takes expenses now is there, with nothing under it too;
 * an archived one when it has expenses in these days or a budget for the year. In the school's own order.
 */
export async function spendingByCategory(tx: Tx, input: { tenantId: string; from: string; to: string; budgetOfYear: string | null }): Promise<CategorySpending[]> {
  const res = await tx.query<{ category_id: string; category_name: string; archived: boolean; count: number; amount: string; budget: string | null }>(
    `SELECT c.id AS category_id, c.name AS category_name, c.archived_at IS NOT NULL AS archived,
            count(e.id)::int AS count, COALESCE(sum(e.amount_minor), 0)::text AS amount, b.amount_minor::text AS budget
       FROM finance_expense_categories c
       LEFT JOIN finance_expenses e
         ON e.tenant_id = c.tenant_id AND e.category_id = c.id AND e.voided_at IS NULL AND e.spent_on BETWEEN $2::date AND $3::date
       LEFT JOIN finance_expense_budgets b ON b.tenant_id = c.tenant_id AND b.category_id = c.id AND b.academic_year_id = $4::uuid
      WHERE c.tenant_id = $1
      GROUP BY c.id, c.name, c.archived_at, c.sort_order, b.amount_minor
     HAVING c.archived_at IS NULL OR count(e.id) > 0 OR b.amount_minor IS NOT NULL
      ORDER BY c.sort_order, lower(c.name), c.id`,
    [input.tenantId, input.from, input.to, input.budgetOfYear],
  );
  return res.rows.map(({ amount, budget, ...r }) => ({ ...r, amount_minor: toMinor(amount), budget_minor: budget === null ? null : toMinor(budget) }));
}

export interface SpendingTotals {
  total_spent_minor: number;
  /** Null when no category has a budget, which is not the same as a budget of nothing. */
  total_budget_minor: number | null;
}

export function spendingTotals(categories: readonly CategorySpending[]): SpendingTotals {
  const budgets = categories.flatMap((c) => (c.budget_minor === null ? [] : [c.budget_minor]));
  return {
    total_spent_minor: categories.reduce((n, c) => n + c.amount_minor, 0),
    total_budget_minor: budgets.length === 0 ? null : budgets.reduce((n, b) => n + b, 0),
  };
}

export interface ExpenseBudget extends SpendingTotals {
  academic_year_id: string;
  academic_year_label: string;
  /** The year's own first and last day: what is counted as spent in it. */
  from: string;
  to: string;
  categories: CategorySpending[];
  /** The last time an amount of this year's budget was set, changed or taken away, and by whom. Null while there never was one. */
  changed_at: string | null;
  changed_by_name: string | null;
}

export async function getExpenseBudget(tx: Tx, input: { tenantId: string; academicYearId: string }): Promise<ExpenseBudget> {
  const { tenantId, academicYearId } = input;
  const year = await getAcademicYearById(tx, { tenantId, academicYearId });
  const categories = await spendingByCategory(tx, { tenantId, from: year.starts_on, to: year.ends_on, budgetOfYear: year.id });
  const last = await tx.query<{ updated_at: Date; changed_by_name: string | null }>(
    `SELECT e.updated_at, ${personName("updated_by")} AS changed_by_name
       FROM finance_expense_budgets e WHERE e.tenant_id = $1 AND e.academic_year_id = $2 ORDER BY e.updated_at DESC, e.id LIMIT 1`,
    [tenantId, academicYearId],
  );
  return {
    academic_year_id: year.id,
    academic_year_label: year.label,
    from: year.starts_on,
    to: year.ends_on,
    categories,
    ...spendingTotals(categories),
    changed_at: last.rows[0]?.updated_at.toISOString() ?? null,
    changed_by_name: last.rows[0]?.changed_by_name ?? null,
  };
}

/**
 * Sets the budget of the categories named, for one academic year; null takes one away. The categories left out keep theirs, so two people working
 * on different categories do not undo each other's.
 */
export async function setExpenseBudget(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; academicYearId: string; amounts: ReadonlyArray<{ category_id: string; amount_minor: number | null }>; ip?: string | null },
): Promise<ExpenseBudget> {
  const { tenantId, academicYearId, amounts } = input;
  await getAcademicYearById(tx, { tenantId, academicYearId });
  // one at a time for a year: two people who set the same amounts together cannot block each other, and the audit log says what each one replaced
  await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`expense-budget:${tenantId}:${academicYearId}`]);
  const ids = amounts.map((a) => a.category_id);
  if (new Set(ids).size !== ids.length) throw validationError("Each category can be given once");
  const known = await tx.query(`SELECT id FROM finance_expense_categories WHERE tenant_id = $1 AND id = ANY($2::uuid[])`, [tenantId, ids]);
  if (known.rows.length !== ids.length) throw notFound("Expense category not found");
  const rows = await tx.query<{ category_id: string; amount: string | null }>(
    `SELECT category_id, amount_minor::text AS amount FROM finance_expense_budgets WHERE tenant_id = $1 AND academic_year_id = $2 AND category_id = ANY($3::uuid[])`,
    [tenantId, academicYearId, ids],
  );
  const before = new Map(rows.rows.map((r) => [r.category_id, r.amount === null ? null : toMinor(r.amount)]));
  const changed = amounts.map((a) => ({ categoryId: a.category_id, from: before.get(a.category_id) ?? null, to: a.amount_minor })).filter((c) => c.from !== c.to);
  if (changed.length > 0) {
    await tx.query(
      `INSERT INTO finance_expense_budgets (tenant_id, academic_year_id, category_id, amount_minor, created_by, updated_by)
       SELECT $1, $2, a.category_id, a.amount_minor, $5, $5 FROM unnest($3::uuid[], $4::bigint[]) AS a (category_id, amount_minor)
       ON CONFLICT (tenant_id, academic_year_id, category_id)
       DO UPDATE SET amount_minor = EXCLUDED.amount_minor, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [tenantId, academicYearId, changed.map((c) => c.categoryId), changed.map((c) => c.to), input.actorUserId],
    );
    await recordSecurityEvent(tx, {
      eventType: "finance.expense_budget.changed",
      actorUserId: input.actorUserId,
      tenantId,
      detail: { academicYearId, changed },
      ip: input.ip,
    });
  }
  return getExpenseBudget(tx, { tenantId, academicYearId });
}
