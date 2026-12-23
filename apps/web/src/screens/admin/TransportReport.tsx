import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { apiFetchTransportReport, formatMoney, listAcademicTerms, listAcademicYears } from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { Button } from "../../components/ui/Button";
import { Mono } from "../../components/ui/DataTable";
import { SectionError } from "../../components/ui/SectionError";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import { pickTerm, pickYear, sortTerms, sortYears } from "./FeePeriodPick";
import { NO_BAND, TRANSPORT_BILLED_NOTE, reportSummary, reportView, unpricedHeading } from "./TransportReportView";
import { transportProblemHint } from "./TransportPricesView";
import { useReportsBack } from "../../components/report/reportsBack";

const reportKey = (tenantId: string, ...parts: string[]) => [tenantId, "transport-report", ...parts].join(":");

/**
 * Transport report (admin/transport-report, API build; opened from Transport prices): for the term chosen, each route and fare band with its
 * riders, the learners billed for transport, the billed total and how many of those learners' invoices are paid, part paid, unpaid and
 * overdue, then the riders the server cannot price, by name and why. It shows what was BILLED: a payment settles an invoice, not a line, so the
 * invoice counts are the status of the whole invoice. Reading needs the Finance read right; the API decides, and its refusal is shown as it is said.
 */
export function TransportReport() {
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

  const reportQ = useQuery(term ? reportKey(tenant.id, "report", term.id) : null, () => apiFetchTransportReport(term!.id, tenant.id), { staleTime: 0 });
  const view = useMemo(() => (reportQ.data ? reportView(reportQ.data) : null), [reportQ.data]);

  const error = yearsQ.error ?? termsQ.error ?? reportQ.error;
  const loading = yearsQ.loading || (year !== null && termsQ.loading) || (term !== null && reportQ.loading);
  const money = (minor: number) => formatMoney(minor, tenant.country);
  const num = (n: number) => n.toLocaleString();

  return (
    <>
      <PageHead
        back={back}
        eyebrow={year ? `Fees · ${year.label}` : "Fees"}
        title="Transport report"
        blurb="What transport billed for a term, by route and fare band, and the riders who cannot be priced."
        actions={
          <>
            <Button onClick={() => navigate(`/s/${tenant.slug}/admin/transport-prices`)}>Back to Transport prices</Button>
            <Button onClick={() => navigate(`/s/${tenant.slug}/admin/fee-structure`)}>Fee structure</Button>
          </>
        }
      />

      <div className="grid gap-4 px-7 py-6">
        {error && <SectionError boxed what="load the transport report" error={error} onRetry={() => { yearsQ.retry(); termsQ.retry(); reportQ.retry(); }} />}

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
              {view.anyBilled && <> Billed for transport in all: <Mono>{money(view.totals.billedMinor)}</Mono>.</>}
            </p>

            {view.rows.length > 0 && (
              <section className="overflow-x-auto rounded-lg border border-line bg-white" aria-label="Transport by route and fare band">
                <table className="w-full min-w-[760px] border-collapse text-left text-[13px]">
                  <thead>
                    <tr className="border-b border-line bg-sunken text-[11.5px] font-semibold text-ink-muted">
                      <th scope="col" className="px-4 py-2.5">Route</th>
                      <th scope="col" className="px-3 py-2.5">Fare band</th>
                      <th scope="col" className="px-3 py-2.5 text-right">Riders</th>
                      <th scope="col" className="px-3 py-2.5 text-right">Billed learners</th>
                      <th scope="col" className="px-3 py-2.5 text-right">Billed</th>
                      <th scope="col" className="px-3 py-2.5 text-right">Paid</th>
                      <th scope="col" className="px-3 py-2.5 text-right">Part paid</th>
                      <th scope="col" className="px-3 py-2.5 text-right">Unpaid</th>
                      <th scope="col" className="px-4 py-2.5 text-right">Overdue</th>
                    </tr>
                  </thead>
                  <tbody>
                    {view.rows.map((r) => (
                      <tr key={r.key} className="border-b border-line-soft last:border-0">
                        <th scope="row" className="px-4 py-2 font-medium">{r.route}</th>
                        <td className="px-3 py-2">{r.band}</td>
                        <td className="px-3 py-2 text-right font-mono">{num(r.riders)}</td>
                        <td className="px-3 py-2 text-right font-mono">{num(r.billedLearners)}</td>
                        <td className="px-3 py-2 text-right"><Mono>{money(r.billedMinor)}</Mono></td>
                        <td className="px-3 py-2 text-right font-mono">{num(r.paid)}</td>
                        <td className="px-3 py-2 text-right font-mono">{num(r.partPaid)}</td>
                        <td className="px-3 py-2 text-right font-mono">{num(r.unpaid)}</td>
                        <td className="px-4 py-2 text-right font-mono">{num(r.overdue)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="border-t border-line bg-sunken font-semibold">
                      <th scope="row" colSpan={2} className="px-4 py-2.5 text-left">All routes and bands</th>
                      <td className="px-3 py-2.5 text-right font-mono">{num(view.totals.riders)}</td>
                      <td className="px-3 py-2.5 text-right font-mono">{num(view.totals.billedLearners)}</td>
                      <td className="px-3 py-2.5 text-right"><Mono>{money(view.totals.billedMinor)}</Mono></td>
                      <td className="px-3 py-2.5 text-right font-mono">{num(view.totals.paid)}</td>
                      <td className="px-3 py-2.5 text-right font-mono">{num(view.totals.partPaid)}</td>
                      <td className="px-3 py-2.5 text-right font-mono">{num(view.totals.unpaid)}</td>
                      <td className="px-4 py-2.5 text-right font-mono">{num(view.totals.overdue)}</td>
                    </tr>
                  </tfoot>
                </table>
              </section>
            )}

            {view.unpricedCount > 0 && (
              <section aria-label="Riders with no price" className="grid gap-2">
                <div role="alert" className="rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3.5 py-3 text-[13px] leading-relaxed text-warn-ink">
                  <p className="font-semibold">{unpricedHeading(view)}</p>
                  <p className="mt-1 text-[12.5px]">
                    Fix them under{" "}
                    <Link to={`/s/${tenant.slug}/admin/transport-prices`} className="font-semibold underline">Transport prices</Link> (stops and bands) or{" "}
                    <Link to={`/s/${tenant.slug}/admin/fleet`} className="font-semibold underline">Fleet</Link> (riders and their stops).
                  </p>
                </div>
                <div className="overflow-x-auto rounded-lg border border-line bg-white">
                  <table className="w-full min-w-[640px] border-collapse text-left text-[13px]">
                    <thead>
                      <tr className="border-b border-line bg-sunken text-[11.5px] font-semibold text-ink-muted">
                        <th scope="col" className="px-4 py-2.5">Rider</th>
                        <th scope="col" className="px-3 py-2.5">Route and stop</th>
                        <th scope="col" className="px-3 py-2.5">Trip</th>
                        <th scope="col" className="px-4 py-2.5">Why there is no price</th>
                      </tr>
                    </thead>
                    <tbody>
                      {view.unpriced.map((u) => (
                        <tr key={u.learnerId} className="border-b border-line-soft align-top last:border-0">
                          <th scope="row" className="px-4 py-2 font-normal">
                            <span className="font-medium">{u.name}</span>
                            <span className="ml-1.5 font-mono text-[11.5px] text-ink-faint">{u.admissionNo}</span>
                          </th>
                          <td className="px-3 py-2">{u.route}: {u.stop}{u.band !== NO_BAND ? ` (${u.band})` : ""}</td>
                          <td className="px-3 py-2">{u.trip}</td>
                          <td className="px-4 py-2">
                            {u.why}
                            {transportProblemHint(u.code) && <div className="mt-0.5 text-[11.5px] text-ink-faint">{transportProblemHint(u.code)}</div>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            )}

            <p className="text-[12px] leading-relaxed text-ink-muted">{TRANSPORT_BILLED_NOTE}</p>
          </>
        )}
      </div>
    </>
  );
}
