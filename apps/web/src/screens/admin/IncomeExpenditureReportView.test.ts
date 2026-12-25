import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { formatMoney, type ApiFinanceYear, type ApiIncomeExpenditure } from "@figbloom/shared";
import { ReportSheet } from "../../components/report/ReportSheet";
import { ReportTable } from "../../components/report/ReportTable";
import { SelectField } from "../../components/ui/Field";
import { reportCsv, reportFileName, reportIsEmpty } from "../../lib/reportOutput";
import { daysFrom } from "./CollectionsReportView";
import { apiFilterOf, filtersFrom, tabFrom } from "./ExpensesView";
import {
  askFor, choiceFrom, choiceParams, daysProblem, incomeLines, missingSpending, periodName, periodOfValue, periodOptions, periodValue, reportNotes, shownPeriod, signedMoney,
  spendingLines, statementSpec, termName, type PeriodChoice,
} from "./IncomeExpenditureReportView";

const TODAY = "2026-12-25";
const term = (id: string, label: string, starts_on: string, ends_on: string, is_current = false) => ({ id, label, starts_on, ends_on, is_current });
const YEARS: ApiFinanceYear[] = [
  { id: "y27", label: "2027", starts_on: "2027-01-01", ends_on: "2027-12-31", is_current: false, terms: [term("t1-27", "Term 1, 2027", "2027-01-04", "2027-04-02")] },
  {
    id: "y26", label: "2026", starts_on: "2026-01-01", ends_on: "2026-12-31", is_current: true,
    terms: [term("t1", "Term 1", "2026-01-05", "2026-04-03"), term("t2", "Term 2", "2026-04-27", "2026-07-31"), term("t3", "Term 3", "2026-08-24", "2026-10-23", true)],
  },
];
const report = (o: Partial<ApiIncomeExpenditure> = {}): ApiIncomeExpenditure => ({
  from: "2026-08-24", to: "2026-10-23", term_id: "t3", term_label: "Term 3", academic_year_id: "y26", academic_year_label: "2026",
  fee_payments: { count: 412, amount_minor: 184_500_000 },
  other_income: { count: 3, amount_minor: 6_500_050 },
  total_income_minor: 191_000_050,
  expenses: [
    { category_id: "c1", category_name: "Salaries", archived: false, count: 2, amount_minor: 98_000_000, budget_minor: null },
    { category_id: "c2", category_name: "Food", archived: false, count: 9, amount_minor: 31_240_000, budget_minor: null },
    { category_id: "c3", category_name: "Water, power and internet", archived: false, count: 0, amount_minor: 0, budget_minor: null },
    { category_id: "c4", category_name: "Rent", archived: false, count: 0, amount_minor: 0, budget_minor: null },
  ],
  total_spent_minor: 129_240_000, total_budget_minor: null, left_over_minor: 61_760_050, first_expense_on: "2026-08-20",
  unpaid_fees: { as_of: TODAY, invoices: 37, amount_minor: 21_300_000, terms: [{ term_id: "t3", label: "Term 3", academic_year_label: "2026", amount_minor: 21_300_000 }] },
  ...o,
});
const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");
const money = (minor: number) => formatMoney(minor, "KE");
const noteText = (r: ApiIncomeExpenditure, lead: string) => reportNotes(r, "KE").find((n) => n.lead.startsWith(lead))?.text;

describe("the period on show", () => {
  it("opens on the school's current term, else its current year, else its newest, else this year so far", () => {
    expect(shownPeriod(null, YEARS, TODAY)).toEqual({ term: "t3" });
    const between = YEARS.map((y) => ({ ...y, terms: y.terms.map((t) => ({ ...t, is_current: false })) }));
    expect(shownPeriod(null, between, TODAY)).toEqual({ year: "y26" });
    expect(shownPeriod(null, between.map((y) => ({ ...y, is_current: false })), TODAY)).toEqual({ year: "y27" });
    expect(shownPeriod(null, [], TODAY)).toEqual({ from: "2026-01-01", to: TODAY });
  });

  it("is the one picked, unless the school no longer has it", () => {
    expect(shownPeriod({ term: "t1" }, YEARS, TODAY)).toEqual({ term: "t1" });
    expect(shownPeriod({ year: "y27" }, YEARS, TODAY)).toEqual({ year: "y27" });
    expect(shownPeriod({ from: "2026-02-01", to: "" }, YEARS, TODAY)).toEqual({ from: "2026-02-01", to: "" });
    expect(shownPeriod({ term: "archived" }, YEARS, TODAY)).toEqual({ term: "t3" });
    expect(shownPeriod({ year: "another school's" }, YEARS, TODAY)).toEqual({ term: "t3" });
  });

  it("is kept in the address and read back the same, also half-typed days", () => {
    const every: PeriodChoice[] = [null, { term: "t1" }, { year: "y26" }, { from: "2026-02-01", to: "2026-02-28" }, { from: "2026-02-01", to: "" }, { from: "", to: "2026-02-28" }, { from: "", to: "" }];
    for (const choice of every) expect(choiceFrom(choiceParams(choice)), JSON.stringify(choice)).toEqual(choice);
    expect(choiceParams(null).toString()).toBe("");
    expect(choiceParams({ from: "2026-02-01", to: "2026-02-28" }).toString()).toBe("from=2026-02-01&to=2026-02-28");
  });

  it("goes into the select and comes back out of it", () => {
    for (const p of [{ term: "t1" }, { year: "y26" }] as const) expect(periodOfValue(periodValue(p), { term: "t3" }, YEARS)).toEqual(p);
    expect(periodValue({ from: "", to: "" })).toBe("dates");
  });

  it("starts chosen dates from the days on show, and keeps them", () => {
    expect(periodOfValue("dates", { term: "t2" }, YEARS)).toEqual({ from: "2026-04-27", to: "2026-07-31" });
    expect(periodOfValue("dates", { year: "y26" }, YEARS)).toEqual({ from: "2026-01-01", to: "2026-12-31" });
    expect(periodOfValue("dates", { from: "2026-02-01", to: "" }, YEARS)).toEqual({ from: "2026-02-01", to: "" });
  });

  it("offers each year's terms and the year itself under the year, then dates", () => {
    const options = periodOptions(YEARS);
    expect(options.map((o) => ("options" in o ? [o.label, o.options.map((x) => x.label)] : o.label))).toEqual([
      ["2027", ["Term 1, 2027", "The whole of 2027"]],
      ["2026", ["Term 1, 2026", "Term 2, 2026", "Term 3, 2026 (current)", "The whole of 2026"]],
      "Choose dates",
    ]);
    const box = renderToStaticMarkup(createElement(SelectField, { id: "p", label: "Period", value: "term:t2", onChange: () => {}, options }));
    expect(box).toContain('<optgroup label="2026"><option value="term:t1">Term 1, 2026</option><option value="term:t2" selected="">Term 2, 2026</option>');
    expect(box).toMatch(/<\/optgroup><option value="dates">Choose dates<\/option><\/select>/);
  });

  it("gives a term its year once", () => {
    expect(termName("Term 1", "2026")).toBe("Term 1, 2026");
    expect(termName("Term 1, 2026", "2026")).toBe("Term 1, 2026");
  });

  it("does not ask for a report while a day is missing or the two are the wrong way round", () => {
    expect(daysProblem({ term: "t1" })).toBeNull();
    expect(daysProblem({ from: "2026-02-01", to: "2026-02-01" })).toBeNull();
    for (const half of [{ from: "", to: "" }, { from: "2026-02-01", to: "" }, { from: "2026-02-31", to: "2026-03-01" }]) expect(daysProblem(half)).toMatch(/^Pick both days/);
    expect(daysProblem({ from: "2026-03-01", to: "2026-02-01" })).toMatch(/Swap them/);
  });

  it("asks the API for exactly what is on show, and names it as the API answered", () => {
    expect([askFor({ term: "t1" }), askFor({ year: "y26" }), askFor({ from: "2026-02-01", to: "2026-02-28" })])
      .toEqual([{ termId: "t1" }, { academicYearId: "y26" }, { from: "2026-02-01", to: "2026-02-28" }]);
    expect(periodName(report())).toBe("Term 3, 2026");
    expect(periodName(report({ term_id: null, term_label: null }))).toBe("2026");
    const days = { term_id: null, term_label: null, academic_year_id: null, academic_year_label: null, from: "2026-02-01", to: "2026-02-28" };
    expect(periodName(report(days))).toBe("1 Feb 2026 to 28 Feb 2026");
    expect(periodName(report({ ...days, to: "2026-02-01" }))).toBe("1 Feb 2026");
  });
});

describe("the statement", () => {
  it("has a line for the fees, one for the other income, and one for each category something was spent on, in the school's order", () => {
    expect(incomeLines(report()).map((l) => [l.label, l.count, l.amountMinor])).toEqual([["Fee payments received", 412, 184_500_000], ["Other income", 3, 6_500_050]]);
    expect(spendingLines(report()).map((l) => [l.label, l.count, l.amountMinor])).toEqual([["Salaries", 2, 98_000_000], ["Food", 9, 31_240_000]]);
  });

  it("opens the entries behind a line: the pages it links to read the link as the same days and category, without the cancelled entries", () => {
    const query = (path: string | null) => new URLSearchParams(path!.split("?")[1]);
    const [fees, other] = incomeLines(report());
    expect(fees!.opens).toMatch(/^admin\/collections\?/);
    expect(daysFrom(query(fees!.opens))).toEqual({ from: "2026-08-24", to: "2026-10-23" });

    const opened = (path: string | null) => {
      expect(path).toMatch(/^admin\/expenses\?/);
      const tab = tabFrom(query(path));
      return [tab, tab === "spending" || tab === "income" ? apiFilterOf(tab, filtersFrom(query(path)), TODAY) : null];
    };
    expect(opened(other!.opens)).toEqual(["income", { from: "2026-08-24", to: "2026-10-23", cancelled: false }]);
    expect(opened(spendingLines(report())[1]!.opens)).toEqual(["spending", { from: "2026-08-24", to: "2026-10-23", categoryId: "c2", cancelled: false }]);
  });

  it("says that no spending is recorded instead of leaving the part empty", () => {
    const none = report({ expenses: report().expenses.map((e) => ({ ...e, count: 0, amount_minor: 0 })), total_spent_minor: 0 });
    expect(spendingLines(none)).toEqual([{ key: "none", label: "No spending recorded", count: 0, amountMinor: 0, opens: null }]);
    expect(noteText(none, "It is only as complete")).toBe("The first recorded expense is dated 20 Aug 2026.");
  });

  it("gives the API's totals, and never adds up on its own", () => {
    const odd = statementSpec(report({ total_income_minor: 1_00, total_spent_minor: 2_00, left_over_minor: -1_00 }), "KE");
    expect(odd.groups.map((g) => g.totals)).toEqual([["Total income", "", money(1_00)], ["Total spent", "", money(2_00)]]);
    expect(odd.closing).toEqual(["Left over", "", `−${money(1_00)}`]);
  });

  it("writes less than nothing with a minus before the money", () => {
    expect(signedMoney(-90_000, "KE")).toBe(`−${money(90_000)}`);
    expect(signedMoney(0, "KE")).toBe(money(0));
  });

  it("names the period and its days, and only the days when they were chosen", () => {
    expect(statementSpec(report(), "KE").subtitle).toBe("Term 3, 2026 · 24 Aug 2026 to 23 Oct 2026");
    expect(statementSpec(report({ term_id: null, term_label: null, academic_year_id: null, academic_year_label: null }), "KE").subtitle).toBe("24 Aug 2026 to 23 Oct 2026");
  });

  it("downloads as it reads: every line, both totals and what is left over", () => {
    const lines = reportCsv(statementSpec(report(), "KE"), "Part").trimEnd().split("\r\n");
    const cell = (minor: number) => `"${money(minor)}"`;
    expect(lines.map((l) => l.replace(String.fromCharCode(0xfeff), ""))).toEqual([
      "Part,Item,Entries,Amount",
      `Income,Fee payments received,412,${cell(184_500_000)}`,
      `Income,Other income,3,${cell(6_500_050)}`,
      `Income,Total income,,${cell(191_000_050)}`,
      `Spending,Salaries,2,${cell(98_000_000)}`,
      `Spending,Food,9,${cell(31_240_000)}`,
      `Spending,Total spent,,${cell(129_240_000)}`,
      `,Left over,,${cell(61_760_050)}`,
    ]);
    expect(reportFileName(["Kijani Ridge", "income and expenditure", periodName(report())])).toBe("kijani-ridge-income-and-expenditure-term-3-2026.csv");
  });

  it("prints on one sheet with everything a reader has to know under it", () => {
    const spec = statementSpec(report({ first_expense_on: "2026-09-14" }), "KE");
    const sheet = text(renderToStaticMarkup(createElement(ReportSheet<ReturnType<typeof incomeLines>[number]>, { spec, schoolName: "Kijani Ridge", printedOn: "25 December 2026" })));
    for (const part of ["Kijani Ridge", "Income and expenditure", "Total income", "Total spent", "Left over", "The first recorded expense is dated 14 Sep 2026.", "not the bank balance", "Fee payments are one line.", "Unpaid fees are not income."]) {
      expect(sheet, part).toContain(part);
    }
    expect(sheet.indexOf("Anything spent before that day")).toBeLessThan(sheet.indexOf("Unpaid fees are not income."));
  });

  it("is never empty: a school with nothing recorded still gets its page", () => {
    const nothing = report({ fee_payments: { count: 0, amount_minor: 0 }, other_income: { count: 0, amount_minor: 0 }, expenses: [], total_income_minor: 0, total_spent_minor: 0, left_over_minor: 0 });
    const spec = statementSpec(nothing, "KE");
    expect(reportIsEmpty(spec)).toBe(false);
    const table = text(renderToStaticMarkup(createElement(ReportTable<ReturnType<typeof incomeLines>[number]>, { spec, rowKey: (l) => l.key, empty: { title: "None" } })));
    expect(table).toContain("No spending recorded");
    expect(table).toContain("Left over");
  });
});

describe("the budget on the year's statement", () => {
  // the year 2026: salaries as planned, food over its budget, nothing spent on water yet, rent paid with no budget, and nothing at all under Repairs
  const inYear = (o: Partial<ApiIncomeExpenditure> = {}) => report({
    term_id: null, term_label: null, from: "2026-01-01", to: "2026-12-31",
    expenses: [
      { category_id: "c1", category_name: "Salaries", archived: false, count: 2, amount_minor: 98_000_000, budget_minor: 98_000_000 },
      { category_id: "c2", category_name: "Food", archived: false, count: 9, amount_minor: 31_240_000, budget_minor: 30_000_000 },
      { category_id: "c3", category_name: "Water, power and internet", archived: false, count: 0, amount_minor: 0, budget_minor: 5_000_000 },
      { category_id: "c4", category_name: "Rent", archived: false, count: 1, amount_minor: 4_000_000, budget_minor: null },
      { category_id: "c5", category_name: "Repairs", archived: false, count: 0, amount_minor: 0, budget_minor: null },
    ],
    total_budget_minor: 133_000_000, total_spent_minor: 133_240_000, left_over_minor: 57_760_050, ...o,
  });

  it("has a column of its own beside what was spent, with a line for a category that is only planned", () => {
    const lines = reportCsv(statementSpec(inYear(), "KE"), "Part").trimEnd().split("\r\n");
    const cell = (minor: number) => `"${money(minor)}"`;
    expect(lines.map((l) => l.replace(String.fromCharCode(0xfeff), ""))).toEqual([
      "Part,Item,Entries,Budget,Amount",
      `Income,Fee payments received,412,,${cell(184_500_000)}`,
      `Income,Other income,3,,${cell(6_500_050)}`,
      `Income,Total income,,,${cell(191_000_050)}`,
      `Spending,Salaries,2,${cell(98_000_000)},${cell(98_000_000)}`,
      `Spending,Food,9,${cell(30_000_000)},${cell(31_240_000)}`,
      `Spending,"Water, power and internet",0,${cell(5_000_000)},${money(0)}`,
      `Spending,Rent,1,—,${cell(4_000_000)}`,
      `Spending,Total spent,,${cell(133_000_000)},${cell(133_240_000)}`,
      `,Left over,,,${cell(57_760_050)}`,
    ]);
    expect(spendingLines(inYear()).map((l) => l.opens === null)).toEqual([false, false, true, false]);
  });

  it("is explained, with what went out under categories that have none, and only what has no line is said to have nothing", () => {
    expect(noteText(inYear(), "The budget is")).toBe(`${money(4_000_000)} was spent under Rent, which has no budget.`);
    expect(noteText(inYear(), "It is only as complete")).toBe("Nothing is recorded in this period under: Repairs.");
    const all = inYear({ expenses: inYear().expenses.filter((e) => e.budget_minor !== null) });
    expect(noteText(all, "The budget is")).toBe("");
    expect(statementSpec(all, "KE").notes).toContain("The budget is what the school means to spend in the whole year.");
  });

  it("is a budget of nothing at 0, and is left out when the year has none", () => {
    expect(statementSpec(inYear({ total_budget_minor: 0 }), "KE").columns.map((c) => c.header)).toEqual(["Item", "Entries", "Budget", "Amount"]);
    const none = inYear({ total_budget_minor: null, expenses: inYear().expenses.map((e) => ({ ...e, budget_minor: null })) });
    expect(statementSpec(none, "KE").columns.map((c) => c.header)).toEqual(["Item", "Entries", "Amount"]);
    expect(noteText(none, "The budget is")).toBeUndefined();
    expect(spendingLines(none).map((l) => l.label)).toEqual(["Salaries", "Food", "Rent"]);
  });

  it("prints with the budget beside the amount", () => {
    const sheet = text(renderToStaticMarkup(createElement(ReportSheet<ReturnType<typeof incomeLines>[number]>, { spec: statementSpec(inYear(), "KE"), schoolName: "Kijani Ridge", printedOn: "25 December 2026" })));
    expect(sheet).toContain(`Food 9 ${money(30_000_000)} ${money(31_240_000)}`);
    expect(sheet).toContain(`Total spent ${money(133_000_000)} ${money(133_240_000)}`);
    expect(sheet).toContain("The budget is what the school means to spend in the whole year.");
  });
});

describe("what a reader has to know", () => {
  it("warns when recording began after the period did, so missing months are not taken for a cheap term", () => {
    expect(missingSpending(report({ first_expense_on: "2026-08-20" }))).toEqual([]); // before the first day
    expect(missingSpending(report({ first_expense_on: "2026-08-24" }))).toEqual([]); // on it
    expect(missingSpending(report({ first_expense_on: "2026-08-25" }))).toEqual([{ lead: "The first recorded expense is dated 25 Aug 2026.", text: "Anything spent before that day is not in this report." }]);
    expect(missingSpending(report({ first_expense_on: null }))[0]!.lead).toBe("No expense has been recorded yet.");
  });

  it("says the day of the first expense once, in the warning or in the notes", () => {
    for (const first of ["2026-08-20", "2026-09-14"]) {
      const spec = statementSpec(report({ first_expense_on: first }), "KE");
      expect(spec.notes!.join(" ").match(/first recorded expense/g), first).toHaveLength(1);
    }
    const never = statementSpec(report({ first_expense_on: null, expenses: [] }), "KE").notes!.join(" ");
    expect(never).not.toContain("first recorded expense");
    expect(never).toContain("No expense has been recorded yet.");
  });

  it("names the categories nothing is recorded under", () => {
    expect(noteText(report(), "It is only as complete")).toBe("The first recorded expense is dated 20 Aug 2026. Nothing is recorded in this period under: Water, power and internet; Rent.");
    const all = report({ expenses: report().expenses.map((e) => ({ ...e, count: 1 })) });
    expect(noteText(all, "It is only as complete")).not.toContain("Nothing is recorded");
  });

  it("gives the unpaid fees apart, for the period's own terms, and leaves them out when it has none", () => {
    expect(noteText(report(), "Unpaid fees")).toBe(`${money(21_300_000)} is still owed on 37 invoices for Term 3, 2026, as of 25 Dec 2026.`);
    expect(noteText(report({ unpaid_fees: { as_of: TODAY, invoices: 1, amount_minor: 50_000, terms: [] } }), "Unpaid fees")).toContain("is still owed on 1 invoice for");
    expect(noteText(report({ unpaid_fees: { as_of: TODAY, invoices: 0, amount_minor: 0, terms: [] } }), "Unpaid fees")).toBe("Nothing is owed on the invoices for Term 3, 2026, as of 25 Dec 2026.");
    expect(noteText(report({ unpaid_fees: null }), "Unpaid fees")).toBeUndefined();
  });

  it("names the terms chosen dates touch, those with something owed when there are any", () => {
    const owed = (label: string, amount_minor: number) => ({ term_id: label, label, academic_year_label: "2026", amount_minor });
    const chosen = (terms: ReturnType<typeof owed>[]) => report({
      term_id: null, term_label: null, academic_year_id: null, academic_year_label: null,
      unpaid_fees: { as_of: TODAY, invoices: 4, amount_minor: terms.reduce((n, t) => n + t.amount_minor, 0), terms },
    });
    expect(noteText(chosen([owed("Term 1", 0), owed("Term 2", 200), owed("Term 3", 300)]), "Unpaid fees")).toContain("for Term 2, 2026; Term 3, 2026, as of");
    expect(noteText(chosen([owed("Term 1", 0), owed("Term 2", 0)]), "Unpaid fees")).toContain("Nothing is owed on the invoices for Term 1, 2026; Term 2, 2026, as of");
  });

  it("says what a term leaves out and a year does not", () => {
    const about = (r: ApiIncomeExpenditure) => noteText(r, "Money counts on the day it was paid")!;
    expect(about(report())).toContain("holidays falls outside every term's dates");
    expect(about(report({ term_id: null, term_label: null }))).toBe("The holidays are included.");
    expect(about(report({ term_id: null, term_label: null, academic_year_id: null, academic_year_label: null }))).toBe("The first and the last day are both included.");
  });
});
