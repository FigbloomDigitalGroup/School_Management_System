import { countAttendance, type AttendanceMark, type PercentageMode, type SessionEntry, type SignOutDay } from "@figbloom/shared";

/**
 * What the three attendance reports (daily absentees, attendance by class, low attendance) share: the shapes of the people and classes they
 * read, date arithmetic for a range, and the one place where a learner's attendance over a range is worked out. Pure (no fetching), so it is
 * tested without a browser. Nothing here decides what counts as attendance: that is `countAttendance` in @figbloom/shared (the same function the
 * dashboard, the report cards and the term report use, whose twin is the API's `/attendance-counted`), which follows the school's own setting
 * (by session or by day) and leaves out an afternoon absence of a learner who was signed out early.
 */

// ---------------------------------------------------------------- the school's people and classes, as the reports read them

export interface DirClass { id: string; name: string; formLevel: number | null; academicYearId: string; active: boolean }
export interface DirLearner { id: string; name: string; admissionNo: string }
export interface DirMembership { learnerId: string; classId: string }
export interface DirTerm { id: string; academicYearId: string; label: string; startsOn: string; endsOn: string }
export interface DirYear { id: string; isCurrent: boolean }

/**
 * Everything the reports need to put names to register rows. A list the API refused to this person (an attendance reader may not be allowed
 * the learner list, the People area) is empty and its `...Readable` flag is false, so a page can say why a name is missing instead of
 * showing a blank.
 */
export interface AttendanceDirectory {
  classes: DirClass[];
  classesReadable: boolean;
  learners: DirLearner[];
  learnersReadable: boolean;
  /** The learners' current class memberships. */
  memberships: DirMembership[];
  membershipsReadable: boolean;
  years: DirYear[];
  terms: DirTerm[];
}

export const NAME_HIDDEN = "Learner (name not shown to you)";
export const NAME_UNKNOWN = "Former learner";
export const CLASS_UNKNOWN = "Other class";

// ---------------------------------------------------------------- dates ("YYYY-MM-DD" text, school-local; no time zones involved)

/** A real calendar date written YYYY-MM-DD (not 2026-02-30). */
export function isDateText(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

export function addDays(value: string, days: number): string {
  const [y, m, d] = value.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** Every date from `from` to `to`, both included. Empty when `to` is before `from`. */
export function eachDay(from: string, to: string): string[] {
  const out: string[] = [];
  for (let day = from; day <= to; day = addDays(day, 1)) out.push(day);
  return out;
}

/** The longest range a report reads: it reads the registers one day at a time. */
export const MAX_RANGE_DAYS = 366;

/** Why a pair of dates cannot be reported on, in words for the page; null when they can. */
export function rangeProblem(from: string, to: string): string | null {
  if (!isDateText(from) || !isDateText(to)) return "Pick a start date and an end date.";
  if (to < from) return "The end date is before the start date.";
  if (eachDay(from, to).length > MAX_RANGE_DAYS) return `Pick a range of at most ${MAX_RANGE_DAYS} days (a year).`;
  return null;
}

/** "Monday, 22 December 2026" (the day name makes a printed list easy to file by date). */
export function dateWords(value: string): string {
  if (!isDateText(value)) return value;
  const [y, m, d] = value.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

/** "12 Jan 2026". */
export function shortDateWords(value: string): string {
  if (!isDateText(value)) return value;
  const [y, m, d] = value.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

/** The term's start up to today, or up to the term's end when it is over; just the first day while the term has not started. No term: the 90 days to today. */
export function defaultRange(term: Pick<DirTerm, "startsOn" | "endsOn"> | null, todayText: string): { from: string; to: string } {
  if (!term) return { from: addDays(todayText, -89), to: todayText };
  if (todayText < term.startsOn) return { from: term.startsOn, to: term.startsOn };
  return { from: term.startsOn, to: todayText > term.endsOn ? term.endsOn : todayText };
}

/** The term a date falls in, if any. */
export function termOfDate<T extends Pick<DirTerm, "startsOn" | "endsOn">>(terms: readonly T[], date: string): T | null {
  return terms.find((t) => t.startsOn <= date && date <= t.endsOn) ?? null;
}

// ---------------------------------------------------------------- classes

/** Year group first (a class with none last), then name with numbers in their natural order ("Grade 2" before "Grade 10"). */
export function sortClasses<T extends Pick<DirClass, "name" | "formLevel">>(classes: readonly T[]): T[] {
  return [...classes].sort((a, b) => {
    const la = a.formLevel ?? Number.POSITIVE_INFINITY;
    const lb = b.formLevel ?? Number.POSITIVE_INFINITY;
    if (la !== lb) return la < lb ? -1 : 1;
    return a.name.localeCompare(b.name, "en", { numeric: true });
  });
}

/**
 * The classes that had a register to take on a date: those of the academic year of the term the date falls in (only the active ones, when that
 * is the current year). A date outside every term has none, so no class is ever reported as "not taken" on a Sunday or in the holidays.
 */
export function classesOnDate(dir: Pick<AttendanceDirectory, "classes" | "terms" | "years">, date: string): DirClass[] {
  const term = termOfDate(dir.terms, date);
  if (!term) return [];
  const current = dir.years.find((y) => y.id === term.academicYearId)?.isCurrent ?? false;
  return sortClasses(dir.classes.filter((c) => c.academicYearId === term.academicYearId && (!current || c.active)));
}

/**
 * The classes nobody is on the roll of, for a date, as far as the rolls can tell: a class with no learners has no register to take, so a report
 * must not call it "not taken". The memberships read are today's, so they say nothing about a year that is over (its classes are all left out of
 * the answer), and nothing at all when they could not be read. Only the current year's classes can be named.
 */
export function classIdsWithNoRoll(dir: Pick<AttendanceDirectory, "classes" | "memberships" | "membershipsReadable" | "terms" | "years">, date: string): Set<string> {
  const term = termOfDate(dir.terms, date);
  const current = term ? (dir.years.find((y) => y.id === term.academicYearId)?.isCurrent ?? false) : false;
  if (!term || !current || !dir.membershipsReadable) return new Set();
  const withRoll = new Set(dir.memberships.map((m) => m.classId));
  return new Set(dir.classes.filter((c) => c.academicYearId === term.academicYearId && !withRoll.has(c.id)).map((c) => c.id));
}

export function classNameOf(dir: Pick<AttendanceDirectory, "classes">, classId: string | null | undefined): string {
  return dir.classes.find((c) => c.id === classId)?.name ?? CLASS_UNKNOWN;
}

/** A learner's name and admission number, with the honest words when the list was refused or the learner has left the roll. */
export function learnerLabel(dir: Pick<AttendanceDirectory, "learners" | "learnersReadable">, learnerId: string): { name: string; admissionNo: string } {
  const found = dir.learners.find((l) => l.id === learnerId);
  if (found) return { name: found.name, admissionNo: found.admissionNo };
  return { name: dir.learnersReadable ? NAME_UNKNOWN : NAME_HIDDEN, admissionNo: "—" };
}

// ---------------------------------------------------------------- reading in parallel

/**
 * Runs `fn` over `items`, at most `size` at once, and returns the results in the items' order. The first failure stops the rest from being
 * started and is thrown: a report must never be worked out from some of its days.
 */
export async function mapPool<T, R>(items: readonly T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let next = 0;
  let failure: { error: unknown } | null = null;
  const worker = async () => {
    while (failure === null) {
      const i = next++;
      if (i >= items.length) return;
      try {
        out[i] = await fn(items[i] as T);
      } catch (error) {
        if (failure === null) failure = { error };
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(size, 1), items.length) }, worker));
  if (failure !== null) throw (failure as { error: unknown }).error;
  return out;
}

// ---------------------------------------------------------------- a learner's attendance over a range

export interface LearnerFigures {
  learnerId: string;
  /** The class of the learner's latest register entry in the range. */
  classId: string | null;
  /** Counted units: register entries by session, learner-days by day (the school's setting). */
  counted: number;
  /** Counted units where the learner was present or late. */
  here: number;
  present: number;
  late: number;
  absent: number;
  excused: number;
}

/** In day mode a learner-day is shown under the best of its marks. (Whether it is "here" is the school's rule, countAttendance's: present or late.) */
const BEST_MARK_RANK: Record<AttendanceMark, number> = { present: 3, late: 2, excused: 1, absent: 0 };

/**
 * Each learner's figures over the entries given. `counted` and `here` come from `countAttendance` (the school's own counting); the split of the
 * counted units into present / late / absent / excused uses the same exclusion (an afternoon absent or excused entry of a learner signed out
 * early is left out), and always adds up: present + late = here, and the four add up to counted.
 *
 * By session each counted entry is one unit with its own mark. By day each learner-day is one unit, shown under the best of its marks
 * (present, then late, then excused, then absent), so a day on which a learner was present in either register is a present day.
 */
export function learnerFigures(entries: readonly SessionEntry[], mode: PercentageMode, signOuts: readonly SignOutDay[]): Map<string, LearnerFigures> {
  const out = new Map<string, LearnerFigures>();
  const get = (learnerId: string): LearnerFigures => {
    let f = out.get(learnerId);
    if (!f) {
      f = { learnerId, classId: null, counted: 0, here: 0, present: 0, late: 0, absent: 0, excused: 0 };
      out.set(learnerId, f);
    }
    return f;
  };

  for (const u of countAttendance([...entries], mode, [...signOuts])) {
    const f = get(u.student_id);
    f.counted += 1;
    if (u.here) f.here += 1;
  }

  // the same exclusion as countAttendance, to know which entries were counted
  const leftEarly = new Set(signOuts.filter((s) => !s.voided_at).map((s) => `${s.student_id}|${s.taken_on}`));
  const kept = entries.filter((e) => !(e.session === "afternoon" && (e.mark === "absent" || e.mark === "excused") && leftEarly.has(`${e.student_id}|${e.taken_on}`)));

  if (mode === "session") {
    for (const e of kept) get(e.student_id)[e.mark] += 1;
  } else {
    const days = new Map<string, { learnerId: string; mark: AttendanceMark }>();
    for (const e of kept) {
      const key = `${e.student_id}|${e.taken_on}`;
      const seen = days.get(key);
      if (!seen || BEST_MARK_RANK[e.mark] > BEST_MARK_RANK[seen.mark]) days.set(key, { learnerId: e.student_id, mark: e.mark });
    }
    for (const d of days.values()) get(d.learnerId)[d.mark] += 1;
  }

  // the class of each learner's latest entry (the morning's, when both sessions were taken that day)
  const latest = new Map<string, { date: string; morning: boolean }>();
  for (const e of entries) {
    if (!e.class_id) continue;
    const seen = latest.get(e.student_id);
    const morning = e.session === "morning";
    if (!seen || e.taken_on > seen.date || (e.taken_on === seen.date && morning && !seen.morning)) {
      latest.set(e.student_id, { date: e.taken_on, morning });
      get(e.student_id).classId = e.class_id;
    }
  }
  return out;
}

/** Here out of counted, as a percentage to one decimal ("92.3%"); "—" when nothing was counted. */
export function percentText(here: number, counted: number): string {
  if (counted <= 0) return "—";
  return `${(Math.round((here * 1000) / counted) / 10).toFixed(1)}%`;
}

// ---------------------------------------------------------------- one row per learner (reports 2 and 3 are made from these)

export interface LearnerRow extends LearnerFigures {
  className: string;
  admissionNo: string;
  name: string;
}

export interface LearnerRowsInput {
  entries: readonly SessionEntry[];
  signOuts: readonly SignOutDay[];
  mode: PercentageMode;
  directory: AttendanceDirectory;
  /** Only this class (the entries were read for it already; the zero-entry learners are filtered here). */
  classId: string | null;
  /** The academic year of the period: only the learners on a class roll of that year are listed when they have no entries at all. */
  yearId: string | null;
}

/**
 * A row for every learner with register entries in the range, and one for each learner on a roll of the period's year who has none (so a
 * learner nobody marked shows as "no entries" instead of vanishing). A learner with no entries has nothing counted and no percentage.
 * Sorted by name.
 */
export function learnerRows(input: LearnerRowsInput): LearnerRow[] {
  const { directory, classId } = input;
  const entries = classId ? input.entries.filter((e) => e.class_id === classId) : input.entries;
  const figures = learnerFigures(entries, input.mode, input.signOuts);
  const rows: LearnerRow[] = [];
  for (const f of figures.values()) {
    const who = learnerLabel(directory, f.learnerId);
    rows.push({ ...f, className: classNameOf(directory, f.classId), admissionNo: who.admissionNo, name: who.name });
  }
  if (directory.membershipsReadable && directory.classesReadable) {
    const classById = new Map(directory.classes.map((c) => [c.id, c]));
    for (const m of directory.memberships) {
      if (figures.has(m.learnerId)) continue;
      const cls = classById.get(m.classId);
      if (!cls) continue;
      if (classId && m.classId !== classId) continue;
      if (input.yearId && cls.academicYearId !== input.yearId) continue;
      const who = learnerLabel(directory, m.learnerId);
      rows.push({
        learnerId: m.learnerId, classId: m.classId, counted: 0, here: 0, present: 0, late: 0, absent: 0, excused: 0,
        className: cls.name, admissionNo: who.admissionNo, name: who.name,
      });
    }
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }) || a.admissionNo.localeCompare(b.admissionNo, "en", { numeric: true }));
}

/** The words for what is counted: sessions or days. */
export function unitWord(mode: PercentageMode, plural = true): string {
  if (mode === "day") return plural ? "days" : "day";
  return plural ? "sessions" : "session";
}

/** The sentence under a report saying how its figures are counted, in the school's own setting. */
export function countingNote(mode: PercentageMode): string {
  const early = "An afternoon absence of a learner who was signed out early is left out.";
  if (mode === "day") {
    return `Counted by day, the way this school's attendance setting says: a day counts once, as present if the learner was present or late in either register. ${early} A day is shown under the best of its marks (present, then late, then excused, then absent). Attendance is the days present or late out of the days counted.`;
  }
  return `Counted by session, the way this school's attendance setting says: each register entry (morning or afternoon) is one session. ${early} Attendance is the sessions present or late out of the sessions counted.`;
}
