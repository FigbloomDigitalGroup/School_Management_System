import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { PageHead } from "../../components/ConsoleShell";
import { ReportActions } from "../../components/report/ReportActions";
import { ReportTable } from "../../components/report/ReportTable";
import { Button } from "../../components/ui/Button";
import { SectionError } from "../../components/ui/SectionError";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useTenantSession } from "../../lib/sessionContext";
import { ALL_CLASSES, NO_CLASS, NO_CLASS_HEADING, classListSpec, learnersWithoutClass } from "./ClassListReportView";
import { usePeopleRosterQuery } from "./PeopleReportData";

/**
 * Class lists (admin/class-list-report): a numbered list of the learners in a class, or every class, one class to a printed page. It reads the
 * roster the People screen reads and lists what that screen shows beside a learner: admission number, name, gender and day or boarder. Print and
 * CSV come from the same list. The logic is in ClassListReportView.ts; the API decides who may read the roster, and says so when it refuses.
 */
export function ClassListReport() {
  const navigate = useNavigate();
  const { tenant } = useTenantSession();
  const q = usePeopleRosterQuery(tenant.id);
  const [pick, setPick] = useState(ALL_CLASSES);

  const classes = useMemo(() => q.data?.classes ?? [], [q.data]);
  const learners = useMemo(() => q.data?.students ?? [], [q.data]);
  const spec = useMemo(() => (q.data ? classListSpec({ classes, learners, pick }) : null), [q.data, classes, learners, pick]);
  const loose = useMemo(() => learnersWithoutClass(classes, learners).length, [classes, learners]);
  const pickLabel = pick === ALL_CLASSES ? "all classes" : pick === NO_CLASS ? NO_CLASS_HEADING : classes.find((c) => c.id === pick)?.name ?? "";

  return (
    <>
      <PageHead
        eyebrow="People"
        title="Class lists"
        blurb="Who is in each class: admission number, name, gender and day or boarder. Print one class, or every class with each on its own page."
        actions={
          <>
            <Button onClick={() => navigate(`/s/${tenant.slug}/admin/reports`)}>All reports</Button>
            <ReportActions spec={spec} schoolName={tenant.name} fileParts={[tenant.name, "class list", pickLabel]} csvGroupLabel="Class" breakBetweenGroups numbered />
          </>
        }
      />
      <div className="grid gap-4 px-7 py-6">
        {q.error && <SectionError boxed what="load the learners" error={q.error} onRetry={q.retry} />}
        {!q.error && q.loading && <TableSkeleton rows={8} />}

        {!q.error && q.data && spec && (
          <>
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-[12.5px]">
              <label className="flex items-center gap-2">
                <span className="font-semibold">Class</span>
                <select value={pick} onChange={(e) => setPick(e.target.value)} className="rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-[13px]">
                  <option value={ALL_CLASSES}>All classes (one per page)</option>
                  {classes.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  {loose > 0 && <option value={NO_CLASS}>{NO_CLASS_HEADING} ({loose.toLocaleString()})</option>}
                </select>
              </label>
              {spec.subtitle && <span className="text-ink-muted">{spec.subtitle}</span>}
            </div>

            {classes.length === 0 && learners.length > 0 && (
              <p role="note" className="rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-4 py-3 text-[12.5px] leading-relaxed text-warn-ink">
                No classes came back, so every learner is listed under {NO_CLASS_HEADING}. If the school has classes, your access may not include reading them.
              </p>
            )}

            <ReportTable
              spec={spec}
              rowKey={(_r, gi, ri) => `${gi}-${ri}`}
              minWidth="520px"
              empty={
                pick === ALL_CLASSES || pick === NO_CLASS
                  ? { title: "No learners yet", body: "Add or import learners under Students & staff and they will be listed here by class." }
                  : { title: "Nobody is in this class", body: "Place learners in it from Students & staff, or pick another class." }
              }
            />

            {spec.note && <p className="text-[12px] leading-relaxed text-ink-muted">{spec.note}</p>}
            <p className="text-[12px] text-ink-muted">
              Learner details are on <Link to={`/s/${tenant.slug}/admin/people`} className="font-semibold text-forest hover:underline">Students & staff</Link>.
            </p>
          </>
        )}
      </div>
    </>
  );
}
