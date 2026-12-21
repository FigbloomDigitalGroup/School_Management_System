import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { listVisits } from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { ReportActions } from "../../components/report/ReportActions";
import { ReportTable } from "../../components/report/ReportTable";
import { Button } from "../../components/ui/Button";
import { SectionError } from "../../components/ui/SectionError";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import { peopleReportKey } from "./PeopleReportData";
import { dateInputValue, defaultRange, rangeBounds, rangeProblem, visitorsSpec } from "./VisitorsReportView";

const DATE_INPUT = "rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-[13px]";

/**
 * Visitors log (admin/visitors-report): everyone recorded at the gate or reception between two days (the last seven by default), a table for each
 * day, with Print and CSV. It reads the visits the Visitors screen reads, from the end of the range back to its start (every page, none cut). The
 * phone, ID number and number plate the Visitors screen shows can be left off the sheet. The logic is in VisitorsReportView.ts; the API decides who
 * may read visits, and its refusal is shown as said.
 */
export function VisitorsReport() {
  const navigate = useNavigate();
  const { tenant } = useTenantSession();
  const [range, setRange] = useState(() => defaultRange());
  const [includeContact, setIncludeContact] = useState(true);
  const problem = rangeProblem(range.from, range.to);
  const bounds = useMemo(() => (problem === null ? rangeBounds(range.from, range.to) : null), [problem, range.from, range.to]);

  const q = useQuery(
    bounds ? peopleReportKey(tenant.id, "visits", range.from, range.to) : null,
    () => listVisits(tenant.id, bounds!.since, bounds!.until),
    { staleTime: 15_000 },
  );
  const spec = useMemo(() => (q.data && bounds ? visitorsSpec(q.data, range.from, range.to, includeContact) : null), [q.data, bounds, range.from, range.to, includeContact]);
  const today = dateInputValue(new Date());

  return (
    <>
      <PageHead
        eyebrow="Gate & reception"
        title="Visitors log"
        blurb="Everyone recorded at the gate or reception between two days, a table for each day."
        actions={
          <>
            <Button onClick={() => navigate(`/s/${tenant.slug}/admin/reports`)}>All reports</Button>
            <ReportActions spec={spec} schoolName={tenant.name} fileParts={[tenant.name, "visitors log", range.from, range.to]} csvGroupLabel="Day" />
          </>
        }
      />
      <div className="grid gap-4 px-7 py-6">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-[12.5px]">
          <label className="flex items-center gap-2">
            <span className="font-semibold">From</span>
            <input type="date" value={range.from} max={today} onChange={(e) => setRange((r) => ({ ...r, from: e.target.value }))} className={DATE_INPUT} />
          </label>
          <label className="flex items-center gap-2">
            <span className="font-semibold">To</span>
            <input type="date" value={range.to} max={today} onChange={(e) => setRange((r) => ({ ...r, to: e.target.value }))} className={DATE_INPUT} />
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={includeContact} onChange={(e) => setIncludeContact(e.target.checked)} style={{ accentColor: "#17402A" }} />
            <span>Include phone, ID number and number plate</span>
          </label>
        </div>

        {problem && <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px]">{problem}</p>}
        {!problem && q.error && <SectionError boxed what="load the visitors" error={q.error} onRetry={q.retry} />}
        {!problem && !q.error && q.loading && <TableSkeleton rows={6} />}

        {!problem && !q.error && spec && (
          <>
            {spec.subtitle && <p className="text-[13px]">{spec.subtitle}.</p>}
            <ReportTable
              spec={spec}
              rowKey={(_r, gi, ri) => `${gi}-${ri}`}
              minWidth={includeContact ? "960px" : "700px"}
              empty={{ title: "No visitors in these days", body: "The gate and reception record everyone who comes in. Pick a wider range to look further back." }}
            />
            {spec.note && <p className="text-[12px] leading-relaxed text-ink-muted">{spec.note}</p>}
          </>
        )}
      </div>
    </>
  );
}
