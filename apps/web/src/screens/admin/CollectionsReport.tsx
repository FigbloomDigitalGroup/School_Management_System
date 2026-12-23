import { useMemo, useState } from "react";
import { formatMoney, listAcademicTerms, today } from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { ReportActions } from "../../components/report/ReportActions";
import { ReportTable } from "../../components/report/ReportTable";
import { StatRow } from "../../components/ui/StatCard";
import { SectionError } from "../../components/ui/SectionError";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import { collectionsNote, collectionsSummarySpec, collectionsView, methodName, paymentsListSpec } from "./CollectionsReportView";
import { fetchPaymentsReceived } from "./financeReportData";
import { countOf, formatReportDate, readDay } from "./financeReportText";
import { useReportsBack } from "../../components/report/reportsBack";

const key = (tenantId: string, ...parts: string[]) => [tenantId, "collections-report", ...parts].join(":");

const DATE_INPUT = "rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-[13px]";

/**
 * Collections report (admin/collections): the money received between two days, by day and by payment method (the cash-up sheet) and as a list of
 * every payment. The days start as this term to date and can be changed. Only payments that went through are counted, each on the school day
 * it was completed. Both sheets print and download on their own, from the same payments, so their totals agree (CollectionsReportView). Reading
 * needs the Finance read right; the API decides, and its refusal is shown as said.
 */
export function CollectionsReport() {
  const back = useReportsBack();
  const { tenant } = useTenantSession();
  const todayText = today();
  const termsQ = useQuery(key(tenant.id, "terms"), () => listAcademicTerms(tenant.id), { staleTime: 60_000 });
  const currentTerm = termsQ.data?.find((t) => t.is_current) ?? null;

  const [fromInput, setFromInput] = useState<string | null>(null);
  const [toInput, setToInput] = useState<string | null>(null);
  // until a day is typed: this term from its first day, else from the first of the month; to today
  const fromValue = fromInput ?? currentTerm?.starts_on ?? `${todayText.slice(0, 8)}01`;
  const toValue = toInput ?? todayText;
  const from = readDay(fromValue);
  const to = readDay(toValue);
  const order = from !== null && to !== null && from > to ? "from-after-to" : null;
  const ready = from !== null && to !== null && order === null && !termsQ.loading;

  const dataQ = useQuery(ready ? key(tenant.id, "payments", from!, to!) : null, () => fetchPaymentsReceived(tenant.id, from!, to!), { staleTime: 0 });
  const view = useMemo(
    () => (dataQ.data && from && to ? collectionsView({ payments: dataQ.data.payments, payerByInvoice: dataQ.data.payerByInvoice, from, to }) : null),
    [dataQ.data, from, to],
  );
  const summarySpec = useMemo(() => (view ? collectionsSummarySpec(view, tenant.country) : null), [view, tenant.country]);
  const listSpec = useMemo(() => (view ? paymentsListSpec(view, tenant.country) : null), [view, tenant.country]);

  const error = termsQ.error ?? dataQ.error;
  const loading = termsQ.loading || (ready && dataQ.loading);
  const showing = !error && !loading && ready && view !== null && summarySpec !== null && listSpec !== null;
  const whichTerm = fromInput === null && toInput === null && currentTerm ? ` (${currentTerm.label} so far)` : "";

  return (
    <>
      <PageHead
        back={back}
        eyebrow="Fees"
        title="Collections"
        blurb="The money received between two days, by day and by payment method, and every payment. Print it or open it in a spreadsheet."
      />

      <div className="grid gap-4 px-7 py-6">
        {error && <SectionError boxed what="load the payments" error={error} onRetry={() => { termsQ.retry(); dataQ.retry(); }} />}

        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-[12.5px]">
          <label className="flex items-center gap-2">
            <span className="font-semibold">From</span>
            <input type="date" value={fromValue} onChange={(e) => setFromInput(e.target.value)} className={DATE_INPUT} />
          </label>
          <label className="flex items-center gap-2">
            <span className="font-semibold">To</span>
            <input type="date" value={toValue} onChange={(e) => setToInput(e.target.value)} className={DATE_INPUT} />
          </label>
          {(fromInput !== null || toInput !== null) && (
            <button type="button" className="font-semibold text-forest hover:underline" onClick={() => { setFromInput(null); setToInput(null); }}>
              {currentTerm ? "Back to this term so far" : "Reset the days"}
            </button>
          )}
        </div>

        {(from === null || to === null) && <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px]">Pick both days to see the payments.</p>}
        {order && <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px]">The first day is after the last day. Swap them.</p>}

        {!error && loading && <TableSkeleton rows={6} />}

        {showing && (
          <>
            <p className="text-[13px]">
              {view.count === 0
                ? `No payments were received from ${formatReportDate(view.from)} to ${formatReportDate(view.to)}${whichTerm}.`
                : `Received from ${formatReportDate(view.from)} to ${formatReportDate(view.to)}${whichTerm}.`}
            </p>
            {view.count > 0 && (
              <StatRow
                stats={[
                  { label: "Received", value: formatMoney(view.total, tenant.country), sub: countOf(view.count, "payment") },
                  ...view.methods.map((m) => ({
                    label: methodName(m),
                    value: formatMoney(view.methodTotals[m]!.amount, tenant.country),
                    sub: `${countOf(view.methodTotals[m]!.count, "payment")} · ${view.total > 0 ? Math.round((view.methodTotals[m]!.amount / view.total) * 100) : 0}% of the money`,
                  })),
                ]}
              />
            )}

            {dataQ.data && !dataQ.data.namesAvailable && view.count > 0 && (
              <p role="note" className="rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-4 py-3 text-[12.5px] leading-relaxed text-warn-ink">
                This account cannot read learners, so payments are listed without the learner's name.
              </p>
            )}

            <section className="grid gap-3" aria-label="By day and payment method">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-small font-semibold">By day and payment method</h2>
                <div className="flex items-center gap-2">
                  <ReportActions
                    spec={summarySpec}
                    schoolName={tenant.name}
                    fileParts={[tenant.name, "collections by day", view.from, view.to]}
                    printLabel="Print summary"
                    csvLabel="Download summary (CSV)"
                  />
                </div>
              </div>
              <ReportTable
                spec={summarySpec}
                rowKey={(d) => d.date}
                empty={{ title: "No payments in these days", body: "Pick a wider range, or record the payments from the Fees page." }}
                minWidth="520px"
              />
            </section>

            <section className="grid gap-3" aria-label="Payments received">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-small font-semibold">Every payment</h2>
                <div className="flex items-center gap-2">
                  <ReportActions
                    spec={listSpec}
                    schoolName={tenant.name}
                    fileParts={[tenant.name, "payments received", view.from, view.to]}
                    csvGroupLabel="Date"
                    printLabel="Print payments"
                    csvLabel="Download payments (CSV)"
                  />
                </div>
              </div>
              <ReportTable
                spec={listSpec}
                rowKey={(l) => l.id}
                empty={{ title: "No payments in these days", body: "Pick a wider range, or record the payments from the Fees page." }}
                minWidth="640px"
              />
            </section>

            <p className="text-[12px] leading-relaxed text-ink-muted">{collectionsNote(view, tenant.country)}</p>
          </>
        )}
      </div>
    </>
  );
}
