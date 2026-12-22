import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { formatMoney } from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { ReportActions } from "../../components/report/ReportActions";
import { ReportPeriodPicker, useReportPeriod } from "../../components/report/ReportPeriod";
import { ReportTable } from "../../components/report/ReportTable";
import { SectionError } from "../../components/ui/SectionError";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import { fetchTermFeeBreakdown } from "./financeReportData";
import { breakdownClasses, breakdownGroups, breakdownSummary, feeBreakdownSpec, invoicesNotAddingUp, type BreakdownMode } from "./FeeBreakdownReportView";
import { countOf } from "./financeReportText";

const SELECT = "rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-[13px]";

/**
 * Fee breakdown report (admin/fee-breakdown): for the term chosen, every learner billed with what their invoice charged for each fee (or each fee
 * heading), the charges and changes added after billing, total billed, paid and balance, a table per class. Print (A4 sideways, a class per sheet)
 * and CSV come from the same spec as the table (FeeBreakdownReportView). Reading needs the Finance read right; the API decides, and its refusal is
 * shown as said.
 */
export function FeeBreakdownReport() {
  const { tenant } = useTenantSession();
  const period = useReportPeriod(tenant.id, "fee-breakdown");
  const { year, term } = period;
  const [mode, setMode] = useState<BreakdownMode>("fee");
  const [onlyClass, setOnlyClass] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ done: number; of: number } | null>(null);

  const dataQ = useQuery(
    term ? [tenant.id, "fee-breakdown", "data", term.id].join(":") : null,
    () => fetchTermFeeBreakdown(tenant.id, term!.id, (done, of) => setProgress({ done, of })),
    { staleTime: 0 },
  );

  const error = period.error ?? dataQ.error;
  const loading = period.loading || (term !== null && dataQ.loading);
  const data = dataQ.data;
  const classes = useMemo(() => (data ? breakdownClasses(data.invoices) : []), [data]);
  // a class picked for another term that this term does not have falls back to every class
  const cls = onlyClass !== null && classes.includes(onlyClass) ? onlyClass : null;
  const spec = useMemo(
    () => (data && year && term
      ? feeBreakdownSpec({ invoices: data.invoices, feeNameOf: data.feeNameOf, mode, onlyClass: cls, country: tenant.country, yearLabel: year.label, termLabel: term.label })
      : null),
    [data, mode, cls, tenant.country, year, term],
  );
  const summary = useMemo(() => (data ? breakdownSummary(breakdownGroups(data.invoices, mode, data.feeNameOf, cls)) : null), [data, mode, cls]);
  const unknown = data ? data.invoices.filter((i) => i.name === "Unknown learner" && (cls === null || i.cls === cls)).length : 0;
  const notAddingUp = data ? invoicesNotAddingUp(data.invoices) : 0;
  const money = (m: number) => formatMoney(m, tenant.country);

  return (
    <>
      <PageHead
        eyebrow={year ? `Fees · ${year.label}` : "Fees"}
        title="Fee breakdown"
        blurb="Every learner billed for a term with what they were charged for each fee, what they paid and what they owe, class by class. Print it or open it in a spreadsheet."
        actions={
          <ReportActions
            spec={error || loading ? null : spec}
            schoolName={tenant.name}
            fileParts={[tenant.name, year?.label, term?.label, cls, mode === "category" ? "fee breakdown by heading" : "fee breakdown"]}
            csvGroupLabel="Class"
            breakBetweenGroups
          />
        }
      />

      <div className="grid gap-4 px-7 py-6">
        {error && <SectionError boxed what="load the fee breakdown" error={error} onRetry={() => { period.retry(); dataQ.retry(); }} />}

        {!error && year !== null && (
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-[12.5px]">
            <ReportPeriodPicker period={period} />
            {classes.length > 1 && (
              <label className="flex items-center gap-2">
                <span className="font-semibold">Class</span>
                <select value={cls ?? ""} onChange={(e) => setOnlyClass(e.target.value === "" ? null : e.target.value)} className={SELECT}>
                  <option value="">All classes</option>
                  {classes.map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
              </label>
            )}
            <label className="flex items-center gap-2">
              <span className="font-semibold">Columns</span>
              <select value={mode} onChange={(e) => setMode(e.target.value === "category" ? "category" : "fee")} className={SELECT}>
                <option value="fee">Each fee</option>
                <option value="category">Each fee heading</option>
              </select>
            </label>
          </div>
        )}

        {!error && loading && (
          <>
            {progress && progress.of > 0 && term !== null && dataQ.loading && (
              <p role="status" className="text-[12.5px] text-ink-muted">
                Reading the invoices… {progress.done.toLocaleString("en-US")} of {progress.of.toLocaleString("en-US")}
              </p>
            )}
            <TableSkeleton rows={6} />
          </>
        )}

        {!error && !loading && year === null && (
          <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px] leading-relaxed">
            The school has no academic year yet, so nothing has been billed. Start a term under{" "}
            <Link to={`/s/${tenant.slug}/admin/settings`} className="font-semibold text-forest hover:underline">School settings</Link> first.
          </p>
        )}

        {!error && !loading && year !== null && term === null && (
          <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px] leading-relaxed">{year.label} has no terms yet, so nothing has been billed.</p>
        )}

        {!error && !loading && spec && summary && term && (
          <>
            <p className="text-[13px]">
              {summary.learners === 0
                ? `Nothing has been billed for ${term.label} yet.`
                : `${countOf(summary.learners, "learner")} billed ${money(summary.billed)} for ${term.label}${cls ? ` in ${cls}` : ""}: ${money(summary.paid)} paid, ${money(summary.balance)} still owed.`}
            </p>
            {unknown > 0 && (
              <p role="note" className="rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-4 py-3 text-[12.5px] leading-relaxed text-warn-ink">
                {countOf(unknown, "invoice")} below {unknown === 1 ? "is" : "are"} for a learner this page cannot name (no longer on the active roll, or not readable with this account).
              </p>
            )}
            {notAddingUp > 0 && (
              <p role="note" className="rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-4 py-3 text-[12.5px] leading-relaxed text-warn-ink">
                {countOf(notAddingUp, "invoice")} changed while this page was reading, so {notAddingUp === 1 ? "its" : "their"} fees may not add up to the total. Reload the page.
              </p>
            )}
            <ReportTable
              spec={spec}
              rowKey={(r, gi, ri) => `${gi}:${ri}:${r.admissionNo}:${r.name}`}
              empty={{ title: "Nothing billed for this term yet", body: "Run the term's billing from the Fees page, then come back." }}
              minWidth={`${Math.max(760, 220 + (spec.columns.length - 2) * 100)}px`}
            />
            <p className="text-[12px] leading-relaxed text-ink-muted">{spec.note}</p>
          </>
        )}
      </div>
    </>
  );
}
