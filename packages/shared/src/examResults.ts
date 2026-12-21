import { apiFetchExamSubjects } from "./api/parentApi";

/**
 * What a parent or learner can see of an exam, one learner at a time.
 *
 * Teachers publish a class and subject at a time (mark_publications), so an
 * exam can be half out: Chemistry published, the other eight subjects not yet.
 * Which exams a learner has results for is therefore decided by the marks they
 * can actually read, which RLS already limits to what has been published for
 * their class. Looking at exams.published_at instead would count an exam that
 * only another class's teachers have published.
 */

export interface PublishedExam {
  id: string;
  name: string;
  /** How many subjects have a mark out for this learner. */
  subjectCount: number;
}

export interface ExamSubject {
  name: string;
  score: number;
  classMean: number | null;
}

interface VisibleMark {
  student_id: string;
  exam_id: string;
  score: number | null;
  exams: { name: string; published_at: string | null } | null;
}

/**
 * Groups marks into each learner's exams, newest first (by when the exam first
 * went out). A missed paper has no score and is not a subject to show, so an
 * exam where a learner has nothing but those is left out.
 */
export function groupPublishedExams(rows: VisibleMark[]): Map<string, PublishedExam[]> {
  const byStudent = new Map<string, Map<string, { name: string; publishedAt: string; subjectCount: number }>>();
  for (const row of rows) {
    if (row.score === null || !row.exams) continue;
    const exams = byStudent.get(row.student_id) ?? new Map();
    const seen = exams.get(row.exam_id) ?? { name: row.exams.name, publishedAt: row.exams.published_at ?? "", subjectCount: 0 };
    seen.subjectCount += 1;
    exams.set(row.exam_id, seen);
    byStudent.set(row.student_id, exams);
  }

  const result = new Map<string, PublishedExam[]>();
  for (const [studentId, exams] of byStudent) {
    result.set(
      studentId,
      [...exams.entries()]
        .sort(([, a], [, b]) => b.publishedAt.localeCompare(a.publishedAt) || a.name.localeCompare(b.name))
        .map(([id, e]) => ({ id, name: e.name, subjectCount: e.subjectCount })),
    );
  }
  return result;
}

/** " · 1 subject" for the newest exam, so a headline mean over a half-published exam says what it covers. Empty when there is none. */
export function newestExamNote(exams: PublishedExam[]): string {
  const newest = exams[0];
  return newest ? ` · ${newest.subjectCount} subject${newest.subjectCount === 1 ? "" : "s"}` : "";
}

/**
 * One learner's marks for one exam, each with its class mean (null when there
 * isn't one). A higher-ed learner has no class, so no means.
 */
export async function fetchExamSubjects(studentId: string, classId: string | null | undefined, examId: string): Promise<ExamSubject[]> {
  return apiFetchExamSubjects(studentId, examId);
}
