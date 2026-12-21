import {
  apiAddSectionMeeting, apiArchiveSectionMeeting, apiAssignSectionInstructor, apiCreateCourse, apiCreateCourseSection, apiCreateSemester,
  apiEnrollStudents, apiFetchCourseSections, apiFetchCourses, apiFetchEnrollmentsForSection, apiFetchInstructorSections, apiFetchSectionMeetings,
  apiFetchSemesters, apiSetCurrentSemester, apiUpdateSectionMeeting, apiWithdrawEnrolment,
  type NewSectionMeeting, type SectionMeeting,
} from "./api/coursesApi";
import { NotOnApiError } from "./capabilities";
import { type TimetableRow } from "./timetable";
import type { Course, CourseSection, EnrollmentStatus, Semester, Weekday } from "./types";

export type { NewSectionMeeting, SectionMeeting };

/**
 * Data access for the higher-ed course/enrollment model (FIG-327) — the
 * parallel to classes/subjects/students.class_id for K-12. Nothing here is
 * read or written by a k12 tenant; every screen that calls these is gated by
 * institution_type === 'higher_ed'.
 */

export async function fetchSemesters(tenantId: string): Promise<Semester[]> {
  return apiFetchSemesters(tenantId);
}

export async function createSemester(input: Omit<Semester, "id">): Promise<Semester> {
  return apiCreateSemester(input);
}

/** Only one semester may be current at a time — same pattern as terms. */
export async function setCurrentSemester(tenantId: string, semesterId: string): Promise<void> {
  return apiSetCurrentSemester(tenantId, semesterId);
}

export async function fetchCourses(tenantId: string): Promise<Course[]> {
  return apiFetchCourses(tenantId);
}

export async function createCourse(input: Omit<Course, "id">): Promise<Course> {
  return apiCreateCourse(input);
}

export interface CourseSectionRow extends CourseSection {
  course_code: string;
  course_name: string;
  instructor_name: string | null;
  enrolled_count: number;
}

export async function fetchCourseSections(tenantId: string, semesterId: string): Promise<CourseSectionRow[]> {
  return apiFetchCourseSections(tenantId, semesterId);
}

export interface InstructorSectionRow extends CourseSection {
  course_code: string;
  course_name: string;
  semester_name: string;
  enrolled_count: number;
}

/**
 * A lecturer's own sections, across however many courses/semesters they
 * teach — the higher-ed analogue of teacherData.ts's fetchTeacherClasses(),
 * but simpler: one source (instructor_id), not a union with a
 * class_teacher_id-style homeroom-owner concept, since higher-ed has none.
 */
export async function fetchInstructorSections(tenantId: string, instructorId: string): Promise<InstructorSectionRow[]> {
  // On the API "mine" is decided by the server from the signed-in person's own staff record (GET /me/teaching/he-sections).
  return apiFetchInstructorSections(tenantId, instructorId);
}

export async function createCourseSection(input: Omit<CourseSection, "id">): Promise<CourseSection> {
  return apiCreateCourseSection(input);
}

export async function assignSectionInstructor(sectionId: string, instructorId: string | null): Promise<void> {
  return apiAssignSectionInstructor(sectionId, instructorId);
}

export interface EnrolledStudentRow {
  enrollment_id: string;
  student_id: string;
  full_name: string;
  admission_no: string;
  status: EnrollmentStatus;
}

export async function fetchEnrollmentsForSection(sectionId: string): Promise<EnrolledStudentRow[]> {
  return apiFetchEnrollmentsForSection(sectionId);
}

/** Enroll several students into one section in one call — the admin bulk-enroll flow. */
export async function enrollStudents(tenantId: string, courseSectionId: string, studentIds: string[]): Promise<void> {
  if (!studentIds.length) return;
  return apiEnrollStudents(tenantId, courseSectionId, studentIds);
}

export async function setEnrollmentStatus(enrollmentId: string, status: EnrollmentStatus): Promise<void> {
  // The API can end an enrolment (a withdrawal) and cannot put it back: finding he-3 in apps/api/docs/HIGHER-ED-COURSES.md.
  if (status === "dropped") return apiWithdrawEnrolment(enrollmentId);
  throw new NotOnApiError("Putting a dropped student back in a section");
}

// ---------------------------------------------------------------- schedule

/** API build only: a section's weekly meetings (weekday, start and end time, an optional kind and room) for the Schedule window. */
export async function fetchSectionMeetings(sectionId: string): Promise<SectionMeeting[]> {
  return apiFetchSectionMeetings(sectionId);
}

/** API build only: adds one weekly meeting to a section. */
export async function addSectionMeeting(sectionId: string, meeting: NewSectionMeeting): Promise<SectionMeeting> {
  return apiAddSectionMeeting(sectionId, meeting);
}

/** API build only: changes one active weekly meeting of a section. */
export async function updateSectionMeeting(meetingId: string, meeting: NewSectionMeeting): Promise<SectionMeeting> {
  return apiUpdateSectionMeeting(meetingId, meeting);
}

/** API build only: archives one weekly meeting of a section. */
export async function archiveSectionMeeting(meetingId: string): Promise<void> {
  return apiArchiveSectionMeeting(meetingId);
}

export async function fetchSectionTimetableSlots(sectionId: string): Promise<{ day: Weekday; start_time: string; label: string; room: string | null }[]> {
  throw new NotOnApiError("A section's schedule");
}

export async function saveSectionTimetable(
  tenantId: string,
  sectionId: string,
  slots: { day: Weekday; start_time: string; label: string; room: string | null }[],
): Promise<void> {
  throw new NotOnApiError("A section's schedule");
}

/**
 * A student's combined weekly view across every section they're enrolled in —
 * the higher-ed equivalent of fetchClassTimetable(classId), except many
 * sections feed one grid instead of one class.
 */
export async function fetchStudentSchedule(studentId: string): Promise<Record<Weekday, TimetableRow[]>> {
  // No read of a learner's own sections on the API (finding student-10): the page says so instead of asking (studentCapabilities().sectionTimetable).
  throw new NotOnApiError("A higher-education learner's timetable");



}
