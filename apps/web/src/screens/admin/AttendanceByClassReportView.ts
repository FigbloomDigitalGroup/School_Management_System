import type { PercentageMode } from "@figbloom/shared";
import type { ReportColumn, ReportGroup, ReportSpec } from "../../lib/reportOutput";
import {
  countingNote, percentText, shortDateWords, sortClasses, unitWord, type AttendanceDirectory, type LearnerRow,
} from "./AttendanceReportCore";

/**
 * Attendance by class for a date range as one spec: every learner with their present, late, absent and excused counts, the number counted and the
 * attendance percentage, grouped by class with a line of totals for each class and one for the school. Pure. The figures come from
 * learnerRows() in AttendanceReportCore.ts (the school's own counting); this file only lays them out. The low attendance list is made from the same
 * rows and the same columns.
 */

/** A learner with nothing counted has no percentage: say so rather than show a dash that could be a missing figure. */
export const NO_ENTRIES = "No entries";

export function rowPercent(r: Pick<LearnerRow, "here" | "counted">): string {
  return r.counted === 0 ? NO_ENTRIES : percentText(r.here, r.counted);
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Present, late, absent, excused, counted and the percentage: the same six columns on both reports. */
export function figureColumns(mode: PercentageMode): ReportColumn<LearnerRow>[] {
  return [
    { key: "present", header: "Present", align: "right", text: (r) => String(r.present) },
    { key: "late", header: "Late", align: "right", text: (r) => String(r.late) },
    { key: "absent", header: "Absent", align: "right", text: (r) => String(r.absent) },
    { key: "excused", header: "Excused", align: "right", text: (r) => String(r.excused) },
    { key: "counted", header: `${capital(unitWord(mode))} counted`, align: "right", text: (r) => String(r.counted) },
    { key: "pct", header: "Attendance", align: "right", text: rowPercent },
  ];
}

export interface RowSums { present: number; late: number; absent: number; excused: number; counted: number; here: number }

export function sumRows(rows: readonly Pick<LearnerRow, "present" | "late" | "absent" | "excused" | "counted" | "here">[]): RowSums {
  const s: RowSums = { present: 0, late: 0, absent: 0, excused: 0, counted: 0, here: 0 };
  for (const r of rows) {
    s.present += r.present;
    s.late += r.late;
    s.absent += r.absent;
    s.excused += r.excused;
    s.counted += r.counted;
    s.here += r.here;
  }
  return s;
}

/** The totals text for the figure columns, in column order (present, late, absent, excused, counted, percentage). */
export function sumsText(s: RowSums): string[] {
  return [String(s.present), String(s.late), String(s.absent), String(s.excused), String(s.counted), s.counted === 0 ? NO_ENTRIES : percentText(s.here, s.counted)];
}

export const plainCount = (n: number, one: string, many: string) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** "12 Jan 2026 to 3 Apr 2026". */
export function rangeWords(from: string, to: string): string {
  return from === to ? shortDateWords(from) : `${shortDateWords(from)} to ${shortDateWords(to)}`;
}

/** What the sheet says about what it could not read, shared by both reports. */
export function readingNotes(opts: { signOutsReadable: boolean; namesReadable: boolean }): string[] {
  const out: string[] = [];
  if (!opts.signOutsReadable) {
    out.push("Early sign-outs could not be read with your access, so an afternoon absence of a learner who was signed out early is counted as an absence here.");
  }
  if (!opts.namesReadable) out.push("Learner names are not shown because your access does not include the learner list.");
  return out;
}

export interface ByClassOptions {
  rows: readonly LearnerRow[];
  directory: AttendanceDirectory;
  mode: PercentageMode;
  from: string;
  to: string;
  /** The class picked, or null for every class. */
  classLabel: string | null;
  signOutsReadable: boolean;
}

export function attendanceByClassSpec(o: ByClassOptions): ReportSpec<LearnerRow> {
  const order = new Map(sortClasses(o.directory.classes).map((c, i) => [c.id, i]));
  const byClass = new Map<string, { index: number; rows: LearnerRow[] }>();
  for (const r of o.rows) {
    const index = r.classId !== null ? (order.get(r.classId) ?? Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER;
    const g = byClass.get(r.className) ?? { index, rows: [] };
    g.index = Math.min(g.index, index);
    g.rows.push(r);
    byClass.set(r.className, g);
  }

  const columns: ReportColumn<LearnerRow>[] = [
    { key: "adm", header: "Admission no", text: (r) => r.admissionNo },
    { key: "name", header: "Learner", text: (r) => r.name },
    ...figureColumns(o.mode),
  ];
  const totalsFor = (rows: readonly LearnerRow[]): string[] => ["", plainCount(rows.length, "learner", "learners"), ...sumsText(sumRows(rows))];

  const groups: ReportGroup<LearnerRow>[] = [...byClass.entries()]
    .sort(([an, a], [bn, b]) => a.index - b.index || an.localeCompare(bn, "en", { numeric: true }))
    .map(([className, g]) => ({ heading: className, rows: g.rows, totals: totalsFor(g.rows) }));

  const noEntries = o.rows.filter((r) => r.counted === 0).length;
  const notes = [
    countingNote(o.mode),
    noEntries > 0 ? `${plainCount(noEntries, "learner has", "learners have")} no register entries in these dates and show “${NO_ENTRIES}”.` : "",
    ...readingNotes({ signOutsReadable: o.signOutsReadable, namesReadable: o.directory.learnersReadable }),
  ].filter((n) => n !== "");

  return {
    title: "Attendance by class",
    rowNoun: ["learner", "learners"],
    subtitle: [rangeWords(o.from, o.to), o.classLabel ?? "all classes"].join(" · "),
    columns,
    groups,
    // one line for the school, only when there is more than one class to add up
    totals: groups.length > 1 ? ["", plainCount(o.rows.length, "learner", "learners"), ...sumsText(sumRows(o.rows))] : undefined,
    note: notes.join(" "),
  };
}
