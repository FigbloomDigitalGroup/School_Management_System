import { useMemo } from "react";
import { Link } from "react-router-dom";
import { apiFinancePeriods, apiIncomeExpenditure, today as schoolToday } from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { ReportActions } from "../../components/report/ReportActions";
import { ReportTable } from "../../components/report/ReportTable";
import { useReportsBack } from "../../components/report/reportsBack";
import { SelectField } from "../../components/ui/Field";
import { SectionError } from "../../components/ui/SectionError";
import { SettledField } from "../../components/ui/SettledField";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { StatRow } from "../../components/ui/StatCard";
import { useAddressState } from "../../lib/addressState";
import { useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import { expensesKey } from "./ExpensesView";
import { countOf } from "./financeReportText";
import {
  askFor, choiceFrom, choiceParams, daysProblem, missingSpending, periodName, periodOfValue, periodOptions, periodValue, reportNotes, shownPeriod, signedMoney, statementSpec,
  type StatementLine,
} from "./IncomeExpenditureReportView";

/** A line that opens its entries is drawn as a learner's name that opens their card is (LearnerName). */
const OPENS = "font-medium text-forest underline decoration-[#9DB5A6] decoration-dotted underline-offset-[3px] hover:decoration-current hover:decoration-solid focus-visible:decoration-solid";

/**
 * Income and expenditure (admin/income-expenditure): what came in, what was spent and what is left over in a term, a year or between two days, on
 * one page to print or download. A line opens the entries behind it: the Collections report or the Expenses page, for the same days. The period is
 * in the address, so a reload and the way back from those pages keep it. For school administrators and holders of the Fees area; the API decides,
 * and its refusal is shown as said. The terms come from an endpoint of its own, because a bursar may not read the academic calendar.
 */
export function IncomeExpenditureReport() {
  const reportsBack = useReportsBack();
  const { tenant } = useTenantSession();
  const { country } = tenant;
  const [picked, pick] = useAddressState(choiceFrom, choiceParams);
  const today = schoolToday(tenant.timezone);

  const yearsQ = useQuery(expensesKey(tenant.id, "periods"), () => apiFinancePeriods(tenant.id), { staleTime: 60_000 });
  const years = yearsQ.data;
  const period = useMemo(() => (years ? shownPeriod(picked, years, today) : null), [picked, years, today]);
  const problem = period && daysProblem(period);
  const reportQ = useQuery(
    period && !problem ? expensesKey(tenant.id, "income-expenditure", ...Object.entries(period).flat()) : null,
    () => apiIncomeExpenditure(askFor(period!), tenant.id),
    { staleTime: 0 },
  );
  const report = reportQ.data;

  const spec = useMemo(() => {
    if (!report) return null;
    const s = statementSpec(report, country);
    // on the screen a line opens its entries; the sheet and the CSV keep the plain name
    const line = (l: StatementLine) => (l.opens ? <Link to={`/s/${tenant.slug}/${l.opens}`} className={OPENS}>{l.label}</Link> : l.label);
    return { ...s, columns: s.columns.map((c) => (c.key === "line" ? { ...c, render: line } : c)) };
  }, [report, country, tenant.slug]);

  const error = yearsQ.error ?? reportQ.error;
  const loading = yearsQ.loading || reportQ.loading;
  const ready = !error && !loading && !problem;
  const expenses = report?.expenses.filter((e) => e.count > 0) ?? [];

  return (
    <>
      <PageHead
        back={reportsBack ?? { to: `/s/${tenant.slug}/admin/expenses`, label: "Expenses" }}
        eyebrow="Finance"
        title="Income and expenditure"
        blurb="What came in, what was spent and what is left over in a term, a year or between two days. Print it or open it in a spreadsheet."
        actions={
          <ReportActions
            spec={ready ? spec : null}
            schoolName={tenant.name}
            fileParts={[tenant.name, "income and expenditure", report && periodName(report)]}
            csvGroupLabel="Part"
          />
        }
      />

      <div className="grid grid-cols-[minmax(0,1fr)] gap-4 px-7 py-6">
        {error && <SectionError boxed what="load the report" error={error} onRetry={() => { yearsQ.retry(); reportQ.retry(); }} />}

        {years && period && (
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-0 sm:w-[240px]">
              <SelectField id="report-period" label="Period" value={periodValue(period)} onChange={(e) => pick(periodOfValue(e.target.value, period, years))} options={periodOptions(years)} />
            </div>
            {"from" in period && (
              <>
                <div className="min-w-0 sm:w-[160px]"><SettledField id="report-from" type="date" label="From" value={period.from} onSettled={(from) => pick({ ...period, from })} /></div>
                <div className="min-w-0 sm:w-[160px]"><SettledField id="report-to" type="date" label="To" value={period.to} onSettled={(to) => pick({ ...period, to })} /></div>
              </>
            )}
          </div>
        )}
        {problem && <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px]">{problem}</p>}

        {!error && loading && <TableSkeleton rows={6} />}

        {ready && report && spec && (
          <>
            {missingSpending(report).map((n) => (
              <p key={n.lead} role="note" className="rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-4 py-3 text-[12.5px] leading-relaxed text-warn-ink">
                <b className="font-semibold">{n.lead}</b> {n.text}
              </p>
            ))}
            <StatRow
              stats={[
                {
                  label: "Total income",
                  value: signedMoney(report.total_income_minor, country),
                  sub: `${countOf(report.fee_payments.count, "fee payment")} · ${countOf(report.other_income.count, "other entry", "other entries")}`,
                },
                {
                  label: "Total spent",
                  value: signedMoney(report.total_spent_minor, country),
                  sub: `${countOf(expenses.reduce((n, e) => n + e.count, 0), "expense")} · ${countOf(expenses.length, "category", "categories")}`,
                },
                {
                  label: "Left over",
                  value: signedMoney(report.left_over_minor, country),
                  sub: report.left_over_minor < 0 ? "More was spent than came in" : "Income less spending",
                  alarming: report.left_over_minor < 0,
                },
              ]}
            />
            <ReportTable spec={spec} rowKey={(l) => l.key} empty={{ title: "Nothing to show" }} minWidth="0" />
            <section aria-label="About these figures" className="grid gap-1.5 text-[12.5px] leading-relaxed text-ink-muted">
              {reportNotes(report, country).map((n) => <p key={n.lead}><b className="font-semibold text-ink">{n.lead}</b> {n.text}</p>)}
            </section>
          </>
        )}
      </div>
    </>
  );
}
