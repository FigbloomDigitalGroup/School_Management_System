import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { LEAVE_STATUS_LABEL, fetchAllLeaveRequests, type LeaveStatus } from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { ReportActions } from "../../components/report/ReportActions";
import { ReportTable } from "../../components/report/ReportTable";
import { Button } from "../../components/ui/Button";
import { SectionError } from "../../components/ui/SectionError";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import { leaveRegisterSpec, type LeaveStatusFilter } from "./LeaveRegisterReportView";
import { peopleReportKey } from "./PeopleReportData";
import { rangeProblem } from "./VisitorsReportView";

const INPUT = "rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-[13px]";
const STATUSES: LeaveStatus[] = ["approved", "pending", "rejected", "cancelled"];

/** The calendar year as the report's first range: the school year runs from 1 January to 31 December. */
function thisYear(now = new Date()): { from: string; to: string } {
  return { from: `${now.getFullYear()}-01-01`, to: `${now.getFullYear()}-12-31` };
}

/**
 * Leave register (admin/leave-report): the staff leave requests that fall in a range of days (this calendar year by default), of every status or
 * one, oldest first, with Print and CSV. It reads every leave request the Leave screen reads. The leave data has no type of leave, so the register
 * shows the reason the member of staff gave. The logic is in LeaveRegisterReportView.ts; the API decides who may read leave, and its refusal is
 * shown as said.
 */
export function LeaveRegisterReport() {
  const navigate = useNavigate();
  const { tenant } = useTenantSession();
  const [range, setRange] = useState(() => thisYear());
  const [status, setStatus] = useState<LeaveStatusFilter>("all");
  const problem = rangeProblem(range.from, range.to);

  const q = useQuery(peopleReportKey(tenant.id, "leave"), () => fetchAllLeaveRequests(tenant.id), { staleTime: 15_000 });
  const spec = useMemo(() => (q.data && problem === null ? leaveRegisterSpec(q.data, range.from, range.to, status) : null), [q.data, problem, range.from, range.to, status]);

  return (
    <>
      <PageHead
        eyebrow="Staff"
        title="Leave register"
        blurb="Staff leave requests in a range of days: who, which dates, how many days, why, and whether it was approved."
        actions={
          <>
            <Button onClick={() => navigate(`/s/${tenant.slug}/admin/reports`)}>All reports</Button>
            <ReportActions spec={spec} schoolName={tenant.name} fileParts={[tenant.name, "leave register", range.from, range.to, status === "all" ? "" : status]} />
          </>
        }
      />
      <div className="grid gap-4 px-7 py-6">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-[12.5px]">
          <label className="flex items-center gap-2">
            <span className="font-semibold">From</span>
            <input type="date" value={range.from} onChange={(e) => setRange((r) => ({ ...r, from: e.target.value }))} className={INPUT} />
          </label>
          <label className="flex items-center gap-2">
            <span className="font-semibold">To</span>
            <input type="date" value={range.to} onChange={(e) => setRange((r) => ({ ...r, to: e.target.value }))} className={INPUT} />
          </label>
          <label className="flex items-center gap-2">
            <span className="font-semibold">Status</span>
            <select value={status} onChange={(e) => setStatus(e.target.value as LeaveStatusFilter)} className={INPUT}>
              <option value="all">All statuses</option>
              {STATUSES.map((s) => <option key={s} value={s}>{LEAVE_STATUS_LABEL[s]}</option>)}
            </select>
          </label>
        </div>

        {problem && <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px]">{problem}</p>}
        {q.error && <SectionError boxed what="load the leave requests" error={q.error} onRetry={q.retry} />}
        {!q.error && q.loading && <TableSkeleton rows={6} />}

        {!problem && !q.error && spec && (
          <>
            {spec.subtitle && <p className="text-[13px]">{spec.subtitle}.</p>}
            <ReportTable
              spec={spec}
              rowKey={(_r, gi, ri) => `${gi}-${ri}`}
              minWidth="720px"
              empty={{ title: "No leave in these days", body: "Leave requests from teachers and staff appear here. Pick a wider range or another status to look further." }}
            />
            {spec.note && <p className="text-[12px] leading-relaxed text-ink-muted">{spec.note}</p>}
          </>
        )}
      </div>
    </>
  );
}
