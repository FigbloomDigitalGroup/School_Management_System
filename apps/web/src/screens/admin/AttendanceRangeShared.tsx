import { useMemo, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import { today, type PercentageMode } from "@figbloom/shared";
import { ReportPeriodPicker, useReportPeriod, type ReportPeriod } from "../../components/report/ReportPeriod";
import { SelectField, TextField } from "../../components/ui/Field";
import { useTenantSession } from "../../lib/sessionContext";
import {
  classNameOf, defaultRange, learnerRows, rangeProblem, sortClasses, type AttendanceDirectory, type DirClass, type LearnerRow,
} from "./AttendanceReportCore";
import { useAttendanceDirectory, useAttendanceRange, type RangeData } from "./attendanceReportData";

/**
 * What "Attendance by class" and "Low attendance" have in common: the term and dates picked (the current term to today to begin with), an optional
 * class, the one read of the registers for those dates (one cache entry, so the second report on the same dates reads nothing) and the learner rows
 * made from it (learnerRows). The two pages differ only in how they lay those rows out.
 */

export interface RangeReportState {
  tenantName: string;
  todayText: string;
  period: ReportPeriod;
  directory: AttendanceDirectory | null;
  from: string;
  to: string;
  /** Why the dates cannot be read (empty, backwards, over a year), or null. */
  problem: string | null;
  classOptions: DirClass[];
  /** The class picked, or null for every class. */
  classId: string | null;
  classLabel: string | null;
  data: RangeData | null;
  rows: LearnerRow[] | null;
  mode: PercentageMode;
  error: Error | null;
  loading: boolean;
  retry: () => void;
  setFrom: (value: string) => void;
  setTo: (value: string) => void;
  setClassId: (value: string) => void;
}

export function useRangeReport(scope: string): RangeReportState {
  const { tenant } = useTenantSession();
  const todayText = today(tenant.timezone);
  const period = useReportPeriod(tenant.id, scope);
  const dir = useAttendanceDirectory(tenant.id);

  // the dates follow the term until the person types others; a different term goes back to its own dates
  const termKey = period.term?.id ?? "none";
  const [custom, setCustom] = useState<{ termKey: string; from: string; to: string } | null>(null);
  const [searchParams] = useSearchParams();
  const [pickedClass, setPickedClass] = useState(() => searchParams.get("class") ?? "");
  const defaults = useMemo(
    () => defaultRange(period.term ? { startsOn: period.term.starts_on, endsOn: period.term.ends_on } : null, todayText),
    [period.term, todayText],
  );
  const active = custom !== null && custom.termKey === termKey ? custom : null;
  const from = active?.from ?? defaults.from;
  const to = active?.to ?? defaults.to;
  const problem = rangeProblem(from, to);

  const year = period.year;
  const classOptions = useMemo(
    () => sortClasses((dir.data?.classes ?? []).filter((c) => year !== null && c.academicYearId === year.id && (!year.is_current || c.active))),
    [dir.data, year],
  );
  const classId = classOptions.some((c) => c.id === pickedClass) ? pickedClass : null;

  const range = useAttendanceRange(tenant.id, !period.loading && !problem ? { from, to, classId } : null);
  const mode: PercentageMode = range.data?.settings.settings.percentage_mode ?? "session";
  const rows = useMemo(
    () =>
      dir.data && range.data
        ? learnerRows({ entries: range.data.entries, signOuts: range.data.signOuts.days, mode, directory: dir.data, classId, yearId: year?.id ?? null })
        : null,
    [dir.data, range.data, mode, classId, year],
  );

  return {
    tenantName: tenant.name,
    todayText,
    period,
    directory: dir.data,
    from,
    to,
    problem,
    classOptions,
    classId,
    classLabel: classId !== null && dir.data ? classNameOf(dir.data, classId) : null,
    data: range.data,
    rows,
    mode,
    error: period.error ?? dir.error ?? range.error,
    loading: period.loading || dir.loading || (!problem && range.loading),
    retry: () => { period.retry(); dir.retry(); range.retry(); },
    setFrom: (value) => setCustom({ termKey, from: value, to }),
    setTo: (value) => setCustom({ termKey, from, to: value }),
    setClassId: setPickedClass,
  };
}

/** The term, the two dates and the class; anything else a report needs (the threshold) goes in as children. */
export function RangeFilters({ s, idPrefix, children }: { s: RangeReportState; idPrefix: string; children?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-end gap-x-5 gap-y-3">
      <ReportPeriodPicker period={s.period} stacked />
      <div className="w-40">
        <TextField id={`${idPrefix}-from`} label="From" type="date" value={s.from} max={s.todayText} onChange={(e) => s.setFrom(e.target.value)} />
      </div>
      <div className="w-40">
        <TextField id={`${idPrefix}-to`} label="To" type="date" value={s.to} max={s.todayText} onChange={(e) => s.setTo(e.target.value)} />
      </div>
      <div className="w-[190px]">
        <SelectField
          id={`${idPrefix}-class`}
          label="Class"
          value={s.classId ?? ""}
          onChange={(e) => s.setClassId(e.target.value)}
          options={[{ value: "", label: "All classes" }, ...s.classOptions.map((c) => ({ value: c.id, label: c.name }))]}
        />
      </div>
      {children}
    </div>
  );
}

/** What could not be read with this person's access, said above the table (the printed sheet carries the same words in its note). */
export function RangeNotices({ s }: { s: RangeReportState }) {
  const lines: string[] = [];
  if (s.data && !s.data.signOuts.readable) {
    lines.push("Early sign-outs could not be read with your access, so an afternoon absence of a learner who left early is counted as an absence.");
  }
  if (s.data && !s.data.settings.readable) {
    lines.push("The school's attendance setting could not be read with your access, so attendance is counted by session, the usual way.");
  }
  if (s.directory && !s.directory.learnersReadable) lines.push("Learner names are not shown: your access does not include the learner list.");
  if (lines.length === 0) return null;
  return (
    <div role="note" className="grid gap-1 rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-4 py-3 text-[12.5px] leading-relaxed text-warn-ink">
      {lines.map((l) => <p key={l}>{l}</p>)}
    </div>
  );
}
