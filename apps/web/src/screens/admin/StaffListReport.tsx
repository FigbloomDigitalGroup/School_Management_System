import { useMemo } from "react";
import { useNavigate } from "react-router-dom";
import { roleLabel } from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { ReportActions } from "../../components/report/ReportActions";
import { ReportTable } from "../../components/report/ReportTable";
import { Button } from "../../components/ui/Button";
import { SectionError } from "../../components/ui/SectionError";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useTenantSession } from "../../lib/sessionContext";
import { usePeopleRosterQuery } from "./PeopleReportData";
import { staffListSpec } from "./StaffListReportView";

/**
 * Staff list (admin/staff-list-report): the school's current staff by role, each with title, subjects (teachers), email and phone: the columns of
 * the Staff tab of Students & staff, without the login. Print and CSV come from the same list. The logic is in StaffListReportView.ts; the API
 * decides who may read staff, and its refusal is shown as said.
 */
export function StaffListReport() {
  const navigate = useNavigate();
  const { tenant } = useTenantSession();
  const q = usePeopleRosterQuery(tenant.id);
  const teacherLabel = roleLabel(tenant, "teacher");

  const spec = useMemo(
    () => (q.data ? staffListSpec({ staff: q.data.staff, subjects: q.data.subjects, subjectIdsByTeacher: q.data.subjectIdsByTeacher, teacherLabel }) : null),
    [q.data, teacherLabel],
  );

  return (
    <>
      <PageHead
        eyebrow="People"
        title="Staff list"
        blurb="Everyone on the staff now, by role: title, subjects, email and phone."
        actions={
          <>
            <Button onClick={() => navigate(`/s/${tenant.slug}/admin/reports`)}>All reports</Button>
            <ReportActions spec={spec} schoolName={tenant.name} fileParts={[tenant.name, "staff list"]} csvGroupLabel="Role" />
          </>
        }
      />
      <div className="grid gap-4 px-7 py-6">
        {q.error && <SectionError boxed what="load the staff" error={q.error} onRetry={q.retry} />}
        {!q.error && q.loading && <TableSkeleton rows={8} />}
        {!q.error && spec && (
          <>
            {spec.subtitle && <p className="text-[13px]">{spec.subtitle}.</p>}
            <ReportTable
              spec={spec}
              rowKey={(_r, gi, ri) => `${gi}-${ri}`}
              minWidth="720px"
              empty={{ title: "No staff yet", body: "Add the school's teachers, drivers and other staff under Students & staff and they will be listed here." }}
            />
            {spec.note && <p className="text-[12px] leading-relaxed text-ink-muted">{spec.note}</p>}
          </>
        )}
      </div>
    </>
  );
}
