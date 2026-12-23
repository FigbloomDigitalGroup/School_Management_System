import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { apiFetchActivityReport, countryProfile, formatMoney, formatShortDate, listAcademicTerms, listAcademicYears } from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { Mono } from "../../components/ui/DataTable";
import { SectionError } from "../../components/ui/SectionError";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import {
  REPORT_NOTE, activitiesCsv, activitiesWithNotBilled, cappedNote, hasNotBilledRows, notBilledCsv, notListedNote, reportFileName, reportSummary, reportView,
  statusText, unattributedNote,
} from "./ActivityReportView";
import { ActivityRosters } from "./ActivityRosters";
import { pickTerm, pickYear, sortTerms, sortYears } from "./FeePeriodPick";
import { useReportsBack } from "../../components/report/reportsBack";

const reportKey = (tenantId: string, ...parts: string[]) => [tenantId, "activities-report", ...parts].join(":");

/** Hands CSV text (it carries its own byte order mark) to the browser as a download. */
function downloadCsv(text: string, fileName: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/**
 * Activities report (admin/activity-report, API build; opened from Fees and from Sports & activities): for the term chosen, each activity with its
 * patrons, members, the price a member pays and where it comes from, the learners billed and the billed total, the status of their invoices,
 * and the members who were NOT billed, with the reason. It is what was billed, from the term's invoice lines, not what was paid. Two CSV
 * downloads are built here from the loaded report. Under the table, "Who is in each activity" lists every member of every activity (its own
 * file and print, ActivityRosters.tsx). Reading needs the Finance read right; the API decides, and its refusal is shown as said.
 */
export function ActivityReport() {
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

  const reportQ = useQuery(term ? reportKey(tenant.id, "report", term.id) : null, () => apiFetchActivityReport(term!.id, tenant.id), { staleTime: 0 });
  const view = useMemo(() => (reportQ.data ? reportView(reportQ.data) : null), [reportQ.data]);

  const error = yearsQ.error ?? termsQ.error ?? reportQ.error;
  const loading = yearsQ.loading || (year !== null && termsQ.loading) || (term !== null && reportQ.loading);
  const money = (minor: number | null) => (minor === null ? "—" : formatMoney(minor, tenant.country));
  const currency = countryProfile(tenant.country).currencySymbol;

  const unattributed = view ? unattributedNote(view, (m) => formatMoney(m, tenant.country)) : null;
  const capped = view ? cappedNote(view) : null;
  const withNotBilled = view ? activitiesWithNotBilled(view) : [];
  const ready = !error && !loading && year !== null && term !== null && view !== null;

  return (
    <>
      <PageHead
        back={back}
        eyebrow={year ? `Fees · ${year.label}` : "Fees"}
        title="Activities report"
        blurb="What each activity billed for a term, who is in each activity, and the members who were not billed."
        actions={
          <>
            <Button onClick={() => navigate(`/s/${tenant.slug}/admin/activities`)}>Back to Sports & activities</Button>
            <Button
              disabled={!ready || view.empty}
              onClick={() => view && year && term && downloadCsv(activitiesCsv(view, currency), reportFileName("activities", year.label, term.label))}
            >
              Download activities (CSV)
            </Button>
            <Button
              disabled={!ready || !hasNotBilledRows(view)}
              onClick={() => view && year && term && downloadCsv(notBilledCsv(view), reportFileName("members-not-billed", year.label, term.label))}
            >
              Download members not billed (CSV)
            </Button>
          </>
        }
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

        {ready && (
          <>
            <p className="text-[13px]">
              {reportSummary(view, term.label)}
              {!view.empty && <> Billed under the activities in all: <Mono>{money(view.totalBilledMinor)}</Mono>.</>}
            </p>

            {unattributed && (
              <p role="note" className="rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-4 py-3 text-[12.5px] leading-relaxed text-warn-ink">{unattributed}</p>
            )}

            {!view.empty && (
              <section className="overflow-x-auto rounded-lg border border-line bg-white" aria-label="Activities billed">
                <table className="w-full min-w-[980px] border-collapse text-left text-[13px]">
                  <thead>
                    <tr className="border-b border-line bg-sunken text-[11.5px] font-semibold text-ink-muted">
                      <th scope="col" className="px-4 py-2.5">Activity</th>
                      <th scope="col" className="px-3 py-2.5">Patrons</th>
                      <th scope="col" className="px-3 py-2.5 text-right">Members</th>
                      <th scope="col" className="px-3 py-2.5">Price</th>
                      <th scope="col" className="px-3 py-2.5 text-right">Learners billed</th>
                      <th scope="col" className="px-3 py-2.5 text-right">Billed</th>
                      <th scope="col" className="px-3 py-2.5 text-right">Paid</th>
                      <th scope="col" className="px-3 py-2.5 text-right">Part paid</th>
                      <th scope="col" className="px-3 py-2.5 text-right">Unpaid</th>
                      <th scope="col" className="px-3 py-2.5 text-right">Overdue</th>
                      <th scope="col" className="px-4 py-2.5 text-right">Not billed</th>
                    </tr>
                  </thead>
                  <tbody>
                    {view.rows.map((r) => (
                      <tr key={r.activityId} className="border-b border-line-soft last:border-0 align-top" title={statusText(r)}>
                        <th scope="row" className="px-4 py-2 text-left font-normal">
                          <span className="block font-semibold">{r.name}</span>
                          <span className="block text-[11.5px] text-ink-faint">
                            {r.kind}{r.feeName ? ` · ${r.feeName}` : ""}
                          </span>
                          {r.billingNote && <span className="mt-1 inline-block"><Badge tone="muted">{r.billingNote}</Badge></span>}
                        </th>
                        <td className="px-3 py-2 text-[12.5px]">{r.patrons.join(", ") || <span className="text-ink-faint">None yet</span>}</td>
                        <td className="px-3 py-2 text-right font-mono">{r.members.toLocaleString()}</td>
                        <td className="px-3 py-2">
                          {r.priceMinor === null ? <span className="text-ink-faint">—</span> : <Mono>{money(r.priceMinor)}</Mono>}
                          {r.priceSourceLabel && <span className="block text-[11.5px] text-ink-faint">{r.priceSourceLabel}</span>}
                        </td>
                        <td className="px-3 py-2 text-right font-mono">{r.learnersBilled.toLocaleString()}</td>
                        <td className="px-3 py-2 text-right"><Mono>{money(r.billedMinor)}</Mono></td>
                        <td className="px-3 py-2 text-right font-mono">{r.paid.toLocaleString()}</td>
                        <td className="px-3 py-2 text-right font-mono">{r.partPaid.toLocaleString()}</td>
                        <td className="px-3 py-2 text-right font-mono">{r.unpaid.toLocaleString()}</td>
                        <td className="px-3 py-2 text-right font-mono">{r.overdue.toLocaleString()}</td>
                        <td className="px-4 py-2 text-right font-mono">
                          {r.notBilledCount > 0 ? <Badge tone="warn">{r.notBilledCount.toLocaleString()}</Badge> : r.notBilledCount.toLocaleString()}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            )}

            {!view.empty && (
              <ActivityRosters view={view} schoolName={tenant.name} yearLabel={year.label} termLabel={term.label} currency={currency} money={(m) => formatMoney(m, tenant.country)} />
            )}

            {withNotBilled.length > 0 && (
              <section aria-label="Members not billed" className="grid gap-3">
                <h2 className="text-small font-semibold">Members not billed for {term.label}</h2>
                <p className="text-[12.5px] leading-relaxed text-ink-muted">
                  A member who joined after the term was billed: <span className="font-medium">Add missed fees</span> on the Fees page adds the activity fee to their invoice. A member with no invoice yet is billed by Bill learners.
                </p>
                {withNotBilled.map((r) => (
                  <div key={r.activityId} className="overflow-x-auto rounded-lg border border-line bg-white">
                    <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-line bg-sunken px-4 py-2.5">
                      <h3 className="text-[13px] font-semibold">{r.name}</h3>
                      <span className="text-[12px] text-ink-muted">{r.notBilledCount.toLocaleString()} {r.notBilledCount === 1 ? "member" : "members"} not billed</span>
                    </div>
                    <table className="w-full min-w-[520px] border-collapse text-left text-[13px]">
                      <thead>
                        <tr className="border-b border-line text-[11.5px] font-semibold text-ink-muted">
                          <th scope="col" className="px-4 py-2">Learner</th>
                          <th scope="col" className="px-3 py-2">Admission no</th>
                          <th scope="col" className="px-3 py-2">Joined</th>
                          <th scope="col" className="px-4 py-2">Why</th>
                        </tr>
                      </thead>
                      <tbody>
                        {r.notBilled.map((m) => (
                          <tr key={m.learnerId} className="border-b border-line-soft last:border-0">
                            <th scope="row" className="px-4 py-2 text-left font-normal">{m.name}</th>
                            <td className="px-3 py-2 font-mono text-[12.5px]">{m.admissionNo}</td>
                            <td className="px-3 py-2 text-[12.5px]">{formatShortDate(m.joinedOn) || m.joinedOn}</td>
                            <td className="px-4 py-2 text-[12.5px]">{m.reasonLabel}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {notListedNote(r) && <p className="border-t border-line-soft px-4 py-2 text-[12px] text-ink-muted">{notListedNote(r)}</p>}
                  </div>
                ))}
                {capped && <p className="text-[12px] leading-relaxed text-ink-muted">{capped}</p>}
              </section>
            )}

            <p className="text-[12px] leading-relaxed text-ink-muted">{REPORT_NOTE}</p>
          </>
        )}
      </div>
    </>
  );
}
