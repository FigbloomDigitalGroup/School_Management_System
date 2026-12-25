import type { Tx } from "../../db/sql.js";
import { getAcademicYearById, getTermById } from "../academics/structure.js";
import { schoolToday } from "../tenancy/schoolClock.js";
import { toMinor } from "./money.js";

/**
 * The income and expenditure report (docs/EXPENSES.md): what came in and what was paid out between two days, both included. It stores nothing:
 * it is worked out from the successful fee payments, the other income and the expenses each time it is asked for.
 *  - Money counts on the day it moved, by the school's own calendar (`tenants.timezone`). A fee payment is one that went through, whole, on the
 *    day it was completed: the rule of the Collections report, so both come to the same for the same days.
 *  - Fee payments are one figure. A payment settles an invoice, not a fee, so nothing says which fee it paid for (feeStructureReport.ts).
 *  - A cancelled entry is in no figure.
 *  - What families still owe is given apart, as it stands today, and is in no total: it is not income until it is paid.
 */

/** What the report is asked for: a term, an academic year (its holidays included), or two days. */
export type ReportPeriod = { termId: string } | { academicYearId: string } | { from: string; to: string };

export interface CountedMoney {
  count: number;
  amount_minor: number;
}

export interface ExpenseLine extends CountedMoney {
  category_id: string;
  /** The category's name now. */
  category_name: string;
  /** An archived category is listed only for a period it has expenses in. */
  archived: boolean;
}

export interface UnpaidFees {
  /** The school's today: a balance is what is owed now, not what was owed when the period ended. */
  as_of: string;
  /** Invoices with something left to pay. */
  invoices: number;
  amount_minor: number;
  /** The terms the period is, holds or touches, in the order of their dates. */
  terms: Array<{ term_id: string; label: string; academic_year_label: string; amount_minor: number }>;
}

export interface IncomeExpenditureReport {
  /** The first and the last day counted: the term's or the year's own dates, or the two days asked for. */
  from: string;
  to: string;
  term_id: string | null;
  term_label: string | null;
  academic_year_id: string | null;
  academic_year_label: string | null;
  fee_payments: CountedMoney;
  other_income: CountedMoney;
  total_income_minor: number;
  /** Every category that takes expenses now, with nothing under it too, and the archived ones that have some; in the school's own order. */
  expenses: ExpenseLine[];
  total_spent_minor: number;
  /** What came in less what was spent: negative when more was spent. */
  left_over_minor: number;
  /** The day of the school's earliest expense, whatever the period: nothing was recorded before it. Null when there is none at all. */
  first_expense_on: string | null;
  /** Null when the period touches no term, so no invoice belongs to it. */
  unpaid_fees: UnpaidFees | null;
}

type CountRow = { count: number; amount: string };
const counted = (r: CountRow): CountedMoney => ({ count: r.count, amount_minor: toMinor(r.amount) });

/** The school's day a payment was completed. `p` is the payment, `$1` the school. */
const PAID_ON = `(p.completed_at AT TIME ZONE COALESCE((SELECT t.timezone FROM tenants t WHERE t.id = $1), 'Africa/Nairobi'))::date`;

type ResolvedPeriod = Pick<IncomeExpenditureReport, "from" | "to" | "term_id" | "term_label" | "academic_year_id" | "academic_year_label">;

async function resolvePeriod(tx: Tx, tenantId: string, period: ReportPeriod): Promise<ResolvedPeriod> {
  if ("from" in period) return { from: period.from, to: period.to, term_id: null, term_label: null, academic_year_id: null, academic_year_label: null };
  if ("termId" in period) {
    const term = await getTermById(tx, { tenantId, termId: period.termId });
    const year = await getAcademicYearById(tx, { tenantId, academicYearId: term.academic_year_id });
    return { from: term.starts_on, to: term.ends_on, term_id: term.id, term_label: term.label, academic_year_id: year.id, academic_year_label: year.label };
  }
  const year = await getAcademicYearById(tx, { tenantId, academicYearId: period.academicYearId });
  return { from: year.starts_on, to: year.ends_on, term_id: null, term_label: null, academic_year_id: year.id, academic_year_label: year.label };
}

/** What is still owed on the invoices of the period's terms, by the rule of the Fee balances report: billed less paid, never below nothing. */
async function unpaidFees(tx: Tx, tenantId: string, period: ResolvedPeriod): Promise<UnpaidFees | null> {
  const which = period.term_id ? "t.id = $2::uuid" : period.academic_year_id ? "t.academic_year_id = $2::uuid" : "t.ends_on >= $2::date AND t.starts_on <= $3::date";
  const id = period.term_id ?? period.academic_year_id;
  const res = await tx.query<CountRow & { term_id: string; label: string; academic_year_label: string }>(
    `SELECT t.id AS term_id, t.label, y.label AS academic_year_label,
            (count(*) FILTER (WHERE i.total_minor > i.paid_minor))::int AS count,
            COALESCE(sum(GREATEST(i.total_minor - i.paid_minor, 0)), 0)::text AS amount
       FROM academic_terms t
       JOIN academic_years y ON y.tenant_id = t.tenant_id AND y.id = t.academic_year_id
       LEFT JOIN finance_invoices i ON i.tenant_id = t.tenant_id AND i.term_id = t.id AND i.voided_at IS NULL
      WHERE t.tenant_id = $1 AND t.archived_at IS NULL AND ${which}
      GROUP BY t.id, t.label, t.starts_on, y.label
      ORDER BY t.starts_on, t.id`,
    id ? [tenantId, id] : [tenantId, period.from, period.to],
  );
  if (res.rows.length === 0) return null;
  const terms = res.rows.map((r) => ({ term_id: r.term_id, label: r.label, academic_year_label: r.academic_year_label, amount_minor: toMinor(r.amount) }));
  return {
    as_of: await schoolToday(tx, tenantId),
    invoices: res.rows.reduce((n, r) => n + r.count, 0),
    amount_minor: terms.reduce((n, t) => n + t.amount_minor, 0),
    terms,
  };
}

export async function incomeExpenditureReport(tx: Tx, input: { tenantId: string; period: ReportPeriod }): Promise<IncomeExpenditureReport> {
  const { tenantId } = input;
  const period = await resolvePeriod(tx, tenantId, input.period);
  const days = [tenantId, period.from, period.to];
  const fees = await tx.query<CountRow>(
    `SELECT count(*)::int AS count, COALESCE(sum(p.amount_minor), 0)::text AS amount
       FROM finance_payments p
      WHERE p.tenant_id = $1 AND p.status = 'success' AND ${PAID_ON} BETWEEN $2::date AND $3::date`,
    days,
  );
  const other = await tx.query<CountRow>(
    `SELECT count(*)::int AS count, COALESCE(sum(e.amount_minor), 0)::text AS amount
       FROM finance_other_income e
      WHERE e.tenant_id = $1 AND e.voided_at IS NULL AND e.received_on BETWEEN $2::date AND $3::date`,
    days,
  );
  const spent = await tx.query<CountRow & { category_id: string; category_name: string; archived: boolean }>(
    `SELECT c.id AS category_id, c.name AS category_name, c.archived_at IS NOT NULL AS archived,
            count(e.id)::int AS count, COALESCE(sum(e.amount_minor), 0)::text AS amount
       FROM finance_expense_categories c
       LEFT JOIN finance_expenses e
         ON e.tenant_id = c.tenant_id AND e.category_id = c.id AND e.voided_at IS NULL AND e.spent_on BETWEEN $2::date AND $3::date
      WHERE c.tenant_id = $1
      GROUP BY c.id, c.name, c.archived_at, c.sort_order
     HAVING c.archived_at IS NULL OR count(e.id) > 0
      ORDER BY c.sort_order, lower(c.name), c.id`,
    days,
  );
  const first = await tx.query<{ day: string | null }>(`SELECT min(spent_on)::text AS day FROM finance_expenses WHERE tenant_id = $1 AND voided_at IS NULL`, [tenantId]);

  const feePayments = counted(fees.rows[0]!);
  const otherIncome = counted(other.rows[0]!);
  const expenses = spent.rows.map((r) => ({ category_id: r.category_id, category_name: r.category_name, archived: r.archived, ...counted(r) }));
  const totalIncome = feePayments.amount_minor + otherIncome.amount_minor;
  const totalSpent = expenses.reduce((n, e) => n + e.amount_minor, 0);
  return {
    ...period,
    fee_payments: feePayments,
    other_income: otherIncome,
    total_income_minor: totalIncome,
    expenses,
    total_spent_minor: totalSpent,
    left_over_minor: totalIncome - totalSpent,
    first_expense_on: first.rows[0]?.day ?? null,
    unpaid_fees: await unpaidFees(tx, tenantId, period),
  };
}

export interface FinanceTerm {
  id: string;
  label: string;
  starts_on: string;
  ends_on: string;
  is_current: boolean;
}
export interface FinanceYear extends FinanceTerm {
  /** In the order of the year. */
  terms: FinanceTerm[];
}

/**
 * The school's academic years, newest first, with their terms: names and dates, to choose a report's period from. For an account that keeps the
 * school's money and has no right to read its academics (a bursar with only the Fees area), which the academic calendar's own endpoints refuse.
 */
export async function listFinancePeriods(tx: Tx, tenantId: string): Promise<FinanceYear[]> {
  const cols = `id, label, starts_on::text AS starts_on, ends_on::text AS ends_on, is_current`;
  const years = await tx.query<FinanceTerm>(`SELECT ${cols} FROM academic_years WHERE tenant_id = $1 ORDER BY starts_on DESC, id`, [tenantId]);
  const terms = await tx.query<FinanceTerm & { academic_year_id: string }>(
    `SELECT academic_year_id, ${cols} FROM academic_terms WHERE tenant_id = $1 AND archived_at IS NULL ORDER BY index, id`,
    [tenantId],
  );
  return years.rows.map((y) => ({ ...y, terms: terms.rows.filter((t) => t.academic_year_id === y.id).map(({ academic_year_id: _year, ...term }) => term) }));
}
