import { MARK_LABEL, type AttendanceMark, type SessionEntry, type SignOutDay } from "@figbloom/shared";
import type { ReportColumn, ReportGroup, ReportSpec } from "../../lib/reportOutput";
import { CLASS_UNKNOWN, classIdsWithNoRoll, classNameOf, classesOnDate, dateWords, learnerLabel, sortClasses, type AttendanceDirectory } from "./AttendanceReportCore";

/**
 * The daily absentee list as one spec (screen table, printed sheet and CSV all draw from it). For one date: every learner marked absent, late or
 * excused in the morning or the afternoon register, by class, with the two marks side by side; then the classes whose register was not taken.
 * Pure: it only arranges what was read, and decides nothing about what counts as attendance.
 *
 * Three readings worth knowing (all but the empty-class one are the school's own, in countAttendance):
 *  - An afternoon absent or excused mark of a learner signed out early that day is not an absence ("Left early"): the learner is not listed for it.
 *  - A class with nobody on its roll (and no register for the date) is not looked for: it has nothing to take. That is only known for the current year.
 *  - A class is "not taken" for a session when it has no entries at all for the date in that register. Only classes of the year of the term the
 *    date falls in are looked for, and nothing is listed as not taken when no class took a register that day (a Sunday, the holidays).
 */

export interface AbsenteeRow {
  admissionNo: string;
  name: string;
  morning: string;
  afternoon: string;
  note: string;
}

export interface AbsenteeInput {
  date: string;
  entries: readonly SessionEntry[];
  signOuts: readonly SignOutDay[];
  directory: AttendanceDirectory;
  /** The school takes an afternoon register (its attendance setting). */
  afternoonEnabled: boolean;
  /** The afternoon register is due: a day before today, or today once the school's afternoon has begun. Until then it is not called "not taken". */
  afternoonDue: boolean;
}

export interface SessionCounts { absent: number; late: number; excused: number }

export interface AbsenteeSummary {
  /** Learners listed. */
  learners: number;
  morning: SessionCounts;
  /** Null when the report has no afternoon column. */
  afternoon: SessionCounts | null;
  /** Classes whose register (either one that is due) was not taken. */
  classesNotTaken: number;
}

export interface AbsenteeReport {
  spec: ReportSpec<AbsenteeRow>;
  summary: AbsenteeSummary;
  showAfternoon: boolean;
  /** No register at all was taken for the date. */
  noRegisters: boolean;
  /** Registers were taken and nobody was marked absent, late or excused. */
  nobodyAway: boolean;
}

export const NOT_TAKEN = "Not taken";
export const NO_MARK = "No mark";
export const LEFT_EARLY = "Left early";
export const NOT_DUE = "Not due yet";

const plural = (n: number, one: string, many: string) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
const away = (m: AttendanceMark | undefined) => m !== undefined && m !== "present";

interface LearnerDay { learnerId: string; classId: string | null; am?: AttendanceMark; pm?: AttendanceMark; classFromMorning: boolean }

export function absenteeReport(input: AbsenteeInput): AbsenteeReport {
  const { date, directory } = input;
  const dayEntries = input.entries.filter((e) => e.taken_on === date);
  const showAfternoon = input.afternoonEnabled || dayEntries.some((e) => e.session === "afternoon");
  const leftEarly = new Set(input.signOuts.filter((s) => !s.voided_at && s.taken_on === date).map((s) => s.student_id));

  // which registers each class took
  const taken = new Map<string, { am: boolean; pm: boolean }>();
  for (const e of dayEntries) {
    if (!e.class_id) continue;
    const t = taken.get(e.class_id) ?? { am: false, pm: false };
    if (e.session === "morning") t.am = true;
    else t.pm = true;
    taken.set(e.class_id, t);
  }

  // one line per learner: the two marks and the class
  const learners = new Map<string, LearnerDay>();
  for (const e of dayEntries) {
    let l = learners.get(e.student_id);
    if (!l) {
      l = { learnerId: e.student_id, classId: e.class_id ?? null, classFromMorning: e.session === "morning" };
      learners.set(e.student_id, l);
    }
    if (e.session === "morning") {
      l.am = e.mark;
      if (!l.classFromMorning) { l.classId = e.class_id ?? l.classId; l.classFromMorning = true; }
    } else {
      l.pm = e.mark;
    }
  }

  const earlyAbsence = (l: LearnerDay) => l.pm !== undefined && (l.pm === "absent" || l.pm === "excused") && leftEarly.has(l.learnerId);
  const morning: SessionCounts = { absent: 0, late: 0, excused: 0 };
  const afternoon: SessionCounts = { absent: 0, late: 0, excused: 0 };

  const byClass = new Map<string, { classId: string | null; rows: AbsenteeRow[] }>();
  for (const l of learners.values()) {
    const early = earlyAbsence(l);
    const pmAway = showAfternoon && away(l.pm) && !early;
    const amAway = away(l.am);
    if (!amAway && !pmAway) continue;
    const t = l.classId ? taken.get(l.classId) : undefined;
    const who = learnerLabel(directory, l.learnerId);
    const morningText = l.am ? MARK_LABEL[l.am] : t?.am ? NO_MARK : NOT_TAKEN;
    const afternoonText = l.pm ? (early ? LEFT_EARLY : MARK_LABEL[l.pm]) : t?.pm ? NO_MARK : NOT_TAKEN;
    if (amAway && l.am && l.am !== "present") morning[l.am] += 1;
    if (pmAway && l.pm && l.pm !== "present") afternoon[l.pm] += 1;
    const className = classNameOf(directory, l.classId);
    const group = byClass.get(className) ?? { classId: l.classId, rows: [] };
    group.rows.push({
      admissionNo: who.admissionNo,
      name: who.name,
      morning: morningText,
      afternoon: afternoonText,
      note: leftEarly.has(l.learnerId) && !early ? "Signed out early" : "",
    });
    byClass.set(className, group);
  }

  // classes in their usual order, those the directory does not know last
  const order = new Map(sortClasses(directory.classes).map((c, i) => [c.id, i]));
  const classGroups = [...byClass.entries()].sort(([an, a], [bn, b]) => {
    const ia = a.classId !== null ? (order.get(a.classId) ?? Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER;
    const ib = b.classId !== null ? (order.get(b.classId) ?? Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER;
    return ia - ib || an.localeCompare(bn, "en", { numeric: true });
  });

  const columns: ReportColumn<AbsenteeRow>[] = [
    { key: "adm", header: "Admission no", text: (r) => r.admissionNo },
    { key: "name", header: "Learner", text: (r) => r.name },
    { key: "am", header: showAfternoon ? "Morning" : "Status", text: (r) => r.morning },
    ...(showAfternoon ? [{ key: "pm", header: "Afternoon", text: (r: AbsenteeRow) => r.afternoon }] : []),
    { key: "note", header: "Note", text: (r) => r.note },
  ];
  const totalsLine = (second: string): string[] => columns.map((_, i) => (i === 1 ? second : ""));

  const groups: ReportGroup<AbsenteeRow>[] = classGroups.map(([className, g]) => {
    const rows = [...g.rows].sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));
    return { heading: className || CLASS_UNKNOWN, rows, totals: totalsLine(plural(rows.length, "learner", "learners")) };
  });

  // the registers not taken (only when some class did take one: otherwise it was not a school day, or nothing was entered yet)
  const noRegisters = dayEntries.length === 0;
  const notTakenRows: AbsenteeRow[] = [];
  if (!noRegisters) {
    const noRoll = classIdsWithNoRoll(directory, date);
    for (const c of classesOnDate(directory, date)) {
      const t = taken.get(c.id) ?? { am: false, pm: false };
      if (noRoll.has(c.id) && !t.am && !t.pm) continue;   // nobody is in the class and it took no register: there was nothing to take
      const pmMissing = showAfternoon && input.afternoonDue && !t.pm;
      if (t.am && !pmMissing) continue;
      notTakenRows.push({
        admissionNo: "",
        name: `${c.name} — whole class`,
        morning: t.am ? "Taken" : NOT_TAKEN,
        afternoon: t.pm ? "Taken" : input.afternoonDue ? NOT_TAKEN : NOT_DUE,
        note: "",
      });
    }
  }
  if (notTakenRows.length > 0) {
    groups.push({ heading: "Registers not taken", rows: notTakenRows, totals: totalsLine(plural(notTakenRows.length, "class", "classes")) });
  }

  const listed = classGroups.reduce((n, [, g]) => n + g.rows.length, 0);
  const summary: AbsenteeSummary = {
    learners: listed,
    morning,
    afternoon: showAfternoon ? afternoon : null,
    classesNotTaken: notTakenRows.length,
  };

  const subtitleParts = [dateWords(date)];
  if (noRegisters) subtitleParts.push("no register was taken");
  else {
    subtitleParts.push(`${plural(listed, "learner", "learners")} listed`);
    if (notTakenRows.length > 0) subtitleParts.push(`${plural(notTakenRows.length, "class register", "class registers")} not taken`);
  }
  const notes = [
    "Learners marked present in every register taken are not listed. An afternoon absence of a learner who was signed out early is not counted: it shows as “Left early”.",
    "“Not taken” means the class has no entries in that register for the date.",
  ];
  if (!directory.learnersReadable) notes.push("Learner names are not shown because your access does not include the learner list.");

  return {
    spec: { title: "Daily absentee list", subtitle: subtitleParts.join(" · "), columns, groups, note: notes.join(" "), rowNoun: ["learner", "learners"] },
    summary,
    showAfternoon,
    noRegisters,
    nobodyAway: !noRegisters && listed === 0,
  };
}

/** The line above the table on screen: how many are away, by register. */
export function absenteeSummaryText(s: AbsenteeSummary): string {
  const part = (label: string, c: SessionCounts) => {
    const bits = [c.absent > 0 ? `${c.absent} absent` : "", c.late > 0 ? `${c.late} late` : "", c.excused > 0 ? `${c.excused} excused` : ""].filter(Boolean);
    return bits.length > 0 ? `${label}: ${bits.join(", ")}` : "";
  };
  return [part("Morning", s.morning), s.afternoon ? part("Afternoon", s.afternoon) : ""].filter(Boolean).join(" · ");
}
