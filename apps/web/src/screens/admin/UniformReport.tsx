import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { apiFetchUniformReport, formatMoney, today } from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { Button } from "../../components/ui/Button";
import { Mono } from "../../components/ui/DataTable";
import { SectionError } from "../../components/ui/SectionError";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import { uniformKey } from "./UniformPricesView";
import { ALL_TIME, REPORT_NOTE, cancelledText, monthOf, rangeProblem, reportSummary, reportView, type DateRange } from "./UniformReportView";
import { useReportsBack } from "../../components/report/reportsBack";

const DATE_INPUT = "rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-[13px]";

/**
 * Uniform report (admin/uniform-report, API build; opened from Uniform prices and from Fees): what a date range sold, per item and size (quantity
 * and revenue) and per learner, with how many sales were cancelled. Revenue is what was added to invoices, not what was paid: a payment settles an
 * invoice, not a charge, so the screen says there is no paid figure for uniform. Reading needs the Finance read right; the API decides, and its
 * refusal is shown as it is said.
 */
export function UniformReport() {
  const back = useReportsBack();
  const navigate = useNavigate();
  const { tenant } = useTenantSession();

  // Both ends blank: everything sold so far. The range applies when "Show" is pressed, so a half-typed date never asks the server anything.
  const [draft, setDraft] = useState<DateRange>(ALL_TIME);
  const [applied, setApplied] = useState<DateRange>(ALL_TIME);
  const problem = rangeProblem(draft);

  const reportQ = useQuery(
    uniformKey(tenant.id, "report", applied.from || "-", applied.to || "-"),
    () => apiFetchUniformReport({ from: applied.from || null, to: applied.to || null }, tenant.id),
    { staleTime: 0 },
  );
  const view = useMemo(() => (reportQ.data ? reportView(reportQ.data) : null), [reportQ.data]);
  const money = (cents: number) => formatMoney(cents, tenant.country);

  return (
    <>
      <PageHead
        back={back}
        eyebrow="Fees"
        title="Uniform report"
        blurb="What uniform was sold in a period: how many of each item and size, what it came to, and to whom."
        actions={
          <>
            <Button onClick={() => navigate(`/s/${tenant.slug}/admin/fees`)}>Back to Fees</Button>
            <Button onClick={() => navigate(`/s/${tenant.slug}/admin/uniform-prices`)}>Uniform prices</Button>
          </>
        }
      />

      <div className="grid gap-4 px-7 py-6">
        <form
          className="flex flex-wrap items-end gap-x-4 gap-y-2 text-[12.5px]"
          onSubmit={(e) => { e.preventDefault(); if (!problem) setApplied(draft); }}
        >
          <label className="grid gap-1">
            <span className="font-semibold">From</span>
            <input type="date" value={draft.from} max={draft.to || undefined} onChange={(e) => setDraft((d) => ({ ...d, from: e.target.value }))} className={DATE_INPUT} />
          </label>
          <label className="grid gap-1">
            <span className="font-semibold">To</span>
            <input type="date" value={draft.to} min={draft.from || undefined} onChange={(e) => setDraft((d) => ({ ...d, to: e.target.value }))} className={DATE_INPUT} />
          </label>
          <Button type="submit" variant="primary" disabled={problem !== null}>Show</Button>
          <Button onClick={() => { const m = monthOf(today(tenant.timezone)); setDraft(m); setApplied(m); }}>This month</Button>
          <Button onClick={() => { setDraft(ALL_TIME); setApplied(ALL_TIME); }}>Everything so far</Button>
        </form>
        {problem && <p role="alert" className="text-[12.5px] text-warn-ink">{problem}</p>}

        {reportQ.error && <SectionError boxed what="load the report" error={reportQ.error} onRetry={reportQ.retry} />}
        {!reportQ.error && reportQ.loading && <TableSkeleton rows={6} />}

        {!reportQ.error && !reportQ.loading && view && (
          <>
            <p className="text-[13px]">{reportSummary(view, { from: applied.from || null, to: applied.to || null }, money)}</p>

            {view.items.length > 0 && (
              <section className="overflow-x-auto rounded-lg border border-line bg-white" aria-label="Sold per item and size">
                <table className="w-full min-w-[460px] border-collapse text-left text-[13px]">
                  <thead>
                    <tr className="border-b border-line bg-sunken text-[11.5px] font-semibold text-ink-muted">
                      <th scope="col" className="px-4 py-2.5">Item and size</th>
                      <th scope="col" className="px-3 py-2.5 text-right">Quantity</th>
                      <th scope="col" className="px-4 py-2.5 text-right">Revenue</th>
                    </tr>
                  </thead>
                  <tbody>
                    {view.items.map((r) => (
                      <tr key={r.key} className="border-b border-line-soft">
                        <th scope="row" className="px-4 py-2 text-left font-normal">{r.label}</th>
                        <td className="px-3 py-2 text-right font-mono">{r.quantity.toLocaleString()}</td>
                        <td className="px-4 py-2 text-right"><Mono>{money(r.revenueMinor)}</Mono></td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="bg-page font-semibold">
                      <th scope="row" className="px-4 py-2 text-left">Total</th>
                      <td className="px-3 py-2 text-right font-mono">{view.totalQuantity.toLocaleString()}</td>
                      <td className="px-4 py-2 text-right"><Mono>{money(view.totalRevenueMinor)}</Mono></td>
                    </tr>
                  </tfoot>
                </table>
              </section>
            )}

            {view.learners.length > 0 && (
              <section className="overflow-x-auto rounded-lg border border-line bg-white" aria-label="Sold per learner">
                <table className="w-full min-w-[460px] border-collapse text-left text-[13px]">
                  <thead>
                    <tr className="border-b border-line bg-sunken text-[11.5px] font-semibold text-ink-muted">
                      <th scope="col" className="px-4 py-2.5">Learner</th>
                      <th scope="col" className="px-3 py-2.5 text-right">Quantity</th>
                      <th scope="col" className="px-4 py-2.5 text-right">Revenue</th>
                    </tr>
                  </thead>
                  <tbody>
                    {view.learners.map((r) => (
                      <tr key={r.learnerId} className="border-b border-line-soft last:border-0">
                        <th scope="row" className="px-4 py-2 text-left font-normal">
                          {r.name} <span className="ml-1 text-[12px] text-ink-faint">ADM {r.admissionNo}</span>
                        </th>
                        <td className="px-3 py-2 text-right font-mono">{r.quantity.toLocaleString()}</td>
                        <td className="px-4 py-2 text-right"><Mono>{money(r.revenueMinor)}</Mono></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            )}

            {!view.empty && <p className="text-[13px]" role="status">{cancelledText(view, money)}</p>}
            <p className="text-[12px] leading-relaxed text-ink-muted">{REPORT_NOTE}</p>
          </>
        )}
      </div>
    </>
  );
}
