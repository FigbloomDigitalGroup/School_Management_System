import { useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { fetchCollectionPage, formatMoney, type CollectionRow } from "@figbloom/shared";
import { ClassPages, ClassStep } from "../../components/ClassPages";
import { PageHead } from "../../components/ConsoleShell";
import { LearnerName, feesHint } from "../../components/LearnerName";
import { ReportActions } from "../../components/report/ReportActions";
import { ReportPeriodPicker, useReportPeriod } from "../../components/report/ReportPeriod";
import { ReportTable } from "../../components/report/ReportTable";
import { Badge, type Tone } from "../../components/ui/Badge";
import { StatRow } from "../../components/ui/StatCard";
import { SectionError } from "../../components/ui/SectionError";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useQuery } from "../../lib/queryCache";
import { classPagesOf, pickedClass } from "../../lib/classPages";
import { useTenantSession } from "../../lib/sessionContext";
import { balanceClassOf, balancesSummary, feeBalancesSpec, type BalanceRow } from "./FeeBalancesReportView";
import { InvoiceModal } from "./InvoiceActions";
import { countOf } from "./financeReportText";
import { useReportsBack } from "../../components/report/reportsBack";

/** Overdue needs chasing (warn); paid is settled (ok); anything else is still running (info). Colour only: the words say the same. */
function statusTone(r: Pick<BalanceRow, "status">): Tone {
  return r.status === "overdue" ? "warn" : r.status === "paid" ? "ok" : "info";
}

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
 * totals, and a page per class to show one class at a time. A learner's name opens their invoice. Print and CSV come from the same spec as the
 * table (FeeBalancesReportView), for the class shown or every class. The figures are the Fees page's own (same read, same balance), so the two
 * cannot disagree. Reading needs the Finance read right; the API decides, and its refusal is shown as said.
 */
export function FeeBalancesReport() {
  const back = useReportsBack();
  const { tenant } = useTenantSession();
  const period = useReportPeriod(tenant.id, "fee-balances");
  const { year, term } = period;
  const [onlyOwing, setOnlyOwing] = useState(true);
  // a class can be named in the address (?class=<name>, as the class pages name it): School reports opens a class's balances this way
  const [searchParams] = useSearchParams();
  const [onlyClass, setOnlyClass] = useState<string | null>(() => searchParams.get("class"));
  const [openRow, setOpenRow] = useState<BalanceRow | null>(null);
  // a change made in a learner's invoice window is read again when the window closes
  const [changed, setChanged] = useState(false);

  const rowsQ = useQuery(term ? [tenant.id, "fee-balances", "rows", term.id].join(":") : null, () => fetchAllCollectionRows(tenant.id, term!.id), { staleTime: 0 });

  const error = period.error ?? rowsQ.error;
  const loading = period.loading || (term !== null && rowsQ.loading);
  const rows = rowsQ.data;
  // a page per class with a row on the list as it stands (only those who owe, or everyone billed)
  const classPages = useMemo(
    () => (rows ? classPagesOf(rows.filter((r) => !onlyOwing || r.paid < r.total), balanceClassOf) : []),
    [rows, onlyOwing],
  );
  const cls = pickedClass(classPages, onlyClass);
  const shownRows = useMemo(() => (rows && cls !== null ? rows.filter((r) => balanceClassOf(r) === cls) : rows), [rows, cls]);
  const spec = useMemo(() => {
    if (!rows || !year || !term) return null;
    const s = feeBalancesSpec({ rows, onlyOwing, onlyClass: cls, country: tenant.country, yearLabel: year.label, termLabel: term.label });
    // on the screen a learner's name opens their invoice; the sheet and the CSV keep the plain name
    return {
      ...s,
      columns: s.columns.map((c) => (c.key === "name"
        ? { ...c, render: (r: BalanceRow) => <LearnerName small name={r.name} hint={feesHint(r.name)} onOpen={() => setOpenRow(r)} /> }
        : c.key === "status"
          ? { ...c, render: (r: BalanceRow) => <Badge tone={statusTone(r)}>{c.text(r)}</Badge> }
          : c)),
    };
  }, [rows, onlyOwing, cls, tenant.country, year, term]);
  const summary = useMemo(() => (shownRows ? balancesSummary(shownRows) : null), [shownRows]);
  const billedPaid = useMemo(
    () => (shownRows ?? []).reduce((n, r) => ({ billed: n.billed + r.total, paid: n.paid + Math.min(r.paid, r.total) }), { billed: 0, paid: 0 }),
    [shownRows],
  );
  const unknown = shownRows ? shownRows.filter((r) => r.studentName === "Unknown learner").length : 0;

  return (
    <>
      <PageHead
        back={back}
        eyebrow={year ? `Fees · ${year.label}` : "Fees"}
        title="Fee balances"
        blurb="Who owes what for a term, class by class with the largest balance first. Print it or open it in a spreadsheet."
        actions={
          <ReportActions
            spec={error || loading ? null : spec}
            schoolName={tenant.name}
            fileParts={[tenant.name, year?.label, term?.label, cls, onlyOwing ? "fee balances" : "fees billed"]}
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

        {!error && !loading && classPages.length > 1 && (
          <ClassPages pages={classPages} value={cls} onChange={setOnlyClass} total={classPages.reduce((n, p) => n + p.count, 0)} label="Classes in the fee balances" />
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
            {summary.invoices === 0 ? (
              <p className="text-[13px]">Nothing has been billed for {term.label} yet.</p>
            ) : (
              <StatRow
                stats={[
                  {
                    label: "Outstanding",
                    value: formatMoney(summary.outstanding, tenant.country),
                    sub: `${countOf(summary.owing, "learner")} of ${summary.invoices.toLocaleString("en-US")} billed ${summary.owing === 1 ? "owes" : "owe"}${cls ? ` in ${cls}` : ""}`,
                  },
                  { label: "Billed", value: formatMoney(billedPaid.billed, tenant.country), sub: `${term.label}${cls ? ` · ${cls}` : " · every class"}` },
                  {
                    label: "Collected",
                    value: billedPaid.billed > 0 ? `${Math.round((billedPaid.paid / billedPaid.billed) * 100)}%` : "—",
                    sub: `${formatMoney(billedPaid.paid, tenant.country)} paid towards it`,
                  },
                ]}
              />
            )}
            {unknown > 0 && (
              <p role="note" className="rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-4 py-3 text-[12.5px] leading-relaxed text-warn-ink">
                {countOf(unknown, "invoice")} below {unknown === 1 ? "is" : "are"} for a learner this page cannot name (no longer on the active roll, or not readable with this account).
              </p>
            )}
            <ReportTable
              spec={spec}
              rowKey={(r) => r.invoiceId}
              empty={{
                title: summary.invoices === 0 ? "Nothing billed for this term yet" : "Nobody owes anything for this term",
                body: summary.invoices === 0 ? "Run the term's billing from the Fees page, then come back." : "Untick “Only learners who owe” to list everyone billed.",
              }}
              minWidth="760px"
            />
            <ClassStep pages={classPages} value={cls} onChange={setOnlyClass} />
            <p className="text-[12px] leading-relaxed text-ink-muted">{spec.note}</p>
          </>
        )}
      </div>

      {openRow && term && (
        <InvoiceModal
          invoice={{ id: openRow.invoiceId, studentName: openRow.name, cls: openRow.cls, admissionNo: openRow.admissionNo || null }}
          termName={year ? `${year.label} ${term.label}` : term.label}
          tenantId={tenant.id}
          country={tenant.country}
          onClose={() => {
            setOpenRow(null);
            if (changed) { setChanged(false); rowsQ.retry(); }
          }}
          onChanged={() => setChanged(true)}
        />
      )}
    </>
  );
}
