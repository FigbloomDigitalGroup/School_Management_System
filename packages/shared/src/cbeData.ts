import type { Strand } from "./curriculum";
import { type RubricLevel } from "./gradingSchemes";
import {
  apiAddSchoolStrand, apiCreateCbeAssessment, apiFetchCbeAssessments, apiFetchCbeEntries, apiFetchStrandsForGrade,
  apiPublishCbeAssessment, apiSaveCbeEntries,
} from "./api/cbeGradebookApi";
import { apiLoadPublishedCbeResults } from "./api/parentApi";

/**
 * CBE assessment data (supabase/migrations/20260924060000_cbe_assessment.sql):
 * one assessment per class x subject, a rubric level per learner per strand,
 * and one teacher comment per learner. Shared by the web and mobile teacher
 * gradebooks and the parent/student results screens.
 */

export interface CbeAssessment {
  id: string;
  tenant_id: string;
  term_id: string;
  class_id: string;
  subject_id: string;
  title: string;
  kind: "formative" | "summative";
  assessed_on: string;
  published_at: string | null;
  created_by: string | null;
  created_at: string;
}

export interface StrandNode extends Strand { subStrands: Strand[] }

/** What a teacher has recorded for one learner on one assessment. */
export interface CbeEntry { levels: Record<string, string>; comment: string }

export async function fetchCbeAssessments(classId: string, subjectId: string, termId: string): Promise<CbeAssessment[]> {
  return apiFetchCbeAssessments(classId, subjectId, termId);
}

export async function createCbeAssessment(input: {
  tenantId: string; termId: string; classId: string; subjectId: string; title: string; kind: CbeAssessment["kind"]; createdBy: string;
}): Promise<CbeAssessment> {
  return apiCreateCbeAssessment(input);
}

/** Strands for one learning area and grade — KICD's official ones plus the
 *  school's own (RLS returns both) — with sub-strands nested under each. */
export async function fetchStrandsForGrade(learningAreaId: string, grade: number): Promise<StrandNode[]> {
  return apiFetchStrandsForGrade(learningAreaId, grade);
  // Official strands first, then the school's own additions.
}

export async function addSchoolStrand(tenantId: string, learningAreaId: string, grade: number, name: string): Promise<Strand> {
  return apiAddSchoolStrand(tenantId, learningAreaId, grade, name);
}

export async function fetchCbeEntries(assessmentId: string): Promise<Record<string, CbeEntry>> {
  return apiFetchCbeEntries(assessmentId);
}

/**
 * Writes a teacher's grid: upserts every judged cell (points are computed by
 * the database from the code), deletes cells cleared back to blank, and
 * keeps one comment per learner (a blank comment removes it).
 */
export async function saveCbeEntries(input: {
  tenantId: string; assessmentId: string; enteredBy: string;
  results: { studentId: string; strandId: string; code: string }[];
  cleared: { studentId: string; strandId: string }[];
  comments: { studentId: string; comment: string }[];
}): Promise<void> {
  return apiSaveCbeEntries(input);
}

export async function publishCbeAssessment(assessmentId: string): Promise<void> {
  return apiPublishCbeAssessment(assessmentId);
  // RLS filters an update it doesn't allow down to zero rows instead of erroring.
}

// ---------------------------------------------------------------- results

export interface CbeStrandResult { strandId: string; name: string; code: string; label: string }

/** A learner's latest published assessment in one learning area. */
export interface CbeLearningAreaResult {
  subjectId: string;
  subjectName: string;
  assessmentTitle: string;
  assessedOn: string;
  kind: CbeAssessment["kind"];
  overall: RubricLevel | null;
  strands: CbeStrandResult[];
  comment: string | null;
}

/**
 * Published CBE results for these learners, keyed by student id — per
 * learning area, the most recent published assessment (by date assessed).
 * RLS limits a parent or student to their own learners' published rows.
 */
export async function loadPublishedCbeResults(
  studentIds: string[], country: string, { termId }: { termId?: string } = {},
): Promise<Map<string, CbeLearningAreaResult[]>> {
  return apiLoadPublishedCbeResults(studentIds, country, { termId });
  // A report card is one term's: the latest assessment *in that term*, not the latest ever.

  // student -> subject -> latest assessment id


}
