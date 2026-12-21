import { apiFetchOwnTimetable } from "./api/studentApi";
import {
  apiAddClassPeriod,
  apiArchiveClassPeriod,
  apiFetchClassPeriods,
  apiFetchPublishedTimetable,
  apiPublishClassTimetable,
  apiUpdateClassPeriod,
  timetableIsPublished,
  type ClassPeriod,
  type NewClassPeriod,
  type PublishedTimetable,
  type UpdateClassPeriod,
} from "./api/timetableApi";
import { NotOnApiError } from "./capabilities";
import type { TimetableSlot, Weekday } from "./types";

export type { ClassPeriod, NewClassPeriod, PublishedTimetable, UpdateClassPeriod };
export { timetableIsPublished };

export const WEEKDAYS: Weekday[] = ["Mon", "Tue", "Wed", "Thu", "Fri"];

/** [start_time, label, room, teacherName] — the shape every timetable-consuming screen already renders. */
export type TimetableRow = [string, string, string, string | null];

export async function fetchClassTimetableSlots(classId: string): Promise<TimetableSlot[]> {
  throw new NotOnApiError("This timetable read");
}

/**
 * The view shape (day -> ordered rows) that StudentApp/Today/Timetable screens
 * read. Teacher name is resolved via the teacher_names() RPC rather than a
 * plain profiles(full_name) embed: a student can read teaching_assignments
 * (open tenant-wide), but profile_read_self only lets staff read another
 * profile row directly, so the embed silently comes back null for a student
 * caller. teacher_names() is a narrow security-definer lookup (id + name
 * only, teachers only, same tenant only) that a non-staff caller can use.
 */
export async function fetchClassTimetable(classId: string): Promise<Record<Weekday, TimetableRow[]>> {
  // On the API this is the signed-in learner's own class: the newest published timetable of it, whatever `classId` says (api/studentApi.ts).
  return apiFetchOwnTimetable();



}

/** API build only: a class's periods (Monday to Friday, with start and end times) for the Timetable window. */
export async function fetchClassPeriods(classId: string): Promise<ClassPeriod[]> {
  return apiFetchClassPeriods(classId);
}

/** API build only: adds one period to a class's timetable. */
export async function addClassPeriod(period: NewClassPeriod): Promise<void> {
  return apiAddClassPeriod(period);
}

/** API build only: edits one active period on a class's timetable. */
export async function updateClassPeriod(slotId: string, period: UpdateClassPeriod): Promise<void> {
  return apiUpdateClassPeriod(slotId, period);
}

/** API build only: archives one active period on a class's timetable. */
export async function archiveClassPeriod(slotId: string): Promise<void> {
  return apiArchiveClassPeriod(slotId);
}

/** API build only: the timetable a class's learners and parents see (its newest published one), or null when none was published. */
export async function fetchPublishedTimetable(classId: string): Promise<PublishedTimetable | null> {
  return apiFetchPublishedTimetable(classId);
}

/** API build only: publishes a class's periods as they are now, so its learners and parents see them. */
export async function publishClassTimetable(classId: string): Promise<PublishedTimetable> {
  return apiPublishClassTimetable(classId);
}

/** Today's timetable key, or null on a weekend when there's no school day to show. */
export function todayWeekday(now: Date = new Date()): Weekday | null {
  const short = now.toLocaleDateString("en-US", { weekday: "short" });
  return (WEEKDAYS as string[]).includes(short) ? (short as Weekday) : null;
}

/** Index of the last period whose start_time has passed — -1 before the first period starts. */
export function currentPeriodIndex(rows: TimetableRow[], now: Date = new Date()): number {
  const hhmmss = now.toTimeString().slice(0, 8);
  let idx = -1;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i]![0] <= hhmmss) idx = i;
    else break;
  }
  return idx;
}

/**
 * Replaces every slot for this class in one database call (save_class_timetable), so a save the database refuses leaves the old timetable
 * as it was. It used to delete the periods and insert the new ones as two requests, and a refusal in between lost the whole week (FIG-1431).
 */
export async function saveClassTimetable(
  tenantId: string,
  classId: string,
  slots: { day: Weekday; start_time: string; label: string; room: string | null; subject_id?: string | null }[],
): Promise<void> {
  // The API can make a period and list them; it cannot replace the week or remove a period (see addClassPeriod).
  throw new NotOnApiError("Editing a class timetable");
}
