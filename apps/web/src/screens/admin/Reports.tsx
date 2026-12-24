import { useMemo } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { fetchTermReport, formatMoney, gradeFor, type TermReport } from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { StatRow } from "../../components/ui/StatCard";
import { Skeleton, TableSkeleton } from "../../components/ui/Skeleton";
import { DataTable, Mono } from "../../components/ui/DataTable";
import { useAsync } from "../../lib/useAsync";
import { useTenantSession } from "../../lib/sessionContext";
import { ReportActions } from "../../components/report/ReportActions";
import { ReportLibrary } from "../../components/report/ReportLibrary";
import { allReportEntries } from "../../components/report/allReportEntries";
import { ALL_REPORTS_VIEW } from "../../components/report/reportsBack";
import { CbeReport } from "./CbeReport";
import { termSummarySpec } from "./TermSummaryReport";

type ClassRow = TermReport["classes"][number];

/** A rate as a short bar and its figure: the bar only shows the size, the figure says it. No colour for good or bad: the school decides that. */
function Rate({ pct }: { pct: number }) {
  return (
    <span className="inline-flex items-center justify-end gap-2.5">
      <span aria-hidden className="block h-1.5 w-16 overflow-hidden rounded-full bg-sunken">
        <span className="block h-full rounded-full bg-forest/70" style={{ width: `${Math.min(Math.max(pct, 0), 100)}%` }} />
      </span>
      <Mono>{pct}%</Mono>
    </span>
  );
}

/** The ">" at the end of a row that opens the class in a fuller report. */
const OPEN_COLUMN = { key: "open", header: "", width: "14px", align: "right" as const, render: () => <span aria-hidden className="text-ink-faint">›</span> };

/** "Fee balances →" in a table's header: the full report behind the summary. */
function FullReport({ to, label }: { to: string; label: string }) {
  return <Link to={to} className="text-[12.5px] font-medium text-forest hover:underline">{label} →</Link>;
}

/**
 * School reports: two views of one page. "This term" is where a principal looks back over the term instead of at today: attendance and fee
 * collection are term-wide totals, not the Dashboard's "today" snapshot, plus the one thing Dashboard never shows, academic performance. Each
 * class row opens that class in the fuller report (attendance by class, fee balances, the class results sheet). "All reports" (?view=all) lists
 * every report the school can open, with a search; a report page's "All reports" link comes back here.
 */
export function AdminReports() {
  const { tenant } = useTenantSession();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const view = params.get("view") === ALL_REPORTS_VIEW ? "all" : "term";
  const { data, loading, error } = useAsync(() => fetchTermReport(tenant.id, tenant.country), [tenant.id, tenant.country]);

  const summary = useMemo(() => termSummarySpec(data ?? null, tenant.country), [data, tenant.country]);
  const base = `/s/${tenant.slug}/admin`;

  const overallAttendance = data && data.attendanceOverall.total > 0
    ? Math.round((data.attendanceOverall.present / data.attendanceOverall.total) * 100)
    : null;
  const overallFeePct = data && data.feeOverall.billed > 0
    ? Math.round((data.feeOverall.paid / data.feeOverall.billed) * 100)
    : null;
  // the class results sheet opens on the exam this page shows, not on whichever exam it would pick itself
  const examParam = data?.latestExam ? `exam=${encodeURIComponent(data.latestExam.id)}` : null;
  const reportCount = useMemo(() => new Set(allReportEntries.map((e) => e.path)).size, []);

  const setView = (next: "term" | "all") => {
    const p = new URLSearchParams(params);
    if (next === "all") p.set("view", ALL_REPORTS_VIEW); else p.delete("view");
    setParams(p, { replace: true });
  };

  const tabs: { key: "term" | "all"; label: string; count?: number }[] = [
    { key: "term", label: data?.term ? `${data.term.name} overview` : "This term" },
    { key: "all", label: "All reports", count: reportCount },
  ];

  return (
    <>
      <PageHead
        eyebrow="School · reports"
        title="School reports"
        blurb={view === "all"
          ? "Every report the school can open, by area. Find one by name or by what it answers."
          : data?.term ? `${data.term.name} so far — attendance, fee collection and the latest published exam.` : "Loading reports…"}
        actions={view === "term"
          ? <ReportActions spec={summary} schoolName={tenant.name} fileParts={[tenant.name, data?.term?.name, "term report"]} csvLabel="Download term report (CSV)" printLabel="Print term report" />
          : undefined}
      />

      <div className="grid gap-5 px-7 py-6">
        <div role="tablist" aria-label="School reports" className="inline-flex flex-wrap gap-1 justify-self-start rounded-lg border border-line bg-white p-1">
          {tabs.map((t) => {
            const on = view === t.key;
            return (
              <button
                key={t.key}
                type="button"
                role="tab"
                id={`reports-tab-${t.key}`}
                aria-selected={on}
                aria-controls={`reports-panel-${t.key}`}
                onClick={() => setView(t.key)}
                className={`hit inline-flex items-center gap-2 rounded-md px-3.5 py-1.5 text-small ${on ? "bg-forest font-semibold text-white" : "text-ink hover:bg-sunken"}`}
              >
                {t.label}
                {t.count !== undefined && (
                  <span className={`rounded-full px-1.5 font-mono text-[10.5px] ${on ? "bg-white/20 text-white" : "bg-sunken text-ink-muted"}`}>{t.count}</span>
                )}
              </button>
            );
          })}
        </div>

        {view === "all" ? (
          <div role="tabpanel" id="reports-panel-all" aria-labelledby="reports-tab-all">
            <ReportLibrary entries={allReportEntries} slug={tenant.slug} />
          </div>
        ) : (
          <div role="tabpanel" id="reports-panel-term" aria-labelledby="reports-tab-term" className="grid grid-cols-[minmax(0,1fr)] gap-4">
            {error ? (
              <p className="flex items-center gap-1.5 rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3 py-2.5 text-[12.5px] text-warn-ink">
                <span aria-hidden>✕</span>Could not load reports: {error.message}
              </p>
            ) : loading || !data ? (
              <div className="grid gap-3" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))" }}>
                {Array.from({ length: 3 }).map((_, i) => (
                  <div key={i} className="rounded-lg border border-line bg-white px-4 py-3.5">
                    <Skeleton className="h-2.5 w-20" />
                    <Skeleton className="mt-2 h-6 w-16" />
                    <Skeleton className="mt-1.5 h-2.5 w-24" />
                  </div>
                ))}
              </div>
            ) : (
              <StatRow
                stats={[
                  {
                    label: "Attendance", value: overallAttendance !== null ? `${overallAttendance}%` : "—",
                    sub: `${data.attendanceOverall.total.toLocaleString()} ${data.percentageMode === "day" ? "learner-days" : "register entries"} this term`,
                  },
                  {
                    label: "Fees collected", value: overallFeePct !== null ? `${overallFeePct}%` : "—",
                    sub: `${formatMoney(data.feeOverall.paid, tenant.country)} of ${formatMoney(data.feeOverall.billed, tenant.country)}`,
                  },
                  {
                    label: "Latest exam", value: data.latestExam?.name ?? "None published",
                    sub: data.latestExam ? `Out of ${data.latestExam.out_of}` : "Publish an exam in Gradebook to see it here",
                  },
                ]}
              />
            )}

            {/* Until the report lands, the tables would read "No classes yet." — hold their place instead. */}
            {!error && (loading || !data) ? (
              <>
                <div className="grid grid-cols-[minmax(0,1fr)] gap-4 xl:grid-cols-2">
                  <TableSkeleton rows={5} />
                  <TableSkeleton rows={5} />
                </div>
                <TableSkeleton rows={5} />
              </>
            ) : (
              <>
                <div className="grid grid-cols-[minmax(0,1fr)] gap-4 xl:grid-cols-2">
                  <DataTable
                    title="Attendance by class · this term"
                    filters={<FullReport to={`${base}/attendance-by-class`} label="Attendance by class" />}
                    columns={[
                      { key: "name", header: "Class", render: (c: ClassRow) => <span className="text-[13px] font-medium">{c.name}</span> },
                      {
                        key: "rate", header: "Rate", align: "right", width: "1.3fr",
                        render: (c: ClassRow) => {
                          const a = data?.attendanceByClass.get(c.id);
                          if (!a || a.total === 0) return <span className="text-[12.5px] text-ink-faint">No data</span>;
                          return <Rate pct={Math.round((a.present / a.total) * 100)} />;
                        },
                      },
                      {
                        key: "entries", header: data?.percentageMode === "day" ? "Learner-days" : "Entries", align: "right",
                        render: (c: ClassRow) => <Mono>{(data?.attendanceByClass.get(c.id)?.total ?? 0).toLocaleString()}</Mono>,
                      },
                      OPEN_COLUMN,
                    ]}
                    rows={data?.classes ?? []}
                    rowKey={(c) => c.id}
                    onRowClick={(c) => navigate(`${base}/attendance-by-class?class=${encodeURIComponent(c.id)}`)}
                    minWidth="380px"
                    empty={{ title: "No classes yet.", body: "Add classes under School settings first." }}
                  />

                  <DataTable
                    title="Fee collection by class · this term"
                    filters={<FullReport to={`${base}/fee-balances`} label="Fee balances" />}
                    columns={[
                      { key: "name", header: "Class", render: (c: ClassRow) => <span className="text-[13px] font-medium">{c.name}</span> },
                      {
                        key: "pct", header: "Collected", align: "right", width: "1.3fr",
                        render: (c: ClassRow) => {
                          const f = data?.feeByClass.get(c.id);
                          if (!f || f.billed === 0) return <span className="text-[12.5px] text-ink-faint">Not billed</span>;
                          return <Rate pct={Math.round((f.paid / f.billed) * 100)} />;
                        },
                      },
                      {
                        key: "balance", header: "Balance", align: "right",
                        render: (c: ClassRow) => {
                          const f = data?.feeByClass.get(c.id);
                          return <Mono>{formatMoney(Math.max((f?.billed ?? 0) - (f?.paid ?? 0), 0), tenant.country)}</Mono>;
                        },
                      },
                      OPEN_COLUMN,
                    ]}
                    rows={data?.classes ?? []}
                    rowKey={(c) => c.id}
                    onRowClick={(c) => navigate(`${base}/fee-balances?class=${encodeURIComponent(c.name)}`)}
                    minWidth="380px"
                    empty={{ title: "No classes yet.", body: "Add classes under School settings first." }}
                  />
                </div>

                <div>
                  <DataTable
                    title={data?.latestExam ? `Academic performance · ${data.latestExam.name}` : "Academic performance"}
                    filters={examParam ? <FullReport to={`${base}/class-results?${examParam}`} label="Class results sheet" /> : undefined}
                    columns={[
                      { key: "name", header: "Class", render: (c: ClassRow) => <span className="text-[13px] font-medium">{c.name}</span> },
                      {
                        key: "mean", header: "Class mean", align: "right",
                        render: (c: ClassRow) => {
                          const m = data?.meanByClass.get(c.id);
                          if (!m) return <span className="text-[12.5px] text-ink-faint">No marks</span>;
                          return <Mono>{m.mean} · {gradeFor(m.mean, m.scheme)}</Mono>;
                        },
                      },
                      {
                        key: "entered", header: "Learners marked", align: "right",
                        render: (c: ClassRow) => {
                          const m = data?.meanByClass.get(c.id);
                          return <span className="text-[12.5px] text-ink-muted">{m ? `${m.marked} of ${m.roster} learners` : "—"}</span>;
                        },
                      },
                      ...(examParam ? [OPEN_COLUMN] : []),
                    ]}
                    rows={data?.classes ?? []}
                    rowKey={(c) => c.id}
                    onRowClick={examParam ? (c) => navigate(`${base}/class-results?${examParam}&class=${encodeURIComponent(c.id)}`) : undefined}
                    minWidth="440px"
                    empty={{
                      title: "No published exam yet.",
                      body: "Once a teacher publishes marks in Gradebook, the class means appear here.",
                    }}
                  />
                  <p className="mt-2 text-[12.5px] text-ink-muted">
                    Open a class for its full list.
                    {tenant.institution_type !== "higher_ed" && (
                      <> How means, subjects and grades have moved from exam to exam: <Link to="../admin/performance" className="font-medium">Performance over time →</Link></>
                    )}
                  </p>
                </div>
              </>
            )}

            <CbeReport tenantId={tenant.id} termId={data?.term?.id ?? null} country={tenant.country} />

            <button
              type="button"
              onClick={() => setView("all")}
              className="flex items-center justify-between gap-3 rounded-lg border border-dashed border-line bg-white px-4 py-3 text-left hover:border-forest"
            >
              <span>
                <span className="block text-[13px] font-semibold">Looking for another report?</span>
                <span className="block text-[12.5px] text-ink-muted">Fee balances, class lists, absentees, results sheets and {Math.max(reportCount - 4, 0)} more, each ready to print or download.</span>
              </span>
              <span className="shrink-0 text-[12.5px] font-semibold text-forest">All reports ({reportCount}) →</span>
            </button>
          </div>
        )}
      </div>
    </>
  );
}
