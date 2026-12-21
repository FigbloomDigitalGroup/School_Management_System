import {
  API_PAGE_LIMIT, DEFAULT_ATTENDANCE_SETTINGS, apiClient, isApiError, listAcademicTerms, listAcademicYears, listAllPages,
  type AttendanceSettings, type SessionEntry, type SignOutDay,
} from "@figbloom/shared";
import { useQuery, type QueryState } from "../../lib/queryCache";
import { eachDay, mapPool, type AttendanceDirectory } from "./AttendanceReportCore";

/**
 * What the attendance reports read from the API, and the hooks that cache it. Not tested (it is the network); every decision about the rows it
 * returns is in AttendanceReportCore.ts and the *ReportView.ts files.
 *
 * Reading rules:
 *  - The list reads come back 200 rows to a page; they are paged to the end (`listAllPages`), never cut.
 *  - `attendance-registers` has no date range, only one day (`takenOn`), so a range is read one day at a time, four days at once. The first
 *    failed day stops the read and the page shows the error: a figure is never worked out from some of the days.
 *  - A read the API refuses to this person (403) is not an error where the report can still be made without it: the directory lists (names,
 *    classes, rolls), the early sign-outs and the settings. The report says what it could not read instead.
 */

const READ_DAYS_AT_ONCE = 4;

const refused = (err: unknown): boolean => isApiError(err) && err.code === "forbidden";

async function orNullWhenRefused<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (err) {
    if (refused(err)) return null;
    throw err;
  }
}

// ---------------------------------------------------------------- the directory: names, classes, rolls, terms

export async function loadDirectory(tenantId: string): Promise<AttendanceDirectory> {
  const [years, terms, classes, learners, memberships] = await Promise.all([
    listAcademicYears(tenantId),
    listAcademicTerms(tenantId),
    orNullWhenRefused(() =>
      listAllPages(async (cursor) => {
        const r = await apiClient().get("/v1/tenants/{tenantId}/classes", { path: { tenantId }, query: { limit: API_PAGE_LIMIT, cursor }, tenantId });
        return { items: r.classes, page: r.page };
      }),
    ),
    // no `active` filter: a learner who has since left still needs a name on last term's register
    orNullWhenRefused(() =>
      listAllPages(async (cursor) => {
        const r = await apiClient().get("/v1/tenants/{tenantId}/learners", { path: { tenantId }, query: { limit: API_PAGE_LIMIT, cursor }, tenantId });
        return { items: r.learners, page: r.page };
      }),
    ),
    orNullWhenRefused(() =>
      listAllPages(async (cursor) => {
        const r = await apiClient().get("/v1/tenants/{tenantId}/class-memberships", { path: { tenantId }, query: { active: true, limit: API_PAGE_LIMIT, cursor }, tenantId });
        return { items: r.memberships, page: r.page };
      }),
    ),
  ]);
  return {
    classes: (classes ?? []).map((c) => ({ id: c.id, name: c.name, formLevel: c.form_level, academicYearId: c.academic_year_id, active: c.active })),
    classesReadable: classes !== null,
    learners: (learners ?? []).map((l) => ({ id: l.id, name: l.full_name, admissionNo: l.admission_no })),
    learnersReadable: learners !== null,
    memberships: (memberships ?? []).map((m) => ({ learnerId: m.learner_id, classId: m.class_id })),
    membershipsReadable: memberships !== null,
    years: years.map((y) => ({ id: y.id, isCurrent: y.is_current })),
    terms: terms.map((t) => ({ id: t.id, academicYearId: t.academic_year_id, label: t.label, startsOn: t.starts_on, endsOn: t.ends_on })),
  };
}

// ---------------------------------------------------------------- settings and sign-outs

export interface SettingsRead { settings: AttendanceSettings; readable: boolean }

/** The school's attendance setting. Refused to this person: the defaults, and `readable: false` so the page can say so. */
export async function loadSettings(tenantId: string): Promise<SettingsRead> {
  const res = await orNullWhenRefused(() => apiClient().get("/v1/tenants/{tenantId}/attendance-settings", { path: { tenantId }, tenantId }));
  if (!res) return { settings: { ...DEFAULT_ATTENDANCE_SETTINGS }, readable: false };
  return {
    settings: { afternoon_enabled: !!res.settings.afternoon_enabled, percentage_mode: res.settings.percentage_mode === "day" ? "day" : "session" },
    readable: true,
  };
}

export interface SignOutsRead { days: SignOutDay[]; readable: boolean }

/** The early sign-outs from `from` to `to` (live and voided), as counting needs them. */
export async function loadSignOuts(tenantId: string, from: string, to: string): Promise<SignOutsRead> {
  const rows = await orNullWhenRefused(() =>
    listAllPages(async (cursor) => {
      const r = await apiClient().get("/v1/tenants/{tenantId}/early-sign-outs", {
        path: { tenantId },
        query: { takenOn: from === to ? from : undefined, limit: API_PAGE_LIMIT, cursor },
        tenantId,
      });
      return { items: r.sign_outs, page: r.page };
    }),
  );
  if (!rows) return { days: [], readable: false };
  return {
    days: rows
      .map((r) => r.sign_out)
      .filter((s) => s.taken_on >= from && s.taken_on <= to)
      .map((s) => ({ student_id: s.learner_id, taken_on: s.taken_on, voided_at: s.voided_at })),
    readable: true,
  };
}

// ---------------------------------------------------------------- the registers

/** One day's register entries, both sessions, every page. */
async function readDay(tenantId: string, takenOn: string, classId: string | null): Promise<SessionEntry[]> {
  const rows = await listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/attendance-registers", {
      path: { tenantId },
      query: { takenOn, classId: classId ?? undefined, limit: API_PAGE_LIMIT, cursor },
      tenantId,
    });
    return { items: r.registers, page: r.page };
  });
  return rows.map((r) => ({ student_id: r.learner_id, taken_on: r.taken_on, session: r.session, mark: r.mark, class_id: r.class_id }));
}

/** The entries of every day from `from` to `to` (one class, or all). */
export async function loadEntries(tenantId: string, from: string, to: string, classId: string | null): Promise<SessionEntry[]> {
  const days = eachDay(from, to);
  const perDay = await mapPool(days, READ_DAYS_AT_ONCE, (day) => readDay(tenantId, day, classId));
  return perDay.flat();
}

// ---------------------------------------------------------------- what a report page loads

export interface DayData { entries: SessionEntry[]; signOuts: SignOutsRead; settings: SettingsRead }
export interface RangeData extends DayData { from: string; to: string; classId: string | null }

/** One day's registers with the sign-outs and the settings, for the daily absentee list. */
export async function loadDay(tenantId: string, date: string): Promise<DayData> {
  const [entries, signOuts, settings] = await Promise.all([readDay(tenantId, date, null), loadSignOuts(tenantId, date, date), loadSettings(tenantId)]);
  return { entries, signOuts, settings };
}

/** A range's registers with the sign-outs and the settings, for attendance by class and low attendance (the same read, so the two share one cache entry). */
export async function loadRange(tenantId: string, from: string, to: string, classId: string | null): Promise<RangeData> {
  const [entries, signOuts, settings] = await Promise.all([loadEntries(tenantId, from, to, classId), loadSignOuts(tenantId, from, to), loadSettings(tenantId)]);
  return { from, to, classId, entries, signOuts, settings };
}

// ---------------------------------------------------------------- hooks (one cache entry per thing read, so a second report on the same range reads nothing)

const key = (tenantId: string, ...parts: string[]) => [tenantId, "attendance-reports", ...parts].join(":");

export function useAttendanceDirectory(tenantId: string): QueryState<AttendanceDirectory> {
  return useQuery(key(tenantId, "directory"), () => loadDirectory(tenantId), { staleTime: 5 * 60_000 });
}

/** One day's data; `date` null waits (an unfinished date field). */
export function useAttendanceDay(tenantId: string, date: string | null): QueryState<DayData> {
  return useQuery(date ? key(tenantId, "day", date) : null, () => loadDay(tenantId, date as string), { staleTime: 30_000 });
}

/** A range's data; `range` null waits. */
export function useAttendanceRange(tenantId: string, range: { from: string; to: string; classId: string | null } | null): QueryState<RangeData> {
  return useQuery(
    range ? key(tenantId, "range", range.from, range.to, range.classId ?? "all") : null,
    () => loadRange(tenantId, range!.from, range!.to, range!.classId),
    { staleTime: 60_000 },
  );
}
