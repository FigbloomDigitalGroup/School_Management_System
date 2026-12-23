import { useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { defaultReportCardOptions, fetchClassRoster, fetchExamSetPapers, fetchExamsForTerm, fetchReportCardSetup, gradingSchemeFor } from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { ReportActions } from "../../components/report/ReportActions";
import { ReportPeriodPicker, useReportPeriod } from "../../components/report/ReportPeriod";
import { ReportTable } from "../../components/report/ReportTable";
import { SelectField } from "../../components/ui/Field";
import { SectionError } from "../../components/ui/SectionError";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import { loadClassMarks } from "./ClassResultsSheetData";
import { classSheet, classSheetSpec, type SheetPaper } from "./ClassResultsSheetView";
import { useReportsBack } from "../../components/report/reportsBack";

/**
 * Class results sheet (admin/class-results, School reports > All reports): for a published exam and a class, every learner with a column per
 * subject, total, mean, grade and class position, in merit order, with the class mean of each subject at the foot. Print and CSV come from the same
 * spec as the table. Published papers only; a subject still in draft is named in the note, never counted. The figures are the report cards' own
 * (ClassResultsSheetView). The API decides who may read the marks and the roster; its refusal is shown as said.
 */
export function ClassResultsSheet() {
  const back = useReportsBack();
  const { tenant } = useTenantSession();
  const key = (...parts: string[]) => [tenant.id, "class-results", ...parts].join(":");
  const period = useReportPeriod(tenant.id, "class-results");
  const term = period.term;

  const examsQ = useQuery(term ? key("exams", term.id) : null, () => fetchExamsForTerm(term!.id), { staleTime: 30_000 });
  const published = useMemo(
    () => (examsQ.data ?? []).filter((e) => e.published_at !== null).sort((a, b) => (b.published_at ?? "").localeCompare(a.published_at ?? "") || a.name.localeCompare(b.name)),
    [examsQ.data],
  );
  // an exam and a class can be named in the address (?exam=<id>&class=<id>): School reports opens a class's results from its overview this way
  const [searchParams] = useSearchParams();
  const [pickedExamId, setPickedExamId] = useState<string | null>(() => searchParams.get("exam"));
  const exam = published.find((e) => e.id === pickedExamId) ?? published[0] ?? null;

  const papersQ = useQuery(exam ? key("papers", exam.id) : null, () => fetchExamSetPapers(exam!.id), { staleTime: 30_000 });
  const setupQ = useQuery(key("setup"), () => fetchReportCardSetup(tenant.id), { staleTime: 60_000 });

  // the classes that have at least one paper out, in the school's own order
  const classes = useMemo(() => {
    const withPapers = new Map<string, string>();
    for (const p of papersQ.data ?? []) if (p.status !== "draft") withPapers.set(p.classId, p.className);
    const known = (setupQ.data?.classes ?? []).filter((c) => withPapers.has(c.id)).map((c) => ({ id: c.id, name: c.name, level: c.level as string | null }));
    const unknown = [...withPapers].filter(([id]) => !known.some((c) => c.id === id)).map(([id, name]) => ({ id, name, level: null as string | null }));
    return [...known, ...unknown];
  }, [papersQ.data, setupQ.data]);
  const [pickedClassId, setPickedClassId] = useState<string | null>(() => searchParams.get("class"));
  const cls = classes.find((c) => c.id === pickedClassId) ?? classes[0] ?? null;
  const scheme = cls?.level ? gradingSchemeFor(tenant.country, cls.level as Parameters<typeof gradingSchemeFor>[1]) : null;

  const rosterQ = useQuery(cls ? key("roster", cls.id) : null, () => fetchClassRoster(cls!.id), { staleTime: 30_000 });
  const classPapers = useMemo<SheetPaper[]>(
    () => (papersQ.data ?? []).filter((p) => p.classId === cls?.id).map((p) => ({ subjectId: p.subjectId, subjectName: p.subjectName, outOf: p.outOf, status: p.status })),
    [papersQ.data, cls?.id],
  );
  const outSubjects = classPapers.filter((p) => p.status !== "draft").map((p) => p.subjectId);
  const learnerIds = useMemo(() => (rosterQ.data ?? []).map((l) => l.id), [rosterQ.data]);
  const marksQ = useQuery(
    exam && cls && rosterQ.data && papersQ.data ? key("marks", exam.id, cls.id, String(learnerIds.length)) : null,
    () => loadClassMarks(exam!.id, cls!.id, outSubjects, learnerIds),
    { staleTime: 30_000 },
  );

  const [pickedPosition, setPickedPosition] = useState<boolean | null>(null);
  const showPosition = pickedPosition ?? (scheme ? defaultReportCardOptions(scheme).showPosition : false);

  const input = useMemo(
    () => (exam && cls && term && scheme && rosterQ.data && marksQ.data
      ? {
        className: cls.name, termLabel: term.label, examName: exam.name, scheme, papers: classPapers, showPosition,
        learners: rosterQ.data.map((l) => ({ id: l.id, name: l.full_name, admissionNo: l.admission_no })).sort((a, b) => a.name.localeCompare(b.name)),
        marks: marksQ.data,
      }
      : null),
    [exam, cls, term, scheme, rosterQ.data, marksQ.data, classPapers, showPosition],
  );
  const spec = useMemo(() => (input ? classSheetSpec(input) : null), [input]);
  const sheet = useMemo(() => (input ? classSheet(input) : null), [input]);

  const error = period.error ?? examsQ.error ?? papersQ.error ?? setupQ.error ?? rosterQ.error ?? marksQ.error;
  const loading = period.loading || examsQ.loading || (exam !== null && papersQ.loading) || setupQ.loading || (cls !== null && rosterQ.loading) || marksQ.loading;
  const retry = () => { period.retry(); examsQ.retry(); papersQ.retry(); setupQ.retry(); rosterQ.retry(); marksQ.retry(); };

  return (
    <>
      <PageHead
        back={back}
        eyebrow={period.year ? `Academic reports · ${period.year.label}` : "Academic reports"}
        title="Class results sheet"
        blurb="One published exam for a class: each learner's mark in every subject, with total, mean, grade and class position, in merit order."
        actions={
          <ReportActions
            spec={spec}
            schoolName={tenant.name}
            fileParts={[tenant.name, term?.label, cls?.name, exam?.name, "class results"]}
            numbered={false}
          />
        }
      />

      <div className="grid gap-4 px-7 py-6">
        {error && <SectionError boxed what="load the results" error={error} onRetry={retry} />}

        {!error && period.year !== null && (
          <div className="flex flex-wrap items-end gap-x-5 gap-y-3 text-[12.5px]">
            <ReportPeriodPicker period={period} stacked />
            {published.length > 0 && (
              <div className="w-[220px]">
                <SelectField id="cr-exam" label="Exam" value={exam?.id ?? ""} onChange={(e) => { setPickedExamId(e.target.value); setPickedClassId(null); }} options={published.map((e) => ({ value: e.id, label: e.name }))} />
              </div>
            )}
            {classes.length > 0 && (
              <div className="w-[220px]">
                <SelectField id="cr-class" label="Class" value={cls?.id ?? ""} onChange={(e) => setPickedClassId(e.target.value)} options={classes.map((c) => ({ value: c.id, label: c.name }))} />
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

        {!error && !loading && period.year === null && (
          <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px] leading-relaxed">
            The school has no academic year yet, so there are no results to list. Start a term under{" "}
            <Link to={`/s/${tenant.slug}/admin/settings`} className="font-semibold text-forest hover:underline">School settings</Link> first.
          </p>
        )}

        {!error && !loading && period.year !== null && term === null && (
          <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px]">{period.year.label} has no terms yet.</p>
        )}

        {!error && !loading && term !== null && published.length === 0 && (
          <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px] leading-relaxed">
            No exam has been published for {term.label} yet. Teachers publish a class and subject from their Gradebook; the sheet appears once a paper is out.
          </p>
        )}

        {!error && !loading && exam !== null && classes.length === 0 && (
          <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px]">No class has a published paper for {exam.name} yet.</p>
        )}

        {!error && !loading && cls !== null && scheme === null && (
          <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px] leading-relaxed">
            {cls.name} is not in the school's class list, so its grading scale is not known and the sheet is not drawn. Pick another class.
          </p>
        )}

        {!error && !loading && input !== null && spec === null && (
          <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px] leading-relaxed">
            {input.learners.length === 0 ? `${cls?.name} has no learners on its roll.` : `No subject of ${exam?.name} is published for ${cls?.name} yet.`}
          </p>
        )}

        {!error && !loading && spec !== null && sheet !== null && (
          <>
            <p className="text-[13px]">
              {spec.subtitle}: {sheet.ranked} of {input?.learners.length} learners have a mark in {sheet.subjects.length} {sheet.subjects.length === 1 ? "subject" : "subjects"}.
              {sheet.classMean !== null && <> Class mean {sheet.classMean}.</>}
            </p>
            <ReportTable
              spec={spec}
              rowKey={(r) => r.learnerId}
              minWidth={`${260 + sheet.subjects.length * 56}px`}
              empty={{ title: "Nothing to list", body: "No learner has a mark yet." }}
            />
            {spec.note && <p className="text-[12px] leading-relaxed text-ink-muted">{spec.note}</p>}
          </>
        )}
      </div>
    </>
  );
}
