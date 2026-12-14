import { today, type Register } from "../attendance";
import { DEFAULT_ATTENDANCE_SETTINGS, type AttendanceSession, type AttendanceSettings, type EntryFilter, type SessionEntry, type SignOutDay } from "../attendanceSession";
import type { EarlySignOut, EarlySignOutCollector, EarlySignOutDraft } from "../earlySignOut";
import type { LearnerSignOutHistory } from "../earlySignOut";
import { WriteError } from "../queue";
import type { ClassProgress } from "../teacherData";
import type { AttendanceMark, ClassGroup, Student, Term } from "../types";
import { apiClient } from "./client";
import { isApiError } from "./errors";
import { API_PAGE_LIMIT, listAllPages } from "./paging";
import { settlePool } from "./pool";
import type { components } from "./schema";
import { permissionCodes } from "./sessionApi";
import { classGroupFromApi, currentAcademicYear, listAcademicTerms, listAcademicYears, listClasses, termFromApi } from "./setupApi";
import { apiMyStaffId, apiTeachesAClass } from "./teachingLookups";

/**
 * Attendance on apps/api (FIG-1891): the API side of attendanceSession.ts, earlySignOut.ts, and the attendance
 * functions in teacherData.ts.
 *
 * Differences from Supabase, handled here rather than in the screens:
 *  - The API writes registers one learner per request until A4 adds a bulk write; we fan out with settlePool at
 *    concurrency 4 (max 4 requests in flight, per FIG-1891) and classify network/5xx errors as retryable WriteErrors.
 *  - Early sign-outs return `{ sign_out, collector }` together on list/get; `collector` is null for callers without
 *    `resource.early_sign_out.collector.read`.
 *  - `learner_id` / `learner_name` / `tenantId` are mapped to the shared `student_id` / `student_name` / `tenant_id`.
 */

type ApiRegister = components["schemas"]["AttendanceRegister"];
type ApiEarlySignOut = components["schemas"]["EarlySignOut"];
type ApiEarlySignOutRecord = components["schemas"]["EarlySignOutRecord"];

/** Max concurrent register POSTs while writing a class register (FIG-1891). */
export const ATTENDANCE_WRITE_CONCURRENCY = 4;
/** Bound the school-wide scan used by a learner card when the API has no learner-filtered history endpoint. */
export const SIGN_OUT_SEARCH_PAGES = 12;

function tenantIdOrThrow(tenantId?: string): string {
  const id = tenantId ?? apiClient().activeTenant();
  if (!id) throw new Error("No active school selected.");
  return id;
}

export function earlySignOutFromApi(s: ApiEarlySignOut): EarlySignOut {
  return {
    id: s.id,
    tenant_id: s.tenantId,
    student_id: s.learner_id,
    class_id: s.class_id,
    student_name: s.learner_name,
    class_name: s.class_name,
    taken_on: s.taken_on,
    signed_out_at: s.signed_out_at,
    signed_out_local: s.signed_out_local,
    reason: s.reason,
    collected_by_name: s.collected_by_name,
    collected_by_relationship: s.collected_by_relationship,
    recorded_by: s.recorded_by,
    recorded_at: s.signed_out_at,
    voided_at: s.voided_at,
  };
}

// ---------------------------------------------------------------- attendance settings

export async function apiFetchAttendanceSettings(tenantId: string): Promise<AttendanceSettings> {
  try {
    // The API gives the settings to a holder of `resource.attendance.read` (the Attendance area) and to a teacher (`resource.teaching.read`)
    // who teaches at least one class, because they take that class's register and need to know whether the school takes an afternoon one
    // (apps/api/docs/TEACHER-READS.md part 5). Anyone else is refused, and the refusal is written to the audit log, so the read is not made
    // for them: they get the defaults. A teacher who teaches nothing is told apart by `apiTeachesAClass` (one read that is never refused).
    const codes = await permissionCodes(tenantId);
    const mayRead =
      codes.includes("resource.attendance.read") || (codes.includes("resource.teaching.read") && (await apiTeachesAClass(tenantId)));
    if (!mayRead) return { ...DEFAULT_ATTENDANCE_SETTINGS };
    const res = await apiClient().get("/v1/tenants/{tenantId}/attendance-settings", {
      path: { tenantId },
      tenantId,
    });
    return {
      afternoon_enabled: !!res.settings.afternoon_enabled,
      percentage_mode: res.settings.percentage_mode === "day" ? "day" : "session",
    };
  } catch {
    return { ...DEFAULT_ATTENDANCE_SETTINGS };
  }
}

export async function apiFetchMyAttendanceSettings(): Promise<AttendanceSettings> {
  const tid = apiClient().activeTenant();
  if (!tid) return { ...DEFAULT_ATTENDANCE_SETTINGS };
  return apiFetchAttendanceSettings(tid);
}

export async function apiSaveAttendanceSettings(tenantId: string, settings: AttendanceSettings): Promise<AttendanceSettings> {
  const res = await apiClient().put("/v1/tenants/{tenantId}/attendance-settings", {
    path: { tenantId },
    body: { afternoon_enabled: settings.afternoon_enabled, percentage_mode: settings.percentage_mode },
    tenantId,
  });
  return {
    afternoon_enabled: !!res.settings.afternoon_enabled,
    percentage_mode: res.settings.percentage_mode === "day" ? "day" : "session",
  };
}

// ---------------------------------------------------------------- reading & writing registers

async function listRegisters(
  tenantId: string,
  query: { classId?: string; takenOn?: string; session?: AttendanceSession },
): Promise<ApiRegister[]> {
  return listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/attendance-registers", {
      path: { tenantId },
      query: { ...query, limit: API_PAGE_LIMIT, cursor },
      tenantId,
    });
    return { items: r.registers, page: r.page };
  });
}

export async function apiFetchSessionEntries(f: EntryFilter): Promise<SessionEntry[]> {
  if (f.studentIds && f.studentIds.length === 0) return [];
  const tid = tenantIdOrThrow(f.tenantId);
  const takenOn = f.from && f.to && f.from === f.to ? f.from : undefined;
  const rows = await listRegisters(tid, { classId: f.classId, takenOn });
  const allowedStudents = f.studentIds ? new Set(f.studentIds) : null;

  return rows
    .filter((r) => {
      if (allowedStudents && !allowedStudents.has(r.learner_id)) return false;
      if (f.termId && r.term_id !== f.termId) return false;
      if (f.from && r.taken_on < f.from) return false;
      if (f.to && r.taken_on > f.to) return false;
      return true;
    })
    .map((r) => ({
      student_id: r.learner_id,
      taken_on: r.taken_on,
      session: r.session,
      mark: r.mark,
      class_id: r.class_id,
    }));
}

export async function apiFetchTodayAttendanceMarks(
  classId: string,
  session: AttendanceSession = "morning",
  timeZone?: string,
  tenantId?: string,
): Promise<{ student_id: string; mark: AttendanceMark }[]> {
  const tid = tenantIdOrThrow(tenantId);
  const rows = await listRegisters(tid, { classId, takenOn: today(timeZone), session });
  return rows.map((r) => ({ student_id: r.learner_id, mark: r.mark }));
}

export async function apiWriteAttendance(
  reg: Register,
  tenantId: string,
  session: AttendanceSession = "morning",
  markedAt: string = new Date().toISOString(),
): Promise<void> {
  const entries = Object.entries(reg.marks);
  if (entries.length === 0) return;

  const BULK_BATCH_SIZE = 200;
  let savedCount = 0;
  try {
    for (let i = 0; i < entries.length; i += BULK_BATCH_SIZE) {
      const batch = entries.slice(i, i + BULK_BATCH_SIZE);
      await apiClient().post("/v1/tenants/{tenantId}/attendance-registers/bulk", {
        path: { tenantId },
        body: {
          class_id: reg.classId,
          term_id: reg.termId,
          taken_on: reg.date,
          marked_at: markedAt,
          session,
          entries: batch.map(([learner_id, mark]) => ({
            learner_id,
            mark,
            note: reg.notes[learner_id] ?? null,
          })),
        },
        tenantId,
      });
      savedCount += batch.length;
    }
    return;
  } catch (err) {
    if (!(savedCount === 0 && isApiError(err) && err.status === 404)) {
      const retryable = isApiError(err) && (err.status === 0 || err.status >= 500 || err.status === 429);
      const detail = err instanceof Error ? err.message : "Could not save register.";
      const message =
        savedCount === 0
          ? detail
          : `Saved ${savedCount} of ${entries.length} marks (${entries.length - savedCount} failed: ${detail})`;
      throw new WriteError(message, retryable);
    }
  }

  // Older API deployments without /bulk fall back transparently to single-row POSTs.
  const settled = await settlePool(entries, ATTENDANCE_WRITE_CONCURRENCY, async ([learnerId, mark]) => {
    await apiClient().post("/v1/tenants/{tenantId}/attendance-registers", {
      path: { tenantId },
      body: {
        learner_id: learnerId,
        class_id: reg.classId,
        term_id: reg.termId,
        taken_on: reg.date,
        mark,
        note: reg.notes[learnerId] ?? null,
        marked_at: markedAt,
        session,
      },
      tenantId,
    });
  });

  const failed = settled.filter((s): s is { ok: false; error: unknown } => !s.ok);
  if (failed.length === 0) return;

  const firstErr = failed[0]!.error;
  const retryable = failed.some((f) => isApiError(f.error) && (f.error.status === 0 || f.error.status >= 500 || f.error.status === 429));
  const detail = firstErr instanceof Error ? firstErr.message : "Could not save register.";
  const message =
    failed.length === entries.length
      ? detail
      : `Saved ${entries.length - failed.length} of ${entries.length} marks (${failed.length} failed: ${detail})`;
  throw new WriteError(message, retryable);
}

export async function apiFetchCurrentTerm(tenantId?: string): Promise<Term | null> {
  const tid = tenantIdOrThrow(tenantId);
  const [years, terms] = await Promise.all([listAcademicYears(tid), listAcademicTerms(tid)]);
  const current = terms.find((t) => t.is_current);
  if (!current) return null;
  const yearById = new Map(years.map((y) => [y.id, y]));
  return termFromApi(current, yearById.get(current.academic_year_id), tid);
}

// ---------------------------------------------------------------- early sign-outs

async function listSignOutRecords(tenantId: string, takenOn?: string): Promise<ApiEarlySignOutRecord[]> {
  return listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/early-sign-outs", {
      path: { tenantId },
      query: { takenOn, limit: API_PAGE_LIMIT, cursor },
      tenantId,
    });
    return { items: r.sign_outs, page: r.page };
  });
}

export async function apiFetchSignOutDays(f: Pick<EntryFilter, "studentIds" | "tenantId" | "from" | "to">): Promise<SignOutDay[]> {
  if (f.studentIds && f.studentIds.length === 0) return [];
  const tid = f.tenantId ?? apiClient().activeTenant();
  if (!tid) return [];
  try {
    const takenOn = f.from && f.to && f.from === f.to ? f.from : undefined;
    const rows = await listSignOutRecords(tid, takenOn);
    const allowedStudents = f.studentIds ? new Set(f.studentIds) : null;
    return rows
      .map((r) => r.sign_out)
      .filter((s) => {
        if (allowedStudents && !allowedStudents.has(s.learner_id)) return false;
        if (f.from && s.taken_on < f.from) return false;
        if (f.to && s.taken_on > f.to) return false;
        return true;
      })
      .map((s) => ({ student_id: s.learner_id, taken_on: s.taken_on, voided_at: s.voided_at }));
  } catch {
    return [];
  }
}

export async function apiRecordEarlySignOut(draft: EarlySignOutDraft, tenantId?: string): Promise<string> {
  const tid = tenantIdOrThrow(tenantId);
  const res = await apiClient().post("/v1/tenants/{tenantId}/early-sign-outs", {
    path: { tenantId: tid },
    body: {
      learner_id: draft.student_id,
      reason: draft.reason.trim(),
      collected_by_name: draft.collected_by_name.trim(),
      collected_by_relationship: draft.collected_by_relationship.trim(),
      id_number: draft.collected_by_id_number.trim(),
      phone: draft.collected_by_phone.trim(),
      authorised_by: draft.authorised_by.trim(),
      note: draft.note?.trim() ? draft.note.trim() : null,
      signed_out_time: draft.signed_out_time?.trim() ? draft.signed_out_time.trim() : null,
    },
    tenantId: tid,
  });
  return res.sign_out.id;
}

export async function apiVoidEarlySignOut(id: string, reason: string, tenantId?: string): Promise<void> {
  const tid = tenantIdOrThrow(tenantId);
  await apiClient().post("/v1/tenants/{tenantId}/early-sign-outs/{signOutId}/void", {
    path: { tenantId: tid, signOutId: id },
    body: { reason: reason.trim() },
    tenantId: tid,
  });
}

export async function apiFetchEarlySignOuts(tenantId: string, day: string = today()): Promise<EarlySignOut[]> {
  const rows = await listSignOutRecords(tenantId, day);
  return rows.map((r) => earlySignOutFromApi(r.sign_out)).sort((a, b) => a.signed_out_at.localeCompare(b.signed_out_at));
}

export async function apiFetchEarlySignOutsForStudents(studentIds: string[], day: string = today(), tenantId?: string): Promise<EarlySignOut[]> {
  if (!studentIds.length) return [];
  const tid = tenantIdOrThrow(tenantId);
  const allowed = new Set(studentIds);
  const rows = await apiFetchEarlySignOuts(tid, day);
  return rows.filter((r) => allowed.has(r.student_id));
}

export async function apiFetchStudentEarlySignOuts(studentId: string, limit = 50, tenantId?: string): Promise<EarlySignOut[]> {
  return (await apiFetchLearnerSignOutHistory(studentId, limit, tenantId)).rows;
}

/** Search the newest school pages for this learner. Collector details arrive with each row when permission allows them. */
export async function apiFetchLearnerSignOutHistory(
  studentId: string,
  limit = 50,
  tenantId?: string,
  maxPages = SIGN_OUT_SEARCH_PAGES,
): Promise<LearnerSignOutHistory> {
  if (limit <= 0 || maxPages <= 0) return { rows: [], details: new Map(), partial: false, searched: 0 };
  const tid = tenantIdOrThrow(tenantId);
  const matches: ApiEarlySignOutRecord[] = [];
  let cursor: string | undefined;
  let hasMore = false;
  let searched = 0;
  while (searched < maxPages) {
    const page = await apiClient().get("/v1/tenants/{tenantId}/early-sign-outs", {
      path: { tenantId: tid },
      query: { limit: API_PAGE_LIMIT, cursor },
      tenantId: tid,
    });
    searched++;
    matches.push(...page.sign_outs.filter((r) => r.sign_out.learner_id === studentId));
    hasMore = !!page.page.next_cursor;
    if (matches.length >= limit || !hasMore) break;
    cursor = page.page.next_cursor ?? undefined;
  }
  const selected = matches
    .sort((a, b) => b.sign_out.signed_out_at.localeCompare(a.sign_out.signed_out_at))
    .slice(0, limit);
  const details = new Map<string, EarlySignOutCollector>();
  const rows = selected.map((record) => {
    if (record.collector) details.set(record.sign_out.id, { sign_out_id: record.sign_out.id, ...record.collector });
    return earlySignOutFromApi(record.sign_out);
  });
  return { rows, details, partial: hasMore && matches.length < limit && searched >= maxPages, searched };
}

export async function apiFetchCollectorDetails(signOutIds: string[], tenantId?: string): Promise<Map<string, EarlySignOutCollector>> {
  const out = new Map<string, EarlySignOutCollector>();
  if (!signOutIds.length) return out;
  const tid = tenantIdOrThrow(tenantId);
  const settled = await settlePool(signOutIds, ATTENDANCE_WRITE_CONCURRENCY, async (signOutId) => {
    const res = await apiClient().get("/v1/tenants/{tenantId}/early-sign-outs/{signOutId}", {
      path: { tenantId: tid, signOutId },
      tenantId: tid,
    });
    return { signOutId, collector: res.collector };
  });
  for (const s of settled) {
    if (s.ok && s.value.collector) {
      out.set(s.value.signOutId, { sign_out_id: s.value.signOutId, ...s.value.collector });
    }
  }
  return out;
}

// ---------------------------------------------------------------- teacher attendance console helpers

type ApiLearner = components["schemas"]["Learner"];

export function studentFromApiLearner(l: ApiLearner, classId: string | null): Student {
  return {
    id: l.id,
    tenant_id: l.tenantId,
    admission_no: l.admission_no,
    full_name: l.full_name,
    class_id: classId,
    date_of_birth: l.date_of_birth,
    gender: l.gender,
    boarding: l.boarding,
    active: l.active,
  };
}

/** A refused read (403) answers `fallback`; any other failure is passed on. */
function whenForbidden<T>(fallback: T): (err: unknown) => T {
  return (err) => {
    if (isApiError(err) && err.code === "forbidden") return fallback;
    throw err;
  };
}

/**
 * Classes this teacher may act on, on the API. The same rule as the Supabase path and as the API's own
 * `teacherClassIds`: classes where the person's active staff record is the class teacher or holds an active
 * teaching assignment. Someone who teaches nothing gets no classes, and the screens say so. Never the whole
 * school: that would offer registers the API then refuses.
 *
 * What the person may read decides how this is worked out:
 * - The staff list: find their staff record and keep the classes it teaches. No record, no classes.
 * - Not the staff list, and not every class: the API already answers the class list with only the classes
 *   they teach (OD-2), and refuses it (403) when they teach none.
 * - Not the staff list, but every class (a teacher holding the Academics area and not People): nothing the
 *   API returns says which classes are theirs, so none are shown rather than a guess.
 *
 * A class records its class teacher as a STAFF id, and the teacher screens ask "am I this class's teacher" by comparing it with
 * the signed-in person's own id. So in the list returned here, a class whose teacher is this person carries their sign-in id as
 * `class_teacher_id`. Their staff id comes from the staff list when they may read it, else from `GET .../staff/me`.
 */
export async function apiFetchTeacherClasses(teacherUserId: string, tenantId?: string): Promise<ClassGroup[]> {
  const tid = tenantIdOrThrow(tenantId);
  const year = await currentAcademicYear(tid).catch(() => null);
  // The staff list needs `resource.staff.read` (the People area). Someone without it is not asked (the refusal would be written to the audit
  // log on every page): their own staff id comes from `GET .../staff/me` below.
  const mayReadStaff = (await permissionCodes(tid)).includes("resource.staff.read");
  const [classes, staff, assignments] = await Promise.all([
    listClasses(tid, year?.id).catch(whenForbidden([])),
    (mayReadStaff
      ? listAllPages(async (cursor) => {
          const r = await apiClient().get("/v1/tenants/{tenantId}/staff", {
            path: { tenantId: tid },
            query: { active: true, limit: API_PAGE_LIMIT, cursor },
            tenantId: tid,
          });
          return { items: r.staff, page: r.page };
        })
      : Promise.resolve(null)
    ).catch(whenForbidden(null)),
    listAllPages(async (cursor) => {
      const r = await apiClient().get("/v1/tenants/{tenantId}/teaching-assignments", {
        path: { tenantId: tid },
        query: { active: true, limit: API_PAGE_LIMIT, cursor },
        tenantId: tid,
      });
      return { items: r.assignments, page: r.page };
    }).catch(whenForbidden([])),
  ]);
  if (classes.length === 0) return [];

  let mine: typeof classes;
  let myStaffId: string | null = null;
  if (staff) {
    const myStaff = staff.find((s) => s.userId === teacherUserId);
    if (!myStaff) return [];
    myStaffId = myStaff.id;
    const assignedClassIds = new Set(assignments.filter((a) => a.staff_member_id === myStaff.id).map((a) => a.class_id));
    mine = classes.filter((c) => c.class_teacher_staff_id === myStaff.id || assignedClassIds.has(c.id));
  } else {
    const codes = await permissionCodes(tid);
    mine = codes.includes("resource.academics.read") ? [] : classes;
    if (mine.length > 0) myStaffId = await apiMyStaffId(tid).catch(() => null);
  }

  return mine
    .map((c) => {
      const g = classGroupFromApi(c, tid);
      return myStaffId && c.class_teacher_staff_id === myStaffId ? { ...g, class_teacher_id: teacherUserId } : g;
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Whether the signed-in person may read the school's learner list (`resource.learner.read`, the People area). A plain teacher
 * may not: they read the learners of the classes they teach from `GET /me/teaching/learners` instead. Decided from the person's
 * permissions so a teacher's page never makes the read the API then refuses (and audits as a 403).
 */
async function mayReadLearnerList(tenantId: string): Promise<boolean> {
  return (await permissionCodes(tenantId)).includes("resource.learner.read");
}

/**
 * The active learners of the classes the signed-in person teaches, by name and admission number only (`GET /me/teaching/learners`,
 * every page). `classId` narrows to one class. One row per active class membership of an active learner.
 */
export async function teachingLearners(tenantId: string, classId?: string) {
  return listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/me/teaching/learners", {
      path: { tenantId },
      query: { classId, limit: API_PAGE_LIMIT, cursor },
      tenantId,
    });
    return { items: r.learners, page: r.page };
  });
}

/**
 * Active learners currently enrolled in `classId`, sorted alphabetically by full name. Someone who may read the learner list gets
 * the full records. A plain teacher gets the same learners from `/me/teaching/learners`, which carries no date of birth, gender or
 * boarding, so those are left empty (the register shows names and admission numbers).
 */
export async function apiFetchClassRoster(classId: string, tenantId?: string): Promise<Student[]> {
  const tid = tenantIdOrThrow(tenantId);
  if (!(await mayReadLearnerList(tid))) {
    const seen = new Set<string>();
    return (await teachingLearners(tid, classId))
      .filter((l) => l.class_id === classId && !seen.has(l.learner_id) && seen.add(l.learner_id))
      .map(
        (l): Student => ({
          id: l.learner_id,
          tenant_id: tid,
          admission_no: l.admission_no,
          full_name: l.full_name,
          class_id: classId,
          date_of_birth: null,
          gender: null,
          boarding: false,
          active: true,
        }),
      )
      .sort((a, b) => a.full_name.localeCompare(b.full_name));
  }
  const [memberships, learners] = await Promise.all([
    listAllPages(async (cursor) => {
      const r = await apiClient().get("/v1/tenants/{tenantId}/class-memberships", {
        path: { tenantId: tid },
        query: { classId, active: true, limit: API_PAGE_LIMIT, cursor },
        tenantId: tid,
      });
      return { items: r.memberships, page: r.page };
    }),
    listAllPages(async (cursor) => {
      const r = await apiClient().get("/v1/tenants/{tenantId}/learners", {
        path: { tenantId: tid },
        query: { active: true, limit: API_PAGE_LIMIT, cursor },
        tenantId: tid,
      });
      return { items: r.learners, page: r.page };
    }),
  ]);
  const memberIds = new Set(memberships.map((m) => m.learner_id));
  return learners
    .filter((l) => l.active && memberIds.has(l.id))
    .map((l) => studentFromApiLearner(l, classId))
    .sort((a, b) => a.full_name.localeCompare(b.full_name));
}

/** Active class memberships and the names of the active learners, school-wide (the learner list and the class memberships). */
async function schoolMembers(tid: string) {
  const [memberships, learners] = await Promise.all([
    listAllPages(async (cursor) => {
      const r = await apiClient().get("/v1/tenants/{tenantId}/class-memberships", {
        path: { tenantId: tid },
        query: { active: true, limit: API_PAGE_LIMIT, cursor },
        tenantId: tid,
      });
      return { items: r.memberships, page: r.page };
    }),
    listAllPages(async (cursor) => {
      const r = await apiClient().get("/v1/tenants/{tenantId}/learners", {
        path: { tenantId: tid },
        query: { active: true, limit: API_PAGE_LIMIT, cursor },
        tenantId: tid,
      });
      return { items: r.learners, page: r.page };
    }),
  ]);
  return {
    memberships: memberships.map((m) => ({ class_id: m.class_id, learner_id: m.learner_id })),
    learnerNames: new Map(learners.filter((l) => l.active).map((l) => [l.id, l.full_name] as const)),
  };
}

/** The same two things for a plain teacher: only the classes they teach, from `/me/teaching/learners` (one read, no People area). */
async function teachingMembers(tid: string) {
  const rows = await teachingLearners(tid);
  return {
    memberships: rows.map((r) => ({ class_id: r.class_id, learner_id: r.learner_id })),
    learnerNames: new Map(rows.map((r) => [r.learner_id, r.full_name] as const)),
  };
}

/** Today's attendance progress across a teacher's classes on the API. */
export async function apiFetchTeacherClassProgress(
  classes: Pick<ClassGroup, "id" | "name">[],
  session: AttendanceSession,
  timeZone?: string,
  tenantId?: string,
): Promise<Map<string, ClassProgress>> {
  const out = new Map<string, ClassProgress>();
  if (classes.length === 0) return out;
  const tid = tenantIdOrThrow(tenantId);
  const wantedClassIds = new Set(classes.map((c) => c.id));

  const mayList = await mayReadLearnerList(tid);
  const [{ memberships, learnerNames }, registers] = await Promise.all([
    mayList ? schoolMembers(tid) : teachingMembers(tid),
    listRegisters(tid, { takenOn: today(timeZone), session }),
  ]);

  const totalByClass = new Map<string, number>();
  for (const m of memberships) {
    if (wantedClassIds.has(m.class_id) && learnerNames.has(m.learner_id)) {
      totalByClass.set(m.class_id, (totalByClass.get(m.class_id) ?? 0) + 1);
    }
  }
  for (const c of classes) {
    out.set(c.id, { present: 0, absent: 0, late: 0, total: totalByClass.get(c.id) ?? 0, submitted: false, submittedAt: null, away: [] });
  }

  for (const r of registers) {
    const row = out.get(r.class_id);
    if (!row) continue;
    row.submitted = true;
    if (r.marked_at && (!row.submittedAt || r.marked_at < row.submittedAt)) row.submittedAt = r.marked_at;
    if (r.mark === "present") row.present += 1;
    else if (r.mark === "absent" || r.mark === "late") {
      if (r.mark === "absent") row.absent += 1;
      else row.late += 1;
      row.away.push({ name: learnerNames.get(r.learner_id) ?? "Unknown", mark: r.mark, note: r.note ?? null });
    }
  }
  for (const row of out.values()) row.away.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}
