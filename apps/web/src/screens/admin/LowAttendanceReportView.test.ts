import { describe, expect, it } from "vitest";
import { splitCsvLine } from "@figbloom/shared";
import { reportCsv, reportIsEmpty } from "../../lib/reportOutput";
import type { LearnerRow } from "./AttendanceReportCore";
import { DEFAULT_THRESHOLD_TEXT, compareLowest, isBelow, lowAttendanceReport, parseThreshold, thresholdWords, type LowAttendanceOptions } from "./LowAttendanceReportView";

function row(name: string, here: number, counted: number, over: Partial<LearnerRow> = {}): LearnerRow {
  const absent = counted - here;
  return {
    learnerId: name, classId: "c1", className: "Grade 1", admissionNo: `A-${name}`, name,
    counted, here, present: here, late: 0, absent, excused: 0, ...over,
  };
}

function options(rows: LearnerRow[], over: Partial<LowAttendanceOptions> = {}): LowAttendanceOptions {
  return { rows, threshold: 90, mode: "session", from: "2026-02-02", to: "2026-02-13", classLabel: null, signOutsReadable: true, namesReadable: true, ...over };
}

describe("parseThreshold", () => {
  it("takes a number from 1 to 100, with an optional per cent sign and up to two decimals", () => {
    expect(parseThreshold(DEFAULT_THRESHOLD_TEXT)).toBe(90);
    expect(parseThreshold(" 85 ")).toBe(85);
    expect(parseThreshold("87.5%")).toBe(87.5);
    expect(parseThreshold("100")).toBe(100);
    expect(parseThreshold("1")).toBe(1);
  });

  it("refuses anything else, so the page asks again instead of guessing", () => {
    for (const bad of ["", "abc", "0", "101", "-5", "90.555", "9 0", "1e2", "NaN"]) expect(parseThreshold(bad)).toBeNull();
  });

  it("writes the threshold the way it was typed", () => {
    expect(thresholdWords(90)).toBe("90%");
    expect(thresholdWords(87.5)).toBe("87.5%");
    expect(thresholdWords(87.25)).toBe("87.25%");
  });
});

describe("isBelow", () => {
  it("is strictly below the threshold, on the exact figure", () => {
    expect(isBelow({ here: 9, counted: 10 }, 90)).toBe(false); // exactly 90%
    expect(isBelow({ here: 8, counted: 10 }, 90)).toBe(true);
    expect(isBelow({ here: 896, counted: 1000 }, 90)).toBe(true); // 89.6% shows as 89.6, and is below 90
    expect(isBelow({ here: 10, counted: 10 }, 100)).toBe(false);
    expect(isBelow({ here: 99, counted: 100 }, 100)).toBe(true);
  });

  it("is never true for a learner with nothing counted", () => {
    expect(isBelow({ here: 0, counted: 0 }, 90)).toBe(false);
  });
});

describe("compareLowest", () => {
  it("puts the lowest percentage first, then more absences, then the name", () => {
    const a = row("Zed", 5, 10);
    const b = row("Amy", 1, 2); // also 50%, fewer absences
    const c = row("Bo", 1, 4);
    expect([a, b, c].sort(compareLowest).map((r) => r.name)).toEqual(["Bo", "Zed", "Amy"]);
    const d = row("Dee", 5, 10);
    expect([a, d].sort(compareLowest).map((r) => r.name)).toEqual(["Dee", "Zed"]);
  });
});

describe("lowAttendanceReport", () => {
  const rows = [
    row("Akinyi", 19, 20), // 95%
    row("Brian", 17, 20), // 85%
    row("Chebet", 9, 20), // 45%
    row("Dennis", 18, 20), // exactly 90%
    row("Esther", 0, 0), // nobody marked her
  ];

  it("lists the learners below the threshold, lowest first, and says how many were checked and how many have no entries", () => {
    const r = lowAttendanceReport(options(rows));
    expect(r.spec.groups[0]!.rows.map((x) => x.name)).toEqual(["Chebet", "Brian"]);
    expect(r).toMatchObject({ listed: 2, checked: 4, noEntries: 1 });
    expect(r.spec.groups[0]!.totals![1]).toBe("2 learners");
    expect(r.spec.subtitle).toBe("2 Feb 2026 to 13 Feb 2026 · all classes · below 90%");
    expect(r.spec.note).toContain("4 learners were checked");
    expect(r.spec.note).toContain("1 learner has no register entries");
    expect(r.spec.note).toContain("is not listed");
  });

  it("uses the threshold given, not a fixed one", () => {
    expect(lowAttendanceReport(options(rows, { threshold: 50 })).spec.groups[0]!.rows.map((x) => x.name)).toEqual(["Chebet"]);
    expect(lowAttendanceReport(options(rows, { threshold: 100 })).listed).toBe(4);
    expect(lowAttendanceReport(options(rows, { threshold: 100 })).spec.subtitle).toContain("below 100%");
  });

  it("is empty when everyone is at or above the threshold, and when nobody was marked", () => {
    expect(reportIsEmpty(lowAttendanceReport(options([row("Akinyi", 19, 20)])).spec)).toBe(true);
    const nobody = lowAttendanceReport(options([row("Esther", 0, 0)]));
    expect(reportIsEmpty(nobody.spec)).toBe(true);
    expect(nobody).toMatchObject({ listed: 0, checked: 0, noEntries: 1 });
  });

  it("has the class as a column, with the same six figure columns as attendance by class", () => {
    const r = lowAttendanceReport(options(rows, { classLabel: "Grade 1" }));
    expect(r.spec.columns.map((c) => c.header)).toEqual(["Admission no", "Learner", "Class", "Present", "Late", "Absent", "Excused", "Sessions counted", "Attendance"]);
    const chebet = r.spec.groups[0]!.rows[0]!;
    expect(r.spec.columns.map((c) => c.text(chebet))).toEqual(["A-Chebet", "Chebet", "Grade 1", "9", "0", "11", "0", "20", "45.0%"]);
    expect(r.spec.totals).toBeUndefined();
    expect(r.spec.subtitle).toContain("Grade 1");
    expect(r.spec.columns).toHaveLength(r.spec.groups[0]!.totals!.length);
  });

  it("counts by day when the school does", () => {
    const r = lowAttendanceReport(options(rows, { mode: "day" }));
    expect(r.spec.columns[7]!.header).toBe("Days counted");
    expect(r.spec.note).toContain("Counted by day");
  });

  it("says what could not be read with the person's access", () => {
    const r = lowAttendanceReport(options(rows, { signOutsReadable: false, namesReadable: false }));
    expect(r.spec.note).toContain("Early sign-outs could not be read");
    expect(r.spec.note).toContain("Learner names are not shown");
  });

  it("downloads one row per learner with no group column, a name with a comma, a quote or a leading = made safe", () => {
    const tricky = [row('Ann, "A" =1', 1, 10), row("=SUM(A1)", 2, 10)];
    const csv = reportCsv(lowAttendanceReport(options(tricky)).spec, "Class").split("\r\n");
    expect(csv[0]).toBe("\uFEFFAdmission no,Learner,Class,Present,Late,Absent,Excused,Sessions counted,Attendance");
    const cells = csv.slice(1).filter(Boolean).map(splitCsvLine);
    expect(cells).toHaveLength(2);
    expect(cells[0]![1]).toBe('Ann, "A" =1');
    expect(cells[1]![1]).toBe("'=SUM(A1)");
  });
});
