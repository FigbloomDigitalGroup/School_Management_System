import { describe, expect, it } from "vitest";
import { LEVEL_ORDER, levelsForTenant } from "./levels";
import {
  CLASS_NAME_MAX, classesToMake, nextClassName, nextYearNameProblems, planNextYear as planWithSameYear, standardClassName, type NextYearChoice, type NextYearRow,
} from "./nextYearPlan";
import type { ClassGroup, ClassLevel } from "./types";

/**
 * `planNextYear` now adds a row for the SAME year-group again where nothing else makes it (the second half of this file). The tests of the plan's
 * first half (the year-group one up, "already", "graduating", names, problems) are about the one-up rows and read the plan through this: it leaves
 * the same-year-group rows out, so what they said before still holds. Their own tests are under "the same year-group again".
 */
const planNextYear = (...args: Parameters<typeof planWithSameYear>) => planWithSameYear(...args).filter((r) => r.kind !== "new" || r.purpose === "above");

const cls = (id: string, level: ClassLevel, form_level: number, stream: string | null, name = standardClassName(level, form_level, stream), o: Partial<ClassGroup> = {}): ClassGroup => ({
  id, tenant_id: "t", name, level, form_level, pathway: null, stream, class_teacher_id: null, room: null, ...o,
});
const made = (level: ClassLevel, form_level: number, stream: string | null, name = standardClassName(level, form_level, stream), pathway: ClassGroup["pathway"] = null) => ({ name, level, form_level, pathway, stream });

describe("standardClassName", () => {
  it("is what the Classes page's Bulk add makes: the year-group, then the stream", () => {
    expect(standardClassName("secondary", 3, "East")).toBe("Form 3 East");
    expect(standardClassName("primary", 4, null)).toBe("Grade 4");
    expect(standardClassName("pre_primary", 1, "Red")).toBe("PP1 Red");
    expect(standardClassName("playgroup", 1, "Red")).toBe("Playgroup Red");
    expect(standardClassName("playgroup", 1, null)).toBe("Playgroup");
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
      kind: "new", key: "s", purpose: "above", sourceId: "s", sourceName: "Form 2 East", name: "Form 3 East", level: "secondary", formLevel: 3, pathway: null, stream: "East", room: "Block C-2",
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
    expect(rows.get("f4")).toEqual({ kind: "graduating", key: "f4", sourceId: "f4", sourceName: "Form 4 East", level: "secondary", formLevel: 4, stream: "East", reason: "top", aboveLabel: null });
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
      expect(rows[0]).toEqual({ kind: "already", key: "s", sourceId: "s", sourceName: "Form 2 East", name: "Form Three Eastern", level: "secondary", formLevel: 3, stream: "East" });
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

describe("the same year-group again", () => {
  const secondary = levelsForTenant("secondary");
  const summary = (rows: NextYearRow[]) => rows.map((r) => `${r.sourceName}:${r.kind === "new" ? `new/${r.purpose}/${r.name}` : r.kind}`);
  const again = (rows: NextYearRow[]) => rows.filter((r): r is Extract<NextYearRow, { kind: "new" }> => r.kind === "new" && r.purpose !== "above");

  it("8-4-4: only Form 1, where nothing below feeds it, gets a class for new learners; Form 2, 3 and 4 are made from the form below", () => {
    const streams = ["East", "West"];
    const sources = [1, 2, 3, 4].flatMap((f) => streams.map((s) => cls(`f${f}${s[0]}`, "secondary", f, s)));
    const rows = planWithSameYear(sources, [], secondary);
    expect(again(rows).map((r) => `${r.sourceName}/${r.purpose}/${r.name}`)).toEqual(["Form 1 East/intake/Form 1 East", "Form 1 West/intake/Form 1 West"]);
    // Every year-group next year is made exactly once: Form 1 (intake), Form 2, 3 and 4 (from the form below).
    const made = rows.filter((r) => r.kind === "new").map((r) => (r as { name: string }).name).sort();
    expect(made).toEqual(["Form 1 East", "Form 1 West", "Form 2 East", "Form 2 West", "Form 3 East", "Form 3 West", "Form 4 East", "Form 4 West"]);
    expect(rows.filter((r) => r.kind === "graduating").map((r) => r.sourceName)).toEqual(["Form 4 East", "Form 4 West"]);
  });

  it("makes Form 4 East once, from Form 3 East, and adds no extra row at the top of the school", () => {
    const rows = planWithSameYear([cls("f3", "secondary", 3, "East"), cls("f4", "secondary", 4, "East")], [], secondary);
    expect(summary(rows)).toEqual(["Form 3 East:new/above/Form 4 East", "Form 3 East:new/repeat/Form 3 East", "Form 4 East:graduating"]);
    expect(rows.filter((r) => r.kind === "new" && r.formLevel === 4)).toHaveLength(1);
    // With Form 2 East there too, nothing is left over at all: every year-group is fed from below.
    const full = planWithSameYear([cls("f2", "secondary", 2, "East"), cls("f3", "secondary", 3, "East"), cls("f4", "secondary", 4, "East")], [], secondary);
    expect(again(full).map((r) => r.name)).toEqual(["Form 2 East"]);
    // A school whose Form 4 is the only class this year still needs a Form 4 next year for a learner who repeats.
    expect(summary(planWithSameYear([cls("f4", "secondary", 4, null)], [], secondary))).toEqual(["Form 4:graduating", "Form 4:new/repeat/Form 4"]);
  });

  it("CBE across the levels: PP1 is an intake; PP2, Grade 1 and Grade 7 are fed from below when the class below is there", () => {
    const rows = planWithSameYear([
      cls("pp1", "pre_primary", 1, "Red"), cls("pp2", "pre_primary", 2, "Red"), cls("g1", "primary", 1, "Red"), cls("g6", "primary", 6, "Red"), cls("g7", "junior_secondary", 7, "Red"),
    ], [], LEVEL_ORDER);
    expect(again(rows).map((r) => `${r.sourceName}/${r.purpose}/${r.name}`)).toEqual(["PP1 Red/intake/PP1 Red", "Grade 6 Red/repeat/Grade 6 Red"]);
    // Grade 1 is made from PP2, Grade 7 from Grade 6, PP2 from PP1.
    const made = rows.filter((r) => r.kind === "new").map((r) => (r as { name: string }).name).sort();
    expect(made).toEqual(["Grade 1 Red", "Grade 2 Red", "Grade 6 Red", "Grade 7 Red", "Grade 8 Red", "PP1 Red", "PP2 Red"]);
  });

  it("a primary school: PP1 is the intake; a Grade 1 with no PP2 class this year is for learners who repeat, since PP2 is taught", () => {
    const primary = levelsForTenant("primary");
    expect(summary(planWithSameYear([cls("pp1", "pre_primary", 1, null), cls("g1", "primary", 1, null)], [], primary))).toEqual([
      "PP1:new/above/PP2", "PP1:new/intake/PP1", "Grade 1:new/above/Grade 2", "Grade 1:new/repeat/Grade 1",
    ]);
  });

  it("Playgroup is on offer to a primary school, yet a primary school with NO Playgroup class still takes its new learners into PP1 (nothing changes for it)", () => {
    const primary = levelsForTenant("primary");
    expect(primary).toContain("playgroup");
    const rows = planWithSameYear([cls("pp1", "pre_primary", 1, "Red"), cls("pp2", "pre_primary", 2, "Red")], [], primary);
    expect(again(rows).map((r) => `${r.sourceName}/${r.purpose}/${r.name}`)).toEqual(["PP1 Red/intake/PP1 Red"]);
    // The same for a combined school (every level on offer) and for the default list.
    expect(again(planWithSameYear([cls("pp1", "pre_primary", 1, null)], [], LEVEL_ORDER)).map((r) => r.purpose)).toEqual(["intake"]);
    expect(again(planWithSameYear([cls("pp1", "pre_primary", 1, null)], [])).map((r) => r.purpose)).toEqual(["intake"]);
  });

  it("a school that runs Playgroup: Playgroup moves up into PP1 and is the intake itself, so PP1 is fed from below", () => {
    const primary = levelsForTenant("primary");
    expect(summary(planWithSameYear([cls("pg", "playgroup", 1, "Red"), cls("pp1", "pre_primary", 1, "Red")], [], primary))).toEqual([
      "Playgroup Red:new/above/PP1 Red", "Playgroup Red:new/intake/Playgroup Red", "PP1 Red:new/above/PP2 Red",
    ]);
    // Playgroup on its own (a nursery section) still gets next year's PP1, and keeps its stream.
    expect(summary(planWithSameYear([cls("pg", "playgroup", 1, null)], [], primary))).toEqual(["Playgroup:new/above/PP1", "Playgroup:new/intake/Playgroup"]);
  });

  it("with a Playgroup class in the school, a PP1 class that Playgroup does not feed is for learners who repeat, not an intake", () => {
    const primary = levelsForTenant("primary");
    expect(summary(planWithSameYear([cls("pg", "playgroup", 1, "Red"), cls("pp1", "pre_primary", 1, "Blue")], [], primary))).toEqual([
      "Playgroup Red:new/above/PP1 Red", "Playgroup Red:new/intake/Playgroup Red", "PP1 Blue:new/above/PP2 Blue", "PP1 Blue:new/repeat/PP1 Blue",
    ]);
  });

  it("counts a Playgroup class that next year already has as run too", () => {
    const primary = levelsForTenant("primary");
    expect(again(planWithSameYear([cls("pp1", "pre_primary", 1, null)], [made("playgroup", 1, null)], primary)).map((r) => r.purpose)).toEqual(["repeat"]);
  });

  it("a school with no pre-primary: Grade 1 is the intake; a junior-only school: Grade 7 is the intake (Grade 6 is not taught there)", () => {
    expect(again(planWithSameYear([cls("g1", "primary", 1, null)], [], ["primary", "junior_secondary"])).map((r) => `${r.purpose}/${r.name}`)).toEqual(["intake/Grade 1"]);
    const junior = ["junior_secondary" as const];
    const rows = planWithSameYear([cls("g7", "junior_secondary", 7, "A"), cls("g8", "junior_secondary", 8, "A"), cls("g9", "junior_secondary", 9, "A")], [], junior);
    expect(summary(rows)).toEqual([
      "Grade 7 A:new/above/Grade 8 A", "Grade 7 A:new/intake/Grade 7 A", "Grade 8 A:new/above/Grade 9 A", "Grade 9 A:graduating",
    ]);
    // The same Grade 7 in a school that teaches primary too is "for learners who repeat": Grade 6 is taught.
    expect(again(planWithSameYear([cls("g7", "junior_secondary", 7, "A")], [], levelsForTenant("primary"))).map((r) => r.purpose)).toEqual(["repeat"]);
  });

  it("senior school: a Grade 10 pathway class that nothing below makes gets a row for learners who repeat, and keeps its pathway, stream and room", () => {
    const rows = planWithSameYear([
      cls("g9", "junior_secondary", 9, "A"), cls("g10", "senior_school", 10, "A", "Grade 10 A", { pathway: "stem", room: " Lab 2 ", class_teacher_id: "teacher-1" }),
    ], [], secondary);
    const [row] = again(rows).filter((r) => r.sourceId === "g10");
    expect(row).toEqual({
      kind: "new", key: "g10:again", purpose: "repeat", sourceId: "g10", sourceName: "Grade 10 A", name: "Grade 10 A",
      level: "senior_school", formLevel: 10, pathway: "stem", stream: "A", room: "Lab 2",
    });
    expect(row).not.toHaveProperty("classTeacherId");
    expect(row).not.toHaveProperty("class_teacher_id");
    // Grade 9's one-up (Grade 10 with no pathway) does not make a STEM class.
    expect(rows.find((r) => r.kind === "new" && r.sourceId === "g9" && r.purpose === "above")).toMatchObject({ level: "senior_school", formLevel: 10, pathway: null });
  });

  it("is not proposed when the year-group below makes exactly that class, and is when its pathway or stream differs", () => {
    const g9 = cls("g9", "junior_secondary", 9, "A");
    const stemOnce = cls("g10", "senior_school", 10, "A", "Grade 10 A", { pathway: "stem" });
    expect(again(planWithSameYear([g9, cls("g10x", "senior_school", 10, "A")], [], secondary))).toEqual([expect.objectContaining({ sourceId: "g9", purpose: "repeat" })]);
    expect(again(planWithSameYear([g9, stemOnce], [], secondary)).map((r) => r.sourceId)).toEqual(["g9", "g10"]);
    // Streams are compared without case or spaces.
    expect(again(planWithSameYear([cls("f1", "secondary", 1, "East"), cls("f2", "secondary", 2, " east ")], [], secondary)).map((r) => r.sourceId)).toEqual(["f1"]);
  });

  it("a stream with no counterpart below has no home next year, so it gets its own row", () => {
    const rows = planWithSameYear([cls("f1e", "secondary", 1, "East"), cls("f2e", "secondary", 2, "East"), cls("f2w", "secondary", 2, "West")], [], secondary);
    expect(again(rows).map((r) => `${r.sourceName}/${r.purpose}`)).toEqual(["Form 1 East/intake", "Form 2 West/repeat"]);
  });

  it("is not proposed when next year already has a class of that level, year-group, pathway and stream, whatever it is called", () => {
    const sources = [cls("f1", "secondary", 1, "East"), cls("f2", "secondary", 2, "East")];
    const rows = planWithSameYear(sources, [made("secondary", 1, " EAST ", "Entry Class"), made("secondary", 2, "East", "Form Two Eastern")], secondary);
    expect(summary(rows)).toEqual(["Form 1 East:already", "Form 2 East:new/above/Form 3 East"]);
    expect(again(rows)).toEqual([]);
    // A different pathway, level or stream is another class: it does not cover this one.
    const stem = cls("g10", "senior_school", 10, "A", "Grade 10 A", { pathway: "stem" });
    expect(again(planWithSameYear([stem], [made("senior_school", 10, "A", "Grade 10 Arts A", "arts_sports")], secondary)).map((r) => r.sourceId)).toEqual(["g10"]);
    expect(again(planWithSameYear([stem], [made("senior_school", 10, "A", "Grade 10 STEM A", "stem")], secondary))).toEqual([]);
    expect(again(planWithSameYear([cls("f1", "secondary", 1, "East")], [made("secondary", 1, "West"), made("junior_secondary", 7, "East")], secondary)).map((r) => r.sourceId)).toEqual(["f1"]);
  });

  it("partly made: only the classes still missing are proposed (an intake made, another not)", () => {
    const sources = [cls("e", "secondary", 1, "East"), cls("w", "secondary", 1, "West"), cls("n", "secondary", 1, "North")];
    const rows = planWithSameYear(sources, [made("secondary", 1, "East"), made("secondary", 2, "East"), made("secondary", 2, "West")], secondary);
    expect(summary(rows)).toEqual([
      "Form 1 East:already", "Form 1 North:new/above/Form 2 North", "Form 1 North:new/intake/Form 1 North", "Form 1 West:already", "Form 1 West:new/intake/Form 1 West",
    ]);
  });

  it("run again after the proposed classes were made, nothing is left to propose; after a part, only the rest", () => {
    const sources = [cls("e", "secondary", 1, "East"), cls("w", "secondary", 1, "West"), cls("f3", "secondary", 3, "East"), cls("f4", "secondary", 4, "East")];
    const first = planWithSameYear(sources, [], secondary);
    const toMake = first.filter((r): r is Extract<NextYearRow, { kind: "new" }> => r.kind === "new");
    expect(toMake).toHaveLength(6);
    const asMade = (r: Extract<NextYearRow, { kind: "new" }>) => made(r.level, r.formLevel, r.stream, r.name, r.pathway);
    expect(planWithSameYear(sources, toMake.map(asMade), secondary).some((r) => r.kind === "new")).toBe(false);
    const after = planWithSameYear(sources, toMake.slice(0, 3).map(asMade), secondary).filter((r) => r.kind === "new");
    expect(after.map((r) => (r as { name: string }).name).sort()).toEqual(toMake.slice(3).map((r) => r.name).sort());
  });

  it("two classes of this year with the same year-group, pathway and stream share one row", () => {
    const rows = planWithSameYear([cls("a", "secondary", 1, "East", "Form 1 East"), cls("b", "secondary", 1, " east", "Form 1 East (day)")], [], secondary);
    expect(again(rows)).toHaveLength(1);
    expect(again(rows)[0]).toMatchObject({ sourceId: "a", name: "Form 1 East" });
  });

  it("names it the way the school names its classes: the standard name, or the school's own pattern kept", () => {
    const rows = planWithSameYear([
      cls("a", "primary", 1, "Sunflower", "Grade 1 Sunflower Block"), cls("b", "primary", 1, "Rose", "Roses"), cls("c", "primary", 1, null, "grade 1"),
    ], [], ["primary", "junior_secondary"]);
    expect(again(rows).map((r) => r.name).sort()).toEqual(["Grade 1", "Grade 1 Rose", "Grade 1 Sunflower Block"]);
  });

  it("keys every row differently, and the row for the year above keeps the source's id", () => {
    const rows = planWithSameYear([cls("a", "secondary", 1, "East"), cls("b", "secondary", 4, null)], [], secondary);
    const keys = rows.map((r) => r.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(rows.filter((r) => r.kind !== "new" || r.purpose === "above").every((r) => r.key === r.sourceId)).toBe(true);
    expect(again(rows).map((r) => r.key)).toEqual(["a:again", "b:again"]);
  });

  describe("names and the things the person can do to it", () => {
    const sources = [cls("e", "secondary", 1, "East"), cls("w", "secondary", 1, "West")];
    const rows = planWithSameYear(sources, [], secondary);
    const choices = (o: Record<string, Partial<NextYearChoice>> = {}) => new Map(rows.map((r) => [r.key, { name: r.kind === "new" ? r.name : "", checked: true, ...o[r.key] }]));

    it("makes the intake classes as ticked, under the names as edited, with the room and no teacher", () => {
      const withRoom = planWithSameYear([cls("e", "secondary", 1, "East", "Form 1 East", { room: "Hall 3", class_teacher_id: "t1" })], [], secondary);
      const [up, intake] = classesToMake(withRoom, new Map([["e:again", { name: "  Form 1 Eagles ", checked: true }]]));
      expect(up).toMatchObject({ purpose: "above", name: "Form 2 East" });
      expect(intake).toMatchObject({ purpose: "intake", name: "Form 1 Eagles", level: "secondary", formLevel: 1, stream: "East", pathway: null, room: "Hall 3" });
      expect(intake).not.toHaveProperty("classTeacherId");
      expect(classesToMake(rows, choices({ "e:again": { checked: false }, "e": { checked: false } })).map((c) => c.name)).toEqual(["Form 2 West", "Form 1 West"]);
    });

    it("says a blank name, one over 64 characters, and a name another class of next year has, for an intake row too; and clears when fixed", () => {
      const problems = nextYearNameProblems(rows, choices({ "e:again": { name: " " }, "w:again": { name: "x".repeat(CLASS_NAME_MAX + 1) } }), [], "2027");
      expect(problems.get("e:again")).toBe("Give the class a name.");
      expect(problems.get("w:again")).toBe(`Keep the name to ${CLASS_NAME_MAX} characters or fewer.`);
      expect(nextYearNameProblems(rows, choices({ "w:again": { name: "y".repeat(CLASS_NAME_MAX) } }), [], "2027").size).toBe(0);
      expect(nextYearNameProblems(rows, choices(), ["form 1 east"], "2027").get("e:again")).toBe("2027 already has a class called Form 1 East.");
    });

    it("says when an intake row and another ticked row would be given the same name, on the later one; unticking one clears it", () => {
      // Grade 9 A is made into a Grade 10 A (no pathway) and a STEM class of Grade 10 A is asked for again: the same standard name.
      const two = planWithSameYear([cls("g9", "junior_secondary", 9, "A"), cls("g10", "senior_school", 10, "A", "Grade 10 A", { pathway: "stem" })], [], secondary);
      const pick = (o: Record<string, Partial<NextYearChoice>> = {}) => new Map(two.map((r) => [r.key, { name: r.kind === "new" ? r.name : "", checked: true, ...o[r.key] }]));
      const clash = nextYearNameProblems(two, pick(), [], "2027");
      expect([...clash.keys()]).toEqual(["g10:again"]);
      expect(clash.get("g10:again")).toBe("Another class below is also called Grade 10 A. Change one of the names.");
      expect(nextYearNameProblems(two, pick({ "g10:again": { name: "Grade 10 STEM A" } }), [], "2027").size).toBe(0);
      expect(nextYearNameProblems(two, pick({ "g10:again": { checked: false } }), [], "2027").size).toBe(0);
    });

    it("an unticked intake row is not held to anything, and a row with no entry in the choices is ticked as proposed", () => {
      expect(nextYearNameProblems(rows, choices({ "e:again": { name: "", checked: false } }), [], "2027").size).toBe(0);
      expect(classesToMake(rows, new Map()).map((c) => c.name)).toEqual(["Form 2 East", "Form 1 East", "Form 2 West", "Form 1 West"]);
    });
  });
});
