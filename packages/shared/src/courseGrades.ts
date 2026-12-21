import { NotOnApiError } from "./capabilities";
import type { CourseAssessment, LetterGrade } from "./types";

/**
 * Data access for the higher-ed GPA gradebook (FIG-330) — course_assessments/
 * course_marks/course_grades, parallel to exams/marks and never touching
 * them (grading.ts's fixed KCSE scale is a different, separately-owned
 * source of truth; see gpa.ts's header).
 */

export async function fetchAssessments(_sectionId: string): Promise<CourseAssessment[]> {
  throw new NotOnApiError("Course grades");
}

export async function createAssessment(_input: Omit<CourseAssessment, "id" | "published_at">): Promise<CourseAssessment> {
  throw new NotOnApiError("Course grades");
}

/** Publishing gates student/parent visibility — same shape as exams.published_at. */
export async function publishAssessment(_assessmentId: string): Promise<void> {
  throw new NotOnApiError("Course grades");
}

export async function fetchMarksForAssessment(_assessmentId: string): Promise<Record<string, number | null>> {
  throw new NotOnApiError("Course grades");
}

export interface MarkInput { student_id: string; score: number | null }

export async function saveMarks(_tenantId: string, _assessmentId: string, _enteredBy: string, _rows: MarkInput[]): Promise<void> {
  throw new NotOnApiError("Course grades");
}

/**
 * Closes out a section: computes each enrolled student's weighted score
 * across every PUBLISHED assessment (unpublished ones are still a draft, so
 * they don't count toward the transcript any more than an unpublished exam
 * counts toward a K-12 report card) and stores the result — a snapshot, not
 * a live view, so a later mark correction doesn't silently reflow a
 * student's transcript (same reasoning as fee_invoices.paid_cents being
 * trigger-maintained rather than summed on read).
 */
export async function finalizeSectionGrades(_tenantId: string, _sectionId: string): Promise<{ studentsGraded: number }> {
  throw new NotOnApiError("Course grades");
}

export interface StudentCourseResult {
  courseSectionId: string;
  courseCode: string;
  courseName: string;
  sectionLabel: string;
  semesterName: string;
  credits: number;
  assessments: { name: string; score: number | null; outOf: number; weightPct: number }[];
  grade: { letter: LetterGrade; points: number; weightedScore: number } | null;
}

/** Everything a student's "My results" screen needs: one row per enrolled section, with published marks and (once closed out) the finalized grade. */
export async function fetchStudentCourseResults(_studentId: string): Promise<StudentCourseResult[]> {
  // No read of a learner's own course results on the API (finding student-10): the page says so instead of asking (studentCapabilities().courseResults).
  throw new NotOnApiError("A higher-education learner's course results");




}
