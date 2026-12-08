import type { Tx } from "../../db/sql.js";
import { conflict, notFound, validationError } from "../../http/errors.js";
import { recordSecurityEvent } from "../audit/audit.js";
import { getClassById, getSubjectById, getTermById } from "./structure.js";
import { pgCode } from "./pgError.js";
import { ONE_ROW, pageQuery, type Page, type PageInput } from "./pagination.js";
import { examRefusal, type PaperMode } from "./examWindow.js";

function isoStamp(value: Date | string | null): string | null {
  if (value === null) return null;
  return typeof value === "string" ? value : value.toISOString();
}

function trim(value: string, field: string, max: number): string {
  const t = value.trim();
  if (t.length < 1 || t.length > max) throw validationError(`${field} must be 1–${max} characters`);
  return t;
}

async function assertHigherEd(tx: Tx, tenantId: string): Promise<void> {
  const res = await tx.query<{ institution_type: string | null }>(
    `SELECT institution_type FROM school_profiles WHERE tenant_id = $1`,
    [tenantId],
  );
  if (res.rows[0]?.institution_type !== "higher_ed") {
    throw validationError("Higher-education records require school profile institution_type higher_ed");
  }
}

/** An optional text field: absent stays absent (`undefined`), `null` or blank clears it, anything else is trimmed and length-checked. */
function optionalText(value: string | null | undefined, field: string, max: number): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value.trim() === "") return null;
  return trim(value, field, max);
}

type HeCourseRow = {
  id: string;
  tenant_id: string;
  code: string;
  title: string;
  credit_hours: string;
  department: string | null;
  created_at: Date | string;
};

const HE_COURSE_COLS = `id, tenant_id, code, title, credit_hours::text AS credit_hours, department, created_at`;

function mapHeCourse(row: HeCourseRow) {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    code: row.code,
    title: row.title,
    credit_hours: row.credit_hours,
    department: row.department,
    created_at: isoStamp(row.created_at),
  };
}

export async function createHeCourse(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    code: string;
    title: string;
    credit_hours?: number;
    department?: string | null;
    ip?: string | null;
  },
) {
  await assertHigherEd(tx, input.tenantId);
  const code = trim(input.code, "code", 32);
  const title = trim(input.title, "title", 160);
  const credit_hours = input.credit_hours ?? 3;
  if (!(credit_hours > 0) || credit_hours > 60) throw validationError("credit_hours must be greater than 0 and at most 60");
  const department = optionalText(input.department, "department", 100) ?? null;
  try {
    const res = await tx.query<HeCourseRow>(
      `INSERT INTO he_courses (tenant_id, code, title, credit_hours, department, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING ${HE_COURSE_COLS}`,
      [input.tenantId, code, title, credit_hours, department, input.actorUserId],
    );
    const row = res.rows[0]!;
    await recordSecurityEvent(tx, {
      eventType: "academics.he.course.created",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { courseId: row.id, code: row.code },
      ip: input.ip,
    });
    return mapHeCourse(row);
  } catch (err) {
    if (pgCode(err) === "23505") throw conflict("A course with this code already exists");
    throw err;
  }
}

/**
 * Change a course's title and/or department (`null` or blank clears the department). The code and the credit hours never change:
 * grades are weighted by credit hours, so a silent edit would rewrite history. The row is locked first, so two edits at once cannot
 * both believe they changed the same values. Sending what the course already has changes nothing and is not audited. Audited with
 * the names of the fields that changed, never their values.
 */
export async function updateHeCourse(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    courseId: string;
    title?: string;
    department?: string | null;
    ip?: string | null;
  },
) {
  await assertHigherEd(tx, input.tenantId);
  const current = await tx.query<HeCourseRow>(
    `SELECT ${HE_COURSE_COLS} FROM he_courses WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
    [input.tenantId, input.courseId],
  );
  const before = current.rows[0];
  if (!before) throw notFound("Course not found");
  const title = input.title === undefined ? before.title : trim(input.title, "title", 160);
  const department = input.department === undefined ? before.department : (optionalText(input.department, "department", 100) ?? null);
  const fields: string[] = [];
  if (title !== before.title) fields.push("title");
  if (department !== before.department) fields.push("department");
  if (fields.length === 0) return mapHeCourse(before);
  const res = await tx.query<HeCourseRow>(
    `UPDATE he_courses SET title = $3, department = $4 WHERE tenant_id = $1 AND id = $2 RETURNING ${HE_COURSE_COLS}`,
    [input.tenantId, input.courseId, title, department],
  );
  const row = res.rows[0]!;
  await recordSecurityEvent(tx, {
    eventType: "academics.he.course.updated",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { courseId: row.id, fields },
    ip: input.ip,
  });
  return mapHeCourse(row);
}

export async function listHeCourses(tx: Tx, input: { tenantId: string; page: PageInput; id?: string }) {
  await assertHigherEd(tx, input.tenantId);
  const res = await pageQuery<{ id: string }>(
    tx,
    `SELECT ${HE_COURSE_COLS}
       FROM he_courses WHERE tenant_id = $1`,
    [input.tenantId],
    { name: "he_courses", expr: "lower(q.code)", type: "text", dir: "asc" },
    input.page,
    input.id,
  );
  const items = (res.rows as unknown as HeCourseRow[]).map(mapHeCourse);
  return { items, page: res.page };
}

/** A9-6: by-id lookup through the same query and scope as the list. */
export async function getHeCourseById(tx: Tx, input: { tenantId: string; id: string }) {
  return (await listHeCourses(tx, { ...input, page: ONE_ROW })).items[0] ?? null;
}

type HeSectionRow = {
  id: string;
  tenant_id: string;
  course_id: string;
  term_id: string;
  label: string;
  instructor_staff_id: string | null;
  room: string | null;
  capacity: number | null;
  created_at: Date | string;
};

const HE_SECTION_COLS = `id, tenant_id, course_id, term_id, label, instructor_staff_id, room, capacity, created_at`;

function mapHeSection(row: HeSectionRow) {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    course_id: row.course_id,
    term_id: row.term_id,
    label: row.label,
    instructor_staff_id: row.instructor_staff_id,
    room: row.room,
    capacity: row.capacity,
    created_at: isoStamp(row.created_at),
  };
}

const MAX_SECTION_CAPACITY = 10000;

function checkedCapacity(value: number | null): number | null {
  if (value === null) return null;
  if (!Number.isInteger(value) || value < 1 || value > MAX_SECTION_CAPACITY) {
    throw validationError(`capacity must be a whole number from 1 to ${MAX_SECTION_CAPACITY}, or null for no limit`);
  }
  return value;
}

/**
 * How many learners hold a seat in a section now: the same count the screens show as "enrolled" (an enrolled learner who is still
 * active). A withdrawn enrolment, or an archived learner, does not hold a seat.
 */
async function seatsTaken(tx: Tx, tenantId: string, sectionId: string): Promise<number> {
  const res = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n
       FROM he_enrolments e
       JOIN learners l ON l.tenant_id = e.tenant_id AND l.id = e.learner_id
      WHERE e.tenant_id = $1 AND e.section_id = $2 AND e.status = 'enrolled' AND l.active = true AND l.archived_at IS NULL`,
    [tenantId, sectionId],
  );
  return res.rows[0]!.n;
}

/**
 * An instructor is an ACTIVE staff record of this school (migration 107 also makes "of this school" a database rule). A staff id
 * that is unknown, archived or another school's is the same answer: the other school's record is invisible to this one (RLS).
 */
async function assertActiveInstructor(tx: Tx, tenantId: string, staffId: string): Promise<void> {
  const staff = await tx.query(
    `SELECT 1 FROM staff_members WHERE tenant_id = $1 AND id = $2 AND active = true AND archived_at IS NULL`,
    [tenantId, staffId],
  );
  if (staff.rowCount === 0) throw validationError("instructor_staff_id must be an active staff member in this school");
}

export async function createHeSection(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    course_id: string;
    term_id: string;
    label: string;
    instructor_staff_id?: string | null;
    room?: string | null;
    capacity?: number | null;
    ip?: string | null;
  },
) {
  await assertHigherEd(tx, input.tenantId);
  await getTermById(tx, { tenantId: input.tenantId, termId: input.term_id });
  const course = await tx.query(`SELECT id FROM he_courses WHERE tenant_id = $1 AND id = $2`, [input.tenantId, input.course_id]);
  if (course.rowCount === 0) throw notFound("Course not found");
  const label = trim(input.label, "label", 32);
  const room = optionalText(input.room, "room", 64) ?? null;
  const capacity = checkedCapacity(input.capacity ?? null);
  const instructor = input.instructor_staff_id ?? null;
  if (instructor !== null) await assertActiveInstructor(tx, input.tenantId, instructor);
  let row: HeSectionRow;
  try {
    const res = await tx.query<HeSectionRow>(
      `INSERT INTO he_sections (tenant_id, course_id, term_id, label, instructor_staff_id, room, capacity, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING ${HE_SECTION_COLS}`,
      [input.tenantId, input.course_id, input.term_id, label, instructor, room, capacity, input.actorUserId],
    );
    row = res.rows[0]!;
  } catch (err) {
    const code = pgCode(err);
    if (code === "23505") throw conflict("A section with this label already exists for the course and term");
    // The staff check above already refused a missing or archived record; this is the database rule (same school) answering a race.
    if (code === "23503") throw validationError("instructor_staff_id must be an active staff member in this school");
    throw err;
  }
  if (instructor !== null) {
    await recordSecurityEvent(tx, {
      eventType: "academics.he.section.instructor_changed",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { sectionId: row.id, fromStaffMemberId: null, toStaffMemberId: instructor },
      ip: input.ip,
    });
  }
  return mapHeSection(row);
}

/**
 * Change a section's instructor, room and/or capacity (`null` clears each; absent leaves it). The course, the term and the label
 * never change. The row is locked first, so two changes at once cannot both believe they replaced the same value.
 *
 *  - Instructor: sending the one the section already has changes nothing and is not re-checked (so a form that sends the whole
 *    section back still saves after that person was archived). Audited with the old and the new staff id.
 *  - Room (1-64 characters) and capacity (a whole number 1-10000): a blank room clears it. Capacity cannot be set below the number
 *    of learners holding a seat now (`409`), so a screen never reads "12 / 10"; a section above its capacity from before can still
 *    be saved with the same capacity. The database does not stop an enrolment above capacity (as on the Supabase build): the number
 *    is shown, not enforced. Audited with the names of the fields that changed, never their values.
 *  - Sending only what the section already has changes nothing and writes no audit event.
 */
export async function updateHeSection(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    sectionId: string;
    instructor_staff_id?: string | null;
    room?: string | null;
    capacity?: number | null;
    ip?: string | null;
  },
) {
  await assertHigherEd(tx, input.tenantId);
  const current = await tx.query<HeSectionRow>(
    `SELECT ${HE_SECTION_COLS} FROM he_sections WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
    [input.tenantId, input.sectionId],
  );
  const before = current.rows[0];
  if (!before) throw notFound("Section not found");
  const instructor = input.instructor_staff_id === undefined ? before.instructor_staff_id : input.instructor_staff_id;
  const room = input.room === undefined ? before.room : (optionalText(input.room, "room", 64) ?? null);
  const capacity = input.capacity === undefined ? before.capacity : checkedCapacity(input.capacity);
  const instructorChanged = instructor !== before.instructor_staff_id;
  const fields: string[] = [];
  if (room !== before.room) fields.push("room");
  if (capacity !== before.capacity) fields.push("capacity");
  if (!instructorChanged && fields.length === 0) return mapHeSection(before);
  if (instructorChanged && instructor !== null) await assertActiveInstructor(tx, input.tenantId, instructor);
  if (capacity !== before.capacity && capacity !== null) {
    const taken = await seatsTaken(tx, input.tenantId, input.sectionId);
    if (capacity < taken) {
      throw conflict(`capacity cannot be less than the ${taken} learner${taken === 1 ? "" : "s"} enrolled now`);
    }
  }
  let row: HeSectionRow;
  try {
    const res = await tx.query<HeSectionRow>(
      `UPDATE he_sections SET instructor_staff_id = $3, room = $4, capacity = $5
        WHERE tenant_id = $1 AND id = $2 RETURNING ${HE_SECTION_COLS}`,
      [input.tenantId, input.sectionId, instructor, room, capacity],
    );
    row = res.rows[0]!;
  } catch (err) {
    if (pgCode(err) === "23503") throw validationError("instructor_staff_id must be an active staff member in this school");
    throw err;
  }
  if (instructorChanged) {
    await recordSecurityEvent(tx, {
      eventType: "academics.he.section.instructor_changed",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { sectionId: row.id, fromStaffMemberId: before.instructor_staff_id, toStaffMemberId: row.instructor_staff_id },
      ip: input.ip,
    });
  }
  if (fields.length > 0) {
    await recordSecurityEvent(tx, {
      eventType: "academics.he.section.updated",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { sectionId: row.id, fields },
      ip: input.ip,
    });
  }
  return mapHeSection(row);
}

// ---------------------------------------------------------------- a section's weekly meetings (W1.8)

export interface PublicHeMeeting {
  id: string;
  tenantId: string;
  section_id: string;
  /** 1 = Monday ... 7 = Sunday, as `timetable_slots`. */
  day_of_week: number;
  /** `HH:MM:SS`. */
  starts_at: string;
  ends_at: string;
  /** What the meeting is (Lecture, Lab, Tutorial ...): free text, optional. */
  label: string | null;
  room: string | null;
  active: boolean;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

type HeMeetingRow = {
  id: string;
  tenant_id: string;
  section_id: string;
  day_of_week: number;
  starts_at: string;
  ends_at: string;
  label: string | null;
  room: string | null;
  active: boolean;
  archived_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

const HE_MEETING_COLS = `id, tenant_id, section_id, day_of_week, starts_at::text AS starts_at, ends_at::text AS ends_at,
            label, room, active, archived_at, created_at, updated_at`;

function mapHeMeeting(row: HeMeetingRow): PublicHeMeeting {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    section_id: row.section_id,
    day_of_week: row.day_of_week,
    starts_at: String(row.starts_at).slice(0, 8),
    ends_at: String(row.ends_at).slice(0, 8),
    label: row.label,
    room: row.room,
    active: row.active,
    archived_at: row.archived_at ? isoStamp(row.archived_at) : null,
    created_at: isoStamp(row.created_at)!,
    updated_at: isoStamp(row.updated_at)!,
  };
}

function meetingTime(value: string): string {
  return value.length === 5 ? `${value}:00` : value;
}

function checkedMeetingTimes(day: number, startsAt: string, endsAt: string): { starts: string; ends: string } {
  if (!Number.isInteger(day) || day < 1 || day > 7) throw validationError("day_of_week must be 1 (Monday) through 7 (Sunday)");
  const starts = meetingTime(startsAt);
  const ends = meetingTime(endsAt);
  if (ends <= starts) throw validationError("ends_at must be after starts_at");
  return { starts, ends };
}

/** Same section, same weekday, active meetings: serialise writers so two requests cannot both pass the overlap check. */
async function lockMeetingDay(tx: Tx, tenantId: string, sectionId: string, day: number): Promise<void> {
  await tx.query(`SELECT pg_advisory_xact_lock(hashtext('he-meeting:' || $1 || ':' || $2 || ':' || $3))`, [
    tenantId,
    sectionId,
    String(day),
  ]);
}

async function assertNoMeetingOverlap(
  tx: Tx,
  input: { tenantId: string; sectionId: string; day: number; starts: string; ends: string; exceptId?: string },
): Promise<void> {
  const overlap = await tx.query(
    `SELECT id FROM he_section_meetings
      WHERE tenant_id = $1 AND section_id = $2 AND day_of_week = $3 AND active = true
        AND ($6::uuid IS NULL OR id <> $6::uuid)
        AND starts_at < $5::time AND ends_at > $4::time
      LIMIT 1`,
    [input.tenantId, input.sectionId, input.day, input.starts, input.ends, input.exceptId ?? null],
  );
  if ((overlap.rowCount ?? 0) > 0) throw conflict("This meeting overlaps another active meeting of the section on that day");
}

export async function getHeMeetingById(tx: Tx, input: { tenantId: string; meetingId: string }): Promise<PublicHeMeeting | null> {
  const res = await tx.query<HeMeetingRow>(
    `SELECT ${HE_MEETING_COLS} FROM he_section_meetings WHERE tenant_id = $1 AND id = $2`,
    [input.tenantId, input.meetingId],
  );
  return res.rows[0] ? mapHeMeeting(res.rows[0]) : null;
}

/** The meetings of one section, by weekday then start time. Active ones by default; `active: false` lists the archived ones. */
export async function listHeMeetings(
  tx: Tx,
  input: { tenantId: string; sectionId: string; active?: boolean; page: PageInput },
): Promise<Page<PublicHeMeeting>> {
  await assertHigherEd(tx, input.tenantId);
  const section = await tx.query(`SELECT 1 FROM he_sections WHERE tenant_id = $1 AND id = $2`, [input.tenantId, input.sectionId]);
  if (section.rowCount === 0) throw notFound("Section not found");
  const res = await pageQuery<HeMeetingRow>(
    tx,
    `SELECT ${HE_MEETING_COLS} FROM he_section_meetings WHERE tenant_id = $1 AND section_id = $2 AND active = $3`,
    [input.tenantId, input.sectionId, input.active ?? true],
    // Day 1-7 is one digit and starts_at is HH:MM:SS, so the text key sorts by day, then time (as timetable_slots).
    { name: "he_section_meetings", expr: "(q.day_of_week::text || ' ' || q.starts_at)", type: "text", dir: "asc" },
    input.page,
  );
  return { items: res.rows.map(mapHeMeeting), page: res.page };
}

export async function createHeMeeting(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    sectionId: string;
    day_of_week: number;
    starts_at: string;
    ends_at: string;
    label?: string | null;
    room?: string | null;
    ip?: string | null;
  },
): Promise<PublicHeMeeting> {
  await assertHigherEd(tx, input.tenantId);
  const { starts, ends } = checkedMeetingTimes(input.day_of_week, input.starts_at, input.ends_at);
  const label = optionalText(input.label, "label", 64) ?? null;
  const room = optionalText(input.room, "room", 64) ?? null;
  const section = await tx.query(`SELECT 1 FROM he_sections WHERE tenant_id = $1 AND id = $2`, [input.tenantId, input.sectionId]);
  if (section.rowCount === 0) throw notFound("Section not found");
  await lockMeetingDay(tx, input.tenantId, input.sectionId, input.day_of_week);
  await assertNoMeetingOverlap(tx, { tenantId: input.tenantId, sectionId: input.sectionId, day: input.day_of_week, starts, ends });
  const res = await tx.query<HeMeetingRow>(
    `INSERT INTO he_section_meetings (tenant_id, section_id, day_of_week, starts_at, ends_at, label, room, created_by)
     VALUES ($1, $2, $3, $4::time, $5::time, $6, $7, $8)
     RETURNING ${HE_MEETING_COLS}`,
    [input.tenantId, input.sectionId, input.day_of_week, starts, ends, label, room, input.actorUserId],
  );
  const row = res.rows[0]!;
  await recordSecurityEvent(tx, {
    eventType: "academics.he.section_meeting.created",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { meetingId: row.id, sectionId: row.section_id, dayOfWeek: row.day_of_week },
    ip: input.ip,
  });
  return mapHeMeeting(row);
}

/**
 * Change an ACTIVE meeting's weekday, times, label and/or room (`null` or blank clears the label or room). An archived meeting
 * cannot be edited (`400`; add a new one). The overlap rule is checked again for the new day and time, under the same lock as a
 * create. Sending what the meeting already has changes nothing and is not audited.
 */
export async function updateHeMeeting(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    meetingId: string;
    day_of_week?: number;
    starts_at?: string;
    ends_at?: string;
    label?: string | null;
    room?: string | null;
    ip?: string | null;
  },
): Promise<PublicHeMeeting> {
  await assertHigherEd(tx, input.tenantId);
  const current = await tx.query<HeMeetingRow>(
    `SELECT ${HE_MEETING_COLS} FROM he_section_meetings WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
    [input.tenantId, input.meetingId],
  );
  const before = current.rows[0];
  if (!before) throw notFound("Meeting not found");
  if (!before.active) throw validationError("This meeting is archived and cannot be changed; add a new one");
  const day = input.day_of_week ?? before.day_of_week;
  const { starts, ends } = checkedMeetingTimes(day, input.starts_at ?? String(before.starts_at), input.ends_at ?? String(before.ends_at));
  const label = input.label === undefined ? before.label : (optionalText(input.label, "label", 64) ?? null);
  const room = input.room === undefined ? before.room : (optionalText(input.room, "room", 64) ?? null);
  const fields: string[] = [];
  if (day !== before.day_of_week) fields.push("day_of_week");
  if (starts !== meetingTime(String(before.starts_at).slice(0, 8))) fields.push("starts_at");
  if (ends !== meetingTime(String(before.ends_at).slice(0, 8))) fields.push("ends_at");
  if (label !== before.label) fields.push("label");
  if (room !== before.room) fields.push("room");
  if (fields.length === 0) return mapHeMeeting(before);
  await lockMeetingDay(tx, input.tenantId, before.section_id, day);
  await assertNoMeetingOverlap(tx, { tenantId: input.tenantId, sectionId: before.section_id, day, starts, ends, exceptId: before.id });
  const res = await tx.query<HeMeetingRow>(
    `UPDATE he_section_meetings
        SET day_of_week = $3, starts_at = $4::time, ends_at = $5::time, label = $6, room = $7, updated_at = now()
      WHERE tenant_id = $1 AND id = $2
      RETURNING ${HE_MEETING_COLS}`,
    [input.tenantId, input.meetingId, day, starts, ends, label, room],
  );
  const row = res.rows[0]!;
  await recordSecurityEvent(tx, {
    eventType: "academics.he.section_meeting.updated",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { meetingId: row.id, sectionId: row.section_id, fields },
    ip: input.ip,
  });
  return mapHeMeeting(row);
}

/**
 * Archive a meeting: it leaves the section's active list and frees its time. Kept in history, never deleted, no restore. An
 * already archived meeting is returned as it is, with no second audit event (so a repeat is safe); an unknown one is `404`.
 */
export async function archiveHeMeeting(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; meetingId: string; ip?: string | null },
): Promise<PublicHeMeeting> {
  await assertHigherEd(tx, input.tenantId);
  const res = await tx.query<HeMeetingRow>(
    `UPDATE he_section_meetings SET active = false, archived_at = now(), updated_at = now()
      WHERE tenant_id = $1 AND id = $2 AND active = true
      RETURNING ${HE_MEETING_COLS}`,
    [input.tenantId, input.meetingId],
  );
  const row = res.rows[0];
  if (!row) {
    const existing = await getHeMeetingById(tx, { tenantId: input.tenantId, meetingId: input.meetingId });
    if (!existing) throw notFound("Meeting not found");
    return existing;
  }
  await recordSecurityEvent(tx, {
    eventType: "academics.he.section_meeting.archived",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { meetingId: row.id, sectionId: row.section_id, dayOfWeek: row.day_of_week },
    ip: input.ip,
  });
  return mapHeMeeting(row);
}

export async function listHeSections(tx: Tx, input: { tenantId: string; courseId?: string; page: PageInput; id?: string }) {
  await assertHigherEd(tx, input.tenantId);
  const params: unknown[] = [input.tenantId];
  const extra = input.courseId ? " AND course_id = $2" : "";
  if (input.courseId) params.push(input.courseId);
  const res = await pageQuery<{ id: string }>(
    tx,
    `SELECT ${HE_SECTION_COLS} FROM he_sections WHERE tenant_id = $1${extra}`,
    params,
    { name: "he_sections", expr: "q.label", type: "text", dir: "asc" },
    input.page,
    input.id,
  );
  const items = (res.rows as unknown as HeSectionRow[]).map(mapHeSection);
  return { items, page: res.page };
}

/** A9-6: by-id lookup through the same query and scope as the list. */
export async function getHeSectionById(tx: Tx, input: { tenantId: string; id: string }) {
  return (await listHeSections(tx, { ...input, page: ONE_ROW })).items[0] ?? null;
}

// ---------------------------------------------------------------- an instructor's own sections (docs/TEACHER-READS.md, Part 3)

/**
 * "The caller is this section's instructor": the section names a staff record that is ACTIVE and linked to the caller's account.
 * Stricter than "a staff record exists", like `teachingClassIds`: an archived record, or one linked to someone else, never counts.
 * `$userParam` is the placeholder of the caller's user id in the query that embeds this.
 */
const instructedBy = (userParam: string) =>
  `JOIN staff_members sm ON sm.tenant_id = s.tenant_id AND sm.id = s.instructor_staff_id
                        AND sm.user_id = ${userParam} AND sm.active = true AND sm.archived_at IS NULL`;

/** Only an ENROLLED learner who is still ACTIVE counts: a withdrawn enrolment, or an archived learner, is not on a lecturer's roster. */
const ENROLLED_ACTIVE_LEARNER = `e.status = 'enrolled' AND l.active = true AND l.archived_at IS NULL`;

export interface TeachingHeSection {
  id: string;
  course_id: string;
  course_code: string;
  course_title: string;
  term_id: string;
  term_label: string;
  label: string;
  room: string | null;
  capacity: number | null;
  enrolled_count: number;
}

/**
 * The sections whose instructor is the caller, with the course, the term and how many learners are enrolled now. Empty for a caller
 * with no linked, active staff record. By course code, then section label. The caller's user id is a bound parameter, so a cursor
 * cannot be replayed by another lecturer.
 */
export async function listHeSectionsOfInstructor(
  tx: Tx,
  input: { tenantId: string; userId: string; page: PageInput },
): Promise<Page<TeachingHeSection>> {
  await assertHigherEd(tx, input.tenantId);
  const res = await pageQuery<TeachingHeSection>(
    tx,
    `SELECT s.id, s.course_id, c.code AS course_code, c.title AS course_title, s.term_id, t.label AS term_label, s.label, s.room, s.capacity,
            (SELECT count(*)::int
               FROM he_enrolments e
               JOIN learners l ON l.tenant_id = e.tenant_id AND l.id = e.learner_id
              WHERE e.tenant_id = s.tenant_id AND e.section_id = s.id AND ${ENROLLED_ACTIVE_LEARNER}) AS enrolled_count
       FROM he_sections s
       ${instructedBy("$2")}
       JOIN he_courses c ON c.tenant_id = s.tenant_id AND c.id = s.course_id
       JOIN academic_terms t ON t.tenant_id = s.tenant_id AND t.id = s.term_id
      WHERE s.tenant_id = $1`,
    [input.tenantId, input.userId],
    { name: "teaching_he_sections", expr: "lower(q.course_code) || ' ' || lower(q.label)", type: "text", dir: "asc" },
    input.page,
  );
  return {
    items: res.rows.map((r) => ({
      id: r.id,
      course_id: r.course_id,
      course_code: r.course_code,
      course_title: r.course_title,
      term_id: r.term_id,
      term_label: r.term_label,
      label: r.label,
      room: r.room,
      capacity: r.capacity,
      enrolled_count: r.enrolled_count,
    })),
    page: res.page,
  };
}

export interface TeachingHeEnrolment {
  id: string;
  learner_id: string;
  full_name: string;
  admission_no: string;
}

/**
 * The learners enrolled in one section the caller instructs: name and admission number only (no date of birth, gender, boarding
 * or contacts). A section that does not exist here, belongs to another school, or has another instructor is `not found`: the answer
 * never says which. By name.
 */
export async function listHeSectionRosterOfInstructor(
  tx: Tx,
  input: { tenantId: string; userId: string; sectionId: string; page: PageInput },
): Promise<Page<TeachingHeEnrolment>> {
  await assertHigherEd(tx, input.tenantId);
  const mine = await tx.query(
    `SELECT 1 FROM he_sections s ${instructedBy("$3")} WHERE s.tenant_id = $1 AND s.id = $2`,
    [input.tenantId, input.sectionId, input.userId],
  );
  if (mine.rowCount === 0) throw notFound("Section not found");
  const res = await pageQuery<TeachingHeEnrolment>(
    tx,
    `SELECT e.id, e.learner_id, l.full_name, l.admission_no
       FROM he_enrolments e
       JOIN learners l ON l.tenant_id = e.tenant_id AND l.id = e.learner_id
      WHERE e.tenant_id = $1 AND e.section_id = $2 AND ${ENROLLED_ACTIVE_LEARNER}`,
    [input.tenantId, input.sectionId],
    { name: "teaching_he_roster", expr: "lower(q.full_name)", type: "text", dir: "asc" },
    input.page,
  );
  return {
    items: res.rows.map((r) => ({ id: r.id, learner_id: r.learner_id, full_name: r.full_name, admission_no: r.admission_no })),
    page: res.page,
  };
}

type HeEnrolmentRow = {
  id: string;
  tenant_id: string;
  section_id: string;
  learner_id: string;
  status: string;
  withdrawn_at: Date | string | null;
  created_at: Date | string;
};

const HE_ENROLMENT_COLS = `id, tenant_id, section_id, learner_id, status, withdrawn_at, created_at`;

function mapHeEnrolment(row: HeEnrolmentRow) {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    section_id: row.section_id,
    learner_id: row.learner_id,
    status: row.status,
    withdrawn_at: row.withdrawn_at ? isoStamp(row.withdrawn_at) : null,
    created_at: isoStamp(row.created_at),
  };
}

export async function createHeEnrolment(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; section_id: string; learner_id: string; ip?: string | null },
) {
  await assertHigherEd(tx, input.tenantId);
  const section = await tx.query(`SELECT id FROM he_sections WHERE tenant_id = $1 AND id = $2`, [input.tenantId, input.section_id]);
  if (section.rowCount === 0) throw notFound("Section not found");
  const learner = await tx.query(`SELECT id FROM learners WHERE tenant_id = $1 AND id = $2 AND active = true`, [input.tenantId, input.learner_id]);
  if (learner.rowCount === 0) throw validationError("learner_id must be an active learner in this school");
  // Asked before the insert, not after the unique violation: a failed statement leaves the transaction unusable. The unique index
  // still answers a race below.
  const prior = await tx.query<{ status: string }>(
    `SELECT status FROM he_enrolments WHERE tenant_id = $1 AND section_id = $2 AND learner_id = $3`,
    [input.tenantId, input.section_id, input.learner_id],
  );
  if (prior.rows[0]) {
    throw conflict(
      prior.rows[0].status === "withdrawn"
        ? "Learner withdrew from this section; a withdrawn enrolment cannot be re-opened"
        : "Learner is already enrolled in this section",
    );
  }
  try {
    const res = await tx.query<HeEnrolmentRow>(
      `INSERT INTO he_enrolments (tenant_id, section_id, learner_id, created_by)
       VALUES ($1, $2, $3, $4)
       RETURNING ${HE_ENROLMENT_COLS}`,
      [input.tenantId, input.section_id, input.learner_id, input.actorUserId],
    );
    const row = res.rows[0]!;
    await recordSecurityEvent(tx, {
      eventType: "academics.he.enrolment.created",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { enrolmentId: row.id, sectionId: row.section_id, learnerId: row.learner_id },
      ip: input.ip,
    });
    return mapHeEnrolment(row);
  } catch (err) {
    if (pgCode(err) === "23505") throw conflict("Learner is already enrolled in this section");
    throw err;
  }
}

/**
 * Withdraw a learner from a section: the enrolment's status becomes `withdrawn`, with the time and the person who did it. Never a
 * delete: the row, and any grade on it, stay (a grade on a withdrawn enrolment can still be corrected, never first recorded). The
 * learner stops holding a seat and leaves the instructor's roster at once. Final: a withdrawn enrolment cannot be re-opened (the
 * database refuses it for the runtime role) and the learner cannot be enrolled in that section again (`409` from enrol). Withdrawing
 * one that is already withdrawn returns it unchanged, with no second audit event, so a repeat or a retry is safe. The row is locked
 * first, which also makes a first grade that is being recorded at the same moment finish before the withdrawal.
 */
export async function withdrawHeEnrolment(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; enrolmentId: string; ip?: string | null },
) {
  await assertHigherEd(tx, input.tenantId);
  const current = await tx.query<HeEnrolmentRow>(
    `SELECT ${HE_ENROLMENT_COLS} FROM he_enrolments WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
    [input.tenantId, input.enrolmentId],
  );
  const before = current.rows[0];
  if (!before) throw notFound("Enrolment not found");
  if (before.status === "withdrawn") return mapHeEnrolment(before);
  const res = await tx.query<HeEnrolmentRow>(
    `UPDATE he_enrolments SET status = 'withdrawn', withdrawn_at = now(), withdrawn_by = $3
      WHERE tenant_id = $1 AND id = $2
      RETURNING ${HE_ENROLMENT_COLS}`,
    [input.tenantId, input.enrolmentId, input.actorUserId],
  );
  const row = res.rows[0]!;
  await recordSecurityEvent(tx, {
    eventType: "academics.he.enrolment.withdrawn",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { enrolmentId: row.id, sectionId: row.section_id, learnerId: row.learner_id },
    ip: input.ip,
  });
  return mapHeEnrolment(row);
}

export async function listHeEnrolments(tx: Tx, input: { tenantId: string; sectionId?: string; page: PageInput; id?: string }) {
  await assertHigherEd(tx, input.tenantId);
  const params: unknown[] = [input.tenantId];
  const extra = input.sectionId ? " AND section_id = $2" : "";
  if (input.sectionId) params.push(input.sectionId);
  const res = await pageQuery<{ id: string }>(
    tx,
    `SELECT ${HE_ENROLMENT_COLS} FROM he_enrolments WHERE tenant_id = $1${extra}`,
    params,
    { name: "he_enrolments", expr: "q.created_at", type: "timestamptz", dir: "asc" },
    input.page,
    input.id,
  );
  const items = (res.rows as unknown as HeEnrolmentRow[]).map(mapHeEnrolment);
  return { items, page: res.page };
}

/** A9-6: by-id lookup through the same query and scope as the list. */
export async function getHeEnrolmentById(tx: Tx, input: { tenantId: string; id: string }) {
  return (await listHeEnrolments(tx, { ...input, page: ONE_ROW })).items[0] ?? null;
}

export interface PublicHeGrade {
  id: string;
  tenantId: string;
  enrolment_id: string;
  score: string;
  grade: string | null;
  graded_at: string;
  graded_by: string | null;
  row_version: number;
}

type HeGradeRow = {
  id: string;
  tenant_id: string;
  enrolment_id: string;
  score: string;
  grade: string | null;
  graded_at: Date | string;
  graded_by: string | null;
  row_version: number;
};

const HE_GRADE_COLS = `id, tenant_id, enrolment_id, score::text AS score, grade, graded_at, graded_by, row_version`;

function mapHeGrade(row: HeGradeRow): PublicHeGrade {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    enrolment_id: row.enrolment_id,
    score: row.score,
    grade: row.grade,
    graded_at: isoStamp(row.graded_at)!,
    graded_by: row.graded_by,
    row_version: row.row_version,
  };
}

function gradeInput(score: number, grade: string | null | undefined): string | null {
  if (!(score >= 0) || score > 10000) throw validationError("score must be between 0 and 10000");
  return grade === undefined || grade === null || grade.trim() === "" ? null : trim(grade, "grade", 16);
}

async function gradeRef(tx: Tx, tenantId: string, row: HeGradeRow): Promise<{ type: string; id: string }> {
  if (row.row_version === 1) return { type: "he_grade", id: row.id };
  const rev = await tx.query<{ id: string }>(
    `SELECT id FROM he_grade_revisions WHERE tenant_id = $1 AND grade_id = $2 AND resulting_row_version = $3`,
    [tenantId, row.id, row.row_version],
  );
  return { type: "he_grade_revision", id: rev.rows[0]!.id };
}

/**
 * OD-5 ordinary grade submission. One current grade per enrolment (unique index, migration 035).
 * Refused for a withdrawn enrolment. Resending the same grade is safe (outcome "unchanged");
 * a different grade on an existing one is refused: use correctHeGrade.
 */
export async function recordHeGrade(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; enrolmentId: string; score: number; grade?: string | null; ip?: string | null },
): Promise<{ grade: PublicHeGrade; outcome: "created" | "unchanged"; ref: { type: string; id: string } }> {
  await assertHigherEd(tx, input.tenantId);
  // No row lock here: withdrawing an enrolment (migration 132) locks the row and waits for a grade insert in flight (the grade's
  // foreign key share-locks it), and the he_grades_guard trigger re-checks 'enrolled' at insert time (migration 035).
  const enrolment = await tx.query<{ status: string }>(
    `SELECT status FROM he_enrolments WHERE tenant_id = $1 AND id = $2`,
    [input.tenantId, input.enrolmentId],
  );
  if (enrolment.rowCount === 0) throw notFound("Enrolment not found");
  if (enrolment.rows[0]!.status !== "enrolled") {
    throw conflict("This enrolment is withdrawn. Grades cannot be submitted for it; an existing grade can only be corrected.");
  }
  const grade = gradeInput(input.score, input.grade);
  const current = await tx.query<HeGradeRow>(
    `SELECT ${HE_GRADE_COLS} FROM he_grades WHERE tenant_id = $1 AND enrolment_id = $2 FOR UPDATE`,
    [input.tenantId, input.enrolmentId],
  );
  const existing = current.rows[0];
  if (existing) {
    const same = await tx.query<{ same: boolean }>(`SELECT ($1::numeric = $2::numeric) AS same`, [existing.score, input.score]);
    if (same.rows[0]?.same && existing.grade === grade) {
      return { grade: mapHeGrade(existing), outcome: "unchanged", ref: await gradeRef(tx, input.tenantId, existing) };
    }
    throw conflict("A grade already exists for this enrolment. Record a correction to change it.");
  }
  try {
    const res = await tx.query<HeGradeRow>(
      `INSERT INTO he_grades (tenant_id, enrolment_id, score, grade, graded_by)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING ${HE_GRADE_COLS}`,
      [input.tenantId, input.enrolmentId, input.score, grade, input.actorUserId],
    );
    const row = res.rows[0]!;
    // Review A9-12: grades are audited (ids only, no score).
    await recordSecurityEvent(tx, {
      eventType: "academics.he.grade.recorded",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { gradeId: row.id, enrolmentId: row.enrolment_id },
      ip: input.ip,
    });
    return { grade: mapHeGrade(row), outcome: "created", ref: { type: "he_grade", id: row.id } };
  } catch (err) {
    const code = pgCode(err);
    if (code === "23505") throw conflict("A grade was recorded for this enrolment at the same time");
    if (code === "23514") throw conflict("This enrolment is withdrawn. Grades cannot be submitted for it.");
    throw err;
  }
}

/**
 * OD-5 authorised correction of an existing grade, against its current row_version, with a reason.
 * Allowed on a withdrawn enrolment (historical correction); it never creates a first grade, so it
 * cannot re-open a withdrawn enrolment. The previous grade stays in he_grade_revisions.
 */
export async function correctHeGrade(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    enrolmentId: string;
    score: number;
    grade?: string | null;
    reason: string;
    rowVersion: number;
    ip?: string | null;
  },
): Promise<{ grade: PublicHeGrade; ref: { type: string; id: string } }> {
  await assertHigherEd(tx, input.tenantId);
  const enrolment = await tx.query(`SELECT 1 FROM he_enrolments WHERE tenant_id = $1 AND id = $2`, [input.tenantId, input.enrolmentId]);
  if (enrolment.rowCount === 0) throw notFound("Enrolment not found");
  const grade = gradeInput(input.score, input.grade);
  const reason = input.reason.trim();
  if (reason.length < 5 || reason.length > 500) throw validationError("reason must be 5–500 characters");
  const current = await tx.query<HeGradeRow>(
    `SELECT ${HE_GRADE_COLS} FROM he_grades WHERE tenant_id = $1 AND enrolment_id = $2 FOR UPDATE`,
    [input.tenantId, input.enrolmentId],
  );
  const existing = current.rows[0];
  if (!existing) throw conflict("There is no grade to correct for this enrolment");
  if (input.rowVersion !== existing.row_version) throw conflict("The grade was changed by someone else");
  const same = await tx.query<{ same: boolean }>(`SELECT ($1::numeric = $2::numeric) AS same`, [existing.score, input.score]);
  if (same.rows[0]?.same && existing.grade === grade) throw validationError("The correction does not change the grade");
  try {
    const revision = await tx.query<{ id: string }>(
      `INSERT INTO he_grade_revisions
         (tenant_id, grade_id, previous_score, previous_grade, new_score, new_grade, resulting_row_version, reason, revised_by)
       VALUES ($1, $2, $3::numeric, $4, $5, $6, $7, $8, $9)
       RETURNING id`,
      [input.tenantId, existing.id, existing.score, existing.grade, input.score, grade, existing.row_version + 1, reason, input.actorUserId],
    );
    const updated = await tx.query<HeGradeRow>(
      `UPDATE he_grades SET score = $3, grade = $4, graded_at = now(), graded_by = $5, row_version = row_version + 1
        WHERE id = $1 AND row_version = $2
        RETURNING ${HE_GRADE_COLS}`,
      [existing.id, existing.row_version, input.score, grade, input.actorUserId],
    );
    const row = updated.rows[0];
    if (!row) throw conflict("The grade was changed by someone else");
    await recordSecurityEvent(tx, {
      eventType: "academics.he.grade.corrected",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { gradeId: row.id, revisionId: revision.rows[0]!.id, fromRowVersion: existing.row_version, toRowVersion: row.row_version },
      ip: input.ip,
    });
    return { grade: mapHeGrade(row), ref: { type: "he_grade_revision", id: revision.rows[0]!.id } };
  } catch (err) {
    const code = pgCode(err);
    if (code === "23505" || code === "FB409") throw conflict("The grade was changed by someone else");
    throw err;
  }
}

/** Current grade of an enrolment (null when none). */
export async function getHeGradeForEnrolment(tx: Tx, input: { tenantId: string; enrolmentId: string }): Promise<PublicHeGrade | null> {
  await assertHigherEd(tx, input.tenantId);
  const res = await tx.query<HeGradeRow>(`SELECT ${HE_GRADE_COLS} FROM he_grades WHERE tenant_id = $1 AND enrolment_id = $2`, [
    input.tenantId,
    input.enrolmentId,
  ]);
  return res.rows[0] ? mapHeGrade(res.rows[0]) : null;
}

/** Revision history of an enrolment's grade, oldest first. */
export async function listHeGradeRevisions(tx: Tx, input: { tenantId: string; enrolmentId: string; page: PageInput }) {
  await assertHigherEd(tx, input.tenantId);
  const res = await pageQuery<{
    id: string; tenant_id: string; grade_id: string; previous_score: string; previous_grade: string | null;
    new_score: string; new_grade: string | null; resulting_row_version: number; reason: string;
    revised_by: string; revised_at: Date | string;
  }>(
    tx,
    `SELECT v.id, v.tenant_id, v.grade_id, v.previous_score::text AS previous_score, v.previous_grade,
            v.new_score::text AS new_score, v.new_grade, v.resulting_row_version, v.reason, v.revised_by, v.revised_at
       FROM he_grade_revisions v
       JOIN he_grades g ON g.tenant_id = v.tenant_id AND g.id = v.grade_id
      WHERE v.tenant_id = $1 AND g.enrolment_id = $2`,
    [input.tenantId, input.enrolmentId],
    { name: "he_grade_revisions", expr: "q.resulting_row_version", type: "integer", dir: "asc" },
    input.page,
  );
  return {
    items: res.rows.map((r) => ({
      id: r.id,
      tenantId: r.tenant_id,
      grade_id: r.grade_id,
      previous_score: r.previous_score,
      previous_grade: r.previous_grade,
      new_score: r.new_score,
      new_grade: r.new_grade,
      resulting_row_version: r.resulting_row_version,
      reason: r.reason,
      revised_by: r.revised_by,
      revised_at: isoStamp(r.revised_at),
    })),
    page: res.page,
  };
}

/**
 * OD-5 idempotent replay: the grade exactly as the original request returned it, even if corrected
 * since. `he_grade` = version 1; `he_grade_revision` = the version that revision made.
 */
export async function getHeGradeVersion(
  tx: Tx,
  input: { tenantId: string; refType: string; refId: string },
): Promise<PublicHeGrade | null> {
  let gradeId: string;
  let version: number;
  if (input.refType === "he_grade_revision") {
    const rev = await tx.query<{ grade_id: string; resulting_row_version: number }>(
      `SELECT grade_id, resulting_row_version FROM he_grade_revisions WHERE tenant_id = $1 AND id = $2`,
      [input.tenantId, input.refId],
    );
    if (!rev.rows[0]) return null;
    gradeId = rev.rows[0].grade_id;
    version = rev.rows[0].resulting_row_version;
  } else {
    gradeId = input.refId;
    version = 1;
  }
  const cur = await tx.query<HeGradeRow>(`SELECT ${HE_GRADE_COLS} FROM he_grades WHERE tenant_id = $1 AND id = $2`, [input.tenantId, gradeId]);
  const row = cur.rows[0];
  if (!row) return null;
  if (row.row_version === version) return mapHeGrade(row);
  const made = await tx.query<{ new_score: string; new_grade: string | null; revised_at: Date | string; revised_by: string }>(
    `SELECT new_score::text AS new_score, new_grade, revised_at, revised_by
       FROM he_grade_revisions WHERE tenant_id = $1 AND grade_id = $2 AND resulting_row_version = $3`,
    [input.tenantId, gradeId, version],
  );
  if (made.rows[0]) {
    const m = made.rows[0];
    return { ...mapHeGrade(row), score: m.new_score, grade: m.new_grade, graded_at: isoStamp(m.revised_at)!, graded_by: m.revised_by, row_version: version };
  }
  const next = await tx.query<{ previous_score: string; previous_grade: string | null; previous_graded_at: Date | string; previous_graded_by: string | null }>(
    `SELECT previous_score::text AS previous_score, previous_grade, previous_graded_at, previous_graded_by
       FROM he_grade_revisions WHERE tenant_id = $1 AND grade_id = $2 AND resulting_row_version = $3`,
    [input.tenantId, gradeId, version + 1],
  );
  const n = next.rows[0];
  if (!n) return null;
  return {
    ...mapHeGrade(row),
    score: n.previous_score,
    grade: n.previous_grade,
    graded_at: isoStamp(n.previous_graded_at)!,
    graded_by: n.previous_graded_by,
    row_version: version,
  };
}

export interface OnlineExamQuestion {
  id: string;
  prompt: string;
  kind: "mcq" | "true_false" | "short_answer" | "long_answer";
  options?: string[];
  correct_answer?: string;
  model_answer?: string | null;
  points: number;
}

export type PaperKind = "exam" | "assessment";

/** The W2.12 fields of a paper, as the create and PATCH bodies carry them (absent = not given; `null` clears where allowed). */
export interface PaperFieldsInput {
  kind?: PaperKind;
  mode?: PaperMode;
  instructions?: string;
  body?: string | null;
  opens_at?: string | null;
  closes_at?: string | null;
  duration_minutes?: number | null;
  assessment_id?: string | null;
}

function validatePaperContent(input: { max_score?: number; questions?: OnlineExamQuestion[] | null }): void {
  if (input.max_score !== undefined && (!(input.max_score > 0) || input.max_score > 10000)) {
    throw validationError("max_score must be greater than 0 and at most 10000");
  }
  if (input.questions && input.questions.length > 0) {
    const ids = new Set<string>();
    for (const q of input.questions) {
      if (ids.has(q.id)) throw validationError("Duplicate question id");
      ids.add(q.id);
      if (!(q.points > 0)) throw validationError("Question points must be positive");
    }
  }
}

/**
 * The rules that tie the W2.12 fields together, checked on what the paper WILL be (the stored paper with the change laid
 * over it). Migration 156 has the same shape as CHECK constraints, so a bug here cannot store an impossible paper; this
 * gives the clear sentence. A read-only paper needs its text (a file may stand in for it once F3 exists); an online paper
 * has no typed body; the time allowed belongs to an online paper; the window must close after it opens.
 */
function checkPaperShape(p: {
  mode: PaperMode;
  body: string | null;
  duration_minutes: number | null;
  opens_at: Date | string | null;
  closes_at: Date | string | null;
  questions: OnlineExamQuestion[] | null;
}): void {
  if (p.mode === "read") {
    if (p.body === null) throw validationError("A read-only paper needs its text: type the paper in");
    if (p.questions && p.questions.length > 0) throw validationError("A read-only paper has no online questions: remove them or sit the paper online");
    if (p.duration_minutes !== null) throw validationError("duration_minutes only applies to a paper sat online");
  } else if (p.body !== null) {
    throw validationError("body is only for a read-only paper (mode \"read\")");
  }
  if (p.opens_at !== null && p.closes_at !== null && new Date(p.closes_at).getTime() <= new Date(p.opens_at).getTime()) {
    throw validationError("closes_at must be after opens_at");
  }
}

/** Instructions and the typed body are trimmed; a blank body is no body. */
function tidyText(value: string | null | undefined, max: number, field: string): string | null | undefined {
  if (value === undefined || value === null) return value;
  const t = value.trim();
  if (t.length > max) throw validationError(`${field} must be at most ${max} characters`);
  return t;
}

/**
 * The link from a paper to an assessment (the exam its scores will go into; the sending is W2.13). The assessment must be
 * of this school (the composite foreign key of migration 156 also says so), for the SAME class and subject as the paper, of
 * kind `exam`, not archived, still a draft (a published or closed exam takes no new marks, so a link to one could never be
 * used) and of the school's CURRENT term. Another school's assessment and an unknown id give the same 400.
 */
async function assertLinkable(tx: Tx, input: { tenantId: string; assessmentId: string; classId: string; subjectId: string }): Promise<void> {
  const res = await tx.query<{ class_id: string; subject_id: string; kind: string; status: string; archived_at: Date | null; term_current: boolean }>(
    `SELECT a.class_id, a.subject_id, a.kind, a.status, a.archived_at, t.is_current AS term_current
       FROM assessments a
       JOIN academic_terms t ON t.tenant_id = a.tenant_id AND t.id = a.term_id
      WHERE a.tenant_id = $1 AND a.id = $2
        FOR SHARE OF a`,
    [input.tenantId, input.assessmentId],
  );
  const a = res.rows[0];
  if (!a) throw validationError("assessment_id must be an exam of this school");
  if (a.kind !== "exam") throw validationError("assessment_id must be an exam");
  if (a.class_id !== input.classId || a.subject_id !== input.subjectId) throw validationError("assessment_id must be the exam of this paper's class and subject");
  if (a.archived_at !== null) throw conflict("That exam is archived, so a paper cannot count towards it");
  if (a.status !== "draft") throw conflict("That exam's marks are already published, so a paper cannot count towards it");
  if (!a.term_current) throw conflict("That exam is not of the current term, so a paper cannot count towards it");
}

/** What every paper read returns (never the questions, never the body: `has_body` says one exists). */
const PAPER_COLUMNS = `id, tenant_id, class_id, subject_id, title, max_score::text AS max_score, created_at, published_at, archived_at,
       kind, mode, instructions, (body IS NOT NULL) AS has_body, opens_at, closes_at, duration_minutes, assessment_id`;

interface PaperRow {
  id: string;
  tenant_id: string;
  class_id: string;
  subject_id: string;
  title: string;
  max_score: string;
  created_at: Date | string;
  published_at: Date | string | null;
  archived_at: Date | string | null;
  kind: PaperKind;
  mode: PaperMode;
  instructions: string;
  has_body: boolean;
  opens_at: Date | string | null;
  closes_at: Date | string | null;
  duration_minutes: number | null;
  assessment_id: string | null;
}

function mapPaper(row: PaperRow) {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    class_id: row.class_id,
    subject_id: row.subject_id,
    title: row.title,
    max_score: row.max_score,
    created_at: isoStamp(row.created_at),
    // migration 110: learners see a paper only once it is published (docs/STUDENT-ACCOUNTS.md)
    published_at: isoStamp(row.published_at),
    archived_at: isoStamp(row.archived_at),
    // migration 156 (W2.12)
    kind: row.kind,
    mode: row.mode,
    instructions: row.instructions,
    has_body: row.has_body,
    opens_at: isoStamp(row.opens_at),
    closes_at: isoStamp(row.closes_at),
    duration_minutes: row.duration_minutes,
    assessment_id: row.assessment_id,
  };
}

export async function createOnlinePaper(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    class_id: string;
    subject_id: string;
    title: string;
    max_score: number;
    questions?: OnlineExamQuestion[] | null;
    ip?: string | null;
  } & PaperFieldsInput,
) {
  await getClassById(tx, { tenantId: input.tenantId, classId: input.class_id });
  await getSubjectById(tx, { tenantId: input.tenantId, subjectId: input.subject_id });
  const title = trim(input.title, "title", 160);
  validatePaperContent(input);
  const mode: PaperMode = input.mode ?? "online";
  const instructions = tidyText(input.instructions, 4000, "instructions") ?? "";
  const bodyText = tidyText(input.body, 50000, "body");
  const body = bodyText === undefined || bodyText === "" ? null : bodyText;
  const opensAt = input.opens_at ?? null;
  const closesAt = input.closes_at ?? null;
  const duration = input.duration_minutes ?? null;
  checkPaperShape({ mode, body, duration_minutes: duration, opens_at: opensAt, closes_at: closesAt, questions: input.questions ?? null });
  if (input.assessment_id) {
    await assertLinkable(tx, { tenantId: input.tenantId, assessmentId: input.assessment_id, classId: input.class_id, subjectId: input.subject_id });
  }
  const res = await tx.query<PaperRow & { questions: OnlineExamQuestion[] | null }>(
    `INSERT INTO online_exam_papers (tenant_id, class_id, subject_id, title, max_score, questions, created_by,
                                     kind, mode, instructions, body, opens_at, closes_at, duration_minutes, assessment_id)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12, $13, $14, $15)
     RETURNING ${PAPER_COLUMNS}, questions`,
    [
      input.tenantId,
      input.class_id,
      input.subject_id,
      title,
      input.max_score,
      input.questions ? JSON.stringify(input.questions) : null,
      input.actorUserId,
      input.kind ?? "exam",
      mode,
      instructions,
      body,
      opensAt,
      closesAt,
      duration,
      input.assessment_id ?? null,
    ],
  );
  const row = res.rows[0]!;
  await recordSecurityEvent(tx, {
    eventType: "academics.online_exam.created",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { paperId: row.id },
    ip: input.ip,
  });
  return { ...mapPaper(row), questions: row.questions };
}

/**
 * `classIds`, when given, limits the list to those classes (the teacher reads, docs/TEACHER-READS.md: the classes the caller
 * teaches). It is a bound parameter, so it is part of the cursor fingerprint.
 */
export async function listOnlinePapers(tx: Tx, input: { tenantId: string; page: PageInput; id?: string; classIds?: readonly string[] }) {
  const params: unknown[] = [input.tenantId];
  let classClause = "";
  if (input.classIds) {
    params.push([...input.classIds]);
    classClause = ` AND class_id = ANY($${params.length}::uuid[])`;
  }
  const res = await pageQuery<{ id: string }>(
    tx,
    `SELECT ${PAPER_COLUMNS}
       FROM online_exam_papers WHERE tenant_id = $1 AND archived_at IS NULL${classClause}`,
    params,
    { name: "online_exam_papers", expr: "q.created_at", type: "timestamptz", dir: "desc" },
    input.page,
    input.id,
  );
  return { items: (res.rows as unknown as PaperRow[]).map(mapPaper), page: res.page };
}

/** A9-6: by-id lookup through the same query and scope as the list. */
export async function getOnlinePaperById(tx: Tx, input: { tenantId: string; id: string }) {
  const res = await tx.query<PaperRow>(`SELECT ${PAPER_COLUMNS} FROM online_exam_papers WHERE tenant_id = $1 AND id = $2`, [input.tenantId, input.id]);
  const row = res.rows[0];
  return row ? mapPaper(row) : null;
}

/** The staff read of one paper: the list row plus the typed body of a read-only paper (null for an online paper). No questions. */
export async function readOnlinePaper(tx: Tx, input: { tenantId: string; id: string }) {
  const res = await tx.query<PaperRow & { body: string | null }>(
    `SELECT ${PAPER_COLUMNS}, body FROM online_exam_papers WHERE tenant_id = $1 AND id = $2`,
    [input.tenantId, input.id],
  );
  const row = res.rows[0];
  if (!row) throw notFound("Exam paper not found");
  return { ...mapPaper(row), body: row.body };
}

export async function updateOnlinePaper(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; paperId: string; title?: string; max_score?: number; questions?: OnlineExamQuestion[] | null; ip?: string | null } & PaperFieldsInput,
) {
  validatePaperContent(input);
  const fields: string[] = [];
  const values: unknown[] = [input.tenantId, input.paperId];
  const set = (column: string, value: unknown) => {
    values.push(value);
    fields.push(`${column} = $${values.length}${column === "questions" ? "::jsonb" : ""}`);
  };
  if (input.title !== undefined) set("title", trim(input.title, "title", 160));
  if (input.max_score !== undefined) set("max_score", input.max_score);
  if (input.questions !== undefined) set("questions", input.questions === null ? null : JSON.stringify(input.questions));
  const found = await tx.query<PaperRow & { body: string | null; questions: OnlineExamQuestion[] | null }>(
    `SELECT ${PAPER_COLUMNS}, body, questions FROM online_exam_papers WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
    [input.tenantId, input.paperId],
  );
  const current = found.rows[0];
  if (!current) throw notFound("Exam paper not found");
  if (current.archived_at !== null) throw conflict("Archived exam papers cannot be changed");

  // W2.12 fields. What the paper will be: the stored paper with the given changes laid over it.
  const instructions = tidyText(input.instructions, 4000, "instructions");
  const bodyText = tidyText(input.body, 50000, "body");
  const next = {
    mode: input.mode ?? current.mode,
    body: bodyText === undefined ? current.body : bodyText === "" ? null : bodyText,
    duration_minutes: input.duration_minutes === undefined ? current.duration_minutes : input.duration_minutes,
    opens_at: input.opens_at === undefined ? current.opens_at : input.opens_at,
    closes_at: input.closes_at === undefined ? current.closes_at : input.closes_at,
    questions: input.questions === undefined ? current.questions : input.questions,
  };
  const fieldsGiven = [input.kind, input.mode, instructions, bodyText, input.opens_at, input.closes_at, input.duration_minutes, input.assessment_id].some((v) => v !== undefined);
  if (fieldsGiven) checkPaperShape(next);
  if (input.kind !== undefined) set("kind", input.kind);
  if (input.mode !== undefined) set("mode", input.mode);
  if (instructions !== undefined) set("instructions", instructions ?? "");
  if (bodyText !== undefined) set("body", next.body);
  if (input.opens_at !== undefined) set("opens_at", input.opens_at);
  if (input.closes_at !== undefined) set("closes_at", input.closes_at);
  if (input.duration_minutes !== undefined) set("duration_minutes", input.duration_minutes);
  if (input.assessment_id !== undefined) {
    if (input.assessment_id !== null && input.assessment_id !== current.assessment_id) {
      await assertLinkable(tx, { tenantId: input.tenantId, assessmentId: input.assessment_id, classId: current.class_id, subjectId: current.subject_id });
    }
    set("assessment_id", input.assessment_id);
  }

  if (fields.length === 0) return (await getOnlinePaperById(tx, { tenantId: input.tenantId, id: input.paperId }))!;
  const hasAttempts = async () =>
    (await tx.query<{ exists: boolean }>(`SELECT EXISTS (SELECT 1 FROM online_exam_attempts WHERE tenant_id = $1 AND paper_id = $2) AS exists`, [input.tenantId, input.paperId])).rows[0]?.exists === true;
  if (input.max_score !== undefined || input.questions !== undefined) {
    if (await hasAttempts()) throw conflict("Exam content cannot be changed after an attempt has started");
  }
  // How a paper is taken cannot change once a learner has started it (Supabase: "its class, subject and type can't change").
  if (input.mode !== undefined && input.mode !== current.mode) {
    if (await hasAttempts()) throw conflict("Exam content cannot be changed after an attempt has started");
  }
  await tx.query(`UPDATE online_exam_papers SET ${fields.join(", ")} WHERE tenant_id = $1 AND id = $2`, values);
  await recordSecurityEvent(tx, {
    eventType: "academics.online_exam.updated",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { paperId: input.paperId, fields: fields.map((field) => field.split(" = ")[0]) },
    ip: input.ip,
  });
  return (await getOnlinePaperById(tx, { tenantId: input.tenantId, id: input.paperId }))!;
}

export async function archiveOnlinePaper(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; paperId: string; ip?: string | null },
) {
  const found = await tx.query<{ archived_at: Date | string | null }>(
    `SELECT archived_at FROM online_exam_papers WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
    [input.tenantId, input.paperId],
  );
  const current = found.rows[0];
  if (!current) throw notFound("Exam paper not found");
  if (current.archived_at === null) {
    await tx.query(`UPDATE online_exam_papers SET archived_at = now() WHERE tenant_id = $1 AND id = $2`, [input.tenantId, input.paperId]);
    await recordSecurityEvent(tx, {
      eventType: "academics.online_exam.archived",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { paperId: input.paperId },
      ip: input.ip,
    });
  }
  return (await getOnlinePaperById(tx, { tenantId: input.tenantId, id: input.paperId }))!;
}

/**
 * Publish a paper to the learners of its class (migration 110, docs/STUDENT-ACCOUNTS.md). Until then no learner sees it.
 * Publishing again changes nothing (the first time stands). There is no unpublish: a paper learners may have started stays
 * visible to them.
 */
export async function publishOnlinePaper(tx: Tx, input: { tenantId: string; actorUserId: string; paperId: string; ip?: string | null }) {
  const found = await tx.query<{ archived_at: Date | string | null }>(
    `SELECT archived_at FROM online_exam_papers WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
    [input.tenantId, input.paperId],
  );
  if (!found.rows[0]) throw notFound("Exam paper not found");
  if (found.rows[0].archived_at !== null) throw conflict("Archived exam papers cannot be published");
  const res = await tx.query<{ published_now: boolean }>(
    `UPDATE online_exam_papers SET published_at = coalesce(published_at, now())
      WHERE tenant_id = $1 AND id = $2
      RETURNING (published_at = now()) AS published_now`,
    [input.tenantId, input.paperId],
  );
  if (res.rowCount === 0) throw notFound("Exam paper not found");
  if (res.rows[0]!.published_now) {
    await recordSecurityEvent(tx, {
      eventType: "academics.online_exam.published",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { paperId: input.paperId },
      ip: input.ip,
    });
  }
  return (await getOnlinePaperById(tx, { tenantId: input.tenantId, id: input.paperId }))!;
}

export async function startOnlineAttempt(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; paperId: string; learner_id: string; ip?: string | null },
) {
  const paper = await tx.query<{ class_id: string; archived_at: Date | string | null; mode: PaperMode }>(
    `SELECT class_id, archived_at, mode FROM online_exam_papers WHERE tenant_id = $1 AND id = $2 FOR SHARE`,
    [input.tenantId, input.paperId],
  );
  if (paper.rowCount === 0) throw notFound("Exam paper not found");
  if (paper.rows[0]!.archived_at !== null) throw notFound("Exam paper not found");
  // W2.12: a read-only paper is read on screen; there is nothing to sit (the window is for the learner's own start only,
  // so an office start on a learner's behalf is not held to it).
  if (paper.rows[0]!.mode === "read") throw examRefusal("exam_read_only", "This paper is read on screen, not sat online");
  const learner = await tx.query(`SELECT id FROM learners WHERE tenant_id = $1 AND id = $2 AND active = true`, [input.tenantId, input.learner_id]);
  if (learner.rowCount === 0) throw validationError("learner_id must be an active learner in this school");
  // Review A9-4: only a learner of the paper's class may sit it; one in-progress attempt (migration 034).
  const member = await tx.query(
    `SELECT 1 FROM class_memberships WHERE tenant_id = $1 AND learner_id = $2 AND class_id = $3 LIMIT 1`,
    [input.tenantId, input.learner_id, paper.rows[0]!.class_id],
  );
  if (member.rowCount === 0) throw validationError("learner_id is not a member of the paper's class");
  let row: { id: string; tenant_id: string; paper_id: string; learner_id: string; status: string; created_at: Date | string };
  try {
    const res = await tx.query<typeof row>(
      `INSERT INTO online_exam_attempts (tenant_id, paper_id, learner_id, created_by)
       VALUES ($1, $2, $3, $4)
       RETURNING id, tenant_id, paper_id, learner_id, status, created_at`,
      [input.tenantId, input.paperId, input.learner_id, input.actorUserId],
    );
    row = res.rows[0]!;
  } catch (err) {
    if (pgCode(err) === "23505") throw conflict("This learner already has an attempt in progress on this paper");
    throw err;
  }
  await recordSecurityEvent(tx, {
    eventType: "academics.online_exam.attempt_started",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { attemptId: row.id, paperId: row.paper_id, learnerId: row.learner_id },
    ip: input.ip,
  });
  return { id: row.id, tenantId: row.tenant_id, paper_id: row.paper_id, learner_id: row.learner_id, status: row.status, submitted_at: null, created_at: isoStamp(row.created_at) };
}

/** Review A9-5: idempotent replay of start / submit re-reads the attempt by id (and its mark, once submitted). */
export async function getOnlineAttempt(tx: Tx, input: { tenantId: string; attemptId: string }) {
  const res = await tx.query<{
    id: string; tenant_id: string; paper_id: string; learner_id: string; status: string;
    submitted_at: Date | string | null; created_at: Date | string; mark_id: string | null; score: string | null;
  }>(
    `SELECT a.id, a.tenant_id, a.paper_id, a.learner_id, a.status, a.submitted_at, a.created_at,
            m.id AS mark_id, m.score::text AS score
       FROM online_exam_attempts a
       LEFT JOIN attempt_marks m ON m.tenant_id = a.tenant_id AND m.attempt_id = a.id
      WHERE a.tenant_id = $1 AND a.id = $2`,
    [input.tenantId, input.attemptId],
  );
  const row = res.rows[0];
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    paper_id: row.paper_id,
    learner_id: row.learner_id,
    status: row.status,
    submitted_at: row.submitted_at === null ? null : isoStamp(row.submitted_at),
    created_at: isoStamp(row.created_at),
    mark: row.mark_id ? { id: row.mark_id, score: row.score! } : null,
  };
}


export async function submitOnlineAttempt(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    attemptId: string;
    score?: number;
    answers?: Record<string, string>;
    ip?: string | null;
    /** Who the mark row names (default: the actor). A learner's own submission is auto-marked by nobody: null. */
    markedBy?: string | null;
    /** When auto-submitting an overdue attempt from previously saved answers, stamp submitted_at as of the deadline. */
    submittedAtOverride?: Date;
    autoSubmitted?: boolean;
  },
) {
  const attempt = await tx.query<{
    paper_id: string;
    status: string;
    max_score: string;
    questions: OnlineExamQuestion[] | null;
  }>(
    `SELECT a.paper_id, a.status, p.max_score::text AS max_score, p.questions
       FROM online_exam_attempts a
       JOIN online_exam_papers p ON p.id = a.paper_id AND p.tenant_id = a.tenant_id
      WHERE a.tenant_id = $1 AND a.id = $2
      FOR UPDATE OF a`,
    [input.tenantId, input.attemptId],
  );
  const row = attempt.rows[0];
  if (!row) throw notFound("Attempt not found");
  if (row.status !== "in_progress") throw conflict("This attempt is already submitted");

  let finalScore: number;
  let autoMarked = false;
  if (input.answers && row.questions && row.questions.length > 0) {
    let earned = 0;
    for (const q of row.questions) {
      const ans = input.answers[q.id];
      if (ans !== undefined && q.correct_answer !== undefined && ans.trim().toLowerCase() === q.correct_answer.trim().toLowerCase()) {
        earned += q.points;
      }
    }
    finalScore = Math.min(earned, Number(row.max_score));
    autoMarked = true;
  } else if (input.score !== undefined) {
    finalScore = input.score;
  } else if (input.autoSubmitted) {
    finalScore = 0;
  } else {
    throw validationError("Provide score, or answers for a paper with objective questions");
  }

  const ok = await tx.query<{ ok: boolean }>(`SELECT ($1::numeric >= 0 AND $1::numeric <= $2::numeric) AS ok`, [
    finalScore,
    row.max_score,
  ]);
  if (!ok.rows[0]?.ok) throw validationError("score must be between 0 and the paper max_score");
  const updated = await tx.query<{ id: string; status: string; submitted_at: Date | string; auto_marked: boolean }>(
    `UPDATE online_exam_attempts
        SET status = 'submitted', submitted_at = COALESCE($4::timestamptz, now()), answers = $2::jsonb, auto_marked = $3
      WHERE id = $1 AND status = 'in_progress'
      RETURNING id, status, submitted_at, auto_marked`,
    [
      input.attemptId,
      input.answers ? JSON.stringify(input.answers) : null,
      autoMarked,
      input.submittedAtOverride ? input.submittedAtOverride.toISOString() : null,
    ],
  );
  if (updated.rowCount === 0) throw conflict("This attempt is already submitted");
  const mark = await tx.query<{ id: string; score: string }>(
    `INSERT INTO attempt_marks (tenant_id, attempt_id, score, marked_by)
     VALUES ($1, $2, $3, $4)
     RETURNING id, score::text AS score`,
    [input.tenantId, input.attemptId, finalScore, input.markedBy === undefined ? input.actorUserId : input.markedBy],
  );
  await recordSecurityEvent(tx, {
    eventType: "academics.online_exam.attempt_submitted",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { attemptId: input.attemptId, paperId: row.paper_id, autoMarked, ...(input.autoSubmitted ? { autoSubmitted: true } : {}) },
    ip: input.ip,
  });
  return {
    id: updated.rows[0]!.id,
    status: updated.rows[0]!.status,
    submitted_at: isoStamp(updated.rows[0]!.submitted_at),
    auto_marked: updated.rows[0]!.auto_marked,
    mark: { id: mark.rows[0]!.id, score: mark.rows[0]!.score },
  };
}
