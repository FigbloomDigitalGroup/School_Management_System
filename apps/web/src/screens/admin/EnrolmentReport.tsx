import { useMemo } from "react";
import { useNavigate } from "react-router-dom";
import { PageHead } from "../../components/ConsoleShell";
import { ReportActions } from "../../components/report/ReportActions";
import { ReportTable } from "../../components/report/ReportTable";
import { Button } from "../../components/ui/Button";
import { SectionError } from "../../components/ui/SectionError";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useTenantSession } from "../../lib/sessionContext";
import { enrolmentSpec } from "./EnrolmentReportView";
import { useClassesOverviewQuery, usePeopleRosterQuery } from "./PeopleReportData";

/**
 * Enrolment summary (admin/enrolment-report): learners on the roll by year group and by class, split by gender and by day or boarder, with
 * totals. It counts the People roster against the Classes screen's classes of this year; it lists no names. The logic is in EnrolmentReportView.ts.
 * The API decides who may read, and its refusal is shown as said.
 */
export function EnrolmentReport() {
  const navigate = useNavigate();
  const { tenant } = useTenantSession();
  const rosterQ = usePeopleRosterQuery(tenant.id);
  const classesQ = useClassesOverviewQuery(tenant.id);

  const error = rosterQ.error ?? classesQ.error;
  const spec = useMemo(
    () => (rosterQ.data && classesQ.data ? enrolmentSpec(classesQ.data.classes, rosterQ.data.students) : null),
    [rosterQ.data, classesQ.data],
  );

  return (
    <>
      <PageHead
        eyebrow="People"
        title="Enrolment summary"
        blurb="How many learners are on the roll, by year group and by class, split by gender and by day or boarder."
        actions={
          <>
            <Button onClick={() => navigate(`/s/${tenant.slug}/admin/reports`)}>All reports</Button>
            <ReportActions spec={spec} schoolName={tenant.name} fileParts={[tenant.name, "enrolment summary"]} csvGroupLabel="Table" />
          </>
        }
      />
      <div className="grid gap-4 px-7 py-6">
        {error && <SectionError boxed what="load the enrolment" error={error} onRetry={() => { rosterQ.retry(); classesQ.retry(); }} />}
        {!error && (rosterQ.loading || classesQ.loading) && <TableSkeleton rows={8} />}
        {!error && spec && (
          <>
            {spec.subtitle && <p className="text-[13px]">{spec.subtitle}.</p>}
            <ReportTable
              spec={spec}
              rowKey={(_r, gi, ri) => `${gi}-${ri}`}
              minWidth="520px"
              empty={{ title: "No learners yet", body: "Add or import learners under Students & staff and their numbers will be counted here." }}
            />
            {spec.note && <p className="text-[12px] leading-relaxed text-ink-muted">{spec.note}</p>}
          </>
        )}
      </div>
    </>
  );
}
