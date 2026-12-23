import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { examsOf, fetchClassPerformance, fetchReportCardSetup, gradingSchemeFor } from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { ReportActions } from "../../components/report/ReportActions";
import { ReportPeriodPicker, useReportPeriod } from "../../components/report/ReportPeriod";
import { ReportTable } from "../../components/report/ReportTable";
import { SelectField } from "../../components/ui/Field";
import { SectionError } from "../../components/ui/SectionError";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import { resolveScope, scopeOptions, subjectAnalysisSpec, type AnalysisClass } from "./SubjectAnalysisView";
import { useReportsBack } from "../../components/report/reportsBack";

/**
 * Subject analysis (admin/subject-analysis, School reports > All reports): for a published exam, each subject's learners marked, mean, highest,
 * lowest and marks in each grade band, class by class or subject by subject. It reads what Performance over time reads (published marks only) and
 * grades them the way Performance does (SubjectAnalysisView). The API decides who may read the marks; its refusal is shown as said.
 */
export function SubjectAnalysis() {
  const back = useReportsBack();
  const { tenant } = useTenantSession();
  const key = (...parts: string[]) => [tenant.id, "subject-analysis", ...parts].join(":");
  const period = useReportPeriod(tenant.id, "subject-analysis");
  const term = period.term;

  const rowsQ = useQuery(key("rows"), () => fetchClassPerformance(tenant.id, null), { staleTime: 30_000 });
  const setupQ = useQuery(key("setup"), () => fetchReportCardSetup(tenant.id), { staleTime: 60_000 });

  const termRows = useMemo(() => (rowsQ.data ?? []).filter((r) => r.term_id === term?.id), [rowsQ.data, term?.id]);
  const exams = useMemo(() => examsOf(termRows).reverse(), [termRows]);
  const [pickedExamId, setPickedExamId] = useState<string | null>(null);
  const exam = exams.find((e) => e.id === pickedExamId) ?? exams[0] ?? null;

  const classes = useMemo<AnalysisClass[]>(
    () => (setupQ.data?.classes ?? []).map((c) => ({ id: c.id, name: c.name, scheme: gradingSchemeFor(tenant.country, c.level) })),
    [setupQ.data, tenant.country],
  );
  const classOrder = useMemo(() => new Map(classes.map((c, i) => [c.id, i])), [classes]);
  const examRows = useMemo(() => termRows.filter((r) => r.exam_id === exam?.id), [termRows, exam?.id]);
  const present = useMemo(() => new Set(examRows.map((r) => r.class_id)), [examRows]);
  // a class with results that is not in the class list has no known grading scale: named below, never dropped quietly
  const unknownClasses = useMemo(
    () => [...new Set(examRows.filter((r) => !classes.some((c) => c.id === r.class_id)).map((r) => r.class_name))].sort((a, b) => a.localeCompare(b)),
    [examRows, classes],
  );

  const options = useMemo(() => scopeOptions(classes, present), [classes, present]);
  const [pickedScope, setPickedScope] = useState<string | null>(null);
  const scopeValue = options.find((o) => o.value === pickedScope)?.value ?? options[0]?.value ?? "";
  const scope = useMemo(() => resolveScope(scopeValue, classes, present), [scopeValue, classes, present]);
  const scopeLabel = options.find((o) => o.value === scopeValue)?.label ?? "";
  const [pickedGroup, setPickedGroup] = useState<"class" | "subject">("class");
  const groupBy = scope?.single ? "class" : pickedGroup;

  const spec = useMemo(
    () => (exam && term && scope
      ? subjectAnalysisSpec({ examId: exam.id, examName: exam.name, termLabel: term.label, scheme: scope.scheme, rows: examRows, classIds: scope.classIds, groupBy, classOrder, scopeLabel })
      : null),
    [exam, term, scope, examRows, groupBy, classOrder, scopeLabel],
  );

  const error = period.error ?? rowsQ.error ?? setupQ.error;
  const loading = period.loading || rowsQ.loading || setupQ.loading;
  const retry = () => { period.retry(); rowsQ.retry(); setupQ.retry(); };

  return (
    <>
      <PageHead
        back={back}
        eyebrow={period.year ? `Academic reports · ${period.year.label}` : "Academic reports"}
        title="Subject analysis"
        blurb="For a published exam: how many learners were marked in each subject, the mean, the highest and lowest mark, and the marks in each grade band."
        actions={
          <ReportActions
            spec={spec}
            schoolName={tenant.name}
            fileParts={[tenant.name, term?.label, exam?.name, scopeLabel, "subject analysis"]}
            csvGroupLabel={groupBy === "class" ? "Class" : "Subject"}
          />
        }
      />

      <div className="grid gap-4 px-7 py-6">
        {error && <SectionError boxed what="load the results" error={error} onRetry={retry} />}

        {!error && period.year !== null && (
          <div className="flex flex-wrap items-end gap-x-5 gap-y-3 text-[12.5px]">
            <ReportPeriodPicker period={period} stacked />
            {exams.length > 0 && (
              <div className="w-[220px]">
                <SelectField id="sa-exam" label="Exam" value={exam?.id ?? ""} onChange={(e) => { setPickedExamId(e.target.value); setPickedScope(null); }} options={exams.map((e) => ({ value: e.id, label: e.name }))} />
              </div>
            )}
            {options.length > 0 && (
              <div className="w-[260px]">
                <SelectField id="sa-scope" label="Class" value={scopeValue} onChange={(e) => setPickedScope(e.target.value)} options={options} />
              </div>
            )}
            {scope !== null && !scope.single && (
              <div className="w-[200px]">
                <SelectField
                  id="sa-group"
                  label="Group by"
                  value={groupBy}
                  onChange={(e) => setPickedGroup(e.target.value === "subject" ? "subject" : "class")}
                  options={[{ value: "class", label: "Class, then subject" }, { value: "subject", label: "Subject, then class" }]}
                />
              </div>
            )}
          </div>
        )}

        {!error && loading && <TableSkeleton rows={8} />}

        {!error && !loading && period.year === null && (
          <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px] leading-relaxed">
            The school has no academic year yet, so there are no results to analyse. Start a term under{" "}
            <Link to={`/s/${tenant.slug}/admin/settings`} className="font-semibold text-forest hover:underline">School settings</Link> first.
          </p>
        )}

        {!error && !loading && period.year !== null && term === null && (
          <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px]">{period.year.label} has no terms yet.</p>
        )}

        {!error && !loading && term !== null && exams.length === 0 && (
          <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px] leading-relaxed">
            No exam has marks published for {term.label} yet. Teachers publish a class and subject from their Gradebook; the analysis appears once a paper is out.
          </p>
        )}

        {!error && !loading && unknownClasses.length > 0 && (
          <p role="note" className="rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-4 py-3 text-[12.5px] leading-relaxed text-warn-ink">
            Left out because they are not in the school's class list (so their grading scale is not known): {unknownClasses.join(", ")}.
          </p>
        )}

        {!error && !loading && spec !== null && (
          <>
            <p className="text-[13px]">{spec.subtitle}</p>
            <ReportTable
              spec={spec}
              rowKey={(r, gi, ri) => `${gi}:${ri}:${r.label}`}
              minWidth="640px"
              empty={{ title: "Nothing to list", body: "No mark is published for this exam in the class chosen." }}
            />
            {spec.note && <p className="text-[12px] leading-relaxed text-ink-muted">{spec.note}</p>}
          </>
        )}
      </div>
    </>
  );
}
