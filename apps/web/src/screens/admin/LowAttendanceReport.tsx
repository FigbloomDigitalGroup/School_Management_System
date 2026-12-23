import { useMemo, useState } from "react";
import { PageHead } from "../../components/ConsoleShell";
import { ReportActions } from "../../components/report/ReportActions";
import { ReportTable } from "../../components/report/ReportTable";
import { TextField } from "../../components/ui/Field";
import { SectionError } from "../../components/ui/SectionError";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { plainCount } from "./AttendanceByClassReportView";
import { RangeFilters, RangeNotices, useRangeReport } from "./AttendanceRangeShared";
import { DEFAULT_THRESHOLD_TEXT, lowAttendanceReport, parseThreshold, thresholdWords } from "./LowAttendanceReportView";
import { useReportsBack } from "../../components/report/reportsBack";

/**
 * Low attendance (admin/attendance-low, API build): the learners whose attendance over the dates picked (the current term up to today to begin
 * with) is below a percentage typed on the page (90 to begin with; it is a box, not a stored school policy), lowest first, with their class and
 * counts. It reads the registers exactly as "Attendance by class" does (the same hook, so the same cache entry) and counts the way the school's
 * attendance setting says. Print and download are the same list. Reading the registers needs the Attendance area (or a teacher's own classes).
 */
export function LowAttendanceReport() {
  const back = useReportsBack();
  const s = useRangeReport("attendance-low");
  const [thresholdText, setThresholdText] = useState(DEFAULT_THRESHOLD_TEXT);
  const threshold = parseThreshold(thresholdText);

  const report = useMemo(
    () =>
      s.rows && s.data && s.directory && threshold !== null
        ? lowAttendanceReport({
            rows: s.rows, threshold, mode: s.mode, from: s.from, to: s.to, classLabel: s.classLabel,
            signOutsReadable: s.data.signOuts.readable, namesReadable: s.directory.learnersReadable,
          })
        : null,
    [s.rows, s.data, s.directory, threshold, s.mode, s.from, s.to, s.classLabel],
  );
  const ready = !s.error && !s.problem && !s.loading && report !== null && threshold !== null;

  return (
    <>
      <PageHead
        back={back}
        eyebrow="Attendance"
        title="Low attendance"
        blurb="The learners whose attendance over the dates you pick is below a percentage you choose, lowest first."
        actions={
          <ReportActions
            spec={ready ? report.spec : null}
            schoolName={s.tenantName}
            fileParts={[s.tenantName, "low attendance", s.from, s.to, s.classLabel, threshold === null ? null : `below ${threshold}`]}
          />
        }
      />

      <div className="grid gap-4 px-7 py-6">
        <RangeFilters s={s} idPrefix="low">
          <div className="w-44">
            <TextField
              id="low-threshold"
              label="Below (%)"
              inputMode="decimal"
              value={thresholdText}
              onChange={(e) => setThresholdText(e.target.value)}
              error={threshold === null ? "A number from 1 to 100" : undefined}
              hint={`Starts at ${DEFAULT_THRESHOLD_TEXT}%`}
            />
          </div>
        </RangeFilters>

        {s.error && <SectionError boxed what="load the attendance" error={s.error} onRetry={s.retry} />}
        {!s.error && s.problem && <p role="note" className="text-[13px] text-ink-muted">{s.problem}</p>}
        {!s.error && !s.problem && s.loading && (
          <>
            <TableSkeleton rows={6} />
            <p className="text-[12px] text-ink-muted">Reading the registers day by day. A long range takes a little while.</p>
          </>
        )}

        {ready && (
          <>
            <RangeNotices s={s} />
            <p className="text-[13px]">
              {report.listed === 0
                ? `Nobody is below ${thresholdWords(threshold)}.`
                : `${plainCount(report.listed, "learner is", "learners are")} below ${thresholdWords(threshold)}.`}{" "}
              {plainCount(report.checked, "learner was", "learners were")} checked
              {report.noEntries > 0 ? `; ${plainCount(report.noEntries, "learner has", "learners have")} no register entries and ${report.noEntries === 1 ? "is" : "are"} not listed` : ""}.
            </p>
            <ReportTable
              spec={report.spec}
              minWidth="760px"
              rowKey={(row) => row.learnerId}
              empty={{
                title: report.checked === 0 ? "No register entries in these dates." : `Nobody is below ${thresholdWords(threshold)}.`,
                body: report.checked === 0 ? "Pick other dates, or check that the classes have taken their registers." : "Try a higher percentage to see who is close.",
              }}
            />
            <p className="text-[12px] leading-relaxed text-ink-muted">{report.spec.note}</p>
          </>
        )}
      </div>
    </>
  );
}
