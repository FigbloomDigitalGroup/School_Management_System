import { newIdempotencyKey } from "../queue";
import { apiClient } from "./client";
import { isApiError } from "./errors";
import type { components } from "./schema";
import { apiDeleteStorageObject, apiDownloadUrl, apiUploadBlob } from "./storageApi";

/**
 * Expenses and other income on apps/api (apps/api/docs/EXPENSES.md, migrations 213 to 215): what the school has paid out, under categories it may
 * rename, add to and archive, with the photos and PDFs of its receipts, and the money it received that is not a fee payment (a grant, a donation, hall
 * hire); what it means to spend under each category in a year; and the income and expenditure report made of them and the fee payments.
 *
 *  - An entry is dated the day the money moved. A day that has not come yet is refused.
 *  - A wrong entry is corrected, or cancelled with a reason. A cancelled entry leaves every total, stays in the list and is final.
 *  - Money is in minor units (cents) as the API sends it. Cents are allowed here, unlike on a fee: a till slip or a bank charge can have them.
 *  - Recording takes an Idempotency-Key. A window that keeps one key until it is told the entry is in can be clicked twice, or sent again after the
 *    connection dropped, without recording it twice.
 *  - A list comes a page at a time, with the total of everything the filter matches (not only the page).
 *  - School administrators and holders of the Fees area may see and change all of it, and nobody else; the API decides.
 */

export type ApiExpenseCategory = components["schemas"]["FinanceExpenseCategory"];
export type ApiExpense = components["schemas"]["FinanceExpense"];
export type ApiExpenseReceipt = components["schemas"]["FinanceExpenseReceipt"];
export type ApiOtherIncome = components["schemas"]["FinanceOtherIncome"];
export type ApiEntryTotals = components["schemas"]["FinanceEntryTotals"];
export type ApiEntryMethod = ApiExpense["method"];
export type ApiExpenseBudget = components["schemas"]["FinanceExpenseBudget"];
export type ApiFinanceYear = components["schemas"]["FinancePeriodYear"];
export type ApiFinanceTerm = components["schemas"]["FinancePeriodTerm"];
export type ApiIncomeExpenditure = components["schemas"]["FinanceIncomeAndExpenditureReport"];

/** The API's limits, so a form can stop at them. */
export const MONEY_ENTRY_LIMITS = {
  categoryName: 60,
  /** Who was paid, or where the money came from. */
  party: 120,
  reference: 60,
  note: 500,
  reasonMin: 3,
  reasonMax: 300,
  search: 120,
  amountMinor: 100_000_000_000,
  /** The earliest day an entry can have. */
  firstDay: "2000-01-01",
} as const;

/** How many entries a page of the list holds. */
export const MONEY_ENTRIES_PER_PAGE = 50;

/** How many receipts an expense keeps at most. */
export const EXPENSE_RECEIPTS_MAX = 5;

function tenantIdOrThrow(tenantId?: string): string {
  const id = tenantId ?? apiClient().activeTenant();
  if (!id) throw new Error("No active school selected.");
  return id;
}

/** What a refused request means to the office, in words; null when the API's own sentence says it best (a name already taken, a date in the future). */
export function expensesRefusalText(err: unknown): string | null {
  if (!isApiError(err)) return null;
  if (err.code === "forbidden") return "You can't see or change the school's expenses. Ask someone who manages Fees to do it.";
  if (err.code === "idempotency_key_reused") {
    return "This entry was already recorded, before you changed it here. Close this window and find it in the list: you can correct it there.";
  }
  // about the file of a receipt, on its way up or being removed
  if (/uploaded object/i.test(err.message)) return "The file did not arrive in one piece. Try sending it again.";
  if (/could not be removed from storage/i.test(err.message)) return "The receipt could not be removed. Try again.";
  if (err.code === "not_found") {
    if (/storage object/i.test(err.message)) return "That receipt is no longer there. Refresh the page and try again.";
    if (/term|year/i.test(err.message)) return "That term or year could not be found. Choose the period again.";
    return /category/i.test(err.message) ? "That category could not be found. Refresh the page and try again." : "That entry could not be found. Refresh the page and try again.";
  }
  return null;
}

/** Runs a call and says a refusal in words; anything else is passed on as it is. */
async function inWords<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    const text = expensesRefusalText(err);
    if (text) throw new Error(text, { cause: err });
    throw err;
  }
}

/** Why a reason for cancelling is not enough, in words, or null. */
export function cancelReasonProblem(reason: string): string | null {
  const length = reason.trim().length;
  if (length < MONEY_ENTRY_LIMITS.reasonMin) return `Say why it is being cancelled, in at least ${MONEY_ENTRY_LIMITS.reasonMin} characters.`;
  if (length > MONEY_ENTRY_LIMITS.reasonMax) return `The reason can be at most ${MONEY_ENTRY_LIMITS.reasonMax} characters.`;
  return null;
}

function checkedReason(reason: string): string {
  const bad = cancelReasonProblem(reason);
  if (bad) throw new Error(bad);
  return reason.trim();
}

// ---------------------------------------------------------------- categories

/** The expense categories in the school's order: all of them, only those in use (`archived: false`) or only the archived ones. */
export async function apiListExpenseCategories(opts: { archived?: boolean } = {}, tenantId?: string): Promise<ApiExpenseCategory[]> {
  const tid = tenantIdOrThrow(tenantId);
  const r = await inWords(() => apiClient().get("/v1/tenants/{tenantId}/finance/expense-categories", {
    path: { tenantId: tid },
    ...(opts.archived === undefined ? {} : { query: { archived: opts.archived } }),
    tenantId: tid,
  }));
  return r.expense_categories;
}

export async function apiCreateExpenseCategory(name: string, tenantId?: string): Promise<ApiExpenseCategory> {
  const tid = tenantIdOrThrow(tenantId);
  const r = await inWords(() => apiClient().post("/v1/tenants/{tenantId}/finance/expense-categories", { path: { tenantId: tid }, body: { name: name.trim() }, tenantId: tid }));
  return r.expense_category;
}

/** Renames a category (its older expenses show the new name too), or archives or restores it. An archived one takes no new expense. */
export async function apiUpdateExpenseCategory(id: string, change: { name?: string; archived?: boolean }, tenantId?: string): Promise<ApiExpenseCategory> {
  const tid = tenantIdOrThrow(tenantId);
  const r = await inWords(() => apiClient().patch("/v1/tenants/{tenantId}/finance/expense-categories/{categoryId}", {
    path: { tenantId: tid, categoryId: id },
    body: { ...(change.name === undefined ? {} : { name: change.name.trim() }), ...(change.archived === undefined ? {} : { archived: change.archived }) },
    tenantId: tid,
  }));
  return r.expense_category;
}

// ---------------------------------------------------------------- the two lists

export interface MoneyEntryFilter {
  /** Calendar days (YYYY-MM-DD), both included. */
  from?: string;
  to?: string;
  method?: ApiEntryMethod;
  /** Matched against who was paid (or where the money came from), the reference and the note. */
  search?: string;
  /** `true`: only cancelled entries, `false`: only the others. Left out: both. */
  cancelled?: boolean;
}

export interface ExpenseFilter extends MoneyEntryFilter {
  categoryId?: string;
}

export interface MoneyEntriesPage<T> {
  /** Newest day first. */
  entries: T[];
  /** What the whole filter comes to. Cancelled entries are counted apart and are never in the amount. */
  totals: ApiEntryTotals;
  /** For the next page, or null on the last one. */
  nextCursor: string | null;
}

export interface PageOf {
  cursor?: string | null;
  limit?: number;
}

function listQuery(filter: MoneyEntryFilter, page: PageOf) {
  const q = filter.search?.trim();
  return {
    ...(filter.from ? { from: filter.from } : {}),
    ...(filter.to ? { to: filter.to } : {}),
    ...(filter.method ? { method: filter.method } : {}),
    ...(q ? { q } : {}),
    ...(filter.cancelled === undefined ? {} : { voided: filter.cancelled }),
    limit: page.limit ?? MONEY_ENTRIES_PER_PAGE,
    ...(page.cursor ? { cursor: page.cursor } : {}),
  };
}

/** One page of the school's expenses. */
export async function apiExpensesPage(filter: ExpenseFilter = {}, page: PageOf = {}, tenantId?: string): Promise<MoneyEntriesPage<ApiExpense>> {
  const tid = tenantIdOrThrow(tenantId);
  const r = await inWords(() => apiClient().get("/v1/tenants/{tenantId}/finance/expenses", {
    path: { tenantId: tid },
    query: { ...listQuery(filter, page), ...(filter.categoryId ? { category_id: filter.categoryId } : {}) },
    tenantId: tid,
  }));
  return { entries: r.expenses, totals: r.totals, nextCursor: r.page.next_cursor ?? null };
}

/** One page of the school's other income. */
export async function apiOtherIncomePage(filter: MoneyEntryFilter = {}, page: PageOf = {}, tenantId?: string): Promise<MoneyEntriesPage<ApiOtherIncome>> {
  const tid = tenantIdOrThrow(tenantId);
  const r = await inWords(() => apiClient().get("/v1/tenants/{tenantId}/finance/other-income", { path: { tenantId: tid }, query: listQuery(filter, page), tenantId: tid }));
  return { entries: r.other_income, totals: r.totals, nextCursor: r.page.next_cursor ?? null };
}

// ---------------------------------------------------------------- one entry

/** What an expense and an other-income entry both say. */
interface MoneyEntryInput {
  /** In cents, more than 0. */
  amountCents: number;
  method: ApiEntryMethod;
  /** The M-Pesa code, cheque number or bank reference. Optional for every method; blank or null means none. */
  reference?: string | null;
  note?: string | null;
}

export interface ExpenseInput extends MoneyEntryInput {
  /** The day the money was paid (YYYY-MM-DD). */
  spentOn: string;
  categoryId: string;
  payee: string;
}

export interface OtherIncomeInput extends MoneyEntryInput {
  /** The day the money was received (YYYY-MM-DD). */
  receivedOn: string;
  source: string;
}

/** Keep the same key until the API has said the entry is in, so a second click or a retry cannot record it twice. A new one is made when none is given. */
export interface RecordOptions {
  idempotencyKey?: string;
}

const textOrNull = (v: string | null | undefined) => (v === undefined ? undefined : v?.trim() || null);

/** The fields given, as the API names them; a field left out is not sent. */
function moneyBody(input: Partial<MoneyEntryInput>) {
  const reference = textOrNull(input.reference);
  const note = textOrNull(input.note);
  return {
    ...(input.amountCents === undefined ? {} : { amount_minor: input.amountCents }),
    ...(input.method === undefined ? {} : { method: input.method }),
    ...(reference === undefined ? {} : { reference }),
    ...(note === undefined ? {} : { note }),
  };
}

function expenseBody(input: Partial<ExpenseInput>) {
  return {
    ...(input.spentOn === undefined ? {} : { spent_on: input.spentOn }),
    ...(input.categoryId === undefined ? {} : { category_id: input.categoryId }),
    ...(input.payee === undefined ? {} : { payee: input.payee.trim() }),
    ...moneyBody(input),
  };
}

function otherIncomeBody(input: Partial<OtherIncomeInput>) {
  return {
    ...(input.receivedOn === undefined ? {} : { received_on: input.receivedOn }),
    ...(input.source === undefined ? {} : { source: input.source.trim() }),
    ...moneyBody(input),
  };
}

export async function apiRecordExpense(input: ExpenseInput, opts: RecordOptions = {}, tenantId?: string): Promise<ApiExpense> {
  const tid = tenantIdOrThrow(tenantId);
  const r = await inWords(() => apiClient().post("/v1/tenants/{tenantId}/finance/expenses", {
    path: { tenantId: tid },
    body: { ...expenseBody(input), spent_on: input.spentOn, category_id: input.categoryId, amount_minor: input.amountCents, payee: input.payee.trim(), method: input.method },
    tenantId: tid,
    idempotencyKey: opts.idempotencyKey ?? newIdempotencyKey(),
  }));
  return r.expense;
}

/** Corrects an expense: only the fields given change. */
export async function apiUpdateExpense(id: string, change: Partial<ExpenseInput>, tenantId?: string): Promise<ApiExpense> {
  const tid = tenantIdOrThrow(tenantId);
  const r = await inWords(() => apiClient().patch("/v1/tenants/{tenantId}/finance/expenses/{expenseId}", { path: { tenantId: tid, expenseId: id }, body: expenseBody(change), tenantId: tid }));
  return r.expense;
}

/** Cancels an expense recorded by mistake, for good. */
export async function apiCancelExpense(id: string, reason: string, tenantId?: string): Promise<ApiExpense> {
  const tid = tenantIdOrThrow(tenantId);
  const body = { reason: checkedReason(reason) };
  const r = await inWords(() => apiClient().post("/v1/tenants/{tenantId}/finance/expenses/{expenseId}/void", { path: { tenantId: tid, expenseId: id }, body, tenantId: tid }));
  return r.expense;
}

export async function apiRecordOtherIncome(input: OtherIncomeInput, opts: RecordOptions = {}, tenantId?: string): Promise<ApiOtherIncome> {
  const tid = tenantIdOrThrow(tenantId);
  const r = await inWords(() => apiClient().post("/v1/tenants/{tenantId}/finance/other-income", {
    path: { tenantId: tid },
    body: { ...otherIncomeBody(input), received_on: input.receivedOn, source: input.source.trim(), amount_minor: input.amountCents, method: input.method },
    tenantId: tid,
    idempotencyKey: opts.idempotencyKey ?? newIdempotencyKey(),
  }));
  return r.other_income_entry;
}

/** Corrects an entry: only the fields given change. */
export async function apiUpdateOtherIncome(id: string, change: Partial<OtherIncomeInput>, tenantId?: string): Promise<ApiOtherIncome> {
  const tid = tenantIdOrThrow(tenantId);
  const r = await inWords(() => apiClient().patch("/v1/tenants/{tenantId}/finance/other-income/{incomeId}", { path: { tenantId: tid, incomeId: id }, body: otherIncomeBody(change), tenantId: tid }));
  return r.other_income_entry;
}

/** Cancels an entry recorded by mistake, for good. */
export async function apiCancelOtherIncome(id: string, reason: string, tenantId?: string): Promise<ApiOtherIncome> {
  const tid = tenantIdOrThrow(tenantId);
  const body = { reason: checkedReason(reason) };
  const r = await inWords(() => apiClient().post("/v1/tenants/{tenantId}/finance/other-income/{incomeId}/void", { path: { tenantId: tid, incomeId: id }, body, tenantId: tid }));
  return r.other_income_entry;
}

// ---------------------------------------------------------------- the receipts of an expense

/**
 * Adds a photo or a PDF to an expense. The file goes from the browser straight to the school's file storage, and is a receipt once the API has seen that
 * it arrived whole. It is refused when the expense is cancelled or has EXPENSE_RECEIPTS_MAX receipts already.
 */
export async function apiAddExpenseReceipt(
  expenseId: string,
  file: { name: string; type: string; blob: Blob },
  opts: { signal?: AbortSignal } = {},
  tenantId?: string,
): Promise<ApiExpenseReceipt> {
  const tid = tenantIdOrThrow(tenantId);
  const sent = await inWords(() => apiUploadBlob({
    tenantId: tid, ownerType: "expense_receipt", ownerId: expenseId, fileName: file.name, contentType: file.type, blob: file.blob, signal: opts.signal,
  }));
  // who added it is not in this answer: the next reading of the expense has it
  return { id: sent.id, file_name: sent.fileName, content_type: sent.contentType as ApiExpenseReceipt["content_type"], byte_size: sent.byteSize, added_at: new Date().toISOString(), added_by_name: null };
}

/** Removes a receipt: its file is deleted for good. A cancelled expense keeps its receipts. */
export async function apiRemoveExpenseReceipt(id: string, tenantId?: string): Promise<void> {
  const tid = tenantIdOrThrow(tenantId);
  await inWords(() => apiDeleteStorageObject(id, tid));
}

const FILE_TRIES = 4;
const FILE_PAUSE_MS = 2_000;
const wait = (ms: number) => new Promise<void>((done) => { setTimeout(done, ms); });
/** What is behind a link: the file, the status of a refusal, or null when nothing answered. */
const fetchFile = (url: string): Promise<Blob | number | null> => fetch(url).then(async (res) => (res.ok ? await res.blob() : res.status)).catch(() => null);

/**
 * The file of a receipt, to show or to save. Its link is asked for now and lives for minutes. The storage hands a file out only once it has been
 * checked for viruses, a few seconds after it arrived, so one that is refused is asked for again before giving up.
 */
export async function apiExpenseReceiptFile(receipt: Pick<ApiExpenseReceipt, "id" | "content_type">, tenantId?: string, pause: (ms: number) => Promise<void> = wait): Promise<Blob> {
  const tid = tenantIdOrThrow(tenantId);
  const link = await inWords(() => apiDownloadUrl(receipt.id, tid));
  for (let attempt = 1; ; attempt++) {
    const got = await fetchFile(link.url);
    // named by what the API recorded, a photo or a PDF, so a browser never takes it for a page
    if (got instanceof Blob) return got.slice(0, got.size, receipt.content_type);
    if (got === 404 || attempt === FILE_TRIES) {
      throw new Error("This file can't be opened right now. If it was added a moment ago it is still being checked: try again in a few seconds.");
    }
    await pause(FILE_PAUSE_MS);
  }
}

// ---------------------------------------------------------------- the budget

/** What the school means to spend under a category in the year, in cents: 0 or more; null takes the budget away. */
export interface BudgetAmount {
  categoryId: string;
  amountCents: number | null;
}

/** The budget of an academic year, with what was spent under each category in the year's days. */
export async function apiExpenseBudget(academicYearId: string, tenantId?: string): Promise<ApiExpenseBudget> {
  const tid = tenantIdOrThrow(tenantId);
  const r = await inWords(() => apiClient().get("/v1/tenants/{tenantId}/finance/expense-budget", { path: { tenantId: tid }, query: { academic_year_id: academicYearId }, tenantId: tid }));
  return r.expense_budget;
}

/** Sets, changes or takes away the budget of the categories named, and answers the whole of it. The categories left out keep theirs. */
export async function apiSetExpenseBudget(academicYearId: string, amounts: readonly BudgetAmount[], tenantId?: string): Promise<ApiExpenseBudget> {
  const tid = tenantIdOrThrow(tenantId);
  const r = await inWords(() => apiClient().put("/v1/tenants/{tenantId}/finance/expense-budget", {
    path: { tenantId: tid },
    body: { academic_year_id: academicYearId, amounts: amounts.map((a) => ({ category_id: a.categoryId, amount_minor: a.amountCents })) },
    tenantId: tid,
  }));
  return r.expense_budget;
}

// ---------------------------------------------------------------- income and expenditure

/** What the report is asked for: one term, one academic year (its holidays included), or two days, both included (YYYY-MM-DD). */
export type IncomeExpenditurePeriod = { termId: string } | { academicYearId: string } | { from: string; to: string };

/** The school's academic years, newest first, with their terms: names and dates, also for an account that may not read the academic calendar. */
export async function apiFinancePeriods(tenantId?: string): Promise<ApiFinanceYear[]> {
  const tid = tenantIdOrThrow(tenantId);
  const r = await inWords(() => apiClient().get("/v1/tenants/{tenantId}/finance/periods", { path: { tenantId: tid }, tenantId: tid }));
  return r.academic_years;
}

/** What came in, what was spent and what is left over in a period, worked out as it is asked for. */
export async function apiIncomeExpenditure(period: IncomeExpenditurePeriod, tenantId?: string): Promise<ApiIncomeExpenditure> {
  const tid = tenantIdOrThrow(tenantId);
  const query = "termId" in period ? { term_id: period.termId } : "academicYearId" in period ? { academic_year_id: period.academicYearId } : { from: period.from, to: period.to };
  const r = await inWords(() => apiClient().get("/v1/tenants/{tenantId}/finance/reports/income-and-expenditure", { path: { tenantId: tid }, query, tenantId: tid }));
  return r.income_and_expenditure_report;
}
