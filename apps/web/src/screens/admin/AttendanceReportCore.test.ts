import { describe, expect, it } from "vitest";
import { attendanceFigures, countAttendance, type AttendanceMark, type PercentageMode, type SessionEntry, type SignOutDay } from "@figbloom/shared";
import {
  MAX_RANGE_DAYS, NAME_HIDDEN, NAME_UNKNOWN, addDays, classIdsWithNoRoll, classesOnDate, countingNote, dateWords, defaultRange, eachDay, isDateText, learnerFigures, learnerRows,
  mapPool, percentText, rangeProblem, sortClasses, termOfDate, unitWord, type AttendanceDirectory,
} from "./AttendanceReportCore";

const entry = (student_id: string, taken_on: string, session: "morning" | "afternoon", mark: AttendanceMark, class_id = "c1"): SessionEntry => ({ student_id, taken_on, session, mark, class_id });

describe("dates", () => {
  it("accepts only real calendar dates", () => {
    expect(isDateText("2026-02-28")).toBe(true);
    expect(isDateText("2028-02-29")).toBe(true);
    expect(isDateText("2026-02-29")).toBe(false);
    expect(isDateText("2026-13-01")).toBe(false);
    expect(isDateText("2026-2-1")).toBe(false);
    expect(isDateText("")).toBe(false);
  });

  it("adds days across month and year ends", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  });

  it("lists every day of a range, both ends included, and none for a backwards range", () => {
    expect(eachDay("2026-02-27", "2026-03-02")).toEqual(["2026-02-27", "2026-02-28", "2026-03-01", "2026-03-02"]);
    expect(eachDay("2026-02-01", "2026-02-01")).toEqual(["2026-02-01"]);
    expect(eachDay("2026-02-02", "2026-02-01")).toEqual([]);
  });

  it("says why a range cannot be read", () => {
    expect(rangeProblem("2026-02-01", "2026-02-10")).toBeNull();
    expect(rangeProblem("", "2026-02-10")).toMatch(/Pick a start date/);
    expect(rangeProblem("2026-02-10", "2026-02-01")).toMatch(/before the start/);
    expect(rangeProblem("2026-01-01", addDays("2026-01-01", MAX_RANGE_DAYS))).toMatch(/at most 366 days/);
    expect(rangeProblem("2026-01-01", addDays("2026-01-01", MAX_RANGE_DAYS - 1))).toBeNull();
  });

  it("writes a date with its day name", () => {
    const words = dateWords("2026-12-22");
    expect(words).toContain("Tuesday");
    expect(words).toContain("22");
    expect(words).toContain("2026");
    expect(dateWords("nonsense")).toBe("nonsense");
  });

  it("starts a range at the term's start and ends it today, at the term's end, or on its first day", () => {
    const term = { startsOn: "2026-01-05", endsOn: "2026-04-03" };
    expect(defaultRange(term, "2026-02-10")).toEqual({ from: "2026-01-05", to: "2026-02-10" });
    expect(defaultRange(term, "2026-05-01")).toEqual({ from: "2026-01-05", to: "2026-04-03" });
    expect(defaultRange(term, "2026-01-02")).toEqual({ from: "2026-01-05", to: "2026-01-05" });
    expect(defaultRange(null, "2026-02-10")).toEqual({ from: "2025-11-13", to: "2026-02-10" });
  });
});

function directory(over: Partial<AttendanceDirectory> = {}): AttendanceDirectory {
  return {
    classes: [
      { id: "c10", name: "Grade 10", formLevel: 10, academicYearId: "y1", active: true },
      { id: "c2", name: "Grade 2", formLevel: 2, academicYearId: "y1", active: true },
      { id: "cx", name: "Club room", formLevel: null, academicYearId: "y1", active: true },
      { id: "c1", name: "Grade 1", formLevel: 1, academicYearId: "y1", active: false },
      { id: "c-last", name: "Grade 2 last year", formLevel: 2, academicYearId: "y0", active: true },
    ],
    classesReadable: true,
    learners: [{ id: "l1", name: "Akinyi", admissionNo: "A-1" }, { id: "l2", name: "Brian", admissionNo: "A-2" }, { id: "l3", name: "Chebet", admissionNo: "A-3" }],
    learnersReadable: true,
    memberships: [{ learnerId: "l1", classId: "c2" }, { learnerId: "l2", classId: "c2" }, { learnerId: "l3", classId: "c10" }],
    membershipsReadable: true,
    years: [{ id: "y1", isCurrent: true }, { id: "y0", isCurrent: false }],
    terms: [
      { id: "t1", academicYearId: "y1", label: "Term 1", startsOn: "2026-01-05", endsOn: "2026-04-03" },
      { id: "t0", academicYearId: "y0", label: "Term 3 last year", startsOn: "2025-09-01", endsOn: "2025-11-21" },
    ],
    ...over,
  };
}

describe("classes", () => {
  it("sorts by year group, then name with numbers in their natural order, and a class with no year group last", () => {
    expect(sortClasses(directory().classes).map((c) => c.name)).toEqual(["Grade 1", "Grade 2", "Grade 2 last year", "Grade 10", "Club room"]);
    expect(sortClasses([{ name: "Grade 10", formLevel: 1 }, { name: "Grade 9", formLevel: 1 }]).map((c) => c.name)).toEqual(["Grade 9", "Grade 10"]);
  });

  it("finds the term a date is in, if any", () => {
    expect(termOfDate(directory().terms, "2026-02-10")?.id).toBe("t1");
    expect(termOfDate(directory().terms, "2026-01-05")?.id).toBe("t1");
    expect(termOfDate(directory().terms, "2026-04-03")?.id).toBe("t1");
    expect(termOfDate(directory().terms, "2026-04-04")).toBeNull();
  });

  it("has, on a date, the classes of that term's year (the active ones when it is the current year) and none outside a term", () => {
    expect(classesOnDate(directory(), "2026-02-10").map((c) => c.id)).toEqual(["c2", "c10", "cx"]);
    expect(classesOnDate(directory(), "2025-10-01").map((c) => c.id)).toEqual(["c-last"]);
    expect(classesOnDate(directory(), "2026-06-01")).toEqual([]);
  });

  it("names the current year's classes nobody is on the roll of, and no other class", () => {
    // c2 and c10 have learners; cx and c1 have none; c-last belongs to last year
    expect([...classIdsWithNoRoll(directory(), "2026-02-10")].sort()).toEqual(["c1", "cx"]);
  });

  it("names none when the rolls could not be read, or when the date is in a year that is over, or in no term", () => {
    expect(classIdsWithNoRoll(directory({ membershipsReadable: false, memberships: [] }), "2026-02-10").size).toBe(0);
    expect(classIdsWithNoRoll(directory(), "2025-10-01").size).toBe(0);
    expect(classIdsWithNoRoll(directory(), "2026-06-01").size).toBe(0);
    // today's rolls say nothing about a year that is no longer the current one
    expect(classIdsWithNoRoll(directory({ years: [{ id: "y1", isCurrent: false }, { id: "y0", isCurrent: false }], memberships: [] }), "2026-02-10").size).toBe(0);
  });
});

describe("mapPool", () => {
  it("returns the results in the order of the items and never runs more than the pool size at once", async () => {
    let running = 0;
    let peak = 0;
    const out = await mapPool([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 8 - n));
      running -= 1;
      return n * 10;
    });
    expect(out).toEqual([10, 20, 30, 40, 50, 60, 70]);
    expect(peak).toBeLessThanOrEqual(3);
  });

  it("stops starting new items after a failure and throws that failure", async () => {
    const started: number[] = [];
    await expect(
      mapPool([1, 2, 3, 4, 5, 6], 1, async (n) => {
        started.push(n);
        if (n === 2) throw new Error("day 2 failed");
        return n;
      }),
    ).rejects.toThrow("day 2 failed");
    expect(started).toEqual([1, 2]);
  });

  it("handles no items", async () => {
    expect(await mapPool([], 4, async (n: number) => n)).toEqual([]);
  });
});

describe("percentText", () => {
  it("is one decimal, and a dash when nothing was counted", () => {
    expect(percentText(1, 3)).toBe("33.3%");
    expect(percentText(9, 10)).toBe("90.0%");
    expect(percentText(2, 3)).toBe("66.7%");
    expect(percentText(0, 5)).toBe("0.0%");
    expect(percentText(5, 5)).toBe("100.0%");
    expect(percentText(0, 0)).toBe("—");
  });
});

describe("learnerFigures", () => {
  it("counts by session: each entry is a unit, present and late are here, and the four marks add up", () => {
    const entries = [
      entry("l1", "2026-02-02", "morning", "present"),
      entry("l1", "2026-02-02", "afternoon", "present"),
      entry("l1", "2026-02-03", "morning", "late"),
      entry("l1", "2026-02-03", "afternoon", "absent"),
      entry("l1", "2026-02-04", "morning", "excused"),
    ];
    const f = learnerFigures(entries, "session", []).get("l1")!;
    expect(f).toMatchObject({ counted: 5, here: 3, present: 2, late: 1, absent: 1, excused: 1, classId: "c1" });
  });

  it("counts by day: a day is one unit, here if present or late in either register, shown under its best mark", () => {
    const entries = [
      entry("l1", "2026-02-02", "morning", "absent"),
      entry("l1", "2026-02-02", "afternoon", "present"), // present day
      entry("l1", "2026-02-03", "morning", "late"),
      entry("l1", "2026-02-03", "afternoon", "absent"), // late day
      entry("l1", "2026-02-04", "morning", "absent"),
      entry("l1", "2026-02-04", "afternoon", "excused"), // excused day (best of the two not-here marks)
      entry("l1", "2026-02-05", "morning", "absent"), // absent day (morning only)
    ];
    const f = learnerFigures(entries, "day", []).get("l1")!;
    expect(f).toMatchObject({ counted: 4, here: 2, present: 1, late: 1, excused: 1, absent: 1 });
  });

  it("leaves out an afternoon absent or excused entry of a learner signed out early, in both modes, from the top and the bottom", () => {
    const entries = [
      entry("l1", "2026-02-02", "morning", "present"),
      entry("l1", "2026-02-02", "afternoon", "absent"),
      entry("l1", "2026-02-03", "morning", "present"),
      entry("l1", "2026-02-03", "afternoon", "absent"),
    ];
    const signOuts: SignOutDay[] = [
      { student_id: "l1", taken_on: "2026-02-02", voided_at: null },
      { student_id: "l1", taken_on: "2026-02-03", voided_at: "2026-02-03T12:00:00Z" },
    ];
    expect(learnerFigures(entries, "session", signOuts).get("l1")).toMatchObject({ counted: 3, here: 2, present: 2, absent: 1 });
    expect(learnerFigures(entries, "day", signOuts).get("l1")).toMatchObject({ counted: 2, here: 2, present: 2, absent: 0 });
  });

  it("takes the class of the learner's latest entry, the morning's when both registers were taken that day", () => {
    const entries = [
      entry("l1", "2026-02-02", "morning", "present", "c1"),
      entry("l1", "2026-02-09", "afternoon", "present", "c-pm"),
      entry("l1", "2026-02-09", "morning", "present", "c2"),
    ];
    expect(learnerFigures(entries, "session", []).get("l1")!.classId).toBe("c2");
  });

  it("gives a learner with no entries nothing at all (they are not in the map)", () => {
    expect(learnerFigures([], "session", []).size).toBe(0);
  });

  it("always agrees with countAttendance, the school's own counting, in both modes", () => {
    // a deterministic spread of marks over 3 learners, 12 school days, both registers, a few signed out early
    let seed = 7;
    const next = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed; };
    const marks: AttendanceMark[] = ["present", "present", "present", "late", "absent", "excused"];
    const entries: SessionEntry[] = [];
    for (const l of ["l1", "l2", "l3"]) {
      for (let d = 0; d < 12; d += 1) {
        const day = addDays("2026-02-02", d);
        if (next() % 5 !== 0) entries.push(entry(l, day, "morning", marks[next() % marks.length]!));
        if (next() % 3 !== 0) entries.push(entry(l, day, "afternoon", marks[next() % marks.length]!));
      }
    }
    const signOuts: SignOutDay[] = [
      { student_id: "l1", taken_on: "2026-02-04", voided_at: null },
      { student_id: "l2", taken_on: "2026-02-06", voided_at: null },
      { student_id: "l3", taken_on: "2026-02-09", voided_at: "2026-02-09T10:00:00Z" },
    ];
    for (const mode of ["session", "day"] as PercentageMode[]) {
      const figures = learnerFigures(entries, mode, signOuts);
      const units = countAttendance(entries, mode, signOuts);
      for (const l of ["l1", "l2", "l3"]) {
        const f = figures.get(l)!;
        const mine = attendanceFigures(units.filter((u) => u.student_id === l));
        expect([f.counted, f.here]).toEqual([mine.total, mine.here]);
        expect(f.present + f.late).toBe(f.here);
        expect(f.present + f.late + f.absent + f.excused).toBe(f.counted);
      }
    }
  });
});

describe("learnerRows", () => {
  const base = { signOuts: [] as SignOutDay[], mode: "session" as PercentageMode, classId: null, yearId: "y1" };

  it("has a row for each learner with entries, with name, admission number and class, sorted by name", () => {
    const rows = learnerRows({ ...base, directory: directory(), entries: [entry("l3", "2026-02-02", "morning", "present", "c10"), entry("l1", "2026-02-02", "morning", "absent", "c2")] });
    expect(rows.map((r) => [r.name, r.admissionNo, r.className, r.counted])).toEqual([
      ["Akinyi", "A-1", "Grade 2", 1],
      ["Brian", "A-2", "Grade 2", 0], // on the Grade 2 roll, nobody marked him
      ["Chebet", "A-3", "Grade 10", 1],
    ]);
  });

  it("adds a no-entries row for a learner on a roll of the period's year that nobody marked, and only for that year and class", () => {
    const entries = [entry("l1", "2026-02-02", "morning", "present", "c2")];
    const all = learnerRows({ ...base, directory: directory(), entries });
    const brian = all.find((r) => r.learnerId === "l2")!;
    expect(brian).toMatchObject({ counted: 0, here: 0, className: "Grade 2", name: "Brian" });
    expect(all.map((r) => r.learnerId).sort()).toEqual(["l1", "l2", "l3"]);

    const oneClass = learnerRows({ ...base, directory: directory(), entries, classId: "c2" });
    expect(oneClass.map((r) => r.learnerId).sort()).toEqual(["l1", "l2"]);

    const otherYear = learnerRows({ ...base, directory: directory(), entries, yearId: "y0" });
    expect(otherYear.map((r) => r.learnerId)).toEqual(["l1"]);
  });

  it("does not guess at the roll when it could not be read, and says why a name is missing", () => {
    const dir = directory({ membershipsReadable: false, learners: [], learnersReadable: false });
    const rows = learnerRows({ ...base, directory: dir, entries: [entry("l1", "2026-02-02", "morning", "present", "c2")] });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: NAME_HIDDEN, admissionNo: "—" });
    const gone = learnerRows({ ...base, directory: directory(), entries: [entry("ghost", "2026-02-02", "morning", "present", "c2")] });
    expect(gone.find((r) => r.learnerId === "ghost")!.name).toBe(NAME_UNKNOWN);
  });

  it("keeps only the class asked for", () => {
    const rows = learnerRows({
      ...base, directory: directory(), classId: "c10",
      entries: [entry("l1", "2026-02-02", "morning", "present", "c2"), entry("l3", "2026-02-02", "morning", "absent", "c10")],
    });
    expect(rows.map((r) => r.learnerId)).toEqual(["l3"]);
  });
});

describe("wording", () => {
  it("names the unit and says how the school counts", () => {
    expect(unitWord("day")).toBe("days");
    expect(unitWord("session", false)).toBe("session");
    expect(countingNote("day")).toContain("Counted by day");
    expect(countingNote("session")).toContain("Counted by session");
    expect(countingNote("session")).toContain("signed out early");
  });
});
