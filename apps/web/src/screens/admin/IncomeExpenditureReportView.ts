import { formatMoney, type ApiFinanceTerm, type ApiFinanceYear, type ApiIncomeExpenditure, type IncomeExpenditurePeriod } from "@figbloom/shared";
import type { SelectOption, SelectOptionGroup } from "../../components/ui/Field";
import type { ReportSpec } from "../../lib/reportOutput";
import { NO_BUDGET, unbudgetedNote } from "./ExpenseBudgetView";
import { datesWords, entriesPath } from "./ExpensesView";
import { countOf, formatReportDate, readDay } from "./financeReportText";

/**
 * The logic of the Income and expenditure report (IncomeExpenditureReport.tsx), free of React so it can be tested on its own: which period is on
 * show and how the address says it, the lines of the statement and what each opens, and what a reader has to know about the figures. The figures
 * are the API's (apps/api/docs/EXPENSES.md); nothing is added up here.
 */

// ---------------------------------------------------------------- the period

/** What was picked: a term or a year by its id, or two days as typed. Null while nothing was: the page opens on the school's current term. */
export type PeriodChoice = { term: string } | { year: string } | { from: string; to: string } | null;
export type ShownPeriod = Exclude<PeriodChoice, null>;

export function choiceFrom(params: URLSearchParams): PeriodChoice {
  const named = (key: string) => params.get(key) ?? "";
  const [term, year, from, to] = [named("term"), named("year"), named("from"), named("to")];
  if (term !== "") return { term };
  if (year !== "") return { year };
  return from !== "" || to !== "" || params.get("period") === "dates" ? { from, to } : null;
}

export function choiceParams(choice: PeriodChoice): URLSearchParams {
  if (choice === null) return new URLSearchParams();
  if (!("from" in choice)) return new URLSearchParams(choice);
  // both boxes emptied is still "chosen dates": they stay on show
  if (choice.from === "" && choice.to === "") return new URLSearchParams({ period: "dates" });
  return new URLSearchParams(Object.entries(choice).filter(([, day]) => day !== ""));
}

const allTerms = (years: readonly ApiFinanceYear[]) => years.flatMap((y) => y.terms);

/**
 * The period on show: the one picked (when the school still has it), else the school's current term, else its current year or its newest one, else, for
 * a school with no calendar yet, this year so far. `years` come newest first.
 */
export function shownPeriod(picked: PeriodChoice, years: readonly ApiFinanceYear[], today: string): ShownPeriod {
  if (picked !== null) {
    if ("from" in picked) return picked;
    if ("term" in picked ? allTerms(years).some((t) => t.id === picked.term) : years.some((y) => y.id === picked.year)) return picked;
  }
  const term = allTerms(years).find((t) => t.is_current);
  if (term) return { term: term.id };
  const year = years.find((y) => y.is_current) ?? years[0];
  return year ? { year: year.id } : { from: `${today.slice(0, 4)}-01-01`, to: today };
}

/** The value of the period in the select, and back. "dates" keeps the days of the period on show, to start from. */
export const periodValue = (p: ShownPeriod): string => ("term" in p ? `term:${p.term}` : "year" in p ? `year:${p.year}` : "dates");

export function periodOfValue(value: string, now: ShownPeriod, years: readonly ApiFinanceYear[]): ShownPeriod {
  if (value.startsWith("term:")) return { term: value.slice(5) };
  if (value.startsWith("year:")) return { year: value.slice(5) };
  if ("from" in now) return now;
  const named: ApiFinanceTerm | undefined = "term" in now ? allTerms(years).find((t) => t.id === now.term) : years.find((y) => y.id === now.year);
  return { from: named?.starts_on ?? "", to: named?.ends_on ?? "" };
}

/** "Term 1, 2026". A school that names its terms with their year ("Term 1, 2026") is not given it twice. */
export const termName = (label: string, yearLabel: string): string => (label.includes(yearLabel) ? label : `${label}, ${yearLabel}`);

export function periodOptions(years: readonly ApiFinanceYear[]): (SelectOption | SelectOptionGroup)[] {
  const current = (p: ApiFinanceTerm) => (p.is_current ? " (current)" : "");
  return [
    ...years.map((y) => ({
      label: y.label,
      options: [
        ...y.terms.map((t) => ({ value: `term:${t.id}`, label: `${termName(t.label, y.label)}${current(t)}` })),
        { value: `year:${y.id}`, label: `The whole of ${y.label}` },
      ],
    })),
    { value: "dates", label: "Choose dates" },
  ];
}

/** What is wrong with the days picked, or null. The report is not asked for while something is. */
export function daysProblem(p: ShownPeriod): string | null {
  if (!("from" in p)) return null;
  if (readDay(p.from) === null || readDay(p.to) === null) return "Pick both days to see the report.";
  return p.from > p.to ? "The first day is after the last day. Swap them." : null;
}

export const askFor = (p: ShownPeriod): IncomeExpenditurePeriod => ("term" in p ? { termId: p.term } : "year" in p ? { academicYearId: p.year } : p);

/** "Term 1, 2026", "2026", or the days when the report is for neither. */
export function periodName(r: ApiIncomeExpenditure): string {
  if (r.academic_year_label === null) return datesWords(r)!;
  return r.term_label === null ? r.academic_year_label : termName(r.term_label, r.academic_year_label);
}

// ---------------------------------------------------------------- the statement

export interface StatementLine {
  key: string;
  label: string;
  count: number;
  amountMinor: number;
  /** What the school means to spend under the category in the year; null when it has not said. Not on a line that cannot have a budget (income). */
  budgetMinor?: number | null;
  /** The page with the entries behind the line, under /s/<slug>/; null when there are none. */
  opens: string | null;
}

/** Money that can be less than nothing: "−KSh 900". */
export const signedMoney = (minor: number, country: string): string => (minor < 0 ? `−${formatMoney(-minor, country)}` : formatMoney(minor, country));

export function incomeLines(r: ApiIncomeExpenditure): StatementLine[] {
  return [
    { key: "fees", label: "Fee payments received", count: r.fee_payments.count, amountMinor: r.fee_payments.amount_minor, opens: `admin/collections?from=${r.from}&to=${r.to}` },
    { key: "other", label: "Other income", count: r.other_income.count, amountMinor: r.other_income.amount_minor, opens: entriesPath("income", r) },
  ];
}

const hasLine = (e: ApiIncomeExpenditure["expenses"][number]): boolean => e.count > 0 || e.budget_minor !== null;

/**
 * A line for each category something was spent on, and for a year also for each that has a budget, in the school's own order. A category with neither
 * is named in the notes instead.
 */
export function spendingLines(r: ApiIncomeExpenditure): StatementLine[] {
  const lines = r.expenses.filter(hasLine);
  if (lines.length === 0) return [{ key: "none", label: "No spending recorded", count: 0, amountMinor: 0, opens: null }];
  return lines.map((e) => ({
    key: e.category_id, label: e.category_name, count: e.count, amountMinor: e.amount_minor, budgetMinor: e.budget_minor,
    opens: e.count === 0 ? null : entriesPath("spending", r, e.category_id),
  }));
}

/** The statement. For a year with a budget it has a column more: what the school meant to spend. */
export function statementSpec(r: ApiIncomeExpenditure, country: string): ReportSpec<StatementLine> {
  const money = (minor: number) => signedMoney(minor, country);
  const planned = r.total_budget_minor;
  const budgetText = (l: StatementLine) => (l.budgetMinor === undefined ? "" : l.budgetMinor === null ? NO_BUDGET : money(l.budgetMinor));
  /** A line with a total: one text per column. */
  const total = (label: string, minor: number, budget = "") => [label, "", ...(planned === null ? [] : [budget]), money(minor)];
  return {
    title: "Income and expenditure",
    subtitle: r.academic_year_label === null ? periodName(r) : `${periodName(r)} · ${datesWords(r)}`,
    columns: [
      { key: "line", header: "Item", text: (l) => l.label },
      { key: "entries", header: "Entries", align: "right", text: (l) => l.count.toLocaleString("en-US") },
      ...(planned === null ? [] : [{ key: "budget", header: "Budget", align: "right" as const, text: budgetText }]),
      { key: "amount", header: "Amount", align: "right", text: (l) => money(l.amountMinor) },
    ],
    groups: [
      { heading: "Income", rows: incomeLines(r), totals: total("Total income", r.total_income_minor) },
      { heading: "Spending", rows: spendingLines(r), totals: total("Total spent", r.total_spent_minor, planned === null ? "" : money(planned)) },
    ],
    closing: total("Left over", r.left_over_minor),
    notes: [...missingSpending(r), ...reportNotes(r, country)].map((n) => `${n.lead} ${n.text}`.trim()),
  };
}

// ---------------------------------------------------------------- what a reader has to know

/** The first words say it by themselves; the rest explains. */
export interface ReportNote {
  lead: string;
  text: string;
}

/**
 * What the spending may leave out because recording had not begun on the first day of the period, else nothing: a year with missing months must
 * not be taken for a full one. Over the figures on the screen, first under them on the printed sheet.
 */
export function missingSpending(r: ApiIncomeExpenditure): ReportNote[] {
  const first = r.first_expense_on;
  if (first === null) return [{ lead: "No expense has been recorded yet.", text: "This report shows only what came in." }];
  if (first <= r.from) return [];
  return [{ lead: `The first recorded expense is dated ${formatReportDate(first)}.`, text: "Anything spent before that day is not in this report." }];
}

/** The terms whose invoices are counted: the period by its name, or the terms its two days touch (those with something owed, when there are any). */
function whoseInvoices(r: ApiIncomeExpenditure, terms: NonNullable<ApiIncomeExpenditure["unpaid_fees"]>["terms"]): string {
  if (r.academic_year_label !== null) return periodName(r);
  const owing = terms.filter((t) => t.amount_minor > 0);
  return (owing.length > 0 ? owing : terms).map((t) => termName(t.label, t.academic_year_label)).join("; ");
}

/** What the report says about itself under the figures, on the screen and on the printed sheet. */
export function reportNotes(r: ApiIncomeExpenditure, country: string): ReportNote[] {
  const unpaid = r.unpaid_fees;
  const nothingUnder = r.expenses.filter((e) => !hasLine(e)).map((e) => e.category_name);
  const complete = [
    ...(missingSpending(r).length === 0 ? [`The first recorded expense is dated ${formatReportDate(r.first_expense_on)}.`] : []),
    // with nothing spent at all the statement says so itself; category names have commas in them ("Water, power and internet")
    ...(nothingUnder.length > 0 && nothingUnder.length < r.expenses.length ? [`Nothing is recorded in this period under: ${nothingUnder.join("; ")}.`] : []),
  ];
  return [
    ...(unpaid === null ? [] : [{
      lead: "Unpaid fees are not income.",
      text: `${unpaid.amount_minor === 0 ? "Nothing is owed on the invoices" : `${formatMoney(unpaid.amount_minor, country)} is still owed on ${countOf(unpaid.invoices, "invoice")}`} for ${whoseInvoices(r, unpaid.terms)}, as of ${formatReportDate(unpaid.as_of)}.`,
    }]),
    ...(r.total_budget_minor === null ? [] : [{ lead: "The budget is what the school means to spend in the whole year.", text: unbudgetedNote(r.expenses, country) ?? "" }]),
    {
      lead: "Money counts on the day it was paid, whichever term it was for.",
      text: r.academic_year_label === null ? "The first and the last day are both included."
        : r.term_label === null ? "The holidays are included."
          : "Money paid in the holidays falls outside every term's dates: the whole year and chosen dates include it.",
    },
    { lead: "Fee payments are one line.", text: "A payment settles a whole invoice, which can include tuition, transport, uniform and activities. The system does not know which fee it paid for." },
    { lead: "“Left over” is not the bank balance.", text: "It leaves out opening balances, loans and bills not yet paid." },
    { lead: "It is only as complete as the entries.", text: complete.join(" ") },
  ];
}
