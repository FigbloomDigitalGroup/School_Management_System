import { yearGroupKey, yearLabel, yearSortKey, type ClassLevel } from "@figbloom/shared";
import type { ReportColumn, ReportGroup, ReportSpec } from "../../lib/reportOutput";
import { NO_CLASS_HEADING } from "./ClassListReportView";

/**
 * Enrolment summary: how many learners are on the roll, by year group and by class, split by gender and by day or boarder, with totals. It counts
 * the same roster the People screen shows (the learners not archived) against the school's classes of this year; a learner placed in no class
 * is counted on a "No class" row so the totals always add up to the roll. It lists no names. Pure: see EnrolmentReportView.test.ts.
 */

export interface EnrolmentClass { id: string; name: string; level: ClassLevel; form_level: number }
export interface EnrolmentLearner { class_id: string | null; gender: "male" | "female" | null; boarding: boolean }

export interface EnrolmentRow {
  label: string;
  male: number;
  female: number;
  notSet: number;
  day: number;
  boarders: number;
  total: number;
}

const blank = (label: string): EnrolmentRow => ({ label, male: 0, female: 0, notSet: 0, day: 0, boarders: 0, total: 0 });

function add(row: EnrolmentRow, l: EnrolmentLearner): void {
  if (l.gender === "male") row.male += 1;
  else if (l.gender === "female") row.female += 1;
  else row.notSet += 1;
  if (l.boarding) row.boarders += 1;
  else row.day += 1;
  row.total += 1;
}

function sum(label: string, rows: readonly EnrolmentRow[]): EnrolmentRow {
  const out = blank(label);
  for (const r of rows) {
    out.male += r.male; out.female += r.female; out.notSet += r.notSet; out.day += r.day; out.boarders += r.boarders; out.total += r.total;
  }
  return out;
}

const n = (v: number) => v.toLocaleString("en-US");

/** The rows by class (the school's class order, then "No class" when some learner is in none) and by year group (youngest first). */
export function enrolmentRows(classes: readonly EnrolmentClass[], learners: readonly EnrolmentLearner[]): { byClass: EnrolmentRow[]; byYear: EnrolmentRow[] } {
  const classRow = new Map(classes.map((c) => [c.id, blank(c.name)]));
  const loose = blank(NO_CLASS_HEADING);
  const yearRow = new Map<string, { sort: number; row: EnrolmentRow }>();
  for (const c of classes) {
    const key = yearGroupKey(c.level, c.form_level);
    if (!yearRow.has(key)) yearRow.set(key, { sort: yearSortKey(c.level, c.form_level), row: blank(yearLabel(c.level, c.form_level)) });
  }
  const yearOfClass = new Map(classes.map((c) => [c.id, yearRow.get(yearGroupKey(c.level, c.form_level))!.row]));
  for (const l of learners) {
    const cls = l.class_id === null ? undefined : classRow.get(l.class_id);
    if (cls) {
      add(cls, l);
      add(yearOfClass.get(l.class_id as string)!, l);
    } else {
      add(loose, l);
    }
  }
  const byClass = classes.map((c) => classRow.get(c.id)!);
  const byYear = [...yearRow.values()].sort((a, b) => a.sort - b.sort).map((y) => y.row);
  if (loose.total > 0) { byClass.push(loose); byYear.push({ ...loose }); }
  return { byClass, byYear };
}

/** The report's spec; no groups when the roll is empty (the page says so). The "Gender not set" column appears only when some learner has none. */
export function enrolmentSpec(classes: readonly EnrolmentClass[], learners: readonly EnrolmentLearner[]): ReportSpec<EnrolmentRow> {
  const showNotSet = learners.some((l) => l.gender === null);
  const columns: ReportColumn<EnrolmentRow>[] = [
    { key: "label", header: "Year group / class", text: (r) => r.label },
    { key: "male", header: "Male", align: "right", text: (r) => n(r.male) },
    { key: "female", header: "Female", align: "right", text: (r) => n(r.female) },
    ...(showNotSet ? [{ key: "notSet", header: "Gender not set", align: "right" as const, text: (r: EnrolmentRow) => n(r.notSet) }] : []),
    { key: "day", header: "Day", align: "right", text: (r) => n(r.day) },
    { key: "boarders", header: "Boarders", align: "right", text: (r) => n(r.boarders) },
    { key: "total", header: "Total", align: "right", text: (r) => n(r.total) },
  ];
  const note = "Learners on the roll, by the class they are in this year. Archived learners are not counted.";
  if (learners.length === 0) return { title: "Enrolment summary", columns, groups: [], note };
  const { byClass, byYear } = enrolmentRows(classes, learners);
  const closing = (label: string, rows: EnrolmentRow[]): string[] => {
    const t = sum(label, rows);
    return columns.map((c) => c.text(t));
  };
  const groups: ReportGroup<EnrolmentRow>[] = [
    { heading: "By year group", rows: byYear, totals: closing("All year groups", byYear) },
    { heading: "By class", rows: byClass, totals: closing("All classes", byClass) },
  ];
  return {
    title: "Enrolment summary",
    subtitle: `${n(learners.length)} ${learners.length === 1 ? "learner" : "learners"} on the roll`,
    columns,
    groups,
    note,
  };
}
