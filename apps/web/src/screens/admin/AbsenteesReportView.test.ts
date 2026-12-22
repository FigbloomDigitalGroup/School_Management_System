import { describe, expect, it } from "vitest";
import { splitCsvLine, type AttendanceMark, type SessionEntry, type SignOutDay } from "@figbloom/shared";
import { reportCsv, reportIsEmpty } from "../../lib/reportOutput";
import { absenteeReport, absenteeSummaryText, type AbsenteeInput } from "./AbsenteesReportView";
import type { AttendanceDirectory } from "./AttendanceReportCore";

const DATE = "2026-02-10";

function directory(over: Partial<AttendanceDirectory> = {}): AttendanceDirectory {
  return {
    classes: [
      { id: "c2", name: "Grade 2", formLevel: 2, academicYearId: "y1", active: true },
      { id: "c1", name: "Grade 1", formLevel: 1, academicYearId: "y1", active: true },
      { id: "c3", name: "Grade 3", formLevel: 3, academicYearId: "y1", active: true },
      { id: "c-old", name: "Grade 4 (archived)", formLevel: 4, academicYearId: "y1", active: false },
      { id: "c-last-year", name: "Grade 1 last year", formLevel: 1, academicYearId: "y0", active: true },
    ],
    classesReadable: true,
    learners: [
      { id: "l1", name: "Akinyi Ouma", admissionNo: "A-001" },
      { id: "l2", name: 'Brian "BJ" O\'Neil, Jr', admissionNo: "A-002" },
      { id: "l3", name: "=HYPERLINK(1)", admissionNo: "A-003" },
      { id: "l4", name: "Chebet Rono", admissionNo: "A-004" },
      { id: "l5", name: "Zuri Mwangi", admissionNo: "A-005" },
    ],
    learnersReadable: true,
    // somebody is on every class's roll, so a class that took no register is a register not taken
    memberships: [{ learnerId: "l1", classId: "c1" }, { learnerId: "l2", classId: "c1" }, { learnerId: "l3", classId: "c2" }, { learnerId: "l4", classId: "c2" }, { learnerId: "l5", classId: "c3" }],
    membershipsReadable: true,
    years: [{ id: "y1", isCurrent: true }, { id: "y0", isCurrent: false }],
    terms: [{ id: "t1", academicYearId: "y1", label: "Term 1", startsOn: "2026-01-05", endsOn: "2026-04-03" }],
    ...over,
  };
}

const entry = (student_id: string, class_id: string, session: "morning" | "afternoon", mark: AttendanceMark, taken_on = DATE): SessionEntry => ({ student_id, class_id, session, mark, taken_on });

function input(over: Partial<AbsenteeInput> = {}): AbsenteeInput {
  return { date: DATE, entries: [], signOuts: [], directory: directory(), afternoonEnabled: false, afternoonDue: true, ...over };
}

/** Grade 1 and Grade 2 took the morning register; Grade 3 did not. */
const morningRegisters = (): SessionEntry[] => [
  entry("l1", "c1", "morning", "absent"),
  entry("l2", "c1", "morning", "present"),
  entry("l3", "c2", "morning", "late"),
  entry("l4", "c2", "morning", "excused"),
  entry("l5", "c2", "morning", "present"),
];

describe("absenteeReport", () => {
  it("says nothing was taken when no register has an entry for the date, and lists no class as not taken", () => {
    const r = absenteeReport(input());
    expect(r.noRegisters).toBe(true);
    expect(r.nobodyAway).toBe(false);
    expect(reportIsEmpty(r.spec)).toBe(true);
    expect(r.spec.subtitle).toContain("no register was taken");
    expect(r.summary.classesNotTaken).toBe(0);
  });

  it("ignores entries of other dates", () => {
    const r = absenteeReport(input({ entries: [entry("l1", "c1", "morning", "absent", "2026-02-09")] }));
    expect(r.noRegisters).toBe(true);
  });

  it("lists nobody when everyone marked is present, and still names the classes that did not take a register", () => {
    const r = absenteeReport(input({ entries: [entry("l1", "c1", "morning", "present"), entry("l4", "c2", "morning", "present")] }));
    expect(r.nobodyAway).toBe(true);
    expect(r.spec.groups.map((g) => g.heading)).toEqual(["Registers not taken"]);
    expect(r.spec.groups[0]!.rows.map((x) => x.name)).toEqual(["Grade 3 — whole class"]);
  });

  it("lists the absent, late and excused by class in the school's class order, learners by name, and leaves the present out", () => {
    const r = absenteeReport(input({ entries: morningRegisters() }));
    expect(r.spec.groups.map((g) => g.heading)).toEqual(["Grade 1", "Grade 2", "Registers not taken"]);
    expect(r.spec.groups[0]!.rows.map((x) => [x.admissionNo, x.name, x.morning])).toEqual([["A-001", "Akinyi Ouma", "Absent"]]);
    expect(r.spec.groups[1]!.rows.map((x) => [x.name, x.morning])).toEqual([["=HYPERLINK(1)", "Late"], ["Chebet Rono", "Excused"]]);
    expect(r.summary).toMatchObject({ learners: 3, morning: { absent: 1, late: 1, excused: 1 }, afternoon: null, classesNotTaken: 1 });
    expect(r.spec.groups[0]!.totals).toEqual(["", "1 learner", "", ""]);
    expect(r.spec.groups[1]!.totals![1]).toBe("2 learners");
    expect(r.spec.subtitle).toContain("3 learners listed");
    expect(r.spec.subtitle).toContain("1 class register not taken");
    expect(absenteeSummaryText(r.summary)).toBe("Morning: 1 absent, 1 late, 1 excused");
  });

  it("does not look for classes of another year, or archived ones, when saying which registers were not taken", () => {
    const r = absenteeReport(input({ entries: morningRegisters() }));
    const notTaken = r.spec.groups.find((g) => g.heading === "Registers not taken")!;
    expect(notTaken.rows.map((x) => x.name)).toEqual(["Grade 3 — whole class"]);
  });

  const emptyClass = { id: "c4", name: "Grade 4 (empty)", formLevel: 4, academicYearId: "y1", active: true };
  const withEmptyClass = (over: Partial<AttendanceDirectory> = {}) => directory({ classes: [...directory().classes, emptyClass], ...over });

  it("does not call a class nobody is in a register not taken: it has nothing to take", () => {
    const r = absenteeReport(input({ entries: morningRegisters(), directory: withEmptyClass() }));
    const notTaken = r.spec.groups.find((g) => g.heading === "Registers not taken")!;
    expect(notTaken.rows.map((x) => x.name)).toEqual(["Grade 3 — whole class"]);
    expect(r.summary.classesNotTaken).toBe(1);
    expect(r.spec.subtitle).toContain("1 class register not taken");
  });

  it("names no register as not taken when the only class that took none is an empty one", () => {
    const entries = [entry("l1", "c1", "morning", "present"), entry("l3", "c2", "morning", "present"), entry("l5", "c3", "morning", "present")];
    const r = absenteeReport(input({ entries, directory: withEmptyClass() }));
    expect(r.spec.groups.find((g) => g.heading === "Registers not taken")).toBeUndefined();
    expect(r.summary.classesNotTaken).toBe(0);
  });

  it("still looks for an empty class that did take a morning register when the afternoon one is missing", () => {
    const entries = [...morningRegisters(), entry("l6", "c3", "morning", "present"), entry("l9", "c4", "morning", "present"), entry("l9", "c4", "afternoon", "present")];
    const r = absenteeReport(input({ entries, afternoonEnabled: true, directory: withEmptyClass() }));
    const names = r.spec.groups.find((g) => g.heading === "Registers not taken")!.rows.map((x) => x.name);
    // Grade 1, 2 and 3 took no afternoon register; Grade 4 (empty) took both, so it is neither
    expect(names).toEqual(["Grade 1 — whole class", "Grade 2 — whole class", "Grade 3 — whole class"]);
    // and an empty class that took only the morning one is still told apart from one that took neither
    const onlyMorning = absenteeReport(input({ entries: [...entries.filter((e) => !(e.class_id === "c4" && e.session === "afternoon"))], afternoonEnabled: true, directory: withEmptyClass() }));
    expect(onlyMorning.spec.groups.find((g) => g.heading === "Registers not taken")!.rows.map((x) => x.name)).toContain("Grade 4 (empty) — whole class");
  });

  it("looks for every class when the rolls could not be read, and for the classes of a year that is over", () => {
    const unreadable = absenteeReport(input({ entries: morningRegisters(), directory: withEmptyClass({ memberships: [], membershipsReadable: false }) }));
    expect(unreadable.spec.groups.find((g) => g.heading === "Registers not taken")!.rows.map((x) => x.name)).toEqual(["Grade 3 — whole class", "Grade 4 (empty) — whole class"]);
    // today's rolls say nothing about last year: its classes are all looked for
    const overYear = absenteeReport(input({ entries: morningRegisters(), directory: withEmptyClass({ memberships: [], years: [{ id: "y1", isCurrent: false }, { id: "y0", isCurrent: true }] }) }));
    expect(overYear.spec.groups.find((g) => g.heading === "Registers not taken")!.rows.map((x) => x.name)).toEqual(["Grade 3 — whole class", "Grade 4 (archived) — whole class", "Grade 4 (empty) — whole class"]);
  });

  it("lists no class as not taken for a date that is in no term", () => {
    const r = absenteeReport(input({ date: "2026-06-01", entries: [entry("l1", "c1", "morning", "absent", "2026-06-01")] }));
    expect(r.spec.groups.map((g) => g.heading)).toEqual(["Grade 1"]);
  });

  it("shows both registers when the school takes an afternoon one, with a missing mark told apart from a register not taken", () => {
    const entries = [
      ...morningRegisters(),
      entry("l1", "c1", "afternoon", "present"),
      entry("l2", "c1", "afternoon", "absent"),
      entry("l3", "c2", "afternoon", "absent"),
    ];
    const r = absenteeReport(input({ entries, afternoonEnabled: true }));
    expect(r.showAfternoon).toBe(true);
    expect(r.spec.columns.map((c) => c.header)).toEqual(["Admission no", "Learner", "Morning", "Afternoon", "Note"]);
    const grade1 = r.spec.groups[0]!.rows;
    expect(grade1.map((x) => [x.name, x.morning, x.afternoon])).toEqual([
      ["Akinyi Ouma", "Absent", "Present"],
      ['Brian "BJ" O\'Neil, Jr', "Present", "Absent"],
    ]);
    // Chebet was excused in the morning and has no afternoon entry although Grade 2 took that register
    const grade2 = r.spec.groups[1]!.rows;
    expect(grade2.map((x) => [x.name, x.morning, x.afternoon])).toEqual([
      ["=HYPERLINK(1)", "Late", "Absent"],
      ["Chebet Rono", "Excused", "No mark"],
    ]);
    expect(r.summary.afternoon).toEqual({ absent: 2, late: 0, excused: 0 });
    expect(r.summary.morning).toEqual({ absent: 1, late: 1, excused: 1 });
    // Grade 3 took neither register
    const notTaken = r.spec.groups.find((g) => g.heading === "Registers not taken")!;
    expect(notTaken.rows[0]).toMatchObject({ name: "Grade 3 — whole class", morning: "Not taken", afternoon: "Not taken" });
  });

  it("shows the afternoon column when an afternoon register exists even if the setting is off, and not otherwise", () => {
    expect(absenteeReport(input({ entries: morningRegisters() })).showAfternoon).toBe(false);
    expect(absenteeReport(input({ entries: [...morningRegisters(), entry("l1", "c1", "afternoon", "late")] })).showAfternoon).toBe(true);
  });

  it("does not call the afternoon register not taken before it is due", () => {
    const entries = [entry("l1", "c1", "morning", "present"), entry("l4", "c2", "morning", "present"), entry("l5", "c3", "morning", "present")];
    const early = absenteeReport(input({ entries, afternoonEnabled: true, afternoonDue: false }));
    expect(early.summary.classesNotTaken).toBe(0);
    const late = absenteeReport(input({ entries, afternoonEnabled: true, afternoonDue: true }));
    expect(late.summary.classesNotTaken).toBe(3);
    expect(late.spec.groups[0]!.rows[0]).toMatchObject({ morning: "Taken", afternoon: "Not taken" });
  });

  it("does not list an afternoon absence of a learner signed out early: it reads Left early", () => {
    const entries = [entry("l1", "c1", "morning", "present"), entry("l1", "c1", "afternoon", "absent"), entry("l2", "c1", "morning", "present"), entry("l2", "c1", "afternoon", "absent")];
    const signOuts: SignOutDay[] = [{ student_id: "l1", taken_on: DATE, voided_at: null }];
    const r = absenteeReport(input({ entries, signOuts, afternoonEnabled: true }));
    const grade1 = r.spec.groups[0]!.rows;
    expect(grade1.map((x) => x.name)).toEqual(['Brian "BJ" O\'Neil, Jr']);
    expect(r.summary.afternoon).toEqual({ absent: 1, late: 0, excused: 0 });
  });

  it("shows Left early beside another mark of the same learner, and counts a voided sign-out as no sign-out", () => {
    const entries = [entry("l1", "c1", "morning", "late"), entry("l1", "c1", "afternoon", "excused"), entry("l2", "c1", "morning", "late"), entry("l2", "c1", "afternoon", "excused")];
    const signOuts: SignOutDay[] = [
      { student_id: "l1", taken_on: DATE, voided_at: null },
      { student_id: "l2", taken_on: DATE, voided_at: "2026-02-10T10:00:00Z" },
    ];
    const r = absenteeReport(input({ entries, signOuts, afternoonEnabled: true }));
    const [akinyi, brian] = r.spec.groups[0]!.rows;
    expect(akinyi).toMatchObject({ name: "Akinyi Ouma", morning: "Late", afternoon: "Left early", note: "" });
    expect(brian).toMatchObject({ morning: "Late", afternoon: "Excused", note: "" });
  });

  it("notes a sign-out beside a late mark that is not an early-leaver's absence", () => {
    const entries = [entry("l1", "c1", "morning", "late"), entry("l1", "c1", "afternoon", "late")];
    const r = absenteeReport(input({ entries, signOuts: [{ student_id: "l1", taken_on: DATE, voided_at: null }], afternoonEnabled: true }));
    expect(r.spec.groups[0]!.rows[0]).toMatchObject({ morning: "Late", afternoon: "Late", note: "Signed out early" });
  });

  it("puts honest words in where the learner list was refused or the learner has left", () => {
    const r = absenteeReport(input({
      entries: [entry("l1", "c1", "morning", "absent"), entry("gone", "c1", "morning", "absent")],
      directory: directory({ learners: [], learnersReadable: false }),
    }));
    expect(r.spec.groups[0]!.rows.map((x) => x.name)).toEqual(["Learner (name not shown to you)", "Learner (name not shown to you)"]);
    expect(r.spec.note).toContain("Learner names are not shown");
    const withList = absenteeReport(input({ entries: [entry("gone", "c1", "morning", "absent")] }));
    expect(withList.spec.groups[0]!.rows[0]!.name).toBe("Former learner");
  });

  it("groups a class the directory does not know last, as Other class", () => {
    const r = absenteeReport(input({ entries: [entry("l1", "missing-class", "morning", "absent"), entry("l4", "c2", "morning", "absent")] }));
    expect(r.spec.groups.map((g) => g.heading).slice(0, 2)).toEqual(["Grade 2", "Other class"]);
  });

  it("downloads names with a comma, a quote or a leading = safely, with the class as the first column", () => {
    const r = absenteeReport(input({ entries: morningRegisters() }));
    const lines = reportCsv(r.spec, "Class").split("\r\n");
    expect(lines[0]).toBe("\uFEFFClass,Admission no,Learner,Status,Note");
    const row = (name: string) => lines.map(splitCsvLine).find((c) => c[2] === name);
    expect(row("'=HYPERLINK(1)")).toEqual(["Grade 2", "A-003", "'=HYPERLINK(1)", "Late", ""]);
    const withComma = absenteeReport(input({ entries: [entry("l2", "c1", "morning", "absent")] }));
    expect(splitCsvLine(reportCsv(withComma.spec, "Class").split("\r\n")[1]!)[2]).toBe('Brian "BJ" O\'Neil, Jr');
  });

  it("has a totals line as wide as its columns", () => {
    for (const afternoonEnabled of [false, true]) {
      const r = absenteeReport(input({ entries: morningRegisters(), afternoonEnabled }));
      for (const g of r.spec.groups) expect(g.totals).toHaveLength(r.spec.columns.length);
    }
  });
});
