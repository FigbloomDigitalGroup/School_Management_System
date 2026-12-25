import { useState } from "react";
import { Link } from "react-router-dom";
import { PageHead } from "../../components/ConsoleShell";
import { Button } from "../../components/ui/Button";
import { useAddressState } from "../../lib/addressState";
import { useTenantSession } from "../../lib/sessionContext";
import { ExpenseBudgetPanel } from "./ExpenseBudgetPanel";
import { ExpenseCategoriesPanel } from "./ExpenseCategoriesPanel";
import { EntriesPanel } from "./ExpensesEntries";
import { EXPENSES_TABS, WORDS, datesOnly, shownFrom, shownParams, type ExpensesTab } from "./ExpensesView";

/**
 * Expenses (admin/expenses, API build, migrations 213 and 214): what the school pays out (Spending), the money it receives that is not fees (Other
 * income), what it means to spend in the year (Budget) and the categories expenses are filed under. For school administrators and holders of the
 * Fees area; the API decides, and its refusal is shown as said. The tab, the filters and the budget's year are in the address, so a reload keeps
 * them and another page can link to the entries behind a figure.
 */
export function Expenses() {
  const { tenant } = useTenantSession();
  const [{ tab, filters, year }, show] = useAddressState(shownFrom, shownParams);
  // the window for a new expense, a new entry or a new category: its button is up here, the window belongs to the tab
  const [adding, setAdding] = useState(false);

  function openTab(next: ExpensesTab) {
    setAdding(false);
    show({ tab: next, filters: datesOnly(filters), year: "" });
  }

  return (
    <>
      <PageHead
        eyebrow="Finance"
        title="Expenses"
        blurb="What the school pays out, and the money it receives that is not fees."
        actions={
          <>
            {/* someone with only the Fees area cannot open School reports, where the report is listed too */}
            <Link to={`/s/${tenant.slug}/admin/income-expenditure`} className="rounded-md border border-[#D3DAD5] bg-white px-3.5 py-2 text-[12.5px] transition hover:bg-page">
              Income and expenditure
            </Link>
            {/* the budget's button is on its tab, beside the year it is for */}
            {tab !== "budget" && <Button variant="accent" onClick={() => setAdding(true)}>{tab === "categories" ? "Add category" : WORDS[tab].record}</Button>}
          </>
        }
      />

      <div className="grid grid-cols-[minmax(0,1fr)] gap-5 px-7 py-6">
        <div role="tablist" aria-label="Expenses" className="inline-flex flex-wrap gap-1 justify-self-start rounded-lg border border-line bg-white p-1">
          {EXPENSES_TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              id={`expenses-tab-${t.key}`}
              aria-selected={tab === t.key}
              aria-controls={`expenses-panel-${t.key}`}
              onClick={() => openTab(t.key)}
              className={`hit rounded-md px-3.5 py-1.5 text-small ${tab === t.key ? "bg-forest font-semibold text-white" : "text-ink hover:bg-sunken"}`}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div role="tabpanel" id={`expenses-panel-${tab}`} aria-labelledby={`expenses-tab-${tab}`}>
          {tab === "categories" && <ExpenseCategoriesPanel adding={adding} onAddingDone={() => setAdding(false)} />}
          {tab === "budget" && <ExpenseBudgetPanel year={year} onYear={(id) => show({ tab, filters, year: id })} />}
          {(tab === "spending" || tab === "income") && (
            <EntriesPanel key={tab} kind={tab} filters={filters} onFilters={(next) => show({ tab, filters: next, year })} recording={adding} onRecord={() => setAdding(true)} onRecordingDone={() => setAdding(false)} />
          )}
        </div>
      </div>
    </>
  );
}
