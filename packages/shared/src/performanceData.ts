import { NotOnApiError } from "./capabilities";
import {
  apiFetchCbeBandReport, apiFetchCbeLevels, apiFetchClassLearnerMeans, apiFetchClassLearnerNames, apiFetchClassOptions, apiFetchClassPerformance, apiFetchFamilyCbeLevels, apiFetchFamilyLearnerTrend, apiFetchLearnerTrend,
} from "./api/performanceApi";
import { apiActiveRole } from "./api/ownLearner";
import { type CbeLevelRow, type ClassPerformanceRow, type LearnerMeanRow, type LearnerTrend, type SemesterGpa } from "./performance";
import type { ClassGroup } from "./types";

/**
 * Loads what the performance charts plot. The trends themselves are computed
 * in performance.ts; see 20261027090000_performance_analytics.sql for the
 * RPCs, which only ever return published marks.
 */

/** One learner's published marks across every exam, as series. Families and staff alike. */
export async function fetchLearnerTrend(studentId: string): Promise<LearnerTrend> {
  const role = apiActiveRole();
  return role === "parent" || role === "student"
    ? apiFetchFamilyLearnerTrend(studentId)
    : apiFetchLearnerTrend(studentId);
}

/** Per exam x class x subject for one class, or the whole school when classId is null. Staff only. */
export async function fetchClassPerformance(tenantId: string, classId: string | null): Promise<ClassPerformanceRow[]> {
  return apiFetchClassPerformance(tenantId, classId);
}

/** Each learner's mean per exam in one class. Staff only. */
export async function fetchClassLearnerMeans(classId: string): Promise<LearnerMeanRow[]> {
  return apiFetchClassLearnerMeans(classId);
}

/**
 * Published CBE strand judgements, for one learner or one class (or the
 * school). RLS already hides unpublished ones from families; the filter here
 * holds staff to the same line.
 */
export async function fetchCbeLevels(scope: { studentId: string } | { classId: string } | { tenantId: string }): Promise<CbeLevelRow[]> {
  const role = apiActiveRole();
  return "studentId" in scope && (role === "parent" || role === "student")
    ? apiFetchFamilyCbeLevels(scope.studentId)
    : apiFetchCbeLevels(scope);
}

/** A higher-ed learner's GPA per semester, from finalized course grades. */
export async function fetchSemesterGpas(_studentId: string): Promise<SemesterGpa[]> {
  throw new NotOnApiError("Semester GPAs");
}

// ---------------------------------------------------------------- what the admin's Performance and Reports screens pick from (FIG-1899)

export type ClassOption = Pick<ClassGroup, "id" | "name" | "level" | "form_level">;

/** Every class in the school, youngest year first, then by name. Throws the database's message. */
export async function fetchClassOptions(tenantId: string): Promise<ClassOption[]> {
  return apiFetchClassOptions(tenantId);
}

/** The active learners of one class, by name. Throws the database's message. */
export async function fetchClassLearnerNames(classId: string): Promise<{ id: string; full_name: string }[]> {
  return apiFetchClassLearnerNames(classId);
}

export const CBE_BANDS = ["EE", "ME", "AE", "BE"] as const;
export type CbeBand = (typeof CBE_BANDS)[number];

/** Per class x learning area, the latest published assessment this term: how many learners sit at each rubric band overall. */
export interface CbeBandRow {
  key: string;
  className: string;
  learningAreaName: string;
  assessmentTitle: string;
  counts: Record<CbeBand, number>;
  learners: number;
  sort: number;
}

/**
 * Per class x learning area, the latest published assessment of the term: how many learners sit at each rubric band overall. 8-level results fold
 * into their band (EE1 and EE2 are both EE) so every class reads the same way. Youngest year first, then by class and learning area.
 * Throws the database's message.
 */
export async function fetchCbeBandReport(tenantId: string, termId: string, country: string): Promise<CbeBandRow[]> {
  return apiFetchCbeBandReport(tenantId, termId, country);



}
