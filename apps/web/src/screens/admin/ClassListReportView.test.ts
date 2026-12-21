import { describe, expect, it } from "vitest";
import { reportCsv, reportIsEmpty, reportRowCount } from "../../lib/reportOutput";
import {
  ALL_CLASSES, NO_CLASS, classListSpec, compareLearners, genderCountText, learnersWithoutClass, type ClassListLearner,
} from "./ClassListReportView";

const classes = [{ id: "c1", name: "Grade 4 East" }, { id: "c2", name: "Grade 4 West" }, { id: "c3", name: "Grade 5" }];

function learner(over: Partial<ClassListLearner> & Pick<ClassListLearner, "id">): ClassListLearner {
  return { admission_no: over.id, full_name: `Learner ${over.id}`, class_id: "c1", gender: "female", boarding: false, ...over };
}

const learners: ClassListLearner[] = [
  learner({ id: "10", full_name: "Zawadi Otieno", class_id: "c1", gender: "female" }),
  learner({ id: "9", full_name: "Amani Wanjiru", class_id: "c1", gender: "male", boarding: true }),
  learner({ id: "11", full_name: "Brian Kamau", class_id: "c2", gender: null }),
  learner({ id: "12", full_name: "Cynthia Njeri", class_id: null }),
];

describe("compareLearners", () => {
  it("orders by name, ignoring case and stray spaces, then admission numbers as numbers", () => {
    const a = { full_name: " amani wanjiru", admission_no: "10" };
    const b = { full_name: "Amani Wanjiru", admission_no: "9" };
    expect(compareLearners(a, b)).toBeGreaterThan(0);
    expect([a, b].sort(compareLearners).map((x) => x.admission_no)).toEqual(["9", "10"]);
  });
});

describe("classListSpec for one class", () => {
  it("numbers nothing itself, lists the class by name, and gives the count and gender split on the closing line", () => {
    const spec = classListSpec({ classes, learners, pick: "c1" });
    expect(spec.subtitle).toBe("Grade 4 East · 2 learners");
    expect(spec.groups).toHaveLength(1);
    const g = spec.groups[0]!;
    expect(g.heading).toBe("Grade 4 East");
    expect(g.rows.map((r) => r.name)).toEqual(["Amani Wanjiru", "Zawadi Otieno"]);
    expect(g.totals).toEqual(["", "2 learners", "1 male · 1 female", ""]);
  });

  it("shows only admission number, name, gender and residence", () => {
    const spec = classListSpec({ classes, learners, pick: "c1" });
    expect(spec.columns.map((c) => c.header)).toEqual(["Admission no", "Learner", "Gender", "Residence"]);
    expect(spec.columns.map((c) => c.text(spec.groups[0]!.rows[0]!))).toEqual(["9", "Amani Wanjiru", "Male", "Boarder"]);
  });

  it("says Not set for a learner with no gender and counts them apart", () => {
    const spec = classListSpec({ classes, learners, pick: "c2" });
    expect(spec.groups[0]!.rows[0]!.gender).toBe("Not set");
    expect(spec.groups[0]!.totals![2]).toBe("0 male · 0 female · 1 not set");
    expect(spec.groups[0]!.totals![1]).toBe("1 learner");
  });

  it("gives an empty class an empty group with no closing line, so the page can say so", () => {
    const spec = classListSpec({ classes, learners, pick: "c3" });
    expect(reportIsEmpty(spec)).toBe(true);
    expect(spec.groups[0]!.totals).toBeUndefined();
    expect(spec.subtitle).toBe("Grade 5 · 0 learners");
  });

  it("gives an empty report for a class that is not there", () => {
    expect(classListSpec({ classes, learners, pick: "gone" }).groups).toEqual([]);
  });
});

describe("classListSpec for every class", () => {
  const spec = classListSpec({ classes, learners, pick: ALL_CLASSES });

  it("has a group per class that has learners, in the school's class order, and leaves an empty class out", () => {
    expect(spec.groups.map((g) => g.heading)).toEqual(["Grade 4 East", "Grade 4 West", "No class"]);
    expect(spec.subtitle).toBe("All classes · 4 learners");
    expect(reportRowCount(spec)).toBe(4);
  });

  it("puts a learner with no class (or in a class the reader cannot see) under No class", () => {
    const hidden = [...learners, learner({ id: "13", class_id: "not-visible" })];
    expect(learnersWithoutClass(classes, hidden).map((l) => l.id)).toEqual(["12", "13"]);
    expect(classListSpec({ classes, learners: hidden, pick: NO_CLASS }).groups[0]!.rows).toHaveLength(2);
  });

  it("writes a CSV with the class in the first column", () => {
    const csv = reportCsv(spec, "Class").replace(/^\uFEFF/, "").split("\r\n");
    expect(csv[0]).toBe("Class,Admission no,Learner,Gender,Residence");
    expect(csv[1]).toBe("Grade 4 East,9,Amani Wanjiru,Male,Boarder");
    expect(csv).toContain("No class,12,Cynthia Njeri,Female,Day");
  });
});

describe("names that need care in a spreadsheet", () => {
  it("quotes a comma and a quote, and defuses a leading equals sign", () => {
    const tricky = [
      learner({ id: "20", full_name: 'Okello, "Junior" Peter' }),
      learner({ id: "21", full_name: "=HYPERLINK(\"x\")" }),
    ];
    const csv = reportCsv(classListSpec({ classes, learners: tricky, pick: "c1" }), "Class").replace(/^\uFEFF/, "");
    expect(csv).toContain('"Okello, ""Junior"" Peter"');
    const row = csv.split("\r\n").find((l) => l.includes("HYPERLINK"))!;
    expect(row).not.toMatch(/(^|,)=/);
    expect(row).toContain("'=HYPERLINK");
  });
});

describe("genderCountText", () => {
  it("counts each gender, and not-set only when there is one", () => {
    expect(genderCountText([{ gender: "Male" }, { gender: "Female" }, { gender: "Female" }])).toBe("1 male · 2 female");
    expect(genderCountText([])).toBe("0 male · 0 female");
  });
});
