import type { PercentageMode } from "@figbloom/shared";
import type { ReportColumn, ReportSpec } from "../../lib/reportOutput";
import { countingNote, type LearnerRow } from "./AttendanceReportCore";
import { figureColumns, plainCount, rangeWords, readingNotes } from "./AttendanceByClassReportView";

/**
 * The low attendance list: the learners whose attendance over the dates picked is below a threshold the person types, lowest first. Pure. It is
 * made from the same learner rows as "Attendance by class" (learnerRows in AttendanceReportCore.ts), so the two reports can never give a learner
 * different figures. The threshold is a box on the page with a stated default (90); it is not a stored school policy.
 */

/** What the box holds when the page opens. */
export const DEFAULT_THRESHOLD_TEXT = "90";

/** The threshold typed, as a number from 1 to 100 (decimals allowed); null when it is not one, so the page asks again instead of guessing. */
export function parseThreshold(text: string): number | null {
  const t = text.trim().replace(/%$/, "").trim();
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(t)) return null;
  const n = Number(t);
  return n >= 1 && n <= 100 ? n : null;
}

export const thresholdWords = (threshold: number) => `${Number.isInteger(threshold) ? threshold : threshold.toFixed(2).replace(/0$/, "")}%`;

/** Below the threshold on the exact figure (89.6% is below 90 even though it shows as 89.6, not 90), and never for a learner with nothing counted. */
export function isBelow(r: Pick<LearnerRow, "here" | "counted">, threshold: number): boolean {
  // here/counted*100 < threshold, without the rounding of a division
  return r.counted > 0 && r.here * 100 < threshold * r.counted;
}

/** Lowest attendance first; the same attendance, the learner with more absences first, then by name. */
export function compareLowest(a: LearnerRow, b: LearnerRow): number {
  const byRate = a.here * b.counted - b.here * a.counted;
  if (byRate !== 0) return byRate < 0 ? -1 : 1;
  return b.absent - a.absent || a.name.localeCompare(b.name, "en", { numeric: true });
}

export interface LowAttendanceOptions {
  rows: readonly LearnerRow[];
  threshold: number;
  mode: PercentageMode;
  from: string;
  to: string;
  /** The class picked, or null for every class. */
  classLabel: string | null;
  signOutsReadable: boolean;
  namesReadable: boolean;
}

export interface LowAttendanceReport {
  spec: ReportSpec<LearnerRow>;
  /** Learners below the threshold. */
  listed: number;
  /** Learners with something counted (the ones the threshold was applied to). */
  checked: number;
  /** Learners with no register entries at all in the dates: not listed, as they have no percentage. */
  noEntries: number;
}

export function lowAttendanceReport(o: LowAttendanceOptions): LowAttendanceReport {
  const checked = o.rows.filter((r) => r.counted > 0);
  const low = checked.filter((r) => isBelow(r, o.threshold)).sort(compareLowest);
  const noEntries = o.rows.length - checked.length;
  const columns: ReportColumn<LearnerRow>[] = [
    { key: "adm", header: "Admission no", text: (r) => r.admissionNo },
    { key: "name", header: "Learner", text: (r) => r.name },
    { key: "class", header: "Class", text: (r) => r.className },
    ...figureColumns(o.mode),
  ];
  const notes = [
    `Learners whose attendance over these dates is below ${thresholdWords(o.threshold)}, lowest first. ${plainCount(checked.length, "learner was", "learners were")} checked.`,
    noEntries > 0 ? `${plainCount(noEntries, "learner has", "learners have")} no register entries in these dates, so no percentage, and ${noEntries === 1 ? "is" : "are"} not listed.` : "",
    countingNote(o.mode),
    ...readingNotes({ signOutsReadable: o.signOutsReadable, namesReadable: o.namesReadable }),
  ].filter((n) => n !== "");
  return {
    spec: {
      title: "Low attendance",
      subtitle: [rangeWords(o.from, o.to), o.classLabel ?? "all classes", `below ${thresholdWords(o.threshold)}`].join(" · "),
      columns,
      groups: [{ rows: low, totals: columns.map((_, i) => (i === 1 ? plainCount(low.length, "learner", "learners") : "")) }],
      note: notes.join(" "),
    },
    listed: low.length,
    checked: checked.length,
    noEntries,
  };
}
