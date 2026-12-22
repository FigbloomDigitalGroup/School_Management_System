import { GRADE_BANDS, gradeBand, gradeFor, type ClassPerformanceRow, type GradingSchemeId } from "@figbloom/shared";
import type { ReportColumn, ReportSpec } from "../../lib/reportOutput";

/**
 * Subject analysis for one published exam: for each subject (in each class) how many learners were marked, the mean, the highest and lowest mark
 * and how many marks fell in each grade band. It is worked out from the rows Performance over time reads (`fetchClassPerformance`: every published
 * mark of a paper as a percentage to one decimal place) with Performance's own band rule (`gradeBand`), so the two pages can not disagree. A
 * learner who missed a paper has no mark and is not counted. Nothing here fetches.
 */

export interface AnalysisClass { id: string; name: string; scheme: GradingSchemeId }

export interface AnalysisRow {
  /** The subject, or the class when the report is grouped by subject. */
  label: string;
  marked: number;
  mean: number;
  high: number;
  low: number;
  /** Marks per band, in GRADE_BANDS order for the scheme. */
  bands: number[];
}

export interface AnalysisGroup { heading: string; rows: AnalysisRow[]; total: AnalysisRow }

const round1 = (n: number) => Math.round(n * 10) / 10;
const one = (n: number) => n.toFixed(1);

function rowOf(label: string, scores: readonly number[], scheme: GradingSchemeId): AnalysisRow {
  const bands = GRADE_BANDS[scheme];
  const counts = bands.map(() => 0);
  for (const s of scores) counts[bands.indexOf(gradeBand(s, scheme))]! += 1;
  return {
    label,
    marked: scores.length,
    mean: round1(scores.reduce((a, s) => a + s, 0) / scores.length),
    high: Math.max(...scores),
    low: Math.min(...scores),
    bands: counts,
  };
}

// ---------------------------------------------------------------- which classes: one, or every class on one grading scale

const SCHEME_LABEL: Record<GradingSchemeId, string> = { kcse: "8-4-4 (A to E)", cbc: "CBC (EE to BE)" };

/**
 * What the page offers to look at: "All classes" for each grading scale that has results (the bands of two scales do not mix, as on Performance),
 * then each class. `present` is the classes that have rows for the exam.
 */
export function scopeOptions(classes: readonly AnalysisClass[], present: ReadonlySet<string>): { value: string; label: string }[] {
  const here = classes.filter((c) => present.has(c.id));
  const schemes = (["kcse", "cbc"] as const).filter((s) => here.some((c) => c.scheme === s));
  return [
    ...schemes.map((s) => ({ value: `scheme:${s}`, label: schemes.length > 1 ? `All classes · ${SCHEME_LABEL[s]}` : "All classes" })),
    ...here.map((c) => ({ value: `class:${c.id}`, label: c.name })),
  ];
}

export function resolveScope(value: string, classes: readonly AnalysisClass[], present: ReadonlySet<string>): { scheme: GradingSchemeId; classIds: Set<string>; single: boolean } | null {
  const here = classes.filter((c) => present.has(c.id));
  if (value.startsWith("class:")) {
    const c = here.find((x) => `class:${x.id}` === value);
    return c ? { scheme: c.scheme, classIds: new Set([c.id]), single: true } : null;
  }
  if (value.startsWith("scheme:")) {
    const scheme = value.slice("scheme:".length) as GradingSchemeId;
    const ids = here.filter((c) => c.scheme === scheme).map((c) => c.id);
    return ids.length ? { scheme, classIds: new Set(ids), single: false } : null;
  }
  return null;
}

// ---------------------------------------------------------------- the figures

export interface AnalysisInput {
  examId: string;
  scheme: GradingSchemeId;
  /** Every published row the page loaded; the exam and the classes of the scope are picked out here. */
  rows: readonly ClassPerformanceRow[];
  classIds: ReadonlySet<string>;
  groupBy: "class" | "subject";
  /** The school's order of classes (earliest year group first); classes not listed go last, by name. */
  classOrder?: ReadonlyMap<string, number>;
}

export function analyse(input: AnalysisInput): AnalysisGroup[] {
  const rows = input.rows.filter((r) => r.exam_id === input.examId && input.classIds.has(r.class_id) && r.scores.length > 0);
  const order = (id: string, name: string): [number, string] => [input.classOrder?.get(id) ?? Number.MAX_SAFE_INTEGER, name];
  const byClass = (a: ClassPerformanceRow, b: ClassPerformanceRow) => {
    const [ao, an] = order(a.class_id, a.class_name);
    const [bo, bn] = order(b.class_id, b.class_name);
    return ao - bo || an.localeCompare(bn);
  };
  const groups = new Map<string, { heading: string; sort: [number, string]; rows: ClassPerformanceRow[] }>();
  for (const r of rows) {
    const key = input.groupBy === "class" ? r.class_id : r.subject_id;
    const g = groups.get(key) ?? { heading: input.groupBy === "class" ? r.class_name : r.subject_name, sort: input.groupBy === "class" ? order(r.class_id, r.class_name) : [0, r.subject_name], rows: [] };
    g.rows.push(r);
    groups.set(key, g);
  }
  return [...groups.values()]
    .sort((a, b) => a.sort[0] - b.sort[0] || a.sort[1].localeCompare(b.sort[1]))
    .map((g) => {
      const sorted = [...g.rows].sort(input.groupBy === "class" ? (a, b) => a.subject_name.localeCompare(b.subject_name) : byClass);
      return {
        heading: g.heading,
        rows: sorted.map((r) => rowOf(input.groupBy === "class" ? r.subject_name : r.class_name, r.scores, input.scheme)),
        total: rowOf(input.groupBy === "class" ? "All subjects" : "All classes", g.rows.flatMap((r) => r.scores), input.scheme),
      };
    });
}

export interface AnalysisSpecInput extends AnalysisInput {
  examName: string;
  termLabel: string;
  /** "All classes", "Form 1 East": the line under the title. */
  scopeLabel: string;
}

export const BAND_WORDS: Record<GradingSchemeId, string> = {
  kcse: "A = A and A-, B = B+ to B-, C = C+ to C-, D = D+ to D-, E = E",
  cbc: "EE = EE1 and EE2, ME = ME1 and ME2, AE = AE1 and AE2, BE = BE1 and BE2",
};

/** The analysis as a report spec (screen table, print and CSV), or null when no mark is published for the exam in the scope. */
export function subjectAnalysisSpec(input: AnalysisSpecInput): ReportSpec<AnalysisRow> | null {
  const groups = analyse(input);
  if (groups.length === 0) return null;
  const bands = GRADE_BANDS[input.scheme];
  const columns: ReportColumn<AnalysisRow>[] = [
    { key: "label", header: input.groupBy === "class" ? "Subject" : "Class", text: (r) => r.label },
    { key: "marked", header: "Marked", align: "right", text: (r) => String(r.marked) },
    { key: "mean", header: "Mean", align: "right", text: (r) => one(r.mean) },
    { key: "grade", header: "Grade", align: "center", text: (r) => gradeFor(r.mean, input.scheme) },
    { key: "high", header: "Highest", align: "right", text: (r) => one(r.high) },
    { key: "low", header: "Lowest", align: "right", text: (r) => one(r.low) },
    ...bands.map((b, i): ReportColumn<AnalysisRow> => ({ key: `band:${b}`, header: b, align: "right", text: (r) => String(r.bands[i] ?? 0) })),
  ];
  const totalsLine = (t: AnalysisRow) => columns.map((c) => {
    if (c.key === "label") return t.label;
    return c.text(t);
  });
  const all = groups.flatMap((g) => g.rows);
  return {
    title: "Subject analysis",
    subtitle: `${input.examName} · ${input.termLabel} · ${input.scopeLabel}`,
    columns,
    groups: groups.map((g) => ({ heading: g.heading, rows: g.rows, totals: totalsLine(g.total) })),
    note: [
      "Marks are percentages of each paper's total, to one decimal place. Published results only.",
      "Marked is the learners with a mark: a learner who missed the paper is not counted.",
      "Mean is the mean of those marks, and Grade is the grade of that mean.",
      `The band columns count marks, so a learner is counted once for each subject sat: ${BAND_WORDS[input.scheme]}.`,
      `${all.length} ${all.length === 1 ? "paper" : "papers"} in this report.`,
    ].join(" "),
  };
}
