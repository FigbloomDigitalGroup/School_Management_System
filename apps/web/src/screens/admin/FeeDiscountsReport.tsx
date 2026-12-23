import { useMemo } from "react";
import { Link } from "react-router-dom";
import { apiDiscountReport } from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { ReportActions } from "../../components/report/ReportActions";
import { ReportPeriodPicker, useReportPeriod } from "../../components/report/ReportPeriod";
import { ReportTable } from "../../components/report/ReportTable";
import { useReportsBack } from "../../components/report/reportsBack";
import { SectionError } from "../../components/ui/SectionError";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import { discountsSummary, feeDiscountsSpec, voidedNote } from "./FeeDiscountsReportView";

/**
 * Fee discounts report (admin/fee-discounts): for the term chosen, every discount given on its invoices (the invoice window's "Give a
 * discount"), by class, with who gave it, the fees, the discount and its percentage, the invoice before and after, and the reason; class and
 * term totals. Print and CSV come from the same spec as the table (FeeDiscountsReportView). Reading needs the Finance read right, so the
 * bursar sees it too; giving a discount needs a school administrator. The API decides, and its refusal is shown as said.
 */
export function FeeDiscountsReport() {
  const back = useReportsBack();
  const { tenant } = useTenantSession();
  const period = useReportPeriod(tenant.id, "fee-discounts");
  const { year, term } = period;

  const reportQ = useQuery(term ? [tenant.id, "fee-discounts", "report", term.id].join(":") : null, () => apiDiscountReport(tenant.id, term!.id), { staleTime: 0 });

  const error = period.error ?? reportQ.error;
  const loading = period.loading || (term !== null && reportQ.loading);
  const report = reportQ.data;
  const spec = useMemo(
    () => (report && year && term ? feeDiscountsSpec({ report, country: tenant.country, yearLabel: year.label, termLabel: term.label }) : null),
    [report, tenant.country, year, term],
  );
  const leftOut = report ? voidedNote(report) : null;

  return (
    <>
      <PageHead
        back={back}
        eyebrow={year ? `Fees · ${year.label}` : "Fees"}
        title="Fee discounts"
        blurb="Every discount given on a term's fees, class by class: how much, why and who gave it. Print it or open it in a spreadsheet."
        actions={
          <ReportActions
            spec={error || loading ? null : spec}
            schoolName={tenant.name}
            fileParts={[tenant.name, year?.label, term?.label, "fee discounts"]}
            csvGroupLabel="Class"
          />
        }
      />

      <div className="grid gap-4 px-7 py-6">
        {error && <SectionError boxed what="load the fee discounts" error={error} onRetry={() => { period.retry(); reportQ.retry(); }} />}

        {!error && year !== null && (
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-[12.5px]">
            <ReportPeriodPicker period={period} />
          </div>
        )}

        {!error && loading && <TableSkeleton rows={6} />}

        {!error && !loading && year === null && (
          <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px] leading-relaxed">
            The school has no academic year yet, so no fees have been billed or discounted. Start a term under{" "}
            <Link to={`/s/${tenant.slug}/admin/settings`} className="font-semibold text-forest hover:underline">School settings</Link> first.
          </p>
        )}

        {!error && !loading && year !== null && term === null && (
          <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px] leading-relaxed">{year.label} has no terms yet, so nothing has been billed.</p>
        )}

        {!error && !loading && spec && report && term && (
          <>
            <p className="text-[13px]">{discountsSummary(report, term.label, tenant.country)}</p>
            {leftOut && <p role="note" className="text-[12.5px] text-ink-muted">{leftOut}</p>}
            <ReportTable
              spec={spec}
              rowKey={(r) => r.id}
              empty={{
                title: "No discounts this term",
                body: "A school administrator gives a discount from a learner's invoice on the Fees page: Invoice, then Give a discount.",
              }}
              minWidth="980px"
            />
            <p className="text-[12px] leading-relaxed text-ink-muted">{spec.note}</p>
          </>
        )}
      </div>
    </>
  );
}
