import { describe, expect, it } from "vitest";
import { splitCsvLine, type ClassPerformanceRow } from "@figbloom/shared";
import { reportCsv } from "../../lib/reportOutput";
import { analyse, resolveScope, scopeOptions, subjectAnalysisSpec, type AnalysisClass } from "./SubjectAnalysisView";

function row(classId: string, className: string, subjectId: string, subjectName: string, scores: number[], over: Partial<ClassPerformanceRow> = {}): ClassPerformanceRow {
  const sorted = [...scores].sort((a, b) => a - b);
  return {
    exam_id: "t1|Mid-term", exam_name: "Mid-term", term_id: "t1", term_name: "Term 1", term_starts_on: "2026-01-05", published_at: "2026-02-20T08:00:00Z",
    class_id: classId, class_name: className, subject_id: subjectId, subject_name: subjectName, teacher_id: null, teacher_name: null,
    learners: scores.length, mean_score: Math.round((scores.reduce((a, s) => a + s, 0) / (scores.length || 1)) * 10) / 10, scores: sorted, ...over,
  };
}

const base = {
  examId: "t1|Mid-term", scheme: "kcse" as const, classIds: new Set(["c1", "c2"]), groupBy: "class" as const,
};

const rows = [
  row("c1", "Form 1 East", "maths", "Mathematics", [30, 55, 82, 90]),
  row("c1", "Form 1 East", "eng", "English", [64, 71]),
  row("c2", "Form 1 West", "maths", "Mathematics", [40]),
];

describe("analyse", () => {
  it("counts marked, mean, highest, lowest and the marks in each band", () => {
    const [east] = analyse({ ...base, rows });
    expect(east!.heading).toBe("Form 1 East");
    // subjects by name: English, then Mathematics
    expect(east!.rows.map((r) => r.label)).toEqual(["English", "Mathematics"]);
    expect(east!.rows[1]).toEqual({ label: "Mathematics", marked: 4, mean: 64.3, high: 90, low: 30, bands: [2, 0, 1, 1, 0] });
    // 64 is B-, 71 is B+: both in B
    expect(east!.rows[0]).toMatchObject({ marked: 2, mean: 67.5, high: 71, low: 64, bands: [0, 2, 0, 0, 0] });
  });

  it("closes each group with every mark of the group, so a big subject counts for more", () => {
    const [east] = analyse({ ...base, rows });
    expect(east!.total).toMatchObject({ label: "All subjects", marked: 6, high: 90, low: 30, bands: [2, 2, 1, 1, 0] });
    expect(east!.total.mean).toBe(Math.round(((30 + 55 + 82 + 90 + 64 + 71) / 6) * 10) / 10);
  });

  it("handles a subject with one mark (mean, highest and lowest are that mark)", () => {
    const west = analyse({ ...base, rows }).find((g) => g.heading === "Form 1 West")!;
    expect(west.rows[0]).toMatchObject({ marked: 1, mean: 40, high: 40, low: 40 });
  });

  it("leaves out other exams, other classes and papers with no marks", () => {
    const groups = analyse({
      ...base, classIds: new Set(["c1"]),
      rows: [...rows, row("c1", "Form 1 East", "kis", "Kiswahili", [], { learners: 0, mean_score: 0 }), row("c1", "Form 1 East", "sci", "Science", [50], { exam_id: "t1|Opener" })],
    });
    expect(groups.map((g) => g.heading)).toEqual(["Form 1 East"]);
    expect(groups[0]!.rows.map((r) => r.label)).toEqual(["English", "Mathematics"]);
  });

  it("is empty when nothing is published for the exam", () => {
    expect(analyse({ ...base, rows: [] })).toEqual([]);
    expect(subjectAnalysisSpec({ ...base, rows: [], examName: "Mid-term", termLabel: "Term 1", scopeLabel: "All classes" })).toBeNull();
  });

  it("groups by subject in the school's class order when asked", () => {
    const groups = analyse({ ...base, rows, groupBy: "subject", classOrder: new Map([["c2", 0], ["c1", 1]]) });
    expect(groups.map((g) => g.heading)).toEqual(["English", "Mathematics"]);
    expect(groups[1]!.rows.map((r) => r.label)).toEqual(["Form 1 West", "Form 1 East"]);
    expect(groups[1]!.total).toMatchObject({ label: "All classes", marked: 5 });
  });

  it("orders classes by the school's order, then by name", () => {
    const groups = analyse({ ...base, rows, classOrder: new Map([["c2", 0]]) });
    expect(groups.map((g) => g.heading)).toEqual(["Form 1 West", "Form 1 East"]);
  });

  it("bands CBC marks on the CBC scale", () => {
    const [g] = analyse({ ...base, scheme: "cbc", classIds: new Set(["c1"]), rows: [row("c1", "Grade 4", "maths", "Mathematics", [95, 80, 60, 45, 10])] });
    // EE1, EE2, ME1, ME2, BE2
    expect(g!.rows[0]!.bands).toEqual([2, 2, 0, 1]);
  });
});

describe("subjectAnalysisSpec", () => {
  const spec = () => subjectAnalysisSpec({ ...base, rows, examName: "Mid-term", termLabel: "Term 1", scopeLabel: "All classes" })!;

  it("has a column per band and a closing row per class", () => {
    const s = spec();
    expect(s.columns.map((c) => c.header)).toEqual(["Subject", "Marked", "Mean", "Grade", "Highest", "Lowest", "A", "B", "C", "D", "E"]);
    expect(s.groups).toHaveLength(2);
    expect(s.groups[0]!.totals).toEqual(["All subjects", "6", "65.3", "B", "90.0", "30.0", "2", "2", "1", "1", "0"]);
    expect(s.groups[0]!.totals).toHaveLength(s.columns.length);
    expect(s.subtitle).toBe("Mid-term · Term 1 · All classes");
  });

  it("gives the grade of the mean with the scheme's own function", () => {
    const first = spec().groups[0]!.rows[0]!;
    const grade = spec().columns.find((c) => c.key === "grade")!;
    // English mean 67.5 is B on the 8-4-4 scale (65 to 69.9)
    expect(grade.text(first)).toBe("B");
  });

  it("says what a band and a marked learner mean", () => {
    expect(spec().note).toContain("A = A and A-");
    expect(spec().note).toContain("a learner who missed the paper is not counted");
  });

  it("writes a CSV with the class in the first column, a name with a comma, a quote or a leading = made safe", () => {
    const tricky = subjectAnalysisSpec({
      ...base, classIds: new Set(["c1"]), examName: "Mid-term", termLabel: "Term 1", scopeLabel: "Form 1",
      rows: [row("c1", '=Form "1", East', "maths", "Maths, Core", [50, 60])],
    })!;
    const lines = reportCsv(tricky, "Class").replace("\uFEFF", "").trim().split("\r\n");
    expect(lines).toHaveLength(2);
    expect(splitCsvLine(lines[0]!).slice(0, 3)).toEqual(["Class", "Subject", "Marked"]);
    const cells = splitCsvLine(lines[1]!);
    expect(cells[0]).toBe(`'=Form "1", East`);
    expect(cells[1]).toBe("Maths, Core");
    expect(cells[2]).toBe("2");
  });
});

describe("scope", () => {
  const classes: AnalysisClass[] = [
    { id: "c1", name: "Form 1 East", scheme: "kcse" },
    { id: "c2", name: "Grade 4", scheme: "cbc" },
    { id: "c3", name: "Form 2", scheme: "kcse" },
  ];

  it("offers one all-classes choice per grading scale that has results, then each class with results", () => {
    const options = scopeOptions(classes, new Set(["c1", "c2"]));
    expect(options.map((o) => o.value)).toEqual(["scheme:kcse", "scheme:cbc", "class:c1", "class:c2"]);
    expect(options[0]!.label).toContain("8-4-4");
  });

  it("calls it just All classes when the school has one scale", () => {
    expect(scopeOptions(classes, new Set(["c1", "c3"]))[0]).toEqual({ value: "scheme:kcse", label: "All classes" });
  });

  it("resolves a scale to its classes and a class to itself", () => {
    expect(resolveScope("scheme:kcse", classes, new Set(["c1", "c2", "c3"]))).toEqual({ scheme: "kcse", classIds: new Set(["c1", "c3"]), single: false });
    expect(resolveScope("class:c2", classes, new Set(["c2"]))).toEqual({ scheme: "cbc", classIds: new Set(["c2"]), single: true });
    expect(resolveScope("class:c9", classes, new Set(["c2"]))).toBeNull();
    expect(resolveScope("scheme:cbc", classes, new Set(["c1"]))).toBeNull();
  });
});
