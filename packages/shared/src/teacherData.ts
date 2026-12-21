import {
  apiFetchClassRoster, apiFetchCurrentTerm, apiFetchTeacherClasses, apiFetchTeacherClassProgress,
  apiFetchTodayAttendanceMarks, apiWriteAttendance,
} from "./api/attendanceApi";
import { apiFetchTeacherClassTimetable } from "./api/timetableApi";
import { apiFetchMyClasses, apiFetchMyTeachingAssignments } from "./api/teachingApi";
import { apiFetchSchoolClassOptions, apiFetchSchoolSubjectOptions } from "./api/examPapersApi";
import { apiFetchNotices, apiFetchSentByMe, apiMarkNoticeRead, apiSendClassMessage } from "./api/noticesApi";
import {
  apiCorrectPublishedMark, apiFetchExamsForTerm, apiFetchGradesAccess, apiFetchMarksForExamSubject, apiFetchPublishedSubjects, apiFetchTeacherSubjectsForClass,
  apiPublishMarks, apiSaveExamMarks, apiUnpublishMarks,
} from "./api/gradesApi";
import { type GradesAccess } from "./capabilities";
import type { NoticeInfo } from "./studentData";
import { type Register } from "./attendance";
import { type AttendanceSession } from "./attendanceSession";
import type { Announcement, AttendanceMark, ClassGroup, Exam, Student, Subject, Term, Weekday } from "./types";

/**
 * Shared across every teacher screen that needs "which classes is this
 * teacher looking at" — Gradebook, Attendance's class picker, Classes,
 * Messages — so the assigned-vs-class-teacher union logic lives in one
 * place. Also shared between web and the teacher mobile app (FIG-319).
 */

/** Classes this teacher may act on: assigned via teaching_assignments, or class-teacher of. */
export async function fetchTeacherClasses(teacherId: string): Promise<ClassGroup[]> {
  return apiFetchTeacherClasses(teacherId);


}

export async function fetchCurrentTerm(): Promise<Term | null> {
  return apiFetchCurrentTerm();
}

/** Subjects this teacher is assigned to teach for one specific class. */
export async function fetchTeacherSubjectsForClass(teacherId: string, classId: string): Promise<Subject[]> {
  return apiFetchTeacherSubjectsForClass(teacherId, classId);

}

/** Whole-school announcements, plus anything addressed to this teacher personally (e.g. a principal's reminder). */
export async function fetchTeacherNotices(teacherId: string): Promise<NoticeInfo[]> {
  // On the API the inbox is the signed-in person's own: it holds what reaches them and what they wrote.
  return apiFetchNotices();


}

/** How many of a teacher's notices they haven't opened yet — drives the sidebar badge. */
export async function fetchTeacherUnreadNoticeCount(teacherId: string): Promise<number> {
  const notices = await fetchTeacherNotices(teacherId);
  return notices.filter((n) => n.unread).length;
}

/** Records that this teacher has opened a notice, so it drops off the unread badge for good. */
export async function markNoticeRead(teacherId: string, announcementId: string): Promise<void> {
  return apiMarkNoticeRead(announcementId);
}

export interface TeacherTimetableRow {
  time: string;
  label: string;
  room: string;
  subjectId: string | null;
  teacherId: string | null;    // who's assigned to this subject in this class, if any
  teacherName: string | null;
  mine: boolean;                // this teacher's own period, or a non-subject one everyone sees
}

/**
 * A class's timetable, filtered to what this teacher actually needs to see.
 * A subject-only teacher (not this class's class teacher) sees only their
 * own periods plus unlinked ones (Games, Library, Class meeting — nobody's
 * excluded from those). The class teacher sees the whole week, since it's
 * their homeroom, but each period still says whose subject it is so "why is
 * X teaching Y" never comes up — who teaches a period comes from
 * teaching_assignments, not a separate field that could drift out of sync.
 */
export async function fetchTeacherClassTimetable(classId: string, teacherId: string): Promise<{
  byDay: Record<Weekday, TeacherTimetableRow[]>;
  isClassTeacher: boolean;
}> {
  return apiFetchTeacherClassTimetable(classId, teacherId);



}

/** Everyone active in a class, for the attendance roster — same query web and mobile both need. */
export async function fetchClassRoster(classId: string): Promise<Student[]> {
  return apiFetchClassRoster(classId);
}

/** Marks already taken today for a class, so re-opening the register (or opening it on a
 *  second device) shows what was submitted rather than a blank "everyone present" state. */
export async function fetchTodayAttendanceMarks(
  classId: string, session: AttendanceSession = "morning", timeZone?: string,
): Promise<{ student_id: string; mark: AttendanceMark }[]> {
  return apiFetchTodayAttendanceMarks(classId, session, timeZone);
}

export interface MyClassRow extends ClassGroup {
  subjects: string[];
  learnerCount: number;
}

/** "My classes" — every class a teacher is assigned to, whether as class
 *  teacher or a subject teacher, with what they teach there and roll size. */
export async function fetchMyClasses(teacherId: string): Promise<MyClassRow[]> {
  return apiFetchMyClasses(teacherId);



}

/** This term's exams, for the gradebook's exam picker — web and mobile both need it. */
export async function fetchExamsForTerm(termId: string): Promise<Exam[]> {
  return apiFetchExamsForTerm(termId);
}

/** Existing scores for one exam+subject, keyed by student — only students with a saved row appear. */
export async function fetchMarksForExamSubject(
  examId: string, subjectId: string, studentIds: string[],
  /** Needed on the API (a paper belongs to a class); ignored on Supabase. */
  classId?: string,
): Promise<Record<string, number | null>> {
  return apiFetchMarksForExamSubject(examId, subjectId, studentIds, classId);
}

export interface MarkRow {
  tenant_id: string;
  exam_id: string;
  student_id: string;
  subject_id: string;
  score: number | null;
  entered_by: string;
}

/** A draft save — visible to school staff only, never to families, until publishMarks() releases
 *  that class and subject. Named saveExamMarks, not saveMarks, to avoid colliding with
 *  courseGrades.ts's higher-ed equivalent (assessment-based, different signature). */
export async function saveExamMarks(rows: MarkRow[], classId?: string): Promise<void> {
  return apiSaveExamMarks(rows, classId);
}

/** Records a reasoned, append-only correction to one published API mark. Supabase continues to use its existing inline edit path. */
export async function correctPublishedMark(input: {
  examId: string; classId: string; subjectId: string; learnerId: string; score: number; reason: string;
}): Promise<void> {
  return apiCorrectPublishedMark(input);
}

/**
 * Releases one class's marks for one subject of an exam to its learners and their
 * parents. Callers should saveExamMarks() whatever's on screen first — publishing on
 * top of an unsaved draft must not lose it. It releases only that class and subject,
 * never the rest of the exam: other teachers' marks stay private until they publish
 * their own. The database checks the caller teaches that subject in that class (or
 * administers the school) and records who published.
 */
export async function publishMarks(examId: string, classId: string, subjectId: string): Promise<void> {
  return apiPublishMarks(examId, classId, subjectId);
}

/** Takes a published class and subject back to draft, e.g. after a mistyped column was noticed. */
export async function unpublishMarks(examId: string, classId: string, subjectId: string): Promise<void> {
  return apiUnpublishMarks();
}

/** Which subjects of this exam are already out for this class (ids). */
export async function fetchPublishedSubjects(examId: string, classId: string): Promise<Set<string>> {
  return apiFetchPublishedSubjects(examId, classId);
}

/** What the person may do with grades on this backend (on the API a plain teacher cannot open the Gradebook, and only the office publishes). */
export async function fetchGradesAccess(): Promise<GradesAccess> {
  return apiFetchGradesAccess();
}

/** A teacher's own sent messages — always in-app only, always one class at a time,
 *  a lighter form over the same announcements table admin's whole-school composer uses. */
export async function fetchSentByMe(teacherId: string): Promise<Announcement[]> {
  return apiFetchSentByMe(teacherId);
}

export type ClassMessageRecipients = "guardians" | "students" | "both";

/** Sends a note to one class's parents, students, or both — in-app only, published immediately. */
export async function sendClassMessage(
  tenantId: string, teacherId: string, classId: string,
  recipients: ClassMessageRecipients, subject: string, body: string,
  /** draft: saved unpublished, so files can be attached before publishAnnouncement() sends it. */
  { draft = false }: { draft?: boolean } = {},
): Promise<string> {
  return apiSendClassMessage(tenantId, classId, recipients, subject, body, draft);
}

/** Upserts one class's register for today — onConflict(student_id, taken_on) means
 *  correcting a mark after submit is just another call, not a separate edit path.
 *  Throws a WriteError: `retryable` says whether holding the register and sending
 *  it later can help (no signal, server trouble) or the server refused it. */
export async function writeAttendance(reg: Register, tenantId: string, takenBy: string, session: AttendanceSession = "morning"): Promise<void> {
  return apiWriteAttendance(reg, tenantId, session);
  // FIG-1514: the morning register is `attendance` (what every installed build writes); the afternoon one is `attendance_afternoon`.
}

export interface TeacherSubjectAssignment {
  class_id: string;
  subject_id: string;
  subjects: { name: string } | null;
}

/** Every (class, subject) pair a teacher is assigned to, with the subject's name. */
export async function fetchTeacherSubjectAssignments(teacherId: string): Promise<TeacherSubjectAssignment[]> {
  // The API lists teaching assignments by staff member and names subjects separately: the signed-in teacher's own are joined here.
  return apiFetchMyTeachingAssignments(teacherId);
}

/** All classes of a school as `{ id, name }` options, ordered by name (for admin scope in papers & materials). */
export async function fetchSchoolClassOptions(tenantId: string): Promise<{ id: string; name: string }[]> {
  return apiFetchSchoolClassOptions(tenantId);
}

/** All subjects of a school as `{ id, name }` options, ordered by name (for admin scope in papers & materials). */
export async function fetchSchoolSubjectOptions(tenantId: string): Promise<{ id: string; name: string }[]> {
  return apiFetchSchoolSubjectOptions(tenantId);
}

export interface AwayStudent {
  name: string;
  mark: AttendanceMark;
  note: string | null;
}

export interface ClassProgress {
  present: number;
  absent: number;
  late: number;
  total: number;
  submitted: boolean;
  submittedAt: string | null;
  away: AwayStudent[];
}

/** Today's attendance progress across a teacher's classes (counts, submitted timestamp, and non-present learners). */
export async function fetchTeacherClassProgress(
  classes: Pick<ClassGroup, "id" | "name">[],
  session: AttendanceSession,
  timeZone?: string,
): Promise<Map<string, ClassProgress>> {
  return apiFetchTeacherClassProgress(classes, session, timeZone);



}
