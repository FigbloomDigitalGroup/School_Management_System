import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { formatMoney, type ApiExpenseBudget, type ApiFinanceYear } from "@figbloom/shared";
import { ReportTable } from "../../components/report/ReportTable";
import {
  budgetBoxes, budgetSpec, changedNote, formOfBudget, leftText, lineWords, readBudgetForm, shownYear, typedTotal, unbudgetedNote, yearOptions, type BudgetLine,
} from "./ExpenseBudgetView";

const KSH = (shillings: number) => shillings * 100;
const money = (minor: number) => formatMoney(minor, "KE");
const line = (id: string, name: string, budget: number | null, spent = 0, archived = false): BudgetLine => ({
  category_id: id, category_name: name, archived, count: spent > 0 ? 2 : 0, amount_minor: KSH(spent), budget_minor: budget === null ? null : KSH(budget),
});
const LINES = [line("c1", "Salaries", 600_000, 450_000), line("c2", "Food", 1_000, 1_100), line("c3", "Repairs", 0), line("c4", "Water, power and internet", null, 9_000), line("c5", "Rent", null)];
const budget = (o: Partial<ApiExpenseBudget> = {}): ApiExpenseBudget => ({
  academic_year_id: "y26", academic_year_label: "2026", from: "2026-01-01", to: "2026-12-31", categories: LINES,
  total_budget_minor: KSH(601_000), total_spent_minor: KSH(460_100), changed_at: "2026-12-12T09:05:00Z", changed_by_name: "Grace Wanjiku", ...o,
});
const year = (id: string, label: string, is_current = false): ApiFinanceYear => ({ id, label, starts_on: `${label}-01-01`, ends_on: `${label}-12-31`, is_current, terms: [] });
const YEARS = [year("y27", "2027"), year("y26", "2026", true), year("y25", "2025")];

describe("the year on show", () => {
  it("is the one picked, else the school's current one, else its newest; none when the school has none", () => {
    expect(shownYear("y25", YEARS)!.id).toBe("y25");
    expect(shownYear("", YEARS)!.id).toBe("y26");
    expect(shownYear("another school's", YEARS)!.id).toBe("y26");
    expect(shownYear("", YEARS.map((y) => ({ ...y, is_current: false })))!.id).toBe("y27");
    expect(shownYear("y26", [])).toBeNull();
    expect(yearOptions(YEARS).map((o) => o.label)).toEqual(["2027", "2026 (current)", "2025"]);
  });
});

describe("the table", () => {
  it("sets what was spent against the budget, and says over instead of a minus", () => {
    const spec = budgetSpec(budget(), "KE");
    expect(spec.groups[0]!.rows.map((l) => spec.columns.map((c) => c.text(l)))).toEqual([
      ["Salaries", money(KSH(600_000)), money(KSH(450_000)), money(KSH(150_000))],
      ["Food", money(KSH(1_000)), money(KSH(1_100)), `${money(KSH(100))} over`],
      ["Repairs", money(0), money(0), money(0)],
      ["Water, power and internet", "—", money(KSH(9_000)), "—"],
      ["Rent", "—", money(0), "—"],
    ]);
    expect(spec.groups[0]!.totals).toEqual(["Total", money(KSH(601_000)), money(KSH(460_100)), money(KSH(140_900))]);
  });

  it("is not over when exactly the budget was spent, and anything is over a budget of nothing", () => {
    expect(leftText(KSH(500), KSH(500), "KE")).toBe(money(0));
    expect(leftText(0, 1, "KE")).toBe(`${money(1)} over`);
    expect(leftText(null, KSH(500), "KE")).toBe("—");
  });

  it("says each line in a few words for a phone", () => {
    expect(LINES.map((l) => lineWords(l, "KE"))).toEqual([
      `${money(KSH(150_000))} left of ${money(KSH(600_000))}`,
      `${money(KSH(100))} over the budget of ${money(KSH(1_000))}`,
      `${money(0)} left of ${money(0)}`,
      `${money(KSH(9_000))} spent, no budget`,
      "No budget",
    ]);
  });

  it("marks an archived category, and shows the totals under the lines", () => {
    const spec = budgetSpec(budget({ categories: [...LINES, line("c6", "Bursaries", 50, 0, true)] }), "KE");
    const table = renderToStaticMarkup(createElement(ReportTable<BudgetLine>, { spec, rowKey: (l) => l.category_id, empty: { title: "None" } })).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    expect(table).toContain("Bursaries (archived)");
    expect(table.trim().endsWith(`Total ${money(KSH(601_000))} ${money(KSH(460_100))} ${money(KSH(140_900))}`)).toBe(true);
  });
});

describe("what a reader has to know", () => {
  it("names what was spent under categories with no budget, which the total spent counts", () => {
    expect(unbudgetedNote(LINES, "KE")).toBe(`${money(KSH(9_000))} was spent under Water, power and internet, which has no budget.`);
    expect(unbudgetedNote([...LINES, line("c6", "Bank charges", null, 250)], "KE")).toBe(`${money(KSH(9_250))} was spent under 2 categories with no budget: Water, power and internet; Bank charges.`);
    expect(unbudgetedNote(LINES.filter((l) => l.budget_minor !== null || l.count === 0), "KE")).toBeNull();
  });

  it("says who changed the budget last, and when", () => {
    expect(changedNote(budget(), "Africa/Nairobi")).toBe("Last changed by Grace Wanjiku on 12 Dec 2026, 12:05.");
    expect(changedNote(budget({ changed_by_name: null }))).toBe("Last changed on 12 Dec 2026, 12:05.");
    expect(changedNote(budget({ changed_at: null, changed_by_name: null }))).toBeNull();
  });
});

describe("the window", () => {
  const typed = (o: Record<string, string>) => ({ ...formOfBudget(budget()), ...o });

  it("starts from the budget as it is: a box for each category in use, and for an archived one only while it has a budget", () => {
    expect(formOfBudget(budget())).toEqual({ c1: "600000", c2: "1000", c3: "0", c4: "", c5: "" });
    const withArchived = budget({ categories: [line("c1", "Salaries", 1.5), line("c6", "Bursaries", 50, 0, true), line("c7", "Farm", null, 70, true)] });
    expect(budgetBoxes(withArchived).map((l) => l.category_name)).toEqual(["Salaries", "Bursaries"]);
    expect(formOfBudget(withArchived)).toEqual({ c1: "1.50", c6: "50" });
  });

  it("sends only what was changed: a new amount, nothing at all (0), or no budget (blank)", () => {
    expect(readBudgetForm(budget(), typed({}))).toEqual({ ok: true, changes: [] });
    // the same amounts, written another way
    expect(readBudgetForm(budget(), typed({ c1: " 600,000.00 ", c4: "  " }))).toEqual({ ok: true, changes: [] });
    expect(readBudgetForm(budget(), typed({ c1: "650,000", c2: "", c4: "0", c5: "12.5" }))).toEqual({
      ok: true,
      changes: [
        { categoryId: "c1", amountCents: KSH(650_000) },
        { categoryId: "c2", amountCents: null },
        { categoryId: "c4", amountCents: 0 },
        { categoryId: "c5", amountCents: 1_250 },
      ],
    });
  });

  it("asks about a figure it cannot read beside its own box, and sends nothing then", () => {
    const read = readBudgetForm(budget(), typed({ c1: "650,000", c2: "12,50", c4: "-5", c5: "99999999999" }));
    expect(read).toEqual({
      ok: false,
      errors: { c2: expect.stringContaining("in figures"), c4: expect.stringContaining("in figures"), c5: "That amount is too large." },
    });
  });

  it("adds up the boxes as they are typed, leaving out what cannot be read yet", () => {
    expect(typedTotal(formOfBudget(budget()))).toBe(KSH(601_000));
    expect(typedTotal({ a: "1,250.50", b: "", c: "12,", d: "0" })).toBe(125_050);
    expect(typedTotal({})).toBe(0);
  });
});
