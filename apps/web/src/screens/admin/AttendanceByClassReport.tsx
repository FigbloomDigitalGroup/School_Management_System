import { useMemo } from "react";
import { PageHead } from "../../components/ConsoleShell";
import { ReportActions } from "../../components/report/ReportActions";
import { ReportTable } from "../../components/report/ReportTable";
import { StatRow } from "../../components/ui/StatCard";
import { SectionError } from "../../components/ui/SectionError";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { percentText } from "./AttendanceReportCore";
import { attendanceByClassSpec, plainCount, sumRows } from "./AttendanceByClassReportView";
import { RangeFilters, RangeNotices, useRangeReport } from "./AttendanceRangeShared";
import { useReportsBack } from "../../components/report/reportsBack";

/**
 * Attendance by class (admin/attendance-by-class, API build): for the dates picked (the current term up to today to begin with) and, if wanted,
 * one class: each learner's days or sessions present, late, absent and excused, how many were counted and the attendance percentage, with a line
 * of totals for each class and one for the school. Counted the way the school's attendance setting says (by session or by day), the same function
 * the dashboard and the report cards use. Print and download are the same table. The registers are read a day at a time (the API has no date
 * range), so a long range takes a moment. Reading them needs the Attendance area (or a teacher's own classes); the API decides.
 */
export function AttendanceByClassReport() {
  const back = useReportsBack();
  const s = useRangeReport("attendance-by-class");
  const spec = useMemo(
    () =>
      s.rows && s.directory && s.data
        ? attendanceByClassSpec({ rows: s.rows, directory: s.directory, mode: s.mode, from: s.from, to: s.to, classLabel: s.classLabel, signOutsReadable: s.data.signOuts.readable })
        : null,
    [s.rows, s.directory, s.data, s.mode, s.from, s.to, s.classLabel],
  );
  const total = useMemo(() => (s.rows ? sumRows(s.rows) : null), [s.rows]);
  const ready = !s.error && !s.problem && !s.loading && spec !== null;

  return (
    <>
      <PageHead
        back={back}
        eyebrow="Attendance"
        title="Attendance by class"
        blurb="Each learner's days present, late, absent and excused over the dates you pick, with the attendance percentage, by class."
        actions={
          <ReportActions
            spec={ready ? spec : null}
            schoolName={s.tenantName}
            fileParts={[s.tenantName, "attendance by class", s.from, s.to, s.classLabel]}
            csvGroupLabel="Class"
          />
        }
      />

      <div className="grid gap-4 px-7 py-6">
        <RangeFilters s={s} idPrefix="by-class" />

        {s.error && <SectionError boxed what="load the attendance" error={s.error} onRetry={s.retry} />}
        {!s.error && s.problem && <p role="note" className="text-[13px] text-ink-muted">{s.problem}</p>}
        {!s.error && !s.problem && s.loading && (
          <>
            <TableSkeleton rows={6} />
            <p className="text-[12px] text-ink-muted">Reading the registers day by day. A long range takes a little while.</p>
          </>
        )}

        {ready && s.rows && total && (
          <>
            <RangeNotices s={s} />
            {s.rows.length === 0 || total.counted === 0 ? (
              <p className="text-[13px]">
                {s.rows.length === 0 ? "No learners to show for these dates." : `${plainCount(s.rows.length, "learner", "learners")}. Nothing was counted in these dates.`}
              </p>
            ) : (
              <StatRow
                stats={[
                  {
                    label: "Attendance",
                    value: percentText(total.here, total.counted),
                    sub: `${total.counted.toLocaleString()} ${s.mode === "day" ? "days" : "sessions"} counted${s.classLabel ? ` · ${s.classLabel}` : ""}`,
                  },
                  { label: "Learners", value: s.rows.length.toLocaleString(), sub: s.classLabel ?? "every class" },
                  { label: "Absent", value: total.absent.toLocaleString(), sub: `${s.mode === "day" ? "days" : "sessions"} · excused ${total.excused.toLocaleString()}` },
                  { label: "Late", value: total.late.toLocaleString(), sub: `${s.mode === "day" ? "days" : "sessions"}, counted as here` },
                ]}
              />
            )}
            <ReportTable
              spec={spec}
              minWidth="720px"
              rowKey={(row, gi) => `${gi}-${row.learnerId}`}
              empty={{ title: "No register entries in these dates.", body: "Pick other dates, or check that the classes have taken their registers." }}
            />
            <p className="text-[12px] leading-relaxed text-ink-muted">{spec.note}</p>
          </>
        )}
      </div>
    </>
  );
}
