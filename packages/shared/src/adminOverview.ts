import {
  apiFetchClassAttendanceDetail, apiFetchClassRegister, apiFetchLatestRegisters, apiFetchOverviewBasics, apiFetchOverviewRegisters, apiFetchRegisterDays,
  apiRemindClassTeacher,
} from "./api/adminOverviewApi";
import { apiFetchTermReport } from "./api/reportsApi";
import { today } from "./attendance";
import { type AttendanceSettings, type PercentageMode } from "./attendanceSession";
import { type EarlySignOut, type EarlySignOutCollector } from "./earlySignOut";
import { type GradingSchemeId } from "./gradingSchemes";
import type { AttendanceMark, ClassGroup, Exam, Term } from "./types";

/**
 * What the school's admin console opens on: the overview a principal reads at 07:30 (is the school running today,
 * is anything on fire) and each class's register. It was inline in the web's Dashboard, AttendanceDetail and
 * AreasHome; it lives here so the phone's admin console says the same things, the same way.
 */

/** What term_fee_totals() returns: the term's invoices added up in the database (the API cannot be read past 1,000 rows). */
export interface FeeTotals {
  billed: number;
  paid: number;
  invoices: number;
  nothing_paid: number;
  part_paid: number;
  full_paid: number;
  owing: number;
}
export const NO_FEES: FeeTotals = { billed: 0, paid: 0, invoices: 0, nothing_paid: 0, part_paid: 0, full_paid: 0, owing: 0 };

export type OverviewClass = Pick<ClassGroup, "id" | "name" | "class_teacher_id">;

export interface SchoolOverview {
  term: Term | null;
  classes: OverviewClass[];
  studentsByClass: Map<string, number>;
  activeStudents: number;
  staffCount: number;
  fees: FeeTotals;
  /**
   * The day the registers above are from. Asked for "today": today in the school's time zone, always (FIG-1401). Otherwise the newest day any
   * class took a register this term (not always today), or null when none has.
   */
  attendanceDate: string | null;
  presentByClass: Map<string, number>;
  lateByClass: Map<string, number>;
  absentByClass: Map<string, number>;
  submittedClasses: Set<string>;
}

/** Which day an overview's registers are from. */
export type OverviewDay = "today" | "latest";

export interface OverviewBasics {
  term: Term | null;
  classes: OverviewClass[];
  /** Every active learner and the class they are in. */
  students: { id: string; class_id: string }[];
  staffCount: number;
  fees: FeeTotals;
}

/**
 * What every overview opens with: the current term, the school's classes, its active learners, how many school admins and
 * teachers it has, and the term's fee totals. (The admin Dashboard on the web and fetchSchoolOverview both start here.)
 * A failed read of the term, the classes, the learners or the staff reads as nothing; a failed read of the fee totals throws.
 */
export async function fetchOverviewBasics(tenantId: string): Promise<OverviewBasics> {
  return apiFetchOverviewBasics(tenantId);



}

/**
 * The overview for a full admin: the current term, every class's register, fee totals, headcounts.
 *
 * `day` is which register day it reads. "latest" (the default, and what the phone shows, with a note that names the day when it is not today)
 * is the newest day any class took a register. "today" is today in the school's time zone whether or not any class has taken one yet, so
 * a class that has not taken today's register reads as Not taken instead of the overview showing an earlier day as today (FIG-1401).
 */
export async function fetchSchoolOverview(tenantId: string, day: OverviewDay = "latest"): Promise<SchoolOverview> {
  const { term, classes, students, staffCount, fees } = await fetchOverviewBasics(tenantId);
  const termId = term?.id ?? null;

  const studentsByClass = new Map<string, number>();
  for (const s of students) studentsByClass.set(s.class_id, (studentsByClass.get(s.class_id) ?? 0) + 1);

  const attendanceDate: string | null = null;
  const presentByClass = new Map<string, number>();
  const lateByClass = new Map<string, number>();
  const absentByClass = new Map<string, number>();
  const submittedClasses = new Set<string>();

  const registers = termId ? await apiFetchOverviewRegisters(tenantId, termId, day, new Set(students.map((s) => s.id))) : null;
  return {
    term,
    classes,
    studentsByClass,
    activeStudents: students.length,
    staffCount,
    fees,
    attendanceDate: registers?.attendanceDate ?? null,
    presentByClass: registers?.presentByClass ?? presentByClass,
    lateByClass: registers?.lateByClass ?? lateByClass,
    absentByClass: registers?.absentByClass ?? absentByClass,
    submittedClasses: registers?.submittedClasses ?? submittedClasses,
  };


}

/** The share of learners in the classes that took a register who were here (late counts as here); null when none has. */
export function overviewAttendanceRate(o: SchoolOverview): number | null {
  if (o.submittedClasses.size === 0) return null;
  const here = [...o.presentByClass.values()].reduce((a, b) => a + b, 0);
  const onRoll = [...o.submittedClasses].reduce((a, id) => a + (o.studentsByClass.get(id) ?? 0), 0);
  return Math.round((here / Math.max(onRoll, 1)) * 100);
}

/** What share of this term's billing has been paid, as a whole percentage. */
export function feeCollectedPct(fees: FeeTotals): number {
  return fees.billed > 0 ? Math.round((fees.paid / fees.billed) * 100) : 0;
}

/** The classes that have not taken the register for the overview's day. */
export function classesWithoutRegister(o: SchoolOverview): OverviewClass[] {
  return o.classes.filter((c) => !o.submittedClasses.has(c.id));
}

/** "Needs you": what a principal has to act on, most pressing first. */
export function needsYou(o: SchoolOverview): { title: string; body: string }[] {
  const missing = classesWithoutRegister(o);
  const owing = o.fees.owing;
  return [
    ...(missing.length > 0
      ? [{
          title: `${missing.length} class${missing.length === 1 ? "" : "es"} ${missing.length === 1 ? "has" : "have"} not taken attendance`,
          body: `${missing.map((c) => c.name).join(", ") || "No classes"}${o.attendanceDate ? ` for ${o.attendanceDate}` : ""}.`,
        }]
      : []),
    ...(owing > 0
      ? [{
          title: `${o.term ? o.term.name + " fee" : "Fee"} balances are outstanding`,
          body: `${owing} learner${owing === 1 ? " still owes" : "s still owe"} a balance this term.`,
        }]
      : []),
  ];
}

/** An in-app note to a class's teacher that its register has not been taken yet. Throws the database's message when it fails. */
export async function remindClassTeacher(tenantId: string, authorId: string, cls: Pick<OverviewClass, "name" | "class_teacher_id">): Promise<void> {
  return apiRemindClassTeacher(tenantId, cls);
}

export interface RosterMark { id: string; name: string; admissionNo: string; mark: AttendanceMark }

/** One class's register for a day: every active learner with their mark (no mark on file reads as present, as the register does). */
export async function fetchClassRegister(classId: string, date: string): Promise<RosterMark[]> {
  return apiFetchClassRegister(classId, date);

}

/** The learners who were not here and on time: late arrivals, absences and excusals (those marked present are left off). */
export function awayFromRegister(rows: readonly RosterMark[]): RosterMark[] {
  return rows.filter((r) => r.mark !== "present");
}

export interface LatestRegisters {
  date: string | null;
  classes: Pick<ClassGroup, "id" | "name">[];
  learners: Map<string, number>;
  present: Map<string, number>;
  taken: Set<string>;
}

/** Every class's most recent register, for someone who holds the attendance area but is not a full admin. */
export async function fetchLatestRegisters(tenantId: string): Promise<LatestRegisters> {
  return apiFetchLatestRegisters(tenantId);

}

/**
 * Which day a register is for, in words: "today" and "yesterday" when it is, else "Wed 4 Nov". The date is the school's
 * own day (YYYY-MM-DD), compared with today in the school's time zone, never shifted by the phone's.
 */
export function registerDayLabel(date: string, now: Date = new Date(), timeZone?: string): string {
  const todayIso = today(timeZone, now);
  if (date === todayIso) return "today";
  const yesterday = new Date(Date.parse(`${todayIso}T00:00:00Z`) - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  if (date === yesterday) return "yesterday";
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return date;
  return parsed.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).replace(",", "");
}

// ---------------------------------------------------------------- the web admin console's registers and term report (FIG-1899)

export interface RegisterDays {
  classes: Pick<ClassGroup, "id" | "name">[];
  /** The newest day any class took the morning register; null when none has. */
  latestMorning: string | null;
  /** The newest day any class took an afternoon register; null when none has, and when that read fails (it must not hide the morning figures). */
  latestAfternoon: string | null;
  settings: AttendanceSettings;
}

/** Every class, the newest day each register was taken on, and the school's attendance settings: what the "latest registers" list opens with. */
export async function fetchRegisterDays(tenantId: string): Promise<RegisterDays> {
  return apiFetchRegisterDays(tenantId);
}

/** `mark` is the morning register; `pmMark` the afternoon one (null when no afternoon register is shown or none was taken). */
export interface ClassAttendanceRow { id: string; name: string; admissionNo: string; mark: AttendanceMark; pmMark: AttendanceMark | null }

export interface ClassAttendanceDetail {
  rows: ClassAttendanceRow[];
  /** The afternoon column is shown while the school takes an afternoon register, or the class has one for this date (it stays visible once turned off). */
  showPm: boolean;
  pmTaken: boolean;
  classTeacherId: string | null;
  signOuts: EarlySignOut[];
  details: Map<string, EarlySignOutCollector>;
}

/**
 * One class's registers for one day, with the class teacher and who left early: what the admin's "who wasn't here" window shows. A learner with no
 * mark on file reads as present. A failed read of the afternoon register, of the sign-outs or of their collectors must not hide the morning register,
 * so those read as nothing; the other reads throw the database's message.
 */
export async function fetchClassAttendanceDetail(classId: string, date: string, tenantId: string): Promise<ClassAttendanceDetail> {
  return apiFetchClassAttendanceDetail(classId, date, tenantId);

  // A failed read of the sign-outs must not hide the register: the register is what this window is for.
}

export interface TermReport {
  term: Term | null;
  /** How the school counts attendance: one unit per register entry ("session") or per learner-day ("day"). term_class_figures() uses the same mode. */
  percentageMode: PercentageMode;
  classes: Pick<ClassGroup, "id" | "name" | "form_level" | "level">[];
  attendanceByClass: Map<string, { present: number; total: number }>;
  attendanceOverall: { present: number; total: number };
  feeByClass: Map<string, { billed: number; paid: number }>;
  feeOverall: { billed: number; paid: number };
  latestExam: Exam | null;
  meanByClass: Map<string, { mean: number; marked: number; roster: number; scheme: GradingSchemeId }>;
}

/**
 * The current term looked back over, class by class: attendance, fee collection and the mean of the latest published exam. `country` picks each
 * class's grading scheme. The figures are added up in the database (term_class_figures): the API answers at most 1,000 rows and says nothing when it
 * stops, so a term's register entries, invoices and marks cannot be read here and summed (FIG-1438, FIG-1402, FIG-1439). A failed read of the term, the
 * classes or the latest exam reads as nothing; a failed read of the figures throws the database's message.
 */
export async function fetchTermReport(tenantId: string, country: string): Promise<TermReport> {
  return apiFetchTermReport(tenantId, country);




}
