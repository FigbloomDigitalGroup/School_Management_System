import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend, resetBackend } from "../backend";
import { BASE, createFakeApi, type FakeApi, type FakeReply, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { ApiError, userMessage } from "./errors";
import {
  MONEY_ENTRIES_PER_PAGE, apiAddExpenseReceipt, apiCancelExpense, apiCancelOtherIncome, apiCreateExpenseCategory, apiExpenseBudget, apiExpenseReceiptFile, apiExpensesPage, apiFinancePeriods,
  apiIncomeExpenditure, apiListExpenseCategories, apiOtherIncomePage, apiRecordExpense, apiRecordOtherIncome, apiRemoveExpenseReceipt, apiSetExpenseBudget, apiUpdateExpense, apiUpdateExpenseCategory,
  apiUpdateOtherIncome, cancelReasonProblem, expensesRefusalText,
} from "./expensesApi";
import { createMemoryTokenStore } from "./tokenStore";

const T = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const CAT = "30000001-1111-4111-8111-111111111111";
const EXP = "40000001-1111-4111-8111-111111111111";
const INC = "50000001-1111-4111-8111-111111111111";
const F = `/v1/tenants/${T}/finance`;

const refused = (code: string, status: number, message: string): FakeReply => ({ status, body: { error: { code, message } } });
const page = (next: string | null = null) => ({ limit: MONEY_ENTRIES_PER_PAGE, next_cursor: next });
const totals = { count: 1, amount_minor: 125_050, voided_count: 0 };
const said = { reference: null, note: null, created_at: "2026-12-12T09:00:00Z", recorded_by_name: "Grace Wanjiku", edited_at: null, edited_by_name: null, voided_at: null, voided_by_name: null, void_reason: null };
const category = (o: Record<string, unknown> = {}) => ({ id: CAT, name: "Food", sort_order: 20, archived_at: null, ...o });
const expense = (o: Record<string, unknown> = {}) => ({ id: EXP, spent_on: "2026-12-12", category_id: CAT, category_name: "Food", payee: "Kimathi Stores", amount_minor: 125_050, method: "mpesa", receipts: [], ...said, ...o });
const income = (o: Record<string, unknown> = {}) => ({ id: INC, received_on: "2026-12-10", source: "Rotary Club", amount_minor: 5_000_000, method: "bank", ...said, ...o });

let api: FakeApi;
function boot(routes: Record<string, FakeRoute>) {
  api = createFakeApi(routes);
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  setApiTokenStore(createMemoryTokenStore({ token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: "u1" }));
  setApiActiveTenant(T);
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetApiClient();
  resetBackend();
});

describe("the expense categories", () => {
  it("lists all of them, or only those in use, or only the archived ones, in the order the API gives", async () => {
    boot({ [`GET ${F}/expense-categories`]: { body: { expense_categories: [category(), category({ id: "x", name: "Rent" })] } } });
    expect((await apiListExpenseCategories()).map((c) => c.name)).toEqual(["Food", "Rent"]);
    await apiListExpenseCategories({ archived: false });
    await apiListExpenseCategories({ archived: true });
    expect(api.callsTo(`GET ${F}/expense-categories`).map((c) => c.query.get("archived"))).toEqual([null, "false", "true"]);
  });

  it("adds one with its name trimmed, and renames or archives one sending only what changes", async () => {
    boot({ [`POST ${F}/expense-categories`]: { status: 201, body: { expense_category: category({ name: "Furniture" }) } }, [`PATCH ${F}/expense-categories/${CAT}`]: { body: { expense_category: category() } } });
    expect((await apiCreateExpenseCategory("  Furniture ")).name).toBe("Furniture");
    await apiUpdateExpenseCategory(CAT, { name: " Meals " });
    await apiUpdateExpenseCategory(CAT, { archived: true });
    expect(api.calls.map((c) => c.body)).toEqual([{ name: "Furniture" }, { name: "Meals" }, { archived: true }]);
  });

  it("says a name already taken in the API's own words", async () => {
    boot({ [`POST ${F}/expense-categories`]: refused("conflict", 409, 'There is already a category called "Food"') });
    await expect(apiCreateExpenseCategory("food")).rejects.toThrow('There is already a category called "Food"');
  });
});

describe("the two lists", () => {
  it("asks for a page of expenses with only the filters that are set, and gives the total of the whole filter and the next page's cursor", async () => {
    boot({ [`GET ${F}/expenses`]: { body: { expenses: [expense()], totals, page: page("c2") } } });
    const first = await apiExpensesPage();
    expect(first).toEqual({ entries: [expense()], totals, nextCursor: "c2" });
    await apiExpensesPage({ from: "2026-12-01", to: "2026-12-31", categoryId: CAT, method: "cash", search: "  kimathi ", cancelled: false }, { cursor: "c2", limit: 10 });
    await apiExpensesPage({ search: "   ", cancelled: true }, { cursor: null });
    expect(api.callsTo(`GET ${F}/expenses`).map((c) => Object.fromEntries(c.query))).toEqual([
      { limit: String(MONEY_ENTRIES_PER_PAGE) },
      { from: "2026-12-01", to: "2026-12-31", category_id: CAT, method: "cash", q: "kimathi", voided: "false", limit: "10", cursor: "c2" },
      { voided: "true", limit: String(MONEY_ENTRIES_PER_PAGE) },
    ]);
  });

  it("asks for other income the same way, without a category", async () => {
    boot({ [`GET ${F}/other-income`]: { body: { other_income: [income()], totals, page: page() } } });
    expect(await apiOtherIncomePage({ from: "2026-12-01", method: "bank" })).toEqual({ entries: [income()], totals, nextCursor: null });
    expect(Object.fromEntries(api.calls[0]!.query)).toEqual({ from: "2026-12-01", method: "bank", limit: String(MONEY_ENTRIES_PER_PAGE) });
  });

  it("asks the school that is named, not the open one, when they differ", async () => {
    boot({ [`GET /v1/tenants/${OTHER}/finance/expenses`]: { body: { expenses: [], totals, page: page() } } });
    await apiExpensesPage({}, {}, OTHER);
    expect(api.calls[0]!.headers["x-tenant-id"]).toBe(OTHER);
  });
});

describe("one entry", () => {
  const input = { spentOn: "2026-12-12", categoryId: CAT, amountCents: 125_050, payee: " Kimathi Stores ", method: "mpesa" as const, reference: " SLC1ABC234 ", note: "  " };

  it("records an expense under the key it is given, with the text trimmed and a blank note as none", async () => {
    boot({ [`POST ${F}/expenses`]: { status: 201, body: { expense: expense() } } });
    expect((await apiRecordExpense(input, { idempotencyKey: "key-00000001" })).id).toBe(EXP);
    expect(api.calls[0]!.headers["idempotency-key"]).toBe("key-00000001");
    expect(api.calls[0]!.body).toEqual({ spent_on: "2026-12-12", category_id: CAT, amount_minor: 125_050, payee: "Kimathi Stores", method: "mpesa", reference: "SLC1ABC234", note: null });
  });

  it("makes a key of its own when none is given: a new one for every call", async () => {
    boot({ [`POST ${F}/expenses`]: { status: 201, body: { expense: expense() } } });
    await apiRecordExpense(input);
    await apiRecordExpense(input);
    const keys = api.calls.map((c) => c.headers["idempotency-key"]);
    expect(keys.every((k) => typeof k === "string" && k.length >= 8)).toBe(true);
    expect(new Set(keys).size).toBe(2);
  });

  it("records other income, and leaves out a reference and note that were not given", async () => {
    boot({ [`POST ${F}/other-income`]: { status: 201, body: { other_income_entry: income() } } });
    expect((await apiRecordOtherIncome({ receivedOn: "2026-12-10", source: " Rotary Club", amountCents: 5_000_000, method: "bank" }, { idempotencyKey: "key-00000002" })).source).toBe("Rotary Club");
    expect(api.calls[0]!.headers["idempotency-key"]).toBe("key-00000002");
    expect(api.calls[0]!.body).toEqual({ received_on: "2026-12-10", source: "Rotary Club", amount_minor: 5_000_000, method: "bank" });
  });

  it("corrects an entry sending only the fields given; null empties the reference or the note", async () => {
    boot({ [`PATCH ${F}/expenses/${EXP}`]: { body: { expense: expense() } }, [`PATCH ${F}/other-income/${INC}`]: { body: { other_income_entry: income() } } });
    await apiUpdateExpense(EXP, { amountCents: 130_000, reference: null });
    await apiUpdateExpense(EXP, { spentOn: "2026-12-11", categoryId: CAT, payee: "Kimathi ", method: "cash", note: " two bags " });
    await apiUpdateOtherIncome(INC, { source: "Rotary Club of Thika", receivedOn: "2026-12-09" });
    expect(api.calls.map((c) => c.body)).toEqual([
      { amount_minor: 130_000, reference: null },
      { spent_on: "2026-12-11", category_id: CAT, payee: "Kimathi", method: "cash", note: "two bags" },
      { received_on: "2026-12-09", source: "Rotary Club of Thika" },
    ]);
    // a correction is safe to send twice, so it carries no key
    expect(api.calls.some((c) => "idempotency-key" in c.headers)).toBe(false);
  });

  it("cancels an entry with the reason trimmed, and does not ask the API without a proper one", async () => {
    boot({
      [`POST ${F}/expenses/${EXP}/void`]: { body: { expense: expense({ voided_at: "2026-12-13T09:00:00Z", void_reason: "Recorded twice" }) } },
      [`POST ${F}/other-income/${INC}/void`]: { body: { other_income_entry: income({ voided_at: "2026-12-13T09:00:00Z", void_reason: "Wrong school" }) } },
    });
    await expect(apiCancelExpense(EXP, " x ")).rejects.toThrow("at least 3 characters");
    await expect(apiCancelOtherIncome(INC, "y".repeat(301))).rejects.toThrow("at most 300 characters");
    expect(api.calls).toHaveLength(0);
    expect((await apiCancelExpense(EXP, " Recorded twice ")).void_reason).toBe("Recorded twice");
    expect((await apiCancelOtherIncome(INC, "Wrong school")).void_reason).toBe("Wrong school");
    expect(api.calls.map((c) => c.body)).toEqual([{ reason: "Recorded twice" }, { reason: "Wrong school" }]);
  });

  it("counts the letters of a reason without the spaces around it", () => {
    expect(cancelReasonProblem("   ab  ")).toMatch(/at least 3/);
    expect(cancelReasonProblem(" abc ")).toBeNull();
    expect(cancelReasonProblem("a".repeat(300))).toBeNull();
  });
});

describe("the receipts of an expense", () => {
  const RECEIPT = "60000001-1111-4111-8111-111111111111";
  const FILES = `/v1/tenants/${T}/storage/objects`;
  const stored = { id: RECEIPT, owner_resource_type: "expense_receipt", owner_resource_id: EXP, original_filename: "slip.jpg", content_type: "image/jpeg", byte_size: 5, status: "available" };
  const upload = { status: "ready", url: "https://files.test/put?sig=1", expiresInSeconds: 60, requiredHeaders: { "content-type": "image/jpeg", "content-length": "5" } };
  const slip = { name: "slip.jpg", type: "image/jpeg", blob: new Blob(["photo"]) };
  const sending = (over: Record<string, FakeRoute> = {}) => ({
    [`POST ${FILES}`]: { status: 201, body: { object: { ...stored, status: "pending_upload" }, upload } },
    "PUT /put": {},
    [`POST ${FILES}/${RECEIPT}/complete`]: { body: { object: stored } },
    [`DELETE ${FILES}/${RECEIPT}`]: { status: 204 },
    ...over,
  });

  it("sends the file straight to the storage, as a receipt of the expense, and answers it as the list shows it", async () => {
    boot(sending());
    expect(await apiAddExpenseReceipt(EXP, slip)).toEqual({ id: RECEIPT, file_name: "slip.jpg", content_type: "image/jpeg", byte_size: 5, added_at: expect.stringMatching(/Z$/), added_by_name: null });
    expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual([`POST ${FILES}`, "PUT /put", `POST ${FILES}/${RECEIPT}/complete`]);
    expect(api.calls[0]!.body).toEqual({ owner_resource_type: "expense_receipt", owner_resource_id: EXP, original_filename: "slip.jpg", content_type: "image/jpeg", byte_size: 5 });
    expect(api.calls[1]!.headers, "the storage never sees who is signed in").toEqual(upload.requiredHeaders);
  });

  it("says in words why one was not added", async () => {
    const lost = "The file did not arrive in one piece. Try sending it again.";
    const cases: [Record<string, FakeRoute>, string][] = [
      [{ [`POST ${FILES}`]: refused("conflict", 409, "An expense keeps at most 5 receipts: remove one first") }, "An expense keeps at most 5 receipts: remove one first"],
      [{ [`POST ${FILES}`]: refused("forbidden", 403, "Missing permission") }, "You can't see or change the school's expenses. Ask someone who manages Fees to do it."],
      [{ "PUT /put": { networkError: true } }, "The file did not go up. Check your connection and try again."],
      [{ [`POST ${FILES}/${RECEIPT}/complete`]: refused("conflict", 409, "The uploaded object does not match the declared size or content type and was discarded") }, lost],
      [{ [`POST ${FILES}/${RECEIPT}/complete`]: refused("not_found", 404, "Uploaded object not found in storage provider") }, lost],
    ];
    for (const [over, words] of cases) {
      boot(sending(over));
      await expect(apiAddExpenseReceipt(EXP, slip), words).rejects.toThrow(words);
    }
    boot(sending());
    await expect(apiAddExpenseReceipt(EXP, { ...slip, type: "image/heic" })).rejects.toThrow("Choose a photo or a PDF.");
    expect(api.calls, "a file that cannot go costs no request").toEqual([]);
  });

  it("can be stopped on its way", async () => {
    boot(sending({ "PUT /put": { hang: true } }));
    const stop = new AbortController();
    const going = apiAddExpenseReceipt(EXP, slip, { signal: stop.signal });
    setTimeout(() => stop.abort(), 5);
    await expect(going).rejects.toThrow("The upload was cancelled.");
    expect(api.callsTo(`POST ${FILES}/${RECEIPT}/complete`)).toEqual([]);
  });

  it("removes one, and says when it was already gone or could not be removed", async () => {
    boot(sending());
    await apiRemoveExpenseReceipt(RECEIPT);
    expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual([`DELETE ${FILES}/${RECEIPT}`]);
    api.on(`DELETE ${FILES}/${RECEIPT}`, refused("not_found", 404, "Storage object not found"));
    await expect(apiRemoveExpenseReceipt(RECEIPT)).rejects.toThrow("That receipt is no longer there. Refresh the page and try again.");
    api.on(`DELETE ${FILES}/${RECEIPT}`, refused("conflict", 409, "The object could not be removed from storage; it was not marked deleted. Try again."));
    await expect(apiRemoveExpenseReceipt(RECEIPT)).rejects.toThrow("The receipt could not be removed. Try again.");
    api.on(`DELETE ${FILES}/${RECEIPT}`, refused("conflict", 409, "This expense was cancelled: its receipts can no longer be changed"));
    await expect(apiRemoveExpenseReceipt(RECEIPT)).rejects.toThrow("This expense was cancelled: its receipts can no longer be changed");
  });

  it("opens a file as the photo or PDF the API says it is, and waits while the storage is still checking it", async () => {
    let asked = 0;
    const pauses: number[] = [];
    const pause = async (ms: number) => { pauses.push(ms); };
    const link = { [`POST ${FILES}/${RECEIPT}/download-url`]: { body: { status: "ready", url: "https://files.test/get?sig=1", expiresInSeconds: 60 } } };
    boot({ ...link, "GET /get": () => (++asked < 3 ? { status: 403 } : { body: "photo", headers: { "content-type": "text/html" } }) });
    const file = await apiExpenseReceiptFile({ id: RECEIPT, content_type: "image/jpeg" }, undefined, pause);
    expect([file.type, await file.text(), pauses]).toEqual(["image/jpeg", '"photo"', [2_000, 2_000]]);
    expect(api.callsTo(`POST ${FILES}/${RECEIPT}/download-url`), "one link is enough").toHaveLength(1);
    expect(api.callsTo("GET /get")[0]!.headers, "the storage never sees who is signed in").toEqual({});

    // refused for good, no connection, or not there: said in words, the last one at once
    for (const [reply, tries] of [[{ status: 403 }, 4], [{ networkError: true }, 4], [{ status: 404 }, 1]] as [FakeReply, number][]) {
      boot({ ...link, "GET /get": reply });
      await expect(apiExpenseReceiptFile({ id: RECEIPT, content_type: "image/jpeg" }, undefined, pause)).rejects.toThrow("This file can't be opened right now.");
      expect(api.callsTo("GET /get"), JSON.stringify(reply)).toHaveLength(tries);
    }
  });
});

describe("the budget", () => {
  const YEAR = "60000001-1111-4111-8111-111111111111";
  const B = `${F}/expense-budget`;
  const answer = { academic_year_id: YEAR, academic_year_label: "2026", total_budget_minor: 900 };

  it("reads the budget of one year, and sets the categories named: an amount, nothing at all, or no budget", async () => {
    boot({ [`GET ${B}`]: { body: { expense_budget: answer } }, [`PUT ${B}`]: { body: { expense_budget: answer } } });
    expect(await apiExpenseBudget(YEAR)).toEqual(answer);
    expect(Object.fromEntries(api.calls[0]!.query)).toEqual({ academic_year_id: YEAR });
    expect(await apiSetExpenseBudget(YEAR, [{ categoryId: CAT, amountCents: 900 }, { categoryId: EXP, amountCents: 0 }, { categoryId: INC, amountCents: null }])).toEqual(answer);
    expect(api.calls[1]!.body).toEqual({
      academic_year_id: YEAR,
      amounts: [{ category_id: CAT, amount_minor: 900 }, { category_id: EXP, amount_minor: 0 }, { category_id: INC, amount_minor: null }],
    });
  });

  it("says a refusal in words", async () => {
    boot({ [`GET ${B}`]: refused("not_found", 404, "Academic year not found"), [`PUT ${B}`]: refused("forbidden", 403, "Missing permission") });
    await expect(apiExpenseBudget(YEAR)).rejects.toThrow("That term or year could not be found");
    await expect(apiSetExpenseBudget(YEAR, [{ categoryId: CAT, amountCents: 1 }])).rejects.toThrow("Ask someone who manages Fees");
  });
});

describe("the income and expenditure report", () => {
  const R = `GET ${F}/reports/income-and-expenditure`;
  const answer = { from: "2026-08-24", to: "2026-10-23", total_income_minor: 900, left_over_minor: -100 };

  it("asks for a term, a year or two days by the one name each has, and hands the answer over as it is", async () => {
    boot({ [R]: { body: { income_and_expenditure_report: answer } } });
    expect(await apiIncomeExpenditure({ termId: CAT })).toEqual(answer);
    await apiIncomeExpenditure({ academicYearId: EXP });
    await apiIncomeExpenditure({ from: "2026-08-24", to: "2026-10-23" });
    expect(api.callsTo(R).map((c) => Object.fromEntries(c.query))).toEqual([{ term_id: CAT }, { academic_year_id: EXP }, { from: "2026-08-24", to: "2026-10-23" }]);
  });

  it("reads the years and terms to choose from, of the school named or the one signed in to", async () => {
    const years = [{ id: "y", label: "2026", starts_on: "2026-01-01", ends_on: "2026-12-31", is_current: true, terms: [] }];
    boot({ [`GET ${F}/periods`]: { body: { academic_years: years } }, [`GET /v1/tenants/${OTHER}/finance/periods`]: { body: { academic_years: [] } } });
    expect(await apiFinancePeriods()).toEqual(years);
    expect(await apiFinancePeriods(OTHER)).toEqual([]);
  });

  it("says a refusal in words", async () => {
    boot({ [R]: refused("forbidden", 403, "Missing permission"), [`GET ${F}/periods`]: refused("forbidden", 403, "Missing permission") });
    await expect(apiIncomeExpenditure({ termId: CAT })).rejects.toThrow("Ask someone who manages Fees");
    await expect(apiFinancePeriods()).rejects.toThrow("Ask someone who manages Fees");
  });
});

describe("a refusal in words", () => {
  const err = (code: "forbidden" | "idempotency_key_reused" | "not_found" | "conflict" | "validation_error", message: string) => new ApiError({ status: 400, code, message });

  it("tells someone without the right who to ask, for reading and for writing", async () => {
    boot({ [`GET ${F}/expenses`]: refused("forbidden", 403, "Missing permission"), [`POST ${F}/expenses/${EXP}/void`]: refused("forbidden", 403, "Missing permission") });
    await expect(apiExpensesPage()).rejects.toThrow("Ask someone who manages Fees");
    await expect(apiCancelExpense(EXP, "Recorded twice")).rejects.toThrow("Ask someone who manages Fees");
  });

  it("says an entry sent again with something changed is already in, so nobody records it twice", async () => {
    boot({ [`POST ${F}/expenses`]: refused("idempotency_key_reused", 422, "Idempotency-Key was already used for a different request") });
    const failure = await apiRecordExpense({ spentOn: "2026-12-12", categoryId: CAT, amountCents: 100, payee: "Kimathi", method: "cash" }, { idempotencyKey: "key-00000003" }).catch((e: unknown) => e);
    expect(userMessage(failure)).toContain("already recorded");
    expect(userMessage(failure)).toContain("find it in the list");
  });

  it("says what is gone", () => {
    expect(expensesRefusalText(err("not_found", "Expense category not found"))).toMatch(/^That category/);
    expect(expensesRefusalText(err("not_found", "Expense not found"))).toMatch(/^That entry/);
    expect(expensesRefusalText(err("not_found", "Other income entry not found"))).toMatch(/^That entry/);
    expect(expensesRefusalText(err("not_found", "Term not found"))).toMatch(/^That term or year/);
    expect(expensesRefusalText(err("not_found", "Academic year not found"))).toMatch(/^That term or year/);
  });

  it("leaves the API's own sentences, a dropped connection and anything else as they are", async () => {
    expect(expensesRefusalText(err("validation_error", "The date cannot be in the future"))).toBeNull();
    expect(expensesRefusalText(err("conflict", "This expense is already cancelled"))).toBeNull();
    expect(expensesRefusalText(new Error("boom"))).toBeNull();
    boot({ [`POST ${F}/expenses/${EXP}/void`]: refused("conflict", 409, "This expense is already cancelled"), [`GET ${F}/expenses`]: { networkError: true } });
    await expect(apiCancelExpense(EXP, "Recorded twice")).rejects.toThrow("This expense is already cancelled");
    expect(userMessage(await apiExpensesPage().catch((e: unknown) => e))).toContain("Can't reach the server");
  });
});
