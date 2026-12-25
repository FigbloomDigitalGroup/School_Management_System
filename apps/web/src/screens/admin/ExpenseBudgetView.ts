import { formatMoney, type ApiExpenseBudget, type ApiFinanceYear, type BudgetAmount } from "@figbloom/shared";
import type { SelectOption } from "../../components/ui/Field";
import type { ReportSpec } from "../../lib/reportOutput";
import { amountText, readFigures, whoDidIt } from "./ExpensesView";

/**
 * The logic of the Budget tab (ExpenseBudgetPanel.tsx), free of React so it can be tested on its own: which academic year is on show, what each
 * category has left, what a reader has to know, and what the window sends. The figures are the API's (apps/api/docs/EXPENSES.md); what is left is
 * the budget less what was spent, and nothing else is worked out here.
 */

/** One category: what the school means to spend under it in the year, and what it has spent in the year's days. */
export type BudgetLine = ApiExpenseBudget["categories"][number];

/** Where there is no budget to say anything about. */
export const NO_BUDGET = "—";

// ---------------------------------------------------------------- the year

/** The year on show: the one picked when the school has it, else its current one, else its newest; null for a school with none. `years` come newest first. */
export function shownYear(picked: string, years: readonly ApiFinanceYear[]): ApiFinanceYear | null {
  return years.find((y) => y.id === picked) ?? years.find((y) => y.is_current) ?? years[0] ?? null;
}

export const yearOptions = (years: readonly ApiFinanceYear[]): SelectOption[] => years.map((y) => ({ value: y.id, label: y.is_current ? `${y.label} (current)` : y.label }));

// ---------------------------------------------------------------- the table

export const isOver = (budget: number | null, spent: number): boolean => budget !== null && spent > budget;

/** "KSh 20,000", or "KSh 100 over" when more was spent than planned. */
export function leftText(budget: number | null, spent: number, country: string): string {
  if (budget === null) return NO_BUDGET;
  return isOver(budget, spent) ? `${formatMoney(spent - budget, country)} over` : formatMoney(budget - spent, country);
}

/** The whole line in a few words, for a phone, where the table scrolls sideways: "KSh 20,000 left of KSh 120,000", "KSh 100 over the budget of KSh 1,000". */
export function lineWords(l: BudgetLine, country: string): string {
  if (l.budget_minor === null) return l.count === 0 ? "No budget" : `${formatMoney(l.amount_minor, country)} spent, no budget`;
  return `${leftText(l.budget_minor, l.amount_minor, country)} ${isOver(l.budget_minor, l.amount_minor) ? "the budget of" : "left of"} ${formatMoney(l.budget_minor, country)}`;
}

export function budgetSpec(b: ApiExpenseBudget, country: string): ReportSpec<BudgetLine> {
  const money = (minor: number | null) => (minor === null ? NO_BUDGET : formatMoney(minor, country));
  return {
    title: "Budget",
    subtitle: b.academic_year_label,
    columns: [
      { key: "category", header: "Category", text: (l) => (l.archived ? `${l.category_name} (archived)` : l.category_name) },
      { key: "budget", header: "Budget", align: "right", text: (l) => money(l.budget_minor) },
      { key: "spent", header: "Spent", align: "right", text: (l) => money(l.amount_minor) },
      { key: "left", header: "Left", align: "right", text: (l) => leftText(l.budget_minor, l.amount_minor, country) },
    ],
    groups: [{ rows: b.categories, totals: ["Total", money(b.total_budget_minor), money(b.total_spent_minor), leftText(b.total_budget_minor, b.total_spent_minor, country)] }],
  };
}

/** What went out under a category with no budget: it is in the total spent and in no budget. Null when there is none. */
export function unbudgetedNote(lines: readonly BudgetLine[], country: string): string | null {
  const without = lines.filter((l) => l.budget_minor === null && l.count > 0);
  if (without.length === 0) return null;
  const spent = formatMoney(without.reduce((n, l) => n + l.amount_minor, 0), country);
  // category names have commas in them ("Water, power and internet")
  return without.length === 1
    ? `${spent} was spent under ${without[0]!.category_name}, which has no budget.`
    : `${spent} was spent under ${without.length} categories with no budget: ${without.map((l) => l.category_name).join("; ")}.`;
}

/** "Last changed by Grace Wanjiku on 12 Dec 2026, 14:05."; null while there never was a budget. */
export function changedNote(b: ApiExpenseBudget, timeZone?: string): string | null {
  const text = whoDidIt("Last changed", b.changed_by_name, b.changed_at, timeZone);
  return text && `${text}.`;
}

// ---------------------------------------------------------------- the window

/** What is typed, by category. Blank: no budget. */
export type BudgetForm = Readonly<Record<string, string>>;

/** The categories that get a box: those in use, and an archived one that has a budget, so that it can be taken away. */
export const budgetBoxes = (b: ApiExpenseBudget): BudgetLine[] => b.categories.filter((l) => !l.archived || l.budget_minor !== null);

export function formOfBudget(b: ApiExpenseBudget): BudgetForm {
  return Object.fromEntries(budgetBoxes(b).map((l) => [l.category_id, l.budget_minor === null ? "" : amountText(l.budget_minor)]));
}

/** One box, in cents. Nothing at all may be planned for a category (0), which is not the same as no budget (blank). */
const readBox = (text: string | undefined) => ((text ?? "").trim() === "" ? { ok: true as const, cents: null } : readFigures(text!));

/** Reads the window: the categories whose budget is to change, which may be none, or what is wrong beside each box. */
export function readBudgetForm(b: ApiExpenseBudget, form: BudgetForm): { ok: true; changes: BudgetAmount[] } | { ok: false; errors: Record<string, string> } {
  const changes: BudgetAmount[] = [];
  const errors: Record<string, string> = {};
  for (const l of budgetBoxes(b)) {
    const read = readBox(form[l.category_id]);
    if (!read.ok) errors[l.category_id] = read.message;
    else if (read.cents !== l.budget_minor) changes.push({ categoryId: l.category_id, amountCents: read.cents });
  }
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, changes };
}

/** What the boxes come to while they are being filled in, without the ones that cannot be read yet: to be held against the figure the school agreed on. */
export function typedTotal(form: BudgetForm): number {
  return Object.values(form).reduce((n, text) => {
    const read = readBox(text);
    return n + (read.ok ? read.cents ?? 0 : 0);
  }, 0);
}
