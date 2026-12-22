import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { fetchCollectionPage, formatMoney, type CollectionRow } from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { ReportActions } from "../../components/report/ReportActions";
import { ReportPeriodPicker, useReportPeriod } from "../../components/report/ReportPeriod";
import { ReportTable } from "../../components/report/ReportTable";
import { SectionError } from "../../components/ui/SectionError";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import { balancesSummary, feeBalancesSpec } from "./FeeBalancesReportView";
import { countOf } from "./financeReportText";

/** How many invoices one read of the Fees page's list asks for. The loop below reads every page, so this is a speed choice, not a limit. */
const READ_SIZE = 500;

/** Every invoice of the term as the Fees page lists them (fetchCollectionPage, all statuses), page after page until the last. */
async function fetchAllCollectionRows(tenantId: string, termId: string): Promise<CollectionRow[]> {
  const out: CollectionRow[] = [];
  for (;;) {
    const page = await fetchCollectionPage(tenantId, termId, { filter: "all", offset: out.length, limit: READ_SIZE });
    out.push(...page.rows);
    if (page.rows.length === 0 || out.length >= page.total) return out;
  }
}

/**
 * Fee balances report (admin/fee-balances): for the term chosen, who owes what, by class, largest balance first, with the class and school
 * totals. Print and CSV come from the same spec as the table (FeeBalancesReportView). The figures are the Fees page's own (same read, same
 * balance), so the two cannot disagree. Reading needs the Finance read right; the API decides, and its refusal is shown as said.
 */
export function FeeBalancesReport() {
  const { tenant } = useTenantSession();
  const period = useReportPeriod(tenant.id, "fee-balances");
  const { year, term } = period;
  const [onlyOwing, setOnlyOwing] = useState(true);

  const rowsQ = useQuery(term ? [tenant.id, "fee-balances", "rows", term.id].join(":") : null, () => fetchAllCollectionRows(tenant.id, term!.id), { staleTime: 0 });

  const error = period.error ?? rowsQ.error;
  const loading = period.loading || (term !== null && rowsQ.loading);
  const rows = rowsQ.data;
  const spec = useMemo(
    () => (rows && year && term ? feeBalancesSpec({ rows, onlyOwing, country: tenant.country, yearLabel: year.label, termLabel: term.label }) : null),
    [rows, onlyOwing, tenant.country, year, term],
  );
  const summary = useMemo(() => (rows ? balancesSummary(rows) : null), [rows]);
  const unknown = rows ? rows.filter((r) => r.studentName === "Unknown learner").length : 0;

  return (
    <>
      <PageHead
        eyebrow={year ? `Fees · ${year.label}` : "Fees"}
        title="Fee balances"
        blurb="Who owes what for a term, class by class with the largest balance first. Print it or open it in a spreadsheet."
        actions={
          <ReportActions
            spec={error || loading ? null : spec}
            schoolName={tenant.name}
            fileParts={[tenant.name, year?.label, term?.label, onlyOwing ? "fee balances" : "fees billed"]}
            csvGroupLabel="Class"
            breakBetweenGroups
          />
        }
      />

      <div className="grid gap-4 px-7 py-6">
        {error && <SectionError boxed what="load the fee balances" error={error} onRetry={() => { period.retry(); rowsQ.retry(); }} />}

        {!error && year !== null && (
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-[12.5px]">
            <ReportPeriodPicker period={period} />
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={onlyOwing} onChange={(e) => setOnlyOwing(e.target.checked)} />
              <span className="font-semibold">Only learners who owe</span>
            </label>
          </div>
        )}

        {!error && loading && <TableSkeleton rows={6} />}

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
              {summary.invoices === 0
                ? `Nothing has been billed for ${term.label} yet.`
                : `${countOf(summary.owing, "learner")} of ${summary.invoices.toLocaleString("en-US")} billed for ${term.label} ${summary.owing === 1 ? "owes" : "owe"} ${formatMoney(summary.outstanding, tenant.country)} in all.`}
            </p>
            {unknown > 0 && (
              <p role="note" className="rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-4 py-3 text-[12.5px] leading-relaxed text-warn-ink">
                {countOf(unknown, "invoice")} below {unknown === 1 ? "is" : "are"} for a learner this page cannot name (no longer on the active roll, or not readable with this account).
              </p>
            )}
            <ReportTable
              spec={spec}
              rowKey={(r, gi, ri) => `${gi}:${ri}:${r.admissionNo}:${r.name}`}
              empty={{
                title: summary.invoices === 0 ? "Nothing billed for this term yet" : "Nobody owes anything for this term",
                body: summary.invoices === 0 ? "Run the term's billing from the Fees page, then come back." : "Untick “Only learners who owe” to list everyone billed.",
              }}
              minWidth="760px"
            />
            <p className="text-[12px] leading-relaxed text-ink-muted">{spec.note}</p>
          </>
        )}
      </div>
    </>
  );
}
