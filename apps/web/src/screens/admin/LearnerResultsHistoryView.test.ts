import { describe, expect, it } from "vitest";
import { splitCsvLine, type LearnerMeanRow, type LearnerTrend } from "@figbloom/shared";
import { reportCsv } from "../../lib/reportOutput";
import { gradeKey, historyRows, historySpec, positionIn, type HistoryInput } from "./LearnerResultsHistoryView";

const exam = (id: string, name: string, termName: string, termStartsOn: string) => ({ id, name, termId: "t", termName, termStartsOn, publishedAt: "2026-02-01T00:00:00Z" });
const mean = (examId: string, studentId: string, mean_score: number): LearnerMeanRow => ({ exam_id: examId, student_id: studentId, full_name: studentId, mean_score, subjects: 2 });

const trend: LearnerTrend = {
  exams: [exam("e1", "Opener", "Term 1", "2026-01-05"), exam("e2", "Mid-term", "Term 1", "2026-01-05")],
  overall: [72.5, 80],
  classOverall: [60.1, null],
  subjects: [
    { id: "eng", name: "English", scores: [70, 82], classMeans: [58, 61] },
    { id: "mat", name: "Mathematics", scores: [75, null], classMeans: [62, null] },
  ],
};

function input(over: Partial<HistoryInput> = {}): HistoryInput {
  return {
    learnerId: "me", learnerName: "Amina Otieno", className: "Form 1 East", yearLabel: "2026", scheme: "kcse", trend,
    classMeans: [mean("e1", "me", 72.5), mean("e1", "b", 72.5), mean("e1", "c", 50), mean("e2", "me", 80), mean("e2", "b", 85)],
    showPosition: true,
    ...over,
  };
}

describe("historyRows", () => {
  it("lists each subject with its mark and grade, and a dash where there is no mark", () => {
    const rows = historyRows(input());
    expect(rows.find((r) => r.label === "English")!.cells).toEqual(["70 · B+", "82 · A"]);
    expect(rows.find((r) => r.label === "Mathematics")!.cells).toEqual(["75 · A-", "—"]);
  });

  it("closes with the mean, the class mean and the position", () => {
    const rows = historyRows(input());
    expect(rows.map((r) => r.label).slice(-3)).toEqual(["Mean mark", "Class mean (same subjects)", "Class position"]);
    expect(rows.find((r) => r.key === "mean")!.cells).toEqual(["72.5 · B+", "80 · A"]);
    expect(rows.find((r) => r.key === "class")!.cells).toEqual(["60.1", "—"]);
  });

  it("shares a place on equal means and skips the next (1, 1, 3), counting only learners with a mean", () => {
    const pos = historyRows(input()).find((r) => r.key === "pos")!;
    // Opener: me and b tie on 72.5 -> 1 of 3; Mid-term: b 85, me 80 -> 2 of 2
    expect(pos.cells).toEqual(["1 of 3", "2 of 2"]);
    expect(positionIn("e1", "c", input().classMeans)).toBe("3 of 3");
  });

  it("shows a dash when the learner has no mean in the exam", () => {
    expect(positionIn("e2", "c", input().classMeans)).toBe("—");
    expect(positionIn("e9", "me", input().classMeans)).toBe("—");
  });

  it("leaves the position row out when positions are off", () => {
    expect(historyRows(input({ showPosition: false })).some((r) => r.key === "pos")).toBe(false);
  });

  it("leaves out a subject the learner has no mark in at all", () => {
    const empty: LearnerTrend = { ...trend, subjects: [...trend.subjects, { id: "art", name: "Art", scores: [null, null], classMeans: [null, null] }] };
    expect(historyRows(input({ trend: empty })).some((r) => r.label === "Art")).toBe(false);
  });

  it("grades CBC marks on the CBC scale", () => {
    expect(historyRows(input({ scheme: "cbc" })).find((r) => r.label === "English")!.cells).toEqual(["70 · ME1", "82 · EE2"]);
  });

  it("copes with one exam and one subject", () => {
    const one: LearnerTrend = { exams: [trend.exams[0]!], overall: [70], classOverall: [58], subjects: [{ id: "eng", name: "English", scores: [70], classMeans: [58] }] };
    const rows = historyRows(input({ trend: one, classMeans: [mean("e1", "me", 70)] }));
    expect(rows.map((r) => r.cells)).toEqual([["70 · B+"], ["70 · B+"], ["58"], ["1 of 1"]]);
  });
});

describe("historySpec", () => {
  it("is null when the learner has no published mark", () => {
    expect(historySpec(input({ trend: { exams: [], overall: [], classOverall: [], subjects: [] } }))).toBeNull();
  });

  it("has a column per exam with its term, and names the learner under the title", () => {
    const spec = historySpec(input())!;
    expect(spec.columns.map((c) => c.header)).toEqual(["Subject", "Opener · Term 1", "Mid-term · Term 1"]);
    expect(spec.title).toBe("Results history");
    expect(spec.subtitle).toBe("Amina Otieno · Form 1 East · 2026");
  });

  it("leaves a missing year out of the subtitle", () => {
    expect(historySpec(input({ yearLabel: null }))!.subtitle).toBe("Amina Otieno · Form 1 East");
  });

  it("prints the grade key and the position rule, and drops the rule with the row", () => {
    expect(historySpec(input())!.note).toContain("share a place");
    expect(historySpec(input())!.note).toContain("A 80+, A- 75+");
    expect(historySpec(input({ showPosition: false }))!.note).not.toContain("share a place");
    expect(gradeKey("cbc")).toBe("EE1 90+, EE2 75+, ME1 58+, ME2 41+, AE1 31+, AE2 21+, BE1 11+, BE2 1+");
  });

  it("writes a CSV, a subject with a comma, a quote or a leading = made safe", () => {
    const odd: LearnerTrend = {
      ...trend, subjects: [{ id: "x", name: '=Maths, "Core"', scores: [60, 70], classMeans: [50, 50] }],
    };
    const lines = reportCsv(historySpec(input({ trend: odd, showPosition: false }))!).replace("\uFEFF", "").trim().split("\r\n");
    expect(splitCsvLine(lines[0]!)).toEqual(["Subject", "Opener · Term 1", "Mid-term · Term 1"]);
    expect(splitCsvLine(lines[1]!)[0]).toBe(`'=Maths, "Core"`);
    expect(lines).toHaveLength(4);
  });
});
