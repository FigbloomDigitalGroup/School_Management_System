import { describe, expect, it } from "vitest";
import { splitCsvLine, type AttendanceMark, type PercentageMode, type SessionEntry, type SignOutDay } from "@figbloom/shared";
import { reportCsv, reportIsEmpty } from "../../lib/reportOutput";
import { learnerRows, type AttendanceDirectory } from "./AttendanceReportCore";
import { NO_ENTRIES, attendanceByClassSpec, rowPercent, sumRows, sumsText, type ByClassOptions } from "./AttendanceByClassReportView";

const dir: AttendanceDirectory = {
  classes: [
    { id: "c2", name: "Grade 2", formLevel: 2, academicYearId: "y1", active: true },
    { id: "c1", name: "Grade 1", formLevel: 1, academicYearId: "y1", active: true },
  ],
  classesReadable: true,
  learners: [
    { id: "l1", name: "Akinyi Ouma", admissionNo: "A-001" },
    { id: "l2", name: 'Brian "BJ" O\'Neil, Jr', admissionNo: "A-002" },
    { id: "l3", name: "=cmd|' /C calc'!A0", admissionNo: "A-003" },
    { id: "l4", name: "Chebet Rono", admissionNo: "A-004" },
  ],
  learnersReadable: true,
  memberships: [{ learnerId: "l1", classId: "c1" }, { learnerId: "l2", classId: "c1" }, { learnerId: "l3", classId: "c2" }, { learnerId: "l4", classId: "c2" }],
  membershipsReadable: true,
  years: [{ id: "y1", isCurrent: true }],
  terms: [{ id: "t1", academicYearId: "y1", label: "Term 1", startsOn: "2026-01-05", endsOn: "2026-04-03" }],
};

const e = (student_id: string, taken_on: string, mark: AttendanceMark, class_id: string, session: "morning" | "afternoon" = "morning"): SessionEntry => ({ student_id, taken_on, session, mark, class_id });

/** Two school days, morning register only. l4 was never marked. */
const entries: SessionEntry[] = [
  e("l1", "2026-02-02", "present", "c1"), e("l1", "2026-02-03", "late", "c1"),
  e("l2", "2026-02-02", "absent", "c1"), e("l2", "2026-02-03", "excused", "c1"),
  e("l3", "2026-02-02", "present", "c2"), e("l3", "2026-02-03", "present", "c2"),
];

function options(over: Partial<ByClassOptions> = {}, mode: PercentageMode = "session", signOuts: SignOutDay[] = []): ByClassOptions {
  const rows = learnerRows({ entries, signOuts, mode, directory: dir, classId: null, yearId: "y1" });
  return { rows, directory: dir, mode, from: "2026-02-02", to: "2026-02-03", classLabel: null, signOutsReadable: true, ...over };
}

describe("attendanceByClassSpec", () => {
  it("groups the learners by class in the school's class order, each with its totals, and adds the school's totals", () => {
    const spec = attendanceByClassSpec(options());
    expect(spec.groups.map((g) => g.heading)).toEqual(["Grade 1", "Grade 2"]);
    expect(spec.columns.map((c) => c.header)).toEqual(["Admission no", "Learner", "Present", "Late", "Absent", "Excused", "Sessions counted", "Attendance"]);
    const grade1 = spec.groups[0]!;
    expect(grade1.rows.map((r) => spec.columns.map((c) => c.text(r)))).toEqual([
      ["A-001", "Akinyi Ouma", "1", "1", "0", "0", "2", "100.0%"],
      ["A-002", 'Brian "BJ" O\'Neil, Jr', "0", "0", "1", "1", "2", "0.0%"],
    ]);
    // Grade 1: 2 here out of 4 counted
    expect(grade1.totals).toEqual(["", "2 learners", "1", "1", "1", "1", "4", "50.0%"]);
    // Grade 2: Chebet has nothing counted
    expect(spec.groups[1]!.totals).toEqual(["", "2 learners", "2", "0", "0", "0", "2", "100.0%"]);
    expect(spec.totals).toEqual(["", "4 learners", "3", "1", "1", "1", "6", "66.7%"]);
    expect(spec.columns).toHaveLength(spec.totals!.length);
    expect(spec.subtitle).toBe("2 Feb 2026 to 3 Feb 2026 · all classes");
  });

  it("shows a learner nobody marked as No entries, never as 0% or a blank, and says so in the note", () => {
    const spec = attendanceByClassSpec(options());
    const chebet = spec.groups[1]!.rows.find((r) => r.name === "Chebet Rono")!;
    expect(spec.columns.map((c) => c.text(chebet))).toEqual(["A-004", "Chebet Rono", "0", "0", "0", "0", "0", NO_ENTRIES]);
    expect(spec.note).toContain("1 learner has no register entries");
  });

  it("names the unit for the school's way of counting, and counts days when it counts by day", () => {
    const withAfternoon: SessionEntry[] = [...entries, e("l1", "2026-02-02", "absent", "c1", "afternoon"), e("l1", "2026-02-03", "present", "c1", "afternoon")];
    const rows = learnerRows({ entries: withAfternoon, signOuts: [], mode: "day", directory: dir, classId: null, yearId: "y1" });
    const spec = attendanceByClassSpec({ ...options({}, "day"), rows });
    expect(spec.columns[6]!.header).toBe("Days counted");
    const akinyi = spec.groups[0]!.rows.find((r) => r.name === "Akinyi Ouma")!;
    // day 1: present AM, absent PM -> a present day; day 2: late AM, present PM -> a present day (best of the marks)
    expect(spec.columns.map((c) => c.text(akinyi))).toEqual(["A-001", "Akinyi Ouma", "2", "0", "0", "0", "2", "100.0%"]);
    expect(spec.note).toContain("Counted by day");
  });

  it("gives the same percentage as the school's counting when a learner was signed out early", () => {
    const rows = learnerRows({
      entries: [e("l1", "2026-02-02", "present", "c1"), e("l1", "2026-02-02", "absent", "c1", "afternoon"), e("l1", "2026-02-03", "present", "c1"), e("l1", "2026-02-03", "present", "c1", "afternoon")],
      signOuts: [{ student_id: "l1", taken_on: "2026-02-02", voided_at: null }], mode: "session", directory: dir, classId: "c1", yearId: "y1",
    });
    const l1 = rows.find((r) => r.learnerId === "l1")!;
    expect([l1.counted, l1.here, l1.absent]).toEqual([3, 3, 0]);
    expect(rowPercent(l1)).toBe("100.0%");
  });

  it("is empty when there are no learners, and has no school totals for a single class", () => {
    const none = attendanceByClassSpec(options({ rows: [] }));
    expect(reportIsEmpty(none)).toBe(true);
    const one = attendanceByClassSpec({ ...options(), rows: options().rows.filter((r) => r.classId === "c1"), classLabel: "Grade 1" });
    expect(one.groups).toHaveLength(1);
    expect(one.totals).toBeUndefined();
    expect(one.subtitle).toContain("Grade 1");
  });

  it("says what could not be read with the person's access", () => {
    const spec = attendanceByClassSpec(options({ signOutsReadable: false, directory: { ...dir, learnersReadable: false } }));
    expect(spec.note).toContain("Early sign-outs could not be read");
    expect(spec.note).toContain("Learner names are not shown");
  });

  it("downloads with the class first, the figures as numbers and names with a comma, a quote or a leading = made safe", () => {
    const spec = attendanceByClassSpec(options());
    const lines = reportCsv(spec, "Class").split("\r\n");
    expect(lines[0]).toBe("\uFEFFClass,Admission no,Learner,Present,Late,Absent,Excused,Sessions counted,Attendance");
    const cells = lines.slice(1).filter(Boolean).map(splitCsvLine);
    expect(cells.find((c) => c[1] === "A-002")).toEqual(["Grade 1", "A-002", 'Brian "BJ" O\'Neil, Jr', "0", "0", "1", "1", "2", "0.0%"]);
    expect(cells.find((c) => c[1] === "A-003")![2]).toBe("'=cmd|' /C calc'!A0");
    expect(cells).toHaveLength(4);
  });
});

describe("sums", () => {
  it("adds the counts and works the percentage from the sums, not by averaging the learners' percentages", () => {
    const s = sumRows([
      { present: 1, late: 0, absent: 0, excused: 0, counted: 1, here: 1 },
      { present: 0, late: 0, absent: 9, excused: 0, counted: 9, here: 0 },
    ]);
    expect(sumsText(s)).toEqual(["1", "0", "9", "0", "10", "10.0%"]);
    expect(sumsText(sumRows([]))).toEqual(["0", "0", "0", "0", "0", NO_ENTRIES]);
  });
});
