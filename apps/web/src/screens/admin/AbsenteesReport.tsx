import { useMemo, useState } from "react";
import { AFTERNOON_STARTS, schoolClock, today } from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { ReportActions } from "../../components/report/ReportActions";
import { ReportTable } from "../../components/report/ReportTable";
import { TextField } from "../../components/ui/Field";
import { SectionError } from "../../components/ui/SectionError";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useTenantSession } from "../../lib/sessionContext";
import { absenteeReport, absenteeSummaryText } from "./AbsenteesReportView";
import { dateWords, isDateText } from "./AttendanceReportCore";
import { useAttendanceDay, useAttendanceDirectory } from "./attendanceReportData";
import { useReportsBack } from "../../components/report/reportsBack";

/**
 * Daily absentee list (admin/attendance-absentees, API build): for one date (today to begin with), the learners marked absent, late or excused in
 * the morning and the afternoon register, by class, so the office can call the families; then the classes whose register was not taken. Print and
 * download are the same list. What is listed and how it reads is AbsenteesReportView.ts. Reading the registers needs the Attendance area (or a
 * teacher's own classes); the API decides, and its refusal is shown as said.
 */
export function AbsenteesReport() {
  const back = useReportsBack();
  const { tenant } = useTenantSession();
  const todayText = today(tenant.timezone);
  const [date, setDate] = useState(todayText);
  const valid = isDateText(date);

  const dir = useAttendanceDirectory(tenant.id);
  const day = useAttendanceDay(tenant.id, valid ? date : null);
  const error = dir.error ?? day.error;
  const loading = dir.loading || (valid && day.loading);

  const afternoonDue = date < todayText || (date === todayText && schoolClock(tenant.timezone) >= AFTERNOON_STARTS);
  const report = useMemo(
    () =>
      valid && dir.data && day.data
        ? absenteeReport({
            date,
            entries: day.data.entries,
            signOuts: day.data.signOuts.days,
            directory: dir.data,
            afternoonEnabled: day.data.settings.settings.afternoon_enabled,
            afternoonDue,
          })
        : null,
    [valid, dir.data, day.data, date, afternoonDue],
  );

  return (
    <>
      <PageHead
        back={back}
        eyebrow="Attendance"
        title="Daily absentee list"
        blurb="Who was absent, late or excused on a day, by class, for calling the families. Registers not taken are listed at the end."
        actions={<ReportActions spec={report?.spec ?? null} schoolName={tenant.name} fileParts={[tenant.name, "absentees", date]} csvGroupLabel="Class" />}
      />

      <div className="grid gap-4 px-7 py-6">
        <div className="w-48">
          <TextField id="absentees-date" label="Date" type="date" value={date} max={todayText} onChange={(e) => setDate(e.target.value)} />
        </div>

        {error && <SectionError boxed what="load the registers" error={error} onRetry={() => { dir.retry(); day.retry(); }} />}

        {!error && !valid && <p role="note" className="text-[13px] text-ink-muted">Pick a date.</p>}

        {!error && valid && loading && <TableSkeleton rows={6} />}

        {!error && report && day.data && (
          <>
            {!day.data.signOuts.readable && (
              <p role="note" className="rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-4 py-3 text-[12.5px] leading-relaxed text-warn-ink">
                Early sign-outs could not be read with your access, so an afternoon absence of a learner who left early is listed as an absence.
              </p>
            )}
            {!dir.data?.learnersReadable && (
              <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[12.5px] leading-relaxed">
                Learner names are not shown: your access does not include the learner list.
              </p>
            )}

            {report.noRegisters ? (
              <div className="rounded-lg border border-line bg-white px-5 py-8 text-center">
                <p className="text-[13.5px] font-semibold">No register was taken on {dateWords(date)}.</p>
                <p className="mt-1 text-[12.5px] text-ink-muted">It may not have been a school day, or no class has marked a register yet.</p>
              </div>
            ) : (
              <>
                <p className="text-[13px]">
                  <span className="font-semibold">{dateWords(date)}.</span>{" "}
                  {report.nobodyAway
                    ? "Nobody was marked absent, late or excused."
                    : `${report.summary.learners.toLocaleString()} ${report.summary.learners === 1 ? "learner" : "learners"} listed. ${absenteeSummaryText(report.summary)}`}
                  {report.summary.classesNotTaken > 0 && ` ${report.summary.classesNotTaken} ${report.summary.classesNotTaken === 1 ? "class has" : "classes have"} not taken a register that is due.`}
                </p>
                <ReportTable
                  spec={report.spec}
                  rowKey={(_row, gi, ri) => `${gi}-${ri}`}
                  empty={{ title: "Nobody was marked absent, late or excused.", body: "Every class that took a register has everyone present." }}
                />
                <p className="text-[12px] leading-relaxed text-ink-muted">{report.spec.note}</p>
              </>
            )}
          </>
        )}
      </div>
    </>
  );
}
