import { describe, expect, it } from "vitest";
import {
  awayFromRegister, classesWithoutRegister, feeCollectedPct, needsYou, NO_FEES, overviewAttendanceRate, registerDayLabel,
  type RosterMark, type SchoolOverview,
} from "./adminOverview";

/**
 * What the overview says is worked out from an overview the loaders have already read (the loaders themselves are tested against the API
 * in api/adminOverviewApi.test.ts), so these tests are handed one: Form 1A and Form 1B took the 5 Nov register, Form 2A did not.
 */
const overview = (): SchoolOverview => ({
  term: { id: "term-3", tenant_id: "school-1", name: "Term 3, 2026", year: 2026, index: 3, starts_on: "2026-09-01", ends_on: "2026-11-30", is_current: true },
  classes: [
    { id: "c1", name: "Form 1A", class_teacher_id: "t1" },
    { id: "c2", name: "Form 1B", class_teacher_id: null },
    { id: "c3", name: "Form 2A", class_teacher_id: "t3" },
  ],
  studentsByClass: new Map([["c1", 4], ["c2", 3], ["c3", 5]]),
  activeStudents: 12,
  staffCount: 2,
  fees: { billed: 1000, paid: 250, invoices: 4, nothing_paid: 1, part_paid: 2, full_paid: 1, owing: 3 },
  attendanceDate: "2026-11-05",
  // Form 1A: two present, one late, one absent; Form 1B: two present and one excused (an excusal is not here)
  presentByClass: new Map([["c1", 3], ["c2", 2]]),
  lateByClass: new Map([["c1", 1]]),
  absentByClass: new Map([["c1", 1]]),
  submittedClasses: new Set(["c1", "c2"]),
});

describe("what the overview says", () => {
  it("gives the attendance rate across the classes that took a register only", () => {
    // 3 + 2 here of 4 + 3 on the rolls of the two classes that took it; Form 2A's 5 learners are not in it
    expect(overviewAttendanceRate(overview())).toBe(Math.round((5 / 7) * 100));
  });

  it("has no attendance rate when no class took a register", () => {
    const none: SchoolOverview = {
      ...overview(), attendanceDate: null, presentByClass: new Map(), lateByClass: new Map(), absentByClass: new Map(), submittedClasses: new Set<string>(),
    };
    expect(overviewAttendanceRate(none)).toBeNull();
  });

  it("rounds the share of billing paid, and is zero when nothing is billed", () => {
    expect(feeCollectedPct({ ...NO_FEES, billed: 3, paid: 1 })).toBe(33);
    expect(feeCollectedPct(NO_FEES)).toBe(0);
  });

  it("lists the classes that have not taken the register", () => {
    expect(classesWithoutRegister(overview()).map((c) => c.name)).toEqual(["Form 2A"]);
  });

  it("lists every class when none has taken the register for the day asked for", () => {
    const o: SchoolOverview = { ...overview(), attendanceDate: "2026-11-06", presentByClass: new Map(), submittedClasses: new Set<string>() };
    expect(classesWithoutRegister(o).map((c) => c.name)).toEqual(["Form 1A", "Form 1B", "Form 2A"]);
  });

  it("says what needs the principal: the missing register, then the fee balances", () => {
    expect(needsYou(overview())).toEqual([
      { title: "1 class has not taken attendance", body: "Form 2A for 2026-11-05." },
      { title: "Term 3, 2026 fee balances are outstanding", body: "3 learners still owe a balance this term." },
    ]);
  });

  it("says nothing needs them when every class has taken it and nobody owes", () => {
    const o: SchoolOverview = { ...overview(), submittedClasses: new Set(["c1", "c2", "c3"]), fees: { ...NO_FEES, owing: 0 } };
    expect(needsYou(o)).toEqual([]);
  });

  it("pluralises the classes and the learners", () => {
    const o = {
      term: null, classes: [{ id: "a", name: "A", class_teacher_id: null }, { id: "b", name: "B", class_teacher_id: null }],
      studentsByClass: new Map(), activeStudents: 0, staffCount: 0, fees: { ...NO_FEES, owing: 1 }, attendanceDate: null,
      presentByClass: new Map(), lateByClass: new Map(), absentByClass: new Map(), submittedClasses: new Set<string>(),
    } satisfies SchoolOverview;
    expect(needsYou(o)).toEqual([
      { title: "2 classes have not taken attendance", body: "A, B." },
      { title: "Fee balances are outstanding", body: "1 learner still owes a balance this term." },
    ]);
  });
});

describe("awayFromRegister", () => {
  it("leaves off those who were here and on time", () => {
    const rows: RosterMark[] = [
      { id: "c1-0", name: "Learner 0", admissionNo: "0", mark: "present" },
      { id: "c1-1", name: "Learner 1", admissionNo: "1", mark: "present" },
      { id: "c1-2", name: "Learner 2", admissionNo: "2", mark: "late" },
      { id: "c1-3", name: "Learner 3", admissionNo: "3", mark: "absent" },
    ];
    expect(awayFromRegister(rows).map((r) => r.mark)).toEqual(["late", "absent"]);
  });
});

describe("registerDayLabel", () => {
  // 10:00 in Nairobi on Friday 6 Nov 2026
  const now = new Date("2026-11-06T07:00:00Z");
  it("says today and yesterday in words", () => {
    expect(registerDayLabel("2026-11-06", now)).toBe("today");
    expect(registerDayLabel("2026-11-05", now)).toBe("yesterday");
  });
  it("names an older day by weekday, day and month", () => {
    expect(registerDayLabel("2026-11-04", now)).toBe("Wed 4 Nov");
  });
  it("goes by the school's day, not the phone's: 01:00 on the 7th in Nairobi is still the 6th in UTC", () => {
    const lateNight = new Date("2026-11-06T22:00:00Z");
    expect(registerDayLabel("2026-11-07", lateNight)).toBe("today");
    expect(registerDayLabel("2026-11-07", lateNight, "UTC")).not.toBe("today");
  });
  it("hands back what it cannot read", () => {
    expect(registerDayLabel("not-a-date", now)).toBe("not-a-date");
  });
});
