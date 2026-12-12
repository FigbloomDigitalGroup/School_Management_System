import type { TeacherTimetableRow } from "../teacherData";
import type { Weekday } from "../types";
import { apiClient } from "./client";
import { API_PAGE_LIMIT, listAllPages } from "./paging";
import type { components } from "./schema";
import { apiListTeachingAssignments, apiMyStaffId, apiStaffNames, apiSubjectNames } from "./teachingLookups";

/**
 * Class timetables on apps/api (the API side of timetable.ts and fetchTeacherClassTimetable in teacherData.ts).
 *
 * The API's timetable is not Supabase's, and the differences are handled here, not in the screens:
 *  - A slot is a SUBJECT's period with a start and an end time and a day number (1 Monday ... 7 Sunday). It has no free-text
 *    label, so a period is named by its subject; "Games", "Library" or "Break" cannot be a period unless the school makes them
 *    subjects. Saturday and Sunday slots are not shown (the screens' week is Monday to Friday).
 *  - Who teaches a period is the teaching assignment of that subject in that class (the slot's own link when it has one).
 *  - Slots can be made, listed, edited (`PATCH`), and archived (`POST .../archive`).
 */

type ApiSlot = components["schemas"]["TimetableSlot"];
type TeachingAssignment = components["schemas"]["TeachingAssignment"];

const DAYS: readonly Weekday[] = ["Mon", "Tue", "Wed", "Thu", "Fri"];

/** 1 (Monday) to 5 (Friday) as a weekday; Saturday, Sunday and anything else as null. */
export function weekdayFromApi(dayOfWeek: number): Weekday | null {
  return DAYS[dayOfWeek - 1] ?? null;
}

/** A time as the screens show it: "08:00:00" and "08:00" are both "08:00". */
export function hhmm(time: string): string {
  return time.slice(0, 5);
}

function tenantIdOrThrow(tenantId?: string): string {
  const id = tenantId ?? apiClient().activeTenant();
  if (!id) throw new Error("No active school selected.");
  return id;
}

async function listSlots(tenantId: string, classId: string): Promise<ApiSlot[]> {
  return listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/timetable-slots", {
      path: { tenantId }, query: { classId, active: true, limit: API_PAGE_LIMIT, cursor }, tenantId,
    });
    return { items: r.slots, page: r.page };
  });
}

/** The teaching assignment behind a slot: the one it is linked to, else the one for its subject in its class. */
function assignmentOf(slot: ApiSlot, assignments: TeachingAssignment[]): TeachingAssignment | undefined {
  const linked = slot.teaching_assignment_id ? assignments.find((a) => a.id === slot.teaching_assignment_id) : undefined;
  return linked ?? assignments.find((a) => a.subject_id === slot.subject_id && a.class_id === slot.class_id);
}

const emptyWeek = <T>(): Record<Weekday, T[]> => ({ Mon: [], Tue: [], Wed: [], Thu: [], Fri: [] });

/** The label of a period whose subject the person may not read the name of. */
export const UNNAMED_PERIOD = "Lesson";

// ---------------------------------------------------------------- a teacher's view

/**
 * A class's timetable for one teacher, the same rule as on Supabase: a subject teacher sees only their own periods; the class
 * teacher sees the whole week, each period saying whose it is. "Mine" is found through the person's own staff id
 * (`GET .../staff/me`); a person with no staff record has no periods of their own. A colleague's name needs the staff list: a
 * plain teacher cannot read it, so their view of other teachers' periods has no name.
 */
export async function apiFetchTeacherClassTimetable(
  classId: string, _teacherUserId: string, tenantId?: string,
): Promise<{ byDay: Record<Weekday, TeacherTimetableRow[]>; isClassTeacher: boolean }> {
  const tid = tenantIdOrThrow(tenantId);
  const [slots, cls, assignments, subjectNames, staffNames, myStaffId] = await Promise.all([
    listSlots(tid, classId),
    apiClient().get("/v1/tenants/{tenantId}/classes/{classId}", { path: { tenantId: tid, classId }, tenantId: tid }),
    apiListTeachingAssignments(tid, classId),
    apiSubjectNames(tid),
    apiStaffNames(tid),
    apiMyStaffId(tid),
  ]);
  const isClassTeacher = !!myStaffId && cls.school_class.class_teacher_staff_id === myStaffId;

  const byDay = emptyWeek<TeacherTimetableRow>();
  for (const s of slots) {
    const day = weekdayFromApi(s.day_of_week);
    if (!day) continue;
    const teacherId = assignmentOf(s, assignments)?.staff_member_id ?? null;
    const mine = !!myStaffId && teacherId === myStaffId;
    if (!isClassTeacher && !mine) continue;
    byDay[day].push({
      time: hhmm(s.starts_at), label: subjectNames.get(s.subject_id) ?? UNNAMED_PERIOD, room: s.room ?? "",
      subjectId: s.subject_id, teacherId, teacherName: teacherId ? staffNames.get(teacherId) ?? null : null, mine,
    });
  }
  for (const d of DAYS) byDay[d].sort((a, b) => a.time.localeCompare(b.time));
  return { byDay, isClassTeacher };
}

// ---------------------------------------------------------------- an administrator's view

export interface ClassPeriod {
  id: string;
  day: Weekday;
  startsAt: string;
  endsAt: string;
  subjectId: string;
  subjectName: string;
  teacherName: string | null;
  room: string | null;
}

/** A class's periods, Monday to Friday, in time order: the list the class's Timetable window shows. */
export async function apiFetchClassPeriods(classId: string, tenantId?: string): Promise<ClassPeriod[]> {
  const tid = tenantIdOrThrow(tenantId);
  const [slots, assignments, subjectNames, staffNames] = await Promise.all([
    listSlots(tid, classId), apiListTeachingAssignments(tid, classId), apiSubjectNames(tid), apiStaffNames(tid),
  ]);
  const out: ClassPeriod[] = [];
  for (const s of slots) {
    const day = weekdayFromApi(s.day_of_week);
    if (!day) continue;
    const teacherId = assignmentOf(s, assignments)?.staff_member_id ?? null;
    out.push({
      id: s.id, day, startsAt: hhmm(s.starts_at), endsAt: hhmm(s.ends_at),
      subjectId: s.subject_id, subjectName: subjectNames.get(s.subject_id) ?? UNNAMED_PERIOD,
      teacherName: teacherId ? staffNames.get(teacherId) ?? null : null, room: s.room,
    });
  }
  return out.sort((a, b) => DAYS.indexOf(a.day) - DAYS.indexOf(b.day) || a.startsAt.localeCompare(b.startsAt));
}

export interface NewClassPeriod {
  classId: string;
  day: Weekday;
  startsAt: string;
  endsAt: string;
  subjectId: string;
  room: string | null;
}

/**
 * Adds one period. When the subject already has a teacher in this class the period is linked to that teaching assignment (the
 * API accepts a link only to the active assignment for the same class and subject). The API refuses a period that overlaps
 * another of the class on the same day (409); that answer is passed on.
 */
export async function apiAddClassPeriod(p: NewClassPeriod, tenantId?: string): Promise<void> {
  const tid = tenantIdOrThrow(tenantId);
  const assignment = (await apiListTeachingAssignments(tid, p.classId)).find((a) => a.subject_id === p.subjectId);
  await apiClient().post("/v1/tenants/{tenantId}/timetable-slots", {
    path: { tenantId: tid }, tenantId: tid,
    body: {
      class_id: p.classId, subject_id: p.subjectId, teaching_assignment_id: assignment?.id ?? null,
      day_of_week: DAYS.indexOf(p.day) + 1, starts_at: p.startsAt, ends_at: p.endsAt, room: p.room?.trim() ? p.room.trim() : null,
    },
  });
}

export interface UpdateClassPeriod {
  classId: string;
  day: Weekday;
  startsAt: string;
  endsAt: string;
  subjectId: string;
  room: string | null;
}

/**
 * Edits one active period (`PATCH /v1/tenants/{tenantId}/timetable-slots/{slotId}`). Re-links the subject's active
 * teaching assignment in that class (or null when none exists). Passes on `409 conflict` when the new window overlaps
 * another active slot for the same class and day.
 */
export async function apiUpdateClassPeriod(slotId: string, p: UpdateClassPeriod, tenantId?: string): Promise<void> {
  const tid = tenantIdOrThrow(tenantId);
  const assignment = (await apiListTeachingAssignments(tid, p.classId)).find((a) => a.subject_id === p.subjectId);
  await apiClient().patch("/v1/tenants/{tenantId}/timetable-slots/{slotId}", {
    path: { tenantId: tid, slotId }, tenantId: tid,
    body: {
      subject_id: p.subjectId,
      teaching_assignment_id: assignment?.id ?? null,
      day_of_week: DAYS.indexOf(p.day) + 1,
      starts_at: p.startsAt,
      ends_at: p.endsAt,
      room: p.room?.trim() ? p.room.trim() : null,
    },
  });
}

/**
 * Archives one active period (`POST /v1/tenants/{tenantId}/timetable-slots/{slotId}/archive`). The record is kept in
 * history, leaves active lists, and frees its time window for new or edited periods.
 */
export async function apiArchiveClassPeriod(slotId: string, tenantId?: string): Promise<void> {
  const tid = tenantIdOrThrow(tenantId);
  await apiClient().post("/v1/tenants/{tenantId}/timetable-slots/{slotId}/archive", {
    path: { tenantId: tid, slotId }, tenantId: tid,
  });
}

// ---------------------------------------------------------------- what learners and parents see

/**
 * A class's timetable as its families see it: the newest PUBLISHED snapshot of its periods. The periods above (`apiFetchClassPeriods`)
 * are the live list the office edits and the teachers read; a learner or a parent reads only a snapshot that the office has published
 * (`GET .../me/children/{l}/timetable`, drafts never appear). So a period the office adds is not seen by a family until it publishes.
 */
export interface PublishedTimetable {
  id: string;
  version: number;
  publishedAt: string;
  periods: { day: Weekday; startsAt: string; endsAt: string; subjectId: string; room: string | null }[];
}

/** The API types a publication as an open object, so it is read defensively; null when it is not a published one. */
function publishedFrom(raw: Record<string, unknown>): PublishedTimetable | null {
  if (raw.status !== "published" || typeof raw.id !== "string" || typeof raw.published_at !== "string") return null;
  const periods: PublishedTimetable["periods"] = [];
  for (const s of Array.isArray(raw.slots_snapshot) ? (raw.slots_snapshot as Record<string, unknown>[]) : []) {
    const day = typeof s.day_of_week === "number" ? weekdayFromApi(s.day_of_week) : null;
    if (!day || typeof s.subject_id !== "string" || typeof s.starts_at !== "string" || typeof s.ends_at !== "string") continue;
    periods.push({ day, startsAt: hhmm(s.starts_at), endsAt: hhmm(s.ends_at), subjectId: s.subject_id, room: typeof s.room === "string" && s.room ? s.room : null });
  }
  return { id: raw.id, version: typeof raw.version === "number" ? raw.version : 0, publishedAt: raw.published_at, periods };
}

/**
 * The class's newest published timetable, or null when the office has never published one (the class's families then see none).
 * Reads the class's newest publications (up to one page) and takes the newest PUBLISHED one by publication time, the rule the family
 * read uses; a draft that was started and never published is skipped.
 */
export async function apiFetchPublishedTimetable(classId: string, tenantId?: string): Promise<PublishedTimetable | null> {
  const tid = tenantIdOrThrow(tenantId);
  const r = await apiClient().get("/v1/tenants/{tenantId}/timetable-publications", {
    path: { tenantId: tid }, query: { classId, limit: API_PAGE_LIMIT }, tenantId: tid,
  });
  const published = r.publications.map(publishedFrom).filter((p): p is PublishedTimetable => p !== null);
  published.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt) || b.version - a.version);
  return published[0] ?? null;
}

/**
 * Publishes the class's periods as they are now: takes a snapshot of the active periods (`POST .../timetable-publications`) and
 * publishes it (`POST .../timetable-publications/{id}/publish`). If the second call fails the snapshot stays a draft, which no family
 * sees and a later publish does not need; publishing again takes a fresh snapshot.
 */
export async function apiPublishClassTimetable(classId: string, tenantId?: string): Promise<PublishedTimetable> {
  const tid = tenantIdOrThrow(tenantId);
  const drafted = await apiClient().post("/v1/tenants/{tenantId}/timetable-publications", {
    path: { tenantId: tid }, tenantId: tid, body: { class_id: classId },
  });
  const id = drafted.publication.id;
  if (typeof id !== "string") throw new Error("The API did not return the timetable it made.");
  const done = await apiClient().post("/v1/tenants/{tenantId}/timetable-publications/{publicationId}/publish", {
    path: { tenantId: tid, publicationId: id }, tenantId: tid,
  });
  const out = publishedFrom(done.publication);
  if (!out) throw new Error("The API did not confirm that the timetable was published.");
  return out;
}

/**
 * Whether what the class's families see is what the office sees: the same periods (day, times, subject, room) in the live list and the
 * published snapshot. Nothing published and no periods is the same (there is nothing to publish).
 */
export function timetableIsPublished(periods: ClassPeriod[], published: PublishedTimetable | null): boolean {
  const key = (p: { day: Weekday; startsAt: string; endsAt: string; subjectId: string; room: string | null }) =>
    [p.day, p.startsAt, p.endsAt, p.subjectId, p.room?.trim() ?? ""].join("|");
  const live = periods.map(key).sort();
  const seen = (published?.periods ?? []).map(key).sort();
  return live.length === seen.length && live.every((k, i) => k === seen[i]);
}
