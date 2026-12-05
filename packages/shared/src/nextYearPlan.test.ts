import { describe, expect, it } from "vitest";
import { LEVEL_ORDER, levelsForTenant } from "./levels";
import {
  CLASS_NAME_MAX, classesToMake, nextClassName, nextYearNameProblems, planNextYear, standardClassName, type NextYearChoice, type NextYearRow,
} from "./nextYearPlan";
import type { ClassGroup, ClassLevel } from "./types";

const cls = (id: string, level: ClassLevel, form_level: number, stream: string | null, name = standardClassName(level, form_level, stream), o: Partial<ClassGroup> = {}): ClassGroup => ({
  id, tenant_id: "t", name, level, form_level, pathway: null, stream, class_teacher_id: null, room: null, ...o,
});
const made = (level: ClassLevel, form_level: number, stream: string | null, name = standardClassName(level, form_level, stream), pathway: ClassGroup["pathway"] = null) => ({ name, level, form_level, pathway, stream });

describe("standardClassName", () => {
  it("is what the Classes page's Bulk add makes: the year-group, then the stream", () => {
    expect(standardClassName("secondary", 3, "East")).toBe("Form 3 East");
    expect(standardClassName("primary", 4, null)).toBe("Grade 4");
    expect(standardClassName("pre_primary", 1, "Red")).toBe("PP1 Red");
    expect(standardClassName("secondary", 1, "  ")).toBe("Form 1");
  });
});

describe("nextClassName", () => {
  const above = (level: ClassLevel, year: number) => ({ level, year });

  it("gives the standard name to a class named the standard way", () => {
    expect(nextClassName(cls("a", "secondary", 2, "East"), above("secondary", 3))).toBe("Form 3 East");
    expect(nextClassName(cls("a", "primary", 4, null), above("primary", 5))).toBe("Grade 5");
  });

  it("keeps the school's own pattern when the old year-group is in the name", () => {
    expect(nextClassName(cls("a", "primary", 4, "Sunflower", "Grade 4 Sunflower Block"), above("primary", 5))).toBe("Grade 5 Sunflower Block");
    expect(nextClassName(cls("a", "secondary", 2, "E", "Form 2 E (day)"), above("secondary", 3))).toBe("Form 3 E (day)");
    expect(nextClassName(cls("a", "secondary", 2, "East", "Class of Form 2 East"), above("secondary", 3))).toBe("Class of Form 3 East");
  });

  it("matches the year-group as a whole word: Grade 1 is not found inside Grade 10 or Grade 12", () => {
    expect(nextClassName(cls("a", "primary", 1, "A", "Grade 1 A"), above("primary", 2))).toBe("Grade 2 A");
    expect(nextClassName(cls("a", "primary", 1, "A", "Grade 10 A Junior"), above("primary", 2))).toBe("Grade 2 A");
    expect(nextClassName(cls("a", "primary", 1, "A", "Grade 1A"), above("primary", 2))).toBe("Grade 2 A");
  });

  it("is case-insensitive about the old year-group and writes the new one the school's way", () => {
    expect(nextClassName(cls("a", "secondary", 2, "N", "FORM 2 N"), above("secondary", 3))).toBe("Form 3 N");
    expect(nextClassName(cls("a", "secondary", 2, "N", "form 2 n south"), above("secondary", 3))).toBe("Form 3 n south");
  });

  it("falls back to the standard name, with the same stream, when the name says nothing about the year-group", () => {
    expect(nextClassName(cls("a", "secondary", 2, "East", "Eagles"), above("secondary", 3))).toBe("Form 3 East");
    expect(nextClassName(cls("a", "primary", 3, null, "Blue Class"), above("primary", 4))).toBe("Grade 4");
  });

  it("crosses levels in the words: PP2 to Grade 1, Grade 6 to Grade 7, Grade 9 to Grade 10", () => {
    expect(nextClassName(cls("a", "pre_primary", 2, "Red"), above("primary", 1))).toBe("Grade 1 Red");
    expect(nextClassName(cls("a", "primary", 6, "A"), above("junior_secondary", 7))).toBe("Grade 7 A");
    expect(nextClassName(cls("a", "junior_secondary", 9, "A"), above("senior_school", 10))).toBe("Grade 10 A");
  });
});

describe("planNextYear", () => {
  const byId = (rows: NextYearRow[]) => new Map(rows.map((r) => [r.sourceId, r]));

  it("proposes the class one year-group up, with the same stream, pathway and room, and no teacher", () => {
    const [row] = planNextYear([cls("s", "secondary", 2, "East", "Form 2 East", { room: " Block C-2 ", class_teacher_id: "teacher-1" })], []);
    expect(row).toEqual({
      kind: "new", sourceId: "s", sourceName: "Form 2 East", name: "Form 3 East", level: "secondary", formLevel: 3, pathway: null, stream: "East", room: "Block C-2",
    });
    expect(row).not.toHaveProperty("classTeacherId");
    expect(row).not.toHaveProperty("class_teacher_id");
    expect(planNextYear([cls("s", "secondary", 2, null)], [])[0]).toMatchObject({ kind: "new", name: "Form 3", stream: null, room: null });
  });

  it("carries a senior-school pathway", () => {
    const [row] = planNextYear([cls("s", "senior_school", 10, "A", "Grade 10 A", { pathway: "stem" })], []);
    expect(row).toMatchObject({ kind: "new", level: "senior_school", formLevel: 11, pathway: "stem", name: "Grade 11 A" });
  });

  it("pairs each stream with the same stream, one row per class, youngest year-group first", () => {
    const rows = planNextYear([
      cls("f3w", "secondary", 3, "West"), cls("f1e", "secondary", 1, "East"), cls("f1w", "secondary", 1, "West"), cls("g6", "primary", 6, null),
    ], []);
    expect(rows.map((r) => r.sourceId)).toEqual(["g6", "f1e", "f1w", "f3w"]);
    expect(rows.map((r) => (r.kind === "new" ? r.name : null))).toEqual(["Grade 7", "Form 2 East", "Form 2 West", "Form 4 West"]);
  });

  it("crosses levels where the curriculum does", () => {
    const rows = byId(planNextYear([cls("pp2", "pre_primary", 2, null), cls("g6", "primary", 6, "A"), cls("g9", "junior_secondary", 9, "A")], []));
    expect(rows.get("pp2")).toMatchObject({ kind: "new", level: "primary", formLevel: 1, name: "Grade 1" });
    expect(rows.get("g6")).toMatchObject({ kind: "new", level: "junior_secondary", formLevel: 7, name: "Grade 7 A" });
    expect(rows.get("g9")).toMatchObject({ kind: "new", level: "senior_school", formLevel: 10, name: "Grade 10 A" });
  });

  it("lists the top of the school as graduating and proposes no class for it", () => {
    const rows = byId(planNextYear([cls("f4", "secondary", 4, "East"), cls("g12", "senior_school", 12, null)], []));
    expect(rows.get("f4")).toEqual({ kind: "graduating", sourceId: "f4", sourceName: "Form 4 East", level: "secondary", formLevel: 4, stream: "East", reason: "top", aboveLabel: null });
    expect(rows.get("g12")).toMatchObject({ kind: "graduating", reason: "top" });
  });

  it("proposes nothing when the year above is a level the school does not teach", () => {
    const primarySchool = levelsForTenant("primary");
    const rows = byId(planNextYear([cls("g9", "junior_secondary", 9, "A"), cls("g8", "junior_secondary", 8, "A"), cls("pp1", "pre_primary", 1, null)], [], primarySchool));
    expect(rows.get("g9")).toMatchObject({ kind: "graduating", reason: "outside", aboveLabel: "Grade 10" });
    expect(rows.get("g8")).toMatchObject({ kind: "new", name: "Grade 9 A" });
    expect(rows.get("pp1")).toMatchObject({ kind: "new", name: "PP2" });
    // The same Grade 9 class in a school that does teach senior school gets its Grade 10.
    expect(planNextYear([cls("g9", "junior_secondary", 9, "A")], [], LEVEL_ORDER)[0]).toMatchObject({ kind: "new", name: "Grade 10 A" });
    // A secondary school's last 8-4-4 year is still the top.
    expect(planNextYear([cls("f4", "secondary", 4, null)], [], levelsForTenant("secondary"))[0]).toMatchObject({ kind: "graduating", reason: "top" });
  });

  describe("a class next year already has", () => {
    it("is marked already made when the year-group and the stream match, whatever the name", () => {
      const rows = planNextYear([cls("s", "secondary", 2, "East")], [made("secondary", 3, "East", "Form Three Eastern")]);
      expect(rows[0]).toEqual({ kind: "already", sourceId: "s", sourceName: "Form 2 East", name: "Form Three Eastern", level: "secondary", formLevel: 3, stream: "East" });
    });

    it("is marked already made when the name matches, whatever the year-group or stream", () => {
      const rows = planNextYear([cls("s", "secondary", 2, "East")], [made("secondary", 1, "Odd", "form 3 east")]);
      expect(rows[0]).toMatchObject({ kind: "already", name: "form 3 east" });
    });

    it("does not count the same stream in another year-group, another stream in the same year-group, or another level", () => {
      const rows = planNextYear([cls("s", "secondary", 2, "East")], [made("secondary", 2, "East"), made("secondary", 3, "West"), made("junior_secondary", 7, "East")]);
      expect(rows[0]).toMatchObject({ kind: "new", name: "Form 3 East" });
    });

    it("treats a class with no stream as a stream of its own, and does not mix pathways", () => {
      expect(planNextYear([cls("s", "secondary", 2, null)], [made("secondary", 3, "East")])[0]).toMatchObject({ kind: "new" });
      expect(planNextYear([cls("s", "secondary", 2, null)], [made("secondary", 3, null)])[0]).toMatchObject({ kind: "already" });
      const stem = cls("s", "senior_school", 10, "A", "Grade 10 A", { pathway: "stem" });
      expect(planNextYear([stem], [made("senior_school", 11, "A", "Grade 11 Arts", "arts_sports")])[0]).toMatchObject({ kind: "new", pathway: "stem" });
      expect(planNextYear([stem], [made("senior_school", 11, "A", "Grade 11 STEM A", "stem")])[0]).toMatchObject({ kind: "already" });
    });

    it("compares streams without regard to case or spaces", () => {
      expect(planNextYear([cls("s", "secondary", 2, "East")], [made("secondary", 3, " east ", "F3 E")])[0]).toMatchObject({ kind: "already", name: "F3 E" });
    });
  });

  it("run again after some classes were made, proposes only the ones still missing", () => {
    const sources = [cls("e", "secondary", 1, "East"), cls("w", "secondary", 1, "West"), cls("n", "secondary", 1, "North"), cls("f4", "secondary", 4, null)];
    const first = planNextYear(sources, []);
    expect(first.filter((r) => r.kind === "new")).toHaveLength(3);
    // The API made the first two before refusing the third.
    const afterPartial = planNextYear(sources, [made("secondary", 2, "East"), made("secondary", 2, "West")]);
    expect(afterPartial.map((r) => `${r.sourceName}:${r.kind}`)).toEqual(["Form 1 East:already", "Form 1 North:new", "Form 1 West:already", "Form 4:graduating"]);
    // And once all are made there is nothing left to propose.
    expect(planNextYear(sources, [made("secondary", 2, "East"), made("secondary", 2, "West"), made("secondary", 2, "North")]).some((r) => r.kind === "new")).toBe(false);
  });

  it("reads a class with no sources as an empty plan", () => {
    expect(planNextYear([], [made("secondary", 3, null)])).toEqual([]);
  });
});

describe("nextYearNameProblems and classesToMake", () => {
  const rows = planNextYear([cls("e", "secondary", 1, "East"), cls("w", "secondary", 1, "West"), cls("f4", "secondary", 4, null)], []);
  const choices = (o: Record<string, Partial<NextYearChoice>> = {}) => new Map(rows.map((r) => [r.sourceId, { name: r.kind === "new" ? r.name : "", checked: true, ...o[r.sourceId] }]));

  it("finds nothing wrong with the proposal, and makes every new class under the proposed names, in the order shown", () => {
    expect([...nextYearNameProblems(rows, choices(), [], "2027")]).toEqual([]);
    expect(classesToMake(rows, choices()).map((c) => c.name)).toEqual(["Form 2 East", "Form 2 West"]);
  });

  it("makes only the ticked ones, with the names as edited and trimmed", () => {
    const ticked = classesToMake(rows, choices({ e: { checked: false }, w: { name: "  Form 2 Waterbuck " } }));
    expect(ticked).toHaveLength(1);
    expect(ticked[0]).toMatchObject({ sourceId: "w", name: "Form 2 Waterbuck", level: "secondary", formLevel: 2, stream: "West" });
  });

  it("says a blank name, a name over the API's limit, and a name another class of the year already has", () => {
    const problems = nextYearNameProblems(rows, choices({ e: { name: "  " }, w: { name: "x".repeat(CLASS_NAME_MAX + 1) } }), [], "2027");
    expect(problems.get("e")).toBe("Give the class a name.");
    expect(problems.get("w")).toBe(`Keep the name to ${CLASS_NAME_MAX} characters or fewer.`);
    expect(nextYearNameProblems(rows, choices(), ["FORM 2 east"], "2027").get("e")).toBe("2027 already has a class called Form 2 East.");
    expect(nextYearNameProblems(rows, choices({ w: { name: "x".repeat(CLASS_NAME_MAX) } }), [], "2027").has("w")).toBe(false);
  });

  it("says when two ticked classes would be given the same name, on the later one", () => {
    const problems = nextYearNameProblems(rows, choices({ w: { name: "form 2 east" } }), [], "2027");
    expect(problems.has("e")).toBe(false);
    expect(problems.get("w")).toBe("Another class below is also called form 2 east. Change one of the names.");
  });

  it("does not hold an unticked class to anything, and never looks at graduating or already-made rows", () => {
    expect(nextYearNameProblems(rows, choices({ e: { name: "", checked: false } }), [], "2027").size).toBe(0);
    const withMade = planNextYear([cls("e", "secondary", 1, "East")], [made("secondary", 2, "East")]);
    expect(nextYearNameProblems(withMade, new Map(), ["Form 2 East"], "2027").size).toBe(0);
    expect(classesToMake(withMade, new Map())).toEqual([]);
  });
});
