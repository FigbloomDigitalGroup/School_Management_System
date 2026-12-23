import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { defaultReportCardOptions, fetchClassLearnerMeans, fetchClassLearnerNames, fetchClassOptions, fetchLearnerTrend, gradingSchemeFor } from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { ReportActions } from "../../components/report/ReportActions";
import { useReportPeriod } from "../../components/report/ReportPeriod";
import { ReportTable } from "../../components/report/ReportTable";
import { SelectField } from "../../components/ui/Field";
import { SectionError } from "../../components/ui/SectionError";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import { historySpec } from "./LearnerResultsHistoryView";
import { useReportsBack } from "../../components/report/reportsBack";

/**
 * Learner results history (admin/learner-results, School reports > All reports): pick a class and a learner, and see their published results exam by
 * exam this year, subject by subject, with their mean, the class mean and the class position. The print is laid out to hand to a parent. It reads
 * what Performance over time reads for "One learner" (the learner's marks and the class's learner means), so the numbers agree with that page. The API
 * decides who may read the marks and the roster; its refusal is shown as said.
 */
export function LearnerResultsHistory() {
  const back = useReportsBack();
  const { tenant } = useTenantSession();
  const key = (...parts: string[]) => [tenant.id, "learner-history", ...parts].join(":");
  const period = useReportPeriod(tenant.id, "learner-history");

  const classesQ = useQuery(key("classes"), () => fetchClassOptions(tenant.id), { staleTime: 60_000 });
  const classes = useMemo(() => classesQ.data ?? [], [classesQ.data]);
  const [pickedClassId, setPickedClassId] = useState<string | null>(null);
  const cls = classes.find((c) => c.id === pickedClassId) ?? classes[0] ?? null;
  const scheme = cls ? gradingSchemeFor(tenant.country, cls.level) : null;

  const rosterQ = useQuery(cls ? key("roster", cls.id) : null, () => fetchClassLearnerNames(cls!.id), { staleTime: 30_000 });
  const roster = useMemo(() => [...(rosterQ.data ?? [])].sort((a, b) => a.full_name.localeCompare(b.full_name)), [rosterQ.data]);
  const [pickedLearnerId, setPickedLearnerId] = useState("");
  const learner = roster.find((l) => l.id === pickedLearnerId) ?? null;

  const trendQ = useQuery(learner ? key("trend", learner.id) : null, () => fetchLearnerTrend(learner!.id), { staleTime: 30_000 });
  const meansQ = useQuery(learner && cls ? key("means", cls.id) : null, () => fetchClassLearnerMeans(cls!.id), { staleTime: 30_000 });

  const [pickedPosition, setPickedPosition] = useState<boolean | null>(null);
  const showPosition = pickedPosition ?? (scheme ? defaultReportCardOptions(scheme).showPosition : false);

  const spec = useMemo(
    () => (learner && cls && scheme && trendQ.data && meansQ.data
      ? historySpec({
        learnerId: learner.id, learnerName: learner.full_name, className: cls.name, yearLabel: period.year?.label ?? null, scheme,
        trend: trendQ.data, classMeans: meansQ.data, showPosition,
      })
      : null),
    [learner, cls, scheme, trendQ.data, meansQ.data, period.year?.label, showPosition],
  );

  const error = period.error ?? classesQ.error ?? rosterQ.error ?? trendQ.error ?? meansQ.error;
  const loading = period.loading || classesQ.loading || (cls !== null && rosterQ.loading) || (learner !== null && (trendQ.loading || meansQ.loading));
  const retry = () => { period.retry(); classesQ.retry(); rosterQ.retry(); trendQ.retry(); meansQ.retry(); };

  return (
    <>
      <PageHead
        back={back}
        eyebrow={period.year ? `Academic reports · ${period.year.label}` : "Academic reports"}
        title="Learner results history"
        blurb="One learner's published results exam by exam this year, subject by subject, with the class mean and class position. Print it to hand to a parent."
        actions={<ReportActions spec={spec} schoolName={tenant.name} fileParts={[tenant.name, cls?.name, learner?.full_name, "results history"]} />}
      />

      <div className="grid gap-4 px-7 py-6">
        {error && <SectionError boxed what="load the results" error={error} onRetry={retry} />}

        {!error && classes.length > 0 && (
          <div className="flex flex-wrap items-end gap-x-5 gap-y-3 text-[12.5px]">
            <div className="w-[220px]">
              <SelectField id="lh-class" label="Class" value={cls?.id ?? ""} onChange={(e) => { setPickedClassId(e.target.value); setPickedLearnerId(""); }} options={classes.map((c) => ({ value: c.id, label: c.name }))} />
            </div>
            {roster.length > 0 && (
              <div className="w-[280px]">
                <SelectField
                  id="lh-learner"
                  label="Learner"
                  value={learner?.id ?? ""}
                  onChange={(e) => setPickedLearnerId(e.target.value)}
                  options={[{ value: "", label: "Choose a learner…" }, ...roster.map((l) => ({ value: l.id, label: l.full_name }))]}
                />
              </div>
            )}
            {scheme !== null && (
              <label className="flex items-center gap-2 pb-2">
                <input type="checkbox" checked={showPosition} onChange={(e) => setPickedPosition(e.target.checked)} />
                <span className="font-semibold">Show class position</span>
              </label>
            )}
          </div>
        )}

        {!error && loading && <TableSkeleton rows={8} />}

        {!error && !loading && classesQ.data !== undefined && classes.length === 0 && (
          <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px] leading-relaxed">
            The school has no classes for this year yet. Set them up under{" "}
            <Link to={`/s/${tenant.slug}/admin/classes`} className="font-semibold text-forest hover:underline">Classes</Link> first.
          </p>
        )}

        {!error && !loading && cls !== null && rosterQ.data !== undefined && roster.length === 0 && (
          <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px] leading-relaxed">
            No learners can be listed for {cls.name}: the class is empty, or your access does not include reading learners.
          </p>
        )}

        {!error && !loading && roster.length > 0 && learner === null && (
          <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px]">Choose a learner to see their results.</p>
        )}

        {!error && !loading && learner !== null && trendQ.data !== undefined && spec === null && (
          <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px] leading-relaxed">
            {learner.full_name} has no published results yet. They appear here once a teacher publishes a paper the learner has a mark in.
          </p>
        )}

        {!error && !loading && spec !== null && (
          <>
            <p className="text-[13px]">{spec.subtitle}</p>
            <ReportTable
              spec={spec}
              rowKey={(r) => r.key}
              minWidth={`${200 + spec.columns.length * 110}px`}
              empty={{ title: "Nothing to list", body: "No result is published for this learner yet." }}
            />
            {spec.note && <p className="text-[12px] leading-relaxed text-ink-muted">{spec.note}</p>}
          </>
        )}
      </div>
    </>
  );
}
