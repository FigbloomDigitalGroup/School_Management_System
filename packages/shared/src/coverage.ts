import { today } from "./attendance";
import { NotOnApiError } from "./capabilities";
import { WEEKDAYS } from "./timetable";
import type { Weekday } from "./types";

/**
 * Phase 3 of the timetable/HR feature: cross-references approved leave
 * against the timetable. Only subject-linked periods can be checked (that's
 * the only way we know who's assigned to a period at all — see Phase 1), so
 * an unlinked period (Games, Library, Class meeting) is never flagged, same
 * as it was never attributed to a teacher in the first place.
 *
 * The timetable itself has no concrete dates (it's a recurring weekly
 * template — "Tue" means every Tuesday, not one specific Tuesday), so
 * cross-referencing leave against it only makes sense against THIS week's
 * actual dates. A leave request for Friday, checked on a Tuesday, needs
 * Friday's real calendar date to compare against — not just "today".
 */

export type WeekDates = Record<Weekday, string>;

/**
 * This week's Mon-Fri as YYYY-MM-DD, anchored on today in the school's own time zone (or the moment passed in). It used the
 * device's clock and then its UTC date, which put the whole week a day early between midnight and 03:00 in Kenya (UTC+3):
 * Monday's date came out as Sunday's, so the cover list looked at the wrong days. A Saturday or Sunday belongs to the week
 * that has just ended, as it always did.
 */
export function currentWeekDates(now: Date = new Date(), timeZone?: string): WeekDates {
  const [y, m, d] = today(timeZone, now).split("-").map(Number) as [number, number, number];
  const todayUtc = Date.UTC(y, m - 1, d);
  const dow = new Date(todayUtc).getUTCDay(); // 0=Sun..6=Sat
  const mondayOffset = dow === 0 ? -6 : 1 - dow;

  const out = {} as WeekDates;
  WEEKDAYS.forEach((day, i) => {
    out[day] = new Date(todayUtc + (mondayOffset + i) * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  });
  return out;
}

export async function fetchTeachersOnLeaveForDate(tenantId: string, date: string): Promise<Set<string>> {
  throw new NotOnApiError("Cover for teachers on leave");
}

export interface CoverageAssignment {
  coveringTeacherId: string | null; // null = deliberately left as a free period
  coveringTeacherName: string | null;
  assignedAt: string;
}

export interface CoverageItem {
  date: string;
  weekday: Weekday;
  classId: string;
  className: string;
  time: string;
  subjectId: string;
  subjectName: string;
  absentTeacherId: string;
  absentTeacherName: string;
  substitutes: { id: string; name: string }[];
  assignment: CoverageAssignment | null;
}

/** Every period on one weekday/date whose assigned teacher is on approved
 *  leave that day, with substitute candidates drawn from who else
 *  specializes in that subject (teacher_subjects) — never the absent
 *  teacher, never someone also out that day, never someone teaching or
 *  already covering another class at that time. */
export async function fetchCoverageForDate(tenantId: string, weekday: Weekday, date: string): Promise<CoverageItem[]> {
  throw new NotOnApiError("Period coverage");





  // Who is teaching which classes at each time, from this weekday's timetable: a teacher teaching another class then, or already asked to
  // cover another class then, cannot be offered this one (FIG-1434).

}

/** Records the principal's decision for one coverage gap — a specific
 *  substitute, or that the period just runs free (covering=null). Notifies
 *  the new substitute in-app, and tells the one who had it before when it is
 *  taken away or given to someone else (FIG-1434). A teacher who is teaching
 *  another class at that time is refused here as well as left out of the list. */
export async function assignCoverage(input: {
  tenantId: string; assignedBy: string;
  item: Pick<CoverageItem, "date" | "classId" | "className" | "subjectId" | "subjectName" | "time" | "absentTeacherId">;
  coveringTeacherId: string | null;
}): Promise<void> {
  throw new NotOnApiError("Period coverage");




}

/** fetchCoverageForDate for every day of the current week, merged and
 *  ordered by date then time — what the Dashboard's "Needs cover" card and
 *  the Timetable's per-day flag are both built from, so leave requested for
 *  a day later this week shows up now, not only once that day arrives. */
export async function fetchCoverageThisWeek(tenantId: string, timeZone?: string): Promise<CoverageItem[]> {
  throw new NotOnApiError("Period coverage");
}
