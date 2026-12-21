import { describe, expect, it } from "vitest";
import { reportCsv, reportIsEmpty } from "../../lib/reportOutput";
import { enrolmentRows, enrolmentSpec, type EnrolmentClass, type EnrolmentLearner } from "./EnrolmentReportView";

const g4e: EnrolmentClass = { id: "c1", name: "Grade 4 East", level: "primary", form_level: 4 };
const g4w: EnrolmentClass = { id: "c2", name: "Grade 4 West", level: "primary", form_level: 4 };
const g10: EnrolmentClass = { id: "c3", name: "Grade 10", level: "senior_school", form_level: 10 };
const pp1: EnrolmentClass = { id: "c0", name: "PP1 Sunflowers", level: "pre_primary", form_level: 1 };
const empty: EnrolmentClass = { id: "c9", name: "Grade 5", level: "primary", form_level: 5 };

const l = (class_id: string | null, gender: EnrolmentLearner["gender"], boarding = false): EnrolmentLearner => ({ class_id, gender, boarding });

const learners: EnrolmentLearner[] = [
  l("c1", "male"), l("c1", "female", true), l("c1", "female"),
  l("c2", "male", true),
  l("c3", "female"),
  l("c0", "male"),
  l(null, "female"),
];
const classes = [pp1, g4e, g4w, empty, g10];

describe("enrolmentRows", () => {
  const { byClass, byYear } = enrolmentRows(classes, learners);

  it("counts each class by gender and by day or boarder, keeps an empty class, and adds a No class row last", () => {
    expect(byClass.map((r) => r.label)).toEqual(["PP1 Sunflowers", "Grade 4 East", "Grade 4 West", "Grade 5", "Grade 10", "No class"]);
    const east = byClass[1]!;
    expect(east).toMatchObject({ male: 1, female: 2, notSet: 0, day: 2, boarders: 1, total: 3 });
    expect(byClass[3]!.total).toBe(0);
    expect(byClass[5]).toMatchObject({ female: 1, total: 1 });
  });

  it("adds the streams of a year together, youngest year first, with No class last", () => {
    expect(byYear.map((r) => r.label)).toEqual(["PP1", "Grade 4", "Grade 5", "Grade 10", "No class"]);
    expect(byYear[1]).toMatchObject({ male: 2, female: 2, day: 2, boarders: 2, total: 4 });
  });

  it("makes both tables add up to the whole roll", () => {
    const total = (rows: typeof byClass) => rows.reduce((s, r) => s + r.total, 0);
    expect(total(byClass)).toBe(learners.length);
    expect(total(byYear)).toBe(learners.length);
  });

  it("counts a learner in a class the reader cannot see as having no class", () => {
    const r = enrolmentRows([g4e], [l("c1", "male"), l("elsewhere", "female")]);
    expect(r.byClass.map((x) => [x.label, x.total])).toEqual([["Grade 4 East", 1], ["No class", 1]]);
  });
});

describe("enrolmentSpec", () => {
  it("has the two tables with a closing line each that matches the roll", () => {
    const spec = enrolmentSpec(classes, learners);
    expect(spec.groups.map((g) => g.heading)).toEqual(["By year group", "By class"]);
    expect(spec.subtitle).toBe("7 learners on the roll");
    expect(spec.columns.map((c) => c.header)).toEqual(["Year group / class", "Male", "Female", "Day", "Boarders", "Total"]);
    expect(spec.groups[0]!.totals).toEqual(["All year groups", "3", "4", "5", "2", "7"]);
    expect(spec.groups[1]!.totals).toEqual(["All classes", "3", "4", "5", "2", "7"]);
  });

  it("shows a Gender not set column only when a learner has no gender", () => {
    const spec = enrolmentSpec(classes, [...learners, l("c3", null)]);
    expect(spec.columns.map((c) => c.header)).toContain("Gender not set");
    expect(spec.groups[1]!.totals![3]).toBe("1");
  });

  it("is empty for a school with no learners, even when it has classes", () => {
    const spec = enrolmentSpec(classes, []);
    expect(reportIsEmpty(spec)).toBe(true);
    expect(spec.subtitle).toBeUndefined();
  });

  it("writes a CSV with the table name in the first column and no names in it", () => {
    const csv = reportCsv(enrolmentSpec(classes, learners), "Table").replace(/^\uFEFF/, "").split("\r\n");
    expect(csv[0]).toBe("Table,Year group / class,Male,Female,Day,Boarders,Total");
    expect(csv[1]).toBe("By year group,PP1,1,0,1,0,1");
    expect(csv).toContain("By class,Grade 4 East,1,2,2,1,3");
  });
});
