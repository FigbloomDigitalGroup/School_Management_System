import { useMemo, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { apiExpenseBudget, apiFinancePeriods, apiSetExpenseBudget, formatMoney, userMessage, type ApiExpenseBudget } from "@figbloom/shared";
import { ReportTable } from "../../components/report/ReportTable";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/DataTable";
import { SelectField, TextField } from "../../components/ui/Field";
import { Modal } from "../../components/ui/Modal";
import { SectionError } from "../../components/ui/SectionError";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { StatRow } from "../../components/ui/StatCard";
import { useToast } from "../../components/ui/Toast";
import { invalidate, useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import { EntriesLink } from "./EntriesLink";
import {
  budgetBoxes, budgetSpec, changedNote, formOfBudget, isOver, leftText, lineWords, readBudgetForm, shownYear, typedTotal, unbudgetedNote, yearOptions,
  type BudgetForm, type BudgetLine,
} from "./ExpenseBudgetView";
import { entriesPath, expensesKey, readBack, totalSub } from "./ExpensesView";
import { countOf } from "./financeReportText";

/**
 * The Budget tab (migration 214): one amount for each category in an academic year, beside what was spent under it in the year's days. A budget is a
 * plan: it is changed or taken away at any time and stops no expense. The name of a category opens the expenses behind its figure.
 */
export function ExpenseBudgetPanel({ year: picked, onYear }: {
  /** The year in the address; blank for the school's current one. */
  year: string;
  onYear: (id: string) => void;
}) {
  const toast = useToast();
  const { tenant } = useTenantSession();
  const { country } = tenant;
  const yearsQ = useQuery(expensesKey(tenant.id, "periods"), () => apiFinancePeriods(tenant.id), { staleTime: 60_000 });
  const years = yearsQ.data;
  const year = years ? shownYear(picked, years) : null;
  const budgetQ = useQuery(year ? expensesKey(tenant.id, "budget", year.id) : null, () => apiExpenseBudget(year!.id, tenant.id), { staleTime: 0 });
  const budget = budgetQ.data;
  const [editing, setEditing] = useState(false);

  const spec = useMemo(() => {
    if (!budget) return null;
    const s = budgetSpec(budget, country);
    const over = (l: BudgetLine) => isOver(l.budget_minor, l.amount_minor);
    const draw: Record<string, (l: BudgetLine, text: string) => JSX.Element> = {
      category: (l, text) => (
        <>
          <EntriesLink to={l.count === 0 ? null : `/s/${tenant.slug}/${entriesPath("spending", budget, l.category_id)}`}>{text}</EntriesLink>
          {/* on a phone the table scrolls sideways: what is left is read here without scrolling */}
          <div className={`mt-0.5 text-[12px] sm:hidden ${over(l) ? "text-warn-ink" : "text-ink-muted"}`}>{lineWords(l, country)}</div>
        </>
      ),
      left: (l, text) => <span className={over(l) ? "font-semibold text-warn-ink" : ""}>{text}</span>,
    };
    return { ...s, columns: s.columns.map((c) => ({ ...c, render: draw[c.key] && ((l: BudgetLine) => draw[c.key]!(l, c.text(l))) })) };
  }, [budget, country, tenant.slug]);

  const error = yearsQ.error ?? budgetQ.error;
  const loading = yearsQ.loading || budgetQ.loading;
  const ready = !error && !loading;
  const total = budget?.total_budget_minor ?? null;
  const notes = budget ? [total === null ? null : unbudgetedNote(budget.categories, country), changedNote(budget, tenant.timezone)].filter((n) => n !== null) : [];

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <p className="max-w-[760px] text-[13px] leading-relaxed text-ink-muted">
        What the school means to spend under each category in an academic year, beside what it has spent. It is a plan: an expense that goes over it can still be recorded.
      </p>

      {error && <SectionError boxed what="load the budget" error={new Error(userMessage(error))} onRetry={() => { yearsQ.retry(); budgetQ.retry(); }} />}

      {years && year && (
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="min-w-0 sm:w-[200px]">
            <SelectField id="budget-year" label="Academic year" value={year.id} options={yearOptions(years)} onChange={(e) => onYear(e.target.value)} />
          </div>
          {ready && total !== null && <Button variant="accent" className="sm:mb-0.5" onClick={() => setEditing(true)}>Edit budget</Button>}
        </div>
      )}

      {!error && loading && <TableSkeleton rows={8} />}

      {ready && years && year === null && (
        <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px] leading-relaxed">
          The school has no academic year yet, so there is no year to plan for. Start a term under{" "}
          <Link to={`/s/${tenant.slug}/admin/settings`} className="font-semibold text-forest hover:underline">School settings</Link> first.
        </p>
      )}

      {ready && budget && total === null && (
        <section className="rounded-lg border border-line bg-white">
          <EmptyState
            title={`No budget for ${budget.academic_year_label} yet`}
            body="Give the categories an amount for the year, all of them or only those the school watches."
            action={<Button variant="accent" onClick={() => setEditing(true)}>Set the budget</Button>}
          />
        </section>
      )}

      {ready && budget && spec && total !== null && (
        <>
          <StatRow
            stats={[
              { label: "Budget", value: formatMoney(total, country), sub: countOf(budget.categories.filter((l) => l.budget_minor !== null).length, "category", "categories") },
              { label: "Spent", value: formatMoney(budget.total_spent_minor, country), sub: totalSub("spending", { count: budget.categories.reduce((n, l) => n + l.count, 0) }, budget) },
              {
                label: "Left",
                value: leftText(total, budget.total_spent_minor, country),
                sub: isOver(total, budget.total_spent_minor) ? "More was spent than planned" : "Budget less spending",
                alarming: isOver(total, budget.total_spent_minor),
              },
            ]}
          />
          <ReportTable spec={spec} rowKey={(l) => l.category_id} empty={{ title: "No category is in use" }} />
        </>
      )}
      {ready && notes.length > 0 && (
        <section aria-label="About the budget" className="grid gap-1.5 text-[12.5px] leading-relaxed text-ink-muted">
          {notes.map((n) => <p key={n}>{n}</p>)}
        </section>
      )}

      {editing && budget && (
        <BudgetWindow
          key={budget.academic_year_id}
          budget={budget}
          tenantId={tenant.id}
          country={country}
          onClose={() => setEditing(false)}
          onSaved={() => { invalidate(expensesKey(tenant.id, "")); toast(`Budget for ${budget.academic_year_label} saved.`); }}
        />
      )}
    </div>
  );
}

/**
 * The year's budget, one box for each category. Only the boxes that were changed are sent, so two people who work on different categories at the same
 * time do not undo each other's.
 */
export function BudgetWindow({ budget, tenantId, country, onClose, onSaved }: {
  budget: ApiExpenseBudget;
  tenantId: string;
  country: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  // what the boxes started from: the page may read the budget again while the window is open
  const [before] = useState(budget);
  const [form, setForm] = useState<BudgetForm>(() => formOfBudget(budget));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (saving) return;
    const read = readBudgetForm(before, form);
    setErrors(read.ok ? {} : read.errors);
    if (!read.ok) {
      // the box may be out of sight: it is brought back with its message
      document.getElementById(`budget-${budgetBoxes(before).find((l) => read.errors[l.category_id])!.category_id}`)?.focus();
      return;
    }
    if (read.changes.length === 0) { onClose(); return; }
    setSaving(true);
    try {
      await apiSetExpenseBudget(before.academic_year_id, read.changes, tenantId);
      onSaved();
      onClose();
    } catch (err) {
      toast(`Could not save the budget: ${userMessage(err)}`, "error");
      setSaving(false);
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Expenses"
      title={`Budget for ${before.academic_year_label}`}
      blurb="One amount for the whole year. Leave a box empty when there is no budget; 0 means nothing is to be spent."
      footNote={`Total ${formatMoney(typedTotal(form), country)}`}
      width={620}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" form="budget-form" variant="accent" disabled={saving}>{saving ? "Saving…" : "Save budget"}</Button>
        </>
      }
    >
      <form id="budget-form" noValidate onSubmit={(e) => void save(e)} className="grid items-start gap-3.5 sm:grid-cols-2">
        {budgetBoxes(before).map((l) => (
          <TextField
            key={l.category_id}
            id={`budget-${l.category_id}`}
            label={l.archived ? `${l.category_name} (archived)` : l.category_name}
            inputMode="decimal"
            mono
            placeholder="No budget"
            value={form[l.category_id] ?? ""}
            hint={readBack(form[l.category_id] ?? "", country)}
            error={errors[l.category_id]}
            onChange={(e) => {
              const text = e.target.value;
              setForm((f) => ({ ...f, [l.category_id]: text }));
              setErrors(({ [l.category_id]: _gone, ...others }) => others);
            }}
          />
        ))}
      </form>
    </Modal>
  );
}
