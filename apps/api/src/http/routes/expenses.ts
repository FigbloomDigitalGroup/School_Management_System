import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppPool } from "../../db/pool.js";
import { parseIdempotencyKey, runIdempotent } from "../../modules/idempotency/idempotency.js";
import { requirePermission } from "../../modules/rbac/authorize.js";
import { parseSearchTerm } from "../../modules/directory/search.js";
import {
  createExpenseCategory,
  getExpense,
  listExpenseCategories,
  listExpenses,
  recordExpense,
  updateExpense,
  updateExpenseCategory,
  voidExpense,
} from "../../modules/finance/expenses.js";
import { getExpenseBudget, setExpenseBudget } from "../../modules/finance/expenseBudgets.js";
import { incomeExpenditureReport, listFinancePeriods, type ReportPeriod } from "../../modules/finance/incomeExpenditure.js";
import { ENTRY_METHODS, MAX_NOTE, MAX_PARTY, MAX_REFERENCE, type EntryFilters } from "../../modules/finance/moneyEntries.js";
import { getOtherIncome, listOtherIncome, recordOtherIncome, updateOtherIncome, voidOtherIncome } from "../../modules/finance/otherIncome.js";
import { calendarDateString } from "../schemas.js";
import { validationError } from "../errors.js";
import { assertUuid, inTenant, optionalBool, optionalUuid, pageFrom } from "../routeKit.js";
import { parseOrThrow } from "../validation.js";

/**
 * Expenses and other income (docs/EXPENSES.md, migrations 213 and 214): what the school has paid out, what it received besides fees, the expense
 * categories, the year's budget for each of them, and the income and expenditure report made of all this and the fee payments. Their own
 * permissions, `resource.expense.read` and `resource.expense.write`: the school's administrators and holders of the Fees area (the bursar) have
 * both; teachers, other staff, parents and students have neither. Registered next to the finance routes.
 */

const Minor = z.number().int().positive().max(100_000_000_000);
const Method = z.enum(ENTRY_METHODS);
const Party = z.string().min(1).max(MAX_PARTY);
const Reference = z.string().max(MAX_REFERENCE).nullable().optional();
const Note = z.string().max(MAX_NOTE).nullable().optional();
const atLeastOne = (v: object) => Object.keys(v).length > 0;

const CategoryBody = z.strictObject({ name: z.string().min(1).max(60) });
const CategoryPatch = z
  .strictObject({
    name: z.string().min(1).max(60).optional(),
    sort_order: z.number().int().min(0).max(10_000).optional(),
    archived: z.boolean().optional(),
  })
  .refine(atLeastOne, { message: "at least one field" });

const ExpenseBody = z.strictObject({
  spent_on: calendarDateString,
  category_id: z.guid(),
  amount_minor: Minor,
  payee: Party,
  method: Method,
  reference: Reference,
  note: Note,
});
const ExpensePatch = z
  .strictObject({
    spent_on: calendarDateString.optional(),
    category_id: z.guid().optional(),
    amount_minor: Minor.optional(),
    payee: Party.optional(),
    method: Method.optional(),
    reference: Reference,
    note: Note,
  })
  .refine(atLeastOne, { message: "at least one field" });

const OtherIncomeBody = z.strictObject({
  received_on: calendarDateString,
  source: Party,
  amount_minor: Minor,
  method: Method,
  reference: Reference,
  note: Note,
});
const OtherIncomePatch = z
  .strictObject({
    received_on: calendarDateString.optional(),
    source: Party.optional(),
    amount_minor: Minor.optional(),
    method: Method.optional(),
    reference: Reference,
    note: Note,
  })
  .refine(atLeastOne, { message: "at least one field" });

const VoidBody = z.strictObject({ reason: z.string().min(3).max(300) });

const BudgetBody = z.strictObject({
  academic_year_id: z.guid(),
  // 0 is a budget ("nothing is to be spent"); null takes the category's budget away
  amounts: z.array(z.strictObject({ category_id: z.guid(), amount_minor: z.number().int().min(0).max(100_000_000_000).nullable() })).min(1).max(200),
});

const T = "/v1/tenants/{tenantId}/finance";
/** Request bodies by OpenAPI operation key; merged into FINANCE_REQUEST_SCHEMAS (routes/finance.ts), compared with the spec by test/openapi.stage11.contract.test.ts. */
export const EXPENSES_REQUEST_SCHEMAS = {
  [`POST ${T}/expense-categories`]: CategoryBody,
  [`PATCH ${T}/expense-categories/{categoryId}`]: CategoryPatch,
  [`POST ${T}/expenses`]: ExpenseBody,
  [`PATCH ${T}/expenses/{expenseId}`]: ExpensePatch,
  [`POST ${T}/expenses/{expenseId}/void`]: VoidBody,
  [`POST ${T}/other-income`]: OtherIncomeBody,
  [`PATCH ${T}/other-income/{incomeId}`]: OtherIncomePatch,
  [`POST ${T}/other-income/{incomeId}/void`]: VoidBody,
  [`PUT ${T}/expense-budget`]: BudgetBody,
} as const;

const P = "/v1/tenants/:tenantId/finance";
const READ = "resource.expense.read" as const;
const WRITE = "resource.expense.write" as const;

function optionalDay(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = calendarDateString.safeParse(value);
  if (!parsed.success) throw validationError(`${field} must be a calendar date (YYYY-MM-DD)`);
  return parsed.data;
}

/** The filters both lists take: `from`, `to`, `method`, `q` and `voided`. */
function entryFilters(q: Record<string, unknown>): EntryFilters {
  const method = q.method === undefined || q.method === "" ? undefined : Method.safeParse(q.method);
  if (method && !method.success) throw validationError(`method must be one of ${ENTRY_METHODS.join(", ")}`);
  return { from: optionalDay(q.from, "from"), to: optionalDay(q.to, "to"), method: method?.data, q: parseSearchTerm(q.q), voided: optionalBool(q.voided, "voided") };
}

/** What a report is asked for: `term_id`, or `academic_year_id`, or `from` with `to`. One of the three, never two that could disagree. */
function reportPeriod(q: Record<string, unknown>): ReportPeriod {
  const termId = optionalUuid(q.term_id, "term_id");
  const academicYearId = optionalUuid(q.academic_year_id, "academic_year_id");
  const from = optionalDay(q.from, "from");
  const to = optionalDay(q.to, "to");
  if ([termId, academicYearId, from ?? to].filter((v) => v !== undefined).length !== 1) throw validationError("Ask for one period: term_id, or academic_year_id, or from and to");
  if (termId) return { termId };
  if (academicYearId) return { academicYearId };
  if (!from || !to) throw validationError("from and to are both required");
  if (from > to) throw validationError("from must be on or before to");
  return { from, to };
}

export async function registerExpensesRoutes(app: FastifyInstance, pool: AppPool): Promise<void> {
  // ------------------------------------------------------------------ categories
  app.get(`${P}/expense-categories`, async (request) => {
    const params = request.params as { tenantId: string };
    const archived = optionalBool((request.query as Record<string, unknown>).archived, "archived");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, READ, { ip, deferAudit: true });
      return { expense_categories: await listExpenseCategories(tx, { tenantId: params.tenantId, archived }) };
    });
  });

  app.post(`${P}/expense-categories`, async (request, reply) => {
    const params = request.params as { tenantId: string };
    const body = parseOrThrow(CategoryBody, request.body, "name is required (1-60 characters)");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, WRITE, { ip, deferAudit: true });
      return { expense_category: await createExpenseCategory(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, name: body.name, ip }) };
    });
    return reply.status(201).send(out);
  });

  app.patch(`${P}/expense-categories/:categoryId`, async (request) => {
    const params = request.params as { tenantId: string; categoryId: string };
    assertUuid(params.categoryId, "categoryId");
    const body = parseOrThrow(CategoryPatch, request.body, "at least one of name, sort_order and archived is required");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, WRITE, { ip, deferAudit: true });
      return { expense_category: await updateExpenseCategory(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, categoryId: params.categoryId, ...body, ip }) };
    });
  });

  // ------------------------------------------------------------------ expenses
  app.get(`${P}/expenses`, async (request) => {
    const params = request.params as { tenantId: string };
    const q = request.query as Record<string, unknown>;
    const page = pageFrom(request);
    const filters = { ...entryFilters(q), categoryId: optionalUuid(q.category_id, "category_id") };
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, READ, { ip, deferAudit: true });
      const out = await listExpenses(tx, { tenantId: params.tenantId, filters, page });
      return { expenses: out.items, totals: out.totals, page: out.page };
    });
  });

  // An Idempotency-Key makes a double click, or a retry after a lost answer, record one expense: the replay answers the same one as it is now.
  app.post(`${P}/expenses`, async (request, reply) => {
    const params = request.params as { tenantId: string };
    const body = parseOrThrow(ExpenseBody, request.body, "spent_on, category_id, amount_minor, payee and method are required");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, WRITE, { ip, deferAudit: true });
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: `POST ${P}/expenses`,
        fingerprintInput: { params, body },
        status: 201,
        execute: async () => {
          const expense = await recordExpense(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, ...body, ip });
          return { value: { expense }, resourceType: "expense", resourceId: expense.id };
        },
        replay: async (_t, id) => ({ expense: await getExpense(tx, { tenantId: params.tenantId, expenseId: id }) }),
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });

  app.patch(`${P}/expenses/:expenseId`, async (request) => {
    const params = request.params as { tenantId: string; expenseId: string };
    assertUuid(params.expenseId, "expenseId");
    const patch = parseOrThrow(ExpensePatch, request.body, "at least one field is required");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, WRITE, { ip, deferAudit: true });
      return { expense: await updateExpense(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, expenseId: params.expenseId, patch, ip }) };
    });
  });

  app.post(`${P}/expenses/:expenseId/void`, async (request) => {
    const params = request.params as { tenantId: string; expenseId: string };
    assertUuid(params.expenseId, "expenseId");
    const body = parseOrThrow(VoidBody, request.body, "reason is required (3-300 characters)");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, WRITE, { ip, deferAudit: true });
      return { expense: await voidExpense(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, expenseId: params.expenseId, reason: body.reason, ip }) };
    });
  });

  // ------------------------------------------------------------------ other income
  app.get(`${P}/other-income`, async (request) => {
    const params = request.params as { tenantId: string };
    const page = pageFrom(request);
    const filters = entryFilters(request.query as Record<string, unknown>);
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, READ, { ip, deferAudit: true });
      const out = await listOtherIncome(tx, { tenantId: params.tenantId, filters, page });
      return { other_income: out.items, totals: out.totals, page: out.page };
    });
  });

  app.post(`${P}/other-income`, async (request, reply) => {
    const params = request.params as { tenantId: string };
    const body = parseOrThrow(OtherIncomeBody, request.body, "received_on, source, amount_minor and method are required");
    const out = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, WRITE, { ip, deferAudit: true });
      return runIdempotent(tx, {
        key: parseIdempotencyKey(request.headers["idempotency-key"]),
        config: app.appConfig,
        routeTemplate: `POST ${P}/other-income`,
        fingerprintInput: { params, body },
        status: 201,
        execute: async () => {
          const entry = await recordOtherIncome(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, ...body, ip });
          return { value: { other_income_entry: entry }, resourceType: "other_income", resourceId: entry.id };
        },
        replay: async (_t, id) => ({ other_income_entry: await getOtherIncome(tx, { tenantId: params.tenantId, incomeId: id }) }),
      });
    });
    if (out.replayed) reply.header("Idempotent-Replayed", "true");
    return reply.status(out.status).send(out.value);
  });

  app.patch(`${P}/other-income/:incomeId`, async (request) => {
    const params = request.params as { tenantId: string; incomeId: string };
    assertUuid(params.incomeId, "incomeId");
    const patch = parseOrThrow(OtherIncomePatch, request.body, "at least one field is required");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, WRITE, { ip, deferAudit: true });
      return { other_income_entry: await updateOtherIncome(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, incomeId: params.incomeId, patch, ip }) };
    });
  });

  app.post(`${P}/other-income/:incomeId/void`, async (request) => {
    const params = request.params as { tenantId: string; incomeId: string };
    assertUuid(params.incomeId, "incomeId");
    const body = parseOrThrow(VoidBody, request.body, "reason is required (3-300 characters)");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, WRITE, { ip, deferAudit: true });
      return { other_income_entry: await voidOtherIncome(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, incomeId: params.incomeId, reason: body.reason, ip }) };
    });
  });

  // ------------------------------------------------------------------ the budget
  app.get(`${P}/expense-budget`, async (request) => {
    const params = request.params as { tenantId: string };
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, READ, { ip, deferAudit: true });
      const academicYearId = optionalUuid((request.query as Record<string, unknown>).academic_year_id, "academic_year_id");
      if (!academicYearId) throw validationError("academic_year_id is required");
      return { expense_budget: await getExpenseBudget(tx, { tenantId: params.tenantId, academicYearId }) };
    });
  });

  app.put(`${P}/expense-budget`, async (request) => {
    const params = request.params as { tenantId: string };
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, WRITE, { ip, deferAudit: true });
      const body = parseOrThrow(BudgetBody, request.body, "academic_year_id and at least one amount are required");
      return { expense_budget: await setExpenseBudget(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, academicYearId: body.academic_year_id, amounts: body.amounts, ip }) };
    });
  });

  // ------------------------------------------------------------------ income and expenditure
  app.get(`${P}/periods`, async (request) => {
    const params = request.params as { tenantId: string };
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, READ, { ip, deferAudit: true });
      return { academic_years: await listFinancePeriods(tx, params.tenantId) };
    });
  });

  // It tells what families paid and still owe as well, so it takes the right to read those besides the right to read expenses.
  app.get(`${P}/reports/income-and-expenditure`, async (request) => {
    const params = request.params as { tenantId: string };
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      for (const code of [READ, "resource.finance.read"] as const) await requirePermission(tx, auth.authz, code, { ip, deferAudit: true });
      const period = reportPeriod(request.query as Record<string, unknown>);
      return { income_and_expenditure_report: await incomeExpenditureReport(tx, { tenantId: params.tenantId, period }) };
    });
  });
}
