import { describe, expect, it } from "vitest";
import { formatMoney, type ApiExpense, type ApiExpenseCategory, type ApiOtherIncome } from "@figbloom/shared";
import {
  EXPENSES_TABS, NO_FILTERS, amountLabel, amountText, apiFilterOf, archiveQuestion, cancelQuestion, cancelledNote, categoryChoices, categoryFilterChoices, categoryHint, categoryNameProblem,
  datesOnly, datesProblem, datesWords, emptyEntryForm, entriesPath, entryChange, entryOfExpense, entryOfIncome, expensesKey, filtersFrom, formForNext, formFromEntry, historyLines, isFiltered, isInFilter,
  momentWords, pageWords, paramsOf, periodRange, readAmount, readBack, readEntryForm, readFigures, recordedMessage, referenceLabel, shownFrom, shownParams, tabFrom, totalSub,
  type EntryForm, type ListFilters, type ShownExpenses,
} from "./ExpensesView";

const money = (cents: number) => formatMoney(cents, "KE");
const TODAY = "2026-12-25";
const FOOD = "30000001-1111-4111-8111-111111111111";
const RENT = "30000002-1111-4111-8111-111111111111";

const category = (id: string, name: string, archived = false): ApiExpenseCategory => ({ id, name, sort_order: 10, archived_at: archived ? "2026-12-01T00:00:00Z" : null });
const expense = (o: Partial<ApiExpense> = {}): ApiExpense => ({
  id: "e1", spent_on: "2026-12-12", category_id: FOOD, category_name: "Food", payee: "Kimathi Stores", amount_minor: 125_050, method: "mpesa", reference: "SLC1ABC234", note: "Two bags of rice",
  created_at: "2026-12-12T09:05:00Z", recorded_by_name: "Grace Wanjiku", edited_at: null, edited_by_name: null, voided_at: null, voided_by_name: null, void_reason: null, receipts: [], ...o,
});
const income = (o: Partial<ApiOtherIncome> = {}): ApiOtherIncome => ({
  id: "i1", received_on: "2026-12-10", source: "Rotary Club", amount_minor: 5_000_000, method: "bank", reference: null, note: null,
  created_at: "2026-12-10T09:05:00Z", recorded_by_name: "Grace Wanjiku", edited_at: null, edited_by_name: null, voided_at: null, voided_by_name: null, void_reason: null, ...o,
});
const filters = (o: Partial<ListFilters> = {}): ListFilters => ({ ...NO_FILTERS, ...o });
const form = (o: Partial<EntryForm> = {}): EntryForm => ({ day: "2026-12-12", categoryId: FOOD, amount: "1,250.50", party: " Kimathi Stores ", method: "mpesa", reference: " SLC1ABC234 ", note: "", ...o });

describe("the tabs and the address", () => {
  it("opens Spending unless the address names another tab", () => {
    expect(EXPENSES_TABS.map((t) => t.label)).toEqual(["Spending", "Other income", "Budget", "Categories"]);
    expect(["", "tab=income", "tab=categories", "tab=spending", "tab=nonsense"].map((q) => tabFrom(new URLSearchParams(q)))).toEqual(["spending", "income", "categories", "spending", "spending"]);
  });

  it("reads back the filters it writes, whatever is set", () => {
    const cases: ListFilters[] = [
      NO_FILTERS,
      filters({ period: "this-month" }),
      filters({ period: "dates" }),
      filters({ period: "dates", from: "2026-09-01" }),
      filters({ period: "dates", from: "2026-09-01", to: "2026-12-04", categoryId: FOOD, method: "cash", search: "rice", hideCancelled: true }),
    ];
    for (const f of cases) expect(filtersFrom(paramsOf("spending", f)), paramsOf("spending", f).toString()).toEqual(f);
    expect(paramsOf("spending", NO_FILTERS).toString()).toBe("");
    expect(paramsOf("income", filters({ categoryId: FOOD, method: "bank" })).toString()).toBe("tab=income&method=bank"); // other income has no category
  });

  it("takes two days from another page's link as chosen dates, and ignores what it does not know", () => {
    const f = filtersFrom(new URLSearchParams(`tab=spending&from=2026-09-01&to=2026-12-04&category=${FOOD}`));
    expect(f).toEqual(filters({ period: "dates", from: "2026-09-01", to: "2026-12-04", categoryId: FOOD }));
    expect(filtersFrom(new URLSearchParams("period=next-century&method=barter&cancelled=yes"))).toEqual(NO_FILTERS);
  });

  it("keeps only the dates when another tab is opened", () => {
    expect(datesOnly(filters({ period: "dates", from: "2026-09-01", to: "2026-12-04", categoryId: FOOD, method: "cash", search: "rice", hideCancelled: true })))
      .toEqual(filters({ period: "dates", from: "2026-09-01", to: "2026-12-04" }));
  });

  it("reads back the whole page it writes, and keeps a year only for the budget", () => {
    const dates = filters({ period: "dates", from: "2026-09-01", to: "2026-12-04" });
    const cases: ShownExpenses[] = [
      { tab: "spending", filters: NO_FILTERS, year: "" },
      { tab: "income", filters: filters({ search: "rotary" }), year: "" },
      { tab: "budget", filters: NO_FILTERS, year: "" },
      { tab: "budget", filters: dates, year: "y25" }, // the dates wait for the tab they are used on
      { tab: "categories", filters: dates, year: "" },
    ];
    for (const shown of cases) expect(shownFrom(shownParams(shown)), shownParams(shown).toString()).toEqual(shown);
    expect(shownParams({ tab: "budget", filters: NO_FILTERS, year: "y25" }).toString()).toBe("tab=budget&year=y25");
    expect(shownFrom(new URLSearchParams("tab=income&year=y25")).year).toBe("");
  });

  it("is opened by another page's figure on exactly the entries that make it", () => {
    const path = entriesPath("spending", { from: "2026-01-01", to: "2026-12-31" }, FOOD);
    expect(path).toBe(`admin/expenses?from=2026-01-01&to=2026-12-31&category=${FOOD}&cancelled=hide`);
    const { tab, filters: opened } = shownFrom(new URLSearchParams(path.split("?")[1]));
    expect([tab, apiFilterOf("spending", opened, TODAY)]).toEqual(["spending", { from: "2026-01-01", to: "2026-12-31", categoryId: FOOD, cancelled: false }]);
    expect(entriesPath("income", { from: "2026-01-01", to: "2026-12-31" })).toBe("admin/expenses?tab=income&from=2026-01-01&to=2026-12-31&cancelled=hide");
  });

  it("keys its queries by school, so one prefix drops them all", () => {
    expect(expensesKey("t1", "spending", "{}", "")).toBe("t1:expenses:spending:{}:");
    expect(expensesKey("t1", "categories").startsWith(expensesKey("t1", ""))).toBe(true);
    expect(expensesKey("t2", "categories").startsWith(expensesKey("t1", ""))).toBe(false);
  });
});

describe("the dates", () => {
  it("covers whole months and the whole calendar year, by the school's day today", () => {
    expect(periodRange(filters({ period: "this-month" }), TODAY)).toEqual({ from: "2026-12-01", to: "2026-12-31" });
    expect(periodRange(filters({ period: "last-month" }), TODAY)).toEqual({ from: "2026-11-01", to: "2026-11-30" });
    expect(periodRange(filters({ period: "last-month" }), "2027-01-03")).toEqual({ from: "2026-12-01", to: "2026-12-31" });
    expect(periodRange(filters({ period: "last-month" }), "2028-03-31")).toEqual({ from: "2028-02-01", to: "2028-02-29" });
    expect(periodRange(filters({ period: "this-year" }), TODAY)).toEqual({ from: "2026-01-01", to: "2026-12-31" });
    expect(periodRange(filters({ period: "all" }), TODAY)).toEqual({});
    expect(periodRange(filters({ period: "dates", to: "2026-12-04" }), TODAY)).toEqual({ to: "2026-12-04" });
  });

  it("asks for the days again when they are not days or are the wrong way round", () => {
    expect(datesProblem(filters({ period: "dates", from: "2026-13-01" }))).toContain("first day");
    expect(datesProblem(filters({ period: "dates", to: "soon" }))).toContain("last day");
    expect(datesProblem(filters({ period: "dates", from: "2026-12-05", to: "2026-12-04" }))).toContain("Swap them");
    expect(datesProblem(filters({ period: "dates", from: "2026-12-04", to: "2026-12-04" }))).toBeNull();
    expect(datesProblem(filters({ period: "dates" }))).toBeNull();
    expect(datesProblem(filters({ period: "this-month", from: "nonsense" }))).toBeNull(); // not used by this period
  });

  it("says a period in words", () => {
    expect(datesWords({ from: "2026-12-01", to: "2026-12-31" })).toBe("1 Dec 2026 to 31 Dec 2026");
    expect(datesWords({ from: "2026-12-01", to: "2026-12-01" })).toBe("1 Dec 2026");
    expect(datesWords({ from: "2026-12-01" })).toBe("from 1 Dec 2026");
    expect(datesWords({ to: "2026-12-31" })).toBe("up to 31 Dec 2026");
    expect(datesWords({})).toBeNull();
  });
});

describe("what the list asks for and says", () => {
  it("asks the API only for what is set, and never for a category of other income", () => {
    expect(apiFilterOf("spending", NO_FILTERS, TODAY)).toEqual({});
    const f = filters({ period: "this-month", categoryId: FOOD, method: "cash", search: " rice ", hideCancelled: true });
    expect(apiFilterOf("spending", f, TODAY)).toEqual({ from: "2026-12-01", to: "2026-12-31", categoryId: FOOD, method: "cash", search: "rice", cancelled: false });
    expect(apiFilterOf("income", f, TODAY)).toEqual({ from: "2026-12-01", to: "2026-12-31", method: "cash", search: "rice", cancelled: false });
  });

  it("knows a filtered list from an empty one: hiding the cancelled entries leaves nothing out of the total", () => {
    expect(isFiltered("spending", NO_FILTERS)).toBe(false);
    expect(isFiltered("spending", filters({ hideCancelled: true }))).toBe(false);
    expect(isFiltered("spending", filters({ period: "dates" }))).toBe(false);
    expect(isFiltered("spending", filters({ period: "dates", to: "2026-12-04" }))).toBe(true);
    expect(isFiltered("spending", filters({ categoryId: FOOD }))).toBe(true);
    expect(isFiltered("income", filters({ categoryId: FOOD }))).toBe(false);
    expect(isFiltered("income", filters({ search: "  " }))).toBe(false);
    expect(isFiltered("income", filters({ method: "cheque" }))).toBe(true);
  });

  it("says what the total is made of, and what is listed without being counted", () => {
    expect(totalSub("spending", { count: 1204 }, { from: "2026-12-01", to: "2026-12-31" })).toBe("1,204 expenses · 1 Dec 2026 to 31 Dec 2026");
    expect(totalSub("income", { count: 1 }, {})).toBe("1 entry");
    expect(cancelledNote("spending", { voided_count: 0 })).toBeNull();
    expect(cancelledNote("spending", { voided_count: 1 })).toBe("1 cancelled expense is listed and not counted.");
    expect(cancelledNote("income", { voided_count: 3 })).toBe("3 cancelled entries are listed and not counted.");
  });

  it("counts the rows of a page within the list", () => {
    expect(pageWords(0, 50, 134)).toBe("1 to 50 of 134");
    expect(pageWords(100, 34, 134)).toBe("101 to 134 of 134");
    expect(pageWords(100, 0, 100)).toBe("");
  });

  it("knows whether an entry just recorded shows in the list as it is filtered", () => {
    const e = entryOfExpense(expense());
    expect(isInFilter(e, {})).toBe(true);
    expect(isInFilter(e, { from: "2026-12-12", to: "2026-12-12", categoryId: FOOD, method: "mpesa", search: "KIMATHI" })).toBe(true);
    expect(isInFilter(e, { search: "slc1" })).toBe(true);
    expect(isInFilter(e, { search: "rice" })).toBe(true);
    for (const f of [{ from: "2026-12-13" }, { to: "2026-12-11" }, { categoryId: RENT }, { method: "cash" as const }, { search: "beans" }]) expect(isInFilter(e, f), JSON.stringify(f)).toBe(false);
    expect(recordedMessage("spending", e, true, money)).toBe(`${money(125_050)} to Kimathi Stores recorded.`);
    expect(recordedMessage("spending", e, false, money)).toContain("The filters above the list leave it out.");
  });
});

describe("who did what", () => {
  it("gives the moment by the school's own clock", () => {
    expect(momentWords("2026-12-12T22:30:00Z", "Africa/Nairobi")).toBe("13 Dec 2026, 01:30");
    expect(momentWords("2026-12-12T21:00:00Z")).toBe("13 Dec 2026, 00:00"); // midnight is 00:00, never 24:00
    expect(momentWords("nonsense")).toBe("");
  });

  it("lists who recorded, corrected and cancelled an entry, oldest first, and leaves out a name that is gone", () => {
    expect(historyLines(entryOfExpense(expense()))).toEqual(["Recorded by Grace Wanjiku on 12 Dec 2026, 12:05"]);
    const e = entryOfIncome(income({ recorded_by_name: null, edited_at: "2026-12-11T06:00:00Z", edited_by_name: "Peter Otieno", voided_at: "2026-12-12T06:00:00Z", voided_by_name: "Grace Wanjiku", void_reason: "Recorded twice" }));
    expect(historyLines(e)).toEqual(["Recorded on 10 Dec 2026, 12:05", "Corrected by Peter Otieno on 11 Dec 2026, 09:00", "Cancelled by Grace Wanjiku on 12 Dec 2026, 09:00"]);
  });
});

describe("an amount as typed", () => {
  it.each([["1250", 125_000], ["1,250", 125_000], ["1 250", 125_000], ["1,234,567.05", 123_456_705], [" 1250.5 ", 125_050], ["0.05", 5], ["1000000000", 100_000_000_000]])("reads %s", (typed, cents) => {
    expect(readAmount(typed)).toEqual({ ok: true, cents });
  });

  it.each([
    ["", "Enter the amount."], ["12,50", "in figures"], ["1,2500", "in figures"], ["KSh 50", "in figures"], ["-5", "in figures"], ["1.250,50", "in figures"], [".5", "in figures"], ["1e3", "in figures"],
    ["12.505", "at most two figures"], ["0", "more than 0"], ["0.00", "more than 0"], ["1000000000.01", "too large"],
  ])("asks about %s", (typed, words) => {
    const read = readAmount(typed);
    expect(read.ok).toBe(false);
    if (!read.ok) expect(read.message).toContain(words);
  });

  it("reads 0 as nothing where nothing is an answer, as in a budget, and never a blank", () => {
    expect([readFigures("0"), readFigures("0.00"), readFigures("1,250.50")]).toEqual([{ ok: true, cents: 0 }, { ok: true, cents: 0 }, { ok: true, cents: 125_050 }]);
    expect([readFigures("").ok, readFigures("  ").ok]).toEqual([false, false]);
  });

  it("says a big amount back with its thousands set apart, and nothing while it cannot be read", () => {
    expect([readBack("5000000", "KE"), readBack("1,250.50", "KE"), readBack("1000", "KE")]).toEqual([money(500_000_000), money(125_050), money(100_000)]);
    expect([readBack("999.99", "KE"), readBack("", "KE"), readBack("12,50", "KE"), readBack("a lot", "KE")]).toEqual([undefined, undefined, undefined, undefined]);
  });

  it("writes an amount the way it reads it", () => {
    for (const cents of [5, 100, 125_000, 125_050, 100_000_000_000]) expect(readAmount(amountText(cents)), String(cents)).toEqual({ ok: true, cents });
    expect(amountLabel("KE")).toBe("Amount (KSh)");
  });
});

describe("the form", () => {
  it("starts today with nothing assumed about how it was paid", () => {
    expect(emptyEntryForm(TODAY)).toEqual({ day: TODAY, categoryId: "", amount: "", party: "", method: "", reference: "", note: "" });
  });

  it("reads an expense: text trimmed, blanks as none", () => {
    expect(readEntryForm("spending", form(), TODAY)).toEqual({
      ok: true, content: { day: "2026-12-12", categoryId: FOOD, amountCents: 125_050, party: "Kimathi Stores", method: "mpesa", reference: "SLC1ABC234", note: null },
    });
  });

  it("reads other income without a category, whatever the form holds", () => {
    const read = readEntryForm("income", form({ categoryId: FOOD }), TODAY);
    expect(read.ok && read.content.categoryId).toBeNull();
    expect(readEntryForm("income", form({ categoryId: "" }), TODAY).ok).toBe(true);
  });

  it("says what is missing beside each field, all at once, in the words of the kind", () => {
    const empty: EntryForm = { day: "", categoryId: "", amount: "", party: " ", method: "", reference: "", note: "" };
    expect(readEntryForm("spending", empty, TODAY)).toEqual({ ok: false, errors: {
      day: "Pick the day the money was paid.", categoryId: "Choose a category.", amount: "Enter the amount.", party: "Say who was paid.", method: "Choose how it was paid.",
    } });
    expect(readEntryForm("income", empty, TODAY)).toEqual({ ok: false, errors: {
      day: "Pick the day the money was received.", amount: "Enter the amount.", party: "Say where the money came from.", method: "Choose how it was received.",
    } });
  });

  it("refuses the same days and lengths the API refuses", () => {
    const errors = (o: Partial<EntryForm>) => { const r = readEntryForm("spending", form(o), TODAY); return r.ok ? {} : r.errors; };
    expect(errors({ day: TODAY })).toEqual({});
    expect(errors({ day: "2026-12-26" }).day).toBe("The date cannot be in the future.");
    expect(errors({ day: "2000-01-01" })).toEqual({});
    expect(errors({ day: "1999-12-31" }).day).toBe("Check the year of the date.");
    expect(errors({ party: "a".repeat(120), reference: "b".repeat(60), note: "c".repeat(500) })).toEqual({});
    expect(Object.keys(errors({ party: "a".repeat(121), reference: "b".repeat(61), note: "c".repeat(501) }))).toEqual(["party", "reference", "note"]);
  });

  it("keeps the day, the category and the method for the next receipt of a pile", () => {
    expect(formForNext(form({ note: "x" }))).toEqual({ day: "2026-12-12", categoryId: FOOD, amount: "", party: "", method: "mpesa", reference: "", note: "" });
  });

  it("sends only what a correction changes, null for a field emptied, and nothing when nothing changed", () => {
    const e = entryOfExpense(expense());
    const change = (o: Partial<EntryForm>) => { const r = readEntryForm("spending", { ...formFromEntry(e), ...o }, TODAY); return r.ok ? entryChange(e, r.content) : "refused"; };
    expect(change({})).toBeNull();
    expect(change({ party: "  Kimathi Stores " })).toBeNull();
    expect(change({ amount: "1,300", reference: "" })).toEqual({ amountCents: 130_000, reference: null });
    expect(change({ day: "2026-12-11", categoryId: RENT, method: "cash", note: "Beans" })).toEqual({ day: "2026-12-11", categoryId: RENT, method: "cash", note: "Beans" });
    const i = entryOfIncome(income());
    const read = readEntryForm("income", formFromEntry(i), TODAY);
    expect(read.ok && entryChange(i, read.content)).toBeNull();
  });

  it("names the reference after the way it was paid", () => {
    expect((["", "cash", "mpesa", "bank", "cheque"] as const).map(referenceLabel)).toEqual(["Reference", "Receipt number", "M-Pesa code", "Slip or transaction number", "Cheque number"]);
  });

  it("asks for one total and no names under a salaries category, whatever the school calls it", () => {
    for (const name of ["Salaries", "Staff salary", "Casual wages", "Payroll"]) expect(categoryHint(name), name).toBe("One total for the month, with no staff names.");
    for (const name of ["Food", "Rent", null, undefined]) expect(categoryHint(name)).toBeNull();
  });

  it("asks before cancelling, naming the money, and says it cannot be undone", () => {
    const q = cancelQuestion("spending", entryOfExpense(expense()), money);
    expect(q.title).toBe("Cancel this expense?");
    expect(q.body).toContain(`${money(125_050)} to Kimathi Stores, 12 Dec 2026`);
    expect(q.body).toContain("cannot be undone");
    expect([q.confirmLabel, q.cancelLabel]).toEqual(["Cancel this expense", "Keep it"]); // never two buttons that both say Cancel
    expect(cancelQuestion("income", entryOfIncome(income()), money).body).toContain("from Rotary Club");
  });
});

describe("the categories", () => {
  const list = [category(FOOD, "Food"), category("x", "Old", true), category(RENT, "Rent")];

  it("offers the ones in use for a new expense, and an archived one only to the expense that has it", () => {
    expect(categoryChoices(list).map((c) => c.label)).toEqual(["Food", "Rent"]);
    expect(categoryChoices(list, "x").map((c) => c.label)).toEqual(["Food", "Old (archived)", "Rent"]);
  });

  it("filters by any of them, the archived ones last", () => {
    expect(categoryFilterChoices(list)).toEqual([
      { value: "", label: "All categories" }, { value: FOOD, label: "Food" }, { value: RENT, label: "Rent" }, { value: "x", label: "Old (archived)" },
    ]);
  });

  it("needs a name of at most 60 characters", () => {
    expect(categoryNameProblem("  ")).toBe("Give the category a name.");
    expect(categoryNameProblem("a".repeat(61))).toContain("60 characters");
    expect(categoryNameProblem(` ${"a".repeat(60)} `)).toBeNull();
    expect(archiveQuestion("Food").title).toBe('Archive "Food"?');
  });
});
