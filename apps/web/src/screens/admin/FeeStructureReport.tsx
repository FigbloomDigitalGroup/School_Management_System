import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { apiFetchFeeStructureReport, formatMoney, listAcademicTerms, listAcademicYears } from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { Button } from "../../components/ui/Button";
import { Mono } from "../../components/ui/DataTable";
import { SectionError } from "../../components/ui/SectionError";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import { pickTerm, pickYear, sortTerms, sortYears } from "./FeePeriodPick";
import { BILLED_NOTE, reportSummary, reportView } from "./FeeStructureReportView";
import { useReportsBack } from "../../components/report/reportsBack";

const reportKey = (tenantId: string, ...parts: string[]) => [tenantId, "fee-structure", ...parts].join(":");

/**
 * Billed per fee (admin/fee-structure-report, API build; opened from Fee structure): for the term chosen, each heading and each fee with the
 * learners billed and the billed total, as the server reads them from the term's invoice lines. It is what was billed, not what was paid:
 * a payment settles an invoice, not a line, so the screen says there is no paid figure for a fee. Reading needs the Finance read right;
 * the API decides, and its refusal is shown as it is said.
 */
export function FeeStructureReport() {
  const back = useReportsBack();
  const navigate = useNavigate();
  const { tenant } = useTenantSession();

  const yearsQ = useQuery(reportKey(tenant.id, "years"), () => listAcademicYears(tenant.id), { staleTime: 60_000 });
  const [pickedYearId, setPickedYearId] = useState<string | null>(null);
  const [pickedTermId, setPickedTermId] = useState<string | null>(null);
  const years = useMemo(() => sortYears(yearsQ.data ?? []), [yearsQ.data]);
  const year = pickYear(years, pickedYearId);

  const termsQ = useQuery(year ? reportKey(tenant.id, "terms", year.id) : null, () => listAcademicTerms(tenant.id, year!.id), { staleTime: 60_000 });
  const terms = useMemo(() => sortTerms(termsQ.data ?? []), [termsQ.data]);
  const term = pickTerm(terms, pickedTermId);

  const reportQ = useQuery(term ? reportKey(tenant.id, "report", term.id) : null, () => apiFetchFeeStructureReport(term!.id, tenant.id), { staleTime: 0 });
  const view = useMemo(() => (reportQ.data ? reportView(reportQ.data) : null), [reportQ.data]);

  const error = yearsQ.error ?? termsQ.error ?? reportQ.error;
  const loading = yearsQ.loading || (year !== null && termsQ.loading) || (term !== null && reportQ.loading);
  const money = (minor: number | null) => (minor === null ? "—" : formatMoney(minor, tenant.country));

  return (
    <>
      <PageHead
        back={back}
        eyebrow={year ? `Fees · ${year.label}` : "Fees"}
        title="Billed per fee"
        blurb="What each fee and each heading has billed for a term: how many learners, and how much."
        actions={<Button onClick={() => navigate(`/s/${tenant.slug}/admin/fee-structure`)}>Back to Fee structure</Button>}
      />

      <div className="grid gap-4 px-7 py-6">
        {error && <SectionError boxed what="load the report" error={error} onRetry={() => { yearsQ.retry(); termsQ.retry(); reportQ.retry(); }} />}

        {!error && year !== null && (
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-[12.5px]">
            {years.length > 1 && (
              <label className="flex items-center gap-2">
                <span className="font-semibold">Academic year</span>
                <select
                  value={year.id}
                  onChange={(e) => { setPickedYearId(e.target.value); setPickedTermId(null); }}
                  className="rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-[13px]"
                >
                  {years.map((y) => <option key={y.id} value={y.id}>{y.label}{y.is_current ? " (current)" : ""}</option>)}
                </select>
              </label>
            )}
            {terms.length > 0 && (
              <label className="flex items-center gap-2">
                <span className="font-semibold">Term</span>
                <select
                  value={term?.id ?? ""}
                  onChange={(e) => setPickedTermId(e.target.value)}
                  className="rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-[13px]"
                >
                  {terms.map((t) => <option key={t.id} value={t.id}>{t.label}{t.is_current ? " (current)" : ""}</option>)}
                </select>
              </label>
            )}
          </div>
        )}

        {!error && loading && <TableSkeleton rows={6} />}

        {!error && !loading && year === null && (
          <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px] leading-relaxed">
            The school has no academic year yet, so there is nothing billed to report. Start a term under{" "}
            <Link to={`/s/${tenant.slug}/admin/settings`} className="font-semibold text-forest hover:underline">School settings</Link> first.
          </p>
        )}

        {!error && !loading && year !== null && term === null && (
          <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px] leading-relaxed">{year.label} has no terms yet, so nothing has been billed.</p>
        )}

        {!error && !loading && term !== null && view && (
          <>
            <p className="text-[13px]">
              {reportSummary(view, term.label)}
              {!view.empty && <> Billed in all: <Mono>{money(view.totalMinor)}</Mono>.</>}
            </p>

            {view.sections.length > 0 && (
              <section className="overflow-x-auto rounded-lg border border-line bg-white" aria-label="Billed per fee">
                <table className="w-full min-w-[520px] border-collapse text-left text-[13px]">
                  <thead>
                    <tr className="border-b border-line bg-sunken text-[11.5px] font-semibold text-ink-muted">
                      <th scope="col" className="px-4 py-2.5">Heading and fee</th>
                      <th scope="col" className="px-3 py-2.5 text-right">Learners billed</th>
                      <th scope="col" className="px-4 py-2.5 text-right">Billed</th>
                    </tr>
                  </thead>
                  {view.sections.map((s) => (
                    <tbody key={s.key} aria-label={s.title}>
                      <tr className="border-b border-line-soft bg-page font-semibold">
                        <th scope="rowgroup" className="px-4 py-2 text-left">{s.title}</th>
                        <td className="px-3 py-2 text-right font-mono">{s.learners === null ? "—" : s.learners.toLocaleString()}</td>
                        <td className="px-4 py-2 text-right"><Mono>{money(s.totalMinor)}</Mono></td>
                      </tr>
                      {s.fees.map((f) => (
                        <tr key={f.feeId} className="border-b border-line-soft last:border-0">
                          <th scope="row" className="px-4 py-2 pl-7 text-left font-normal">{f.name}</th>
                          <td className="px-3 py-2 text-right font-mono">{f.learners.toLocaleString()}</td>
                          <td className="px-4 py-2 text-right"><Mono>{money(f.totalMinor)}</Mono></td>
                        </tr>
                      ))}
                    </tbody>
                  ))}
                </table>
              </section>
            )}

            <p className="text-[12px] leading-relaxed text-ink-muted">{BILLED_NOTE}</p>
          </>
        )}
      </div>
    </>
  );
}
