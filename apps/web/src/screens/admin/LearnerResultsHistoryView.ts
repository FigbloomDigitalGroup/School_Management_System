import { SCHEMES, gradeFor, rankByMean, type GradingSchemeId, type LearnerMeanRow, type LearnerTrend } from "@figbloom/shared";
import type { ReportColumn, ReportSpec } from "../../lib/reportOutput";

/**
 * One learner's published results, exam by exam this year: a row per subject, a column per exam, then the learner's mean, the class mean of the same
 * subjects and the class position. The marks, the means and the class means are what Performance over time shows for a learner (`fetchLearnerTrend`);
 * the grade is `gradeFor` of the class's scheme; the position ranks the class's learner means of the exam (`fetchClassLearnerMeans`) with the report
 * cards' tie rule (`rankByMean`). Nothing here fetches.
 */

export interface HistoryInput {
  learnerId: string;
  learnerName: string;
  className: string;
  /** "2026": the academic year the class belongs to. */
  yearLabel: string | null;
  scheme: GradingSchemeId;
  trend: LearnerTrend;
  /** Every learner's mean of every exam in the class: where the position comes from. */
  classMeans: readonly LearnerMeanRow[];
  showPosition: boolean;
}

export interface HistoryRow {
  key: string;
  label: string;
  /** One text per exam of the trend, oldest exam first. */
  cells: string[];
}

const DASH = "—";
const text = (n: number | null) => (n === null ? DASH : String(n));
const withGrade = (n: number | null, scheme: GradingSchemeId) => (n === null ? DASH : `${n} · ${gradeFor(n, scheme)}`);

/** "3 of 28" for the learner in one exam, or a dash when they have no mean there. Equal means share a place (1, 2, 2, 4). */
export function positionIn(examId: string, learnerId: string, classMeans: readonly LearnerMeanRow[]): string {
  const means = new Map(classMeans.filter((r) => r.exam_id === examId).map((r) => [r.student_id, r.mean_score as number | null]));
  const place = rankByMean(means).get(learnerId) ?? null;
  return place === null ? DASH : `${place} of ${[...means.values()].filter((m) => m !== null).length}`;
}

export function historyRows(input: HistoryInput): HistoryRow[] {
  const { trend, scheme } = input;
  const subjects: HistoryRow[] = trend.subjects
    .filter((s) => s.scores.some((v) => v !== null))
    .map((s) => ({ key: `s:${s.id}`, label: s.name, cells: s.scores.map((v) => withGrade(v, scheme)) }));
  const summary: HistoryRow[] = [
    { key: "mean", label: "Mean mark", cells: trend.overall.map((v) => withGrade(v, scheme)) },
    { key: "class", label: "Class mean (same subjects)", cells: trend.classOverall.map(text) },
    ...(input.showPosition ? [{ key: "pos", label: "Class position", cells: trend.exams.map((e) => positionIn(e.id, input.learnerId, input.classMeans)) }] : []),
  ];
  return [...subjects, ...summary];
}

/** The grades and the marks they start at, as a parent reads them ("A 80+, A- 75+ ..."). */
export function gradeKey(scheme: GradingSchemeId): string {
  return SCHEMES[scheme].map((b) => `${b.grade} ${b.min}+`).join(", ");
}

export function historyNote(input: Pick<HistoryInput, "scheme" | "showPosition">): string {
  const parts = [
    "Marks are percentages of each paper's total, to one decimal place. Published results only: an exam is listed once the learner has a published mark in it, and — means no mark in that subject.",
    `Grades: ${gradeKey(input.scheme)}.`,
    "Mean mark is the mean of the subjects the learner sat in that exam; class mean is the mean of the class's marks in those same subjects.",
  ];
  if (input.showPosition) {
    parts.push(
      "Class position is among the learners of the class with a mean in that exam, by mean mark (to one decimal place); learners with the same mean share a place and the next place is skipped (1, 2, 2, 4), as on the report cards. Report cards rank on whole-number means, so a place here can differ from the one on a report card.",
    );
  }
  return parts.join(" ");
}

/** The history as a report spec (screen table, print and CSV), or null when the learner has no published mark yet. */
export function historySpec(input: HistoryInput): ReportSpec<HistoryRow> | null {
  const { trend } = input;
  if (trend.exams.length === 0) return null;
  const columns: ReportColumn<HistoryRow>[] = [
    { key: "label", header: "Subject", text: (r) => r.label },
    ...trend.exams.map((e, i): ReportColumn<HistoryRow> => ({ key: `e:${e.id}`, header: `${e.name} · ${e.termName}`, align: "right", text: (r) => r.cells[i] ?? DASH })),
  ];
  return {
    title: "Results history",
    subtitle: [input.learnerName, input.className, input.yearLabel].filter((p): p is string => !!p).join(" · "),
    columns,
    groups: [{ rows: historyRows(input) }],
    note: historyNote(input),
  };
}
