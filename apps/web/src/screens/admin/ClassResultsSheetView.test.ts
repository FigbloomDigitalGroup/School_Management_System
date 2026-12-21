import { describe, expect, it } from "vitest";
import { splitCsvLine } from "@figbloom/shared";
import { reportCsv } from "../../lib/reportOutput";
import { classSheet, classSheetSpec, subjectCodes, type ClassSheetInput, type SheetMark, type SheetPaper } from "./ClassResultsSheetView";

const paper = (subjectId: string, subjectName: string, over: Partial<SheetPaper> = {}): SheetPaper => ({ subjectId, subjectName, outOf: 100, status: "published", ...over });
const score = (n: number): SheetMark => ({ score: n, absence: null });
const missed: SheetMark = { score: null, absence: "missed" };
const excused: SheetMark = { score: null, absence: "excused" };
const marksOf = (m: Record<string, Record<string, SheetMark>>) => new Map(Object.entries(m).map(([s, byLearner]) => [s, new Map(Object.entries(byLearner))]));

const learners = [
  { id: "a", name: "Amina Otieno", admissionNo: "101" },
  { id: "b", name: "Brian Kamau", admissionNo: "102" },
  { id: "c", name: "Cheptoo Rono", admissionNo: "103" },
  { id: "d", name: "Dan Mwangi", admissionNo: "104" },
  { id: "e", name: "Esther Njeri", admissionNo: "105" },
];

function input(over: Partial<ClassSheetInput> = {}): ClassSheetInput {
  return {
    className: "Form 1 East", termLabel: "Term 2", examName: "Mid-term", scheme: "kcse",
    papers: [paper("maths", "Mathematics"), paper("eng", "English")],
    learners,
    marks: marksOf({
      maths: { a: score(80), b: score(60), c: score(50), e: score(40) },
      eng: { a: score(70), b: score(90), c: missed, e: excused },
    }),
    showPosition: true,
    ...over,
  };
}

describe("classSheet", () => {
  it("works out total, mean, grade and points with the report cards' rules", () => {
    const s = classSheet(input());
    const a = s.rows.find((r) => r.learnerId === "a")!;
    expect(a).toMatchObject({ cells: ["70", "80"], total: "150", mean: "75", grade: "A-", points: "22" });
    const c = s.rows.find((r) => r.learnerId === "c")!;
    expect(c).toMatchObject({ total: "50", mean: "50", grade: "C", points: "6" });
  });

  it("shares a place on equal means and skips the next place (1, 1, 3, 4)", () => {
    const s = classSheet(input());
    expect(s.rows.map((r) => [r.name, r.position])).toEqual([
      ["Amina Otieno", "1"], ["Brian Kamau", "1"], ["Cheptoo Rono", "3"], ["Esther Njeri", "4"], ["Dan Mwangi", "—"],
    ]);
    expect(s.ranked).toBe(4);
  });

  it("shows missed, excused and no mark apart from each other and from a 0", () => {
    const s = classSheet(input({ marks: marksOf({ maths: { a: score(0), b: missed, c: excused }, eng: { a: score(10) } }) }));
    const by = (id: string) => s.rows.find((r) => r.learnerId === id)!;
    // subjects are English then Mathematics (by name)
    expect(by("a").cells).toEqual(["10", "0"]);
    expect(by("b").cells).toEqual(["—", "ABS"]);
    expect(by("c").cells).toEqual(["—", "EXC"]);
    expect(by("d").cells).toEqual(["—", "—"]);
    // a learner with a 0 has a mean (0), unlike the one with no marks at all
    expect(by("a").hasMean).toBe(true);
    expect(by("a").mean).toBe("5");
    expect(by("d").hasMean).toBe(false);
  });

  it("puts a learner with no marks last, whatever their name", () => {
    const s = classSheet(input());
    expect(s.rows[s.rows.length - 1]!.learnerId).toBe("d");
    expect(s.rows[s.rows.length - 1]).toMatchObject({ total: "—", mean: "—", grade: "—", points: "—", position: "—" });
  });

  it("gives the class mean of each subject over the learners who sat it, and the mean of the means", () => {
    const s = classSheet(input());
    expect(s.subjects.map((x) => [x.name, x.classMean])).toEqual([["English", 80], ["Mathematics", 58]]);
    expect(s.classMean).toBe(60);
  });

  it("leaves a draft paper out of every figure and names it", () => {
    const s = classSheet(input({ papers: [paper("maths", "Mathematics"), paper("eng", "English", { status: "draft" })] }));
    expect(s.subjects.map((x) => x.name)).toEqual(["Mathematics"]);
    expect(s.unpublished).toEqual(["English"]);
    expect(s.rows.find((r) => r.learnerId === "a")).toMatchObject({ cells: ["80"], total: "80", mean: "80" });
    expect(classSheetSpec(input({ papers: [paper("maths", "Mathematics"), paper("eng", "English", { status: "draft" })] }))!.note).toContain("Not published yet, so left out: English.");
  });

  it("counts a closed paper as out", () => {
    const s = classSheet(input({ papers: [paper("maths", "Mathematics", { status: "closed" })] }));
    expect(s.subjects).toHaveLength(1);
  });

  it("turns papers with different totals into percentages and says so", () => {
    const i = input({
      papers: [paper("maths", "Mathematics", { outOf: 50 }), paper("eng", "English")],
      marks: marksOf({ maths: { a: score(37) }, eng: { a: score(70) } }),
    });
    const s = classSheet(i);
    expect(s.commonOutOf).toBeNull();
    expect(s.rows[0]!.cells).toEqual(["70", "74"]);
    expect(classSheetSpec(i)!.note).toContain("different totals");
  });

  it("states the one total when every paper has it", () => {
    expect(classSheetSpec(input({ papers: [paper("maths", "Mathematics", { outOf: 50 })], marks: marksOf({ maths: { a: score(25) } }) }))!.note).toContain("(out of 50)");
  });

  it("handles one learner", () => {
    const s = classSheet(input({ learners: [learners[0]!], marks: marksOf({ maths: { a: score(66) }, eng: { a: score(64) } }) }));
    expect(s.rows).toHaveLength(1);
    expect(s.rows[0]).toMatchObject({ position: "1", mean: "65", grade: "B" });
    expect(s.classMean).toBe(65);
  });

  it("has no mean, no class mean and no ranks when nobody has a mark", () => {
    const s = classSheet(input({ marks: marksOf({}) }));
    expect(s.ranked).toBe(0);
    expect(s.classMean).toBeNull();
    expect(s.subjects.every((x) => x.classMean === null)).toBe(true);
    const spec = classSheetSpec(input({ marks: marksOf({}) }))!;
    expect(spec.groups[0]!.totals!.join("|")).toContain("Class mean");
    expect(spec.groups[0]!.totals!.at(-2)).toBe("");
  });
});

describe("classSheetSpec", () => {
  it("is null with no learners or no published subject", () => {
    expect(classSheetSpec(input({ learners: [] }))).toBeNull();
    expect(classSheetSpec(input({ papers: [paper("maths", "Mathematics", { status: "draft" })] }))).toBeNull();
  });

  it("leaves the position column and the tie note out when positions are off", () => {
    const spec = classSheetSpec(input({ showPosition: false }))!;
    expect(spec.columns.map((c) => c.key)).not.toContain("pos");
    expect(spec.note).not.toContain("share a place");
  });

  it("has points for 8-4-4 classes and not for CBC classes", () => {
    expect(classSheetSpec(input())!.columns.map((c) => c.key)).toContain("points");
    expect(classSheetSpec(input({ scheme: "cbc" }))!.columns.map((c) => c.key)).not.toContain("points");
    // CBC grades come from the CBC scale: 75 is EE2
    expect(classSheet(input({ scheme: "cbc" })).rows.find((r) => r.learnerId === "a")!.grade).toBe("EE2");
  });

  it("puts the subject means in the closing row and the codes in the note", () => {
    const spec = classSheetSpec(input())!;
    const keys = spec.columns.map((c) => c.key);
    const totals = spec.groups[0]!.totals!;
    expect(totals).toHaveLength(spec.columns.length);
    expect(totals[keys.indexOf("name")]).toBe("Class mean");
    expect(totals[keys.indexOf("s:eng")]).toBe("80");
    expect(totals[keys.indexOf("s:maths")]).toBe("58");
    expect(totals[keys.indexOf("grade")]).toBe("B-");
    expect(spec.note).toContain("ENG = English; MAT = Mathematics.");
  });

  it("writes a CSV with one line per learner, a name with a comma, a quote or a leading = made safe", () => {
    const tricky = [
      { id: "a", name: 'Otieno, Amina "Ami"', admissionNo: "101" },
      { id: "b", name: "=SUM(A1)", admissionNo: "102" },
    ];
    const spec = classSheetSpec(input({ learners: tricky, marks: marksOf({ maths: { a: score(80), b: score(60) }, eng: { a: score(70), b: score(50) } }) }))!;
    const lines = reportCsv(spec).replace("\uFEFF", "").trim().split("\r\n");
    expect(lines).toHaveLength(3);
    expect(splitCsvLine(lines[1]!)[2]).toBe('Otieno, Amina "Ami"');
    expect(splitCsvLine(lines[2]!)[2]).toBe("'=SUM(A1)");
    expect(splitCsvLine(lines[0]!)).toEqual(["Pos", "Adm no.", "Name", "ENG", "MAT", "Total", "Mean", "Grade", "Points"]);
  });
});

describe("subjectCodes", () => {
  it("takes three letters and lengthens only where two would match", () => {
    expect(subjectCodes(["Mathematics", "English", "Kiswahili"])).toEqual(["MAT", "ENG", "KIS"]);
    expect(subjectCodes(["Mathematics", "Maths Extension"])).toEqual(["MATHE", "MATHS"]);
  });

  it("numbers identical names and copes with names that have no letters", () => {
    expect(subjectCodes(["Art", "Art"])).toEqual(["ART", "ART2"]);
    expect(subjectCodes(["123"])).toEqual(["S1"]);
  });
});
