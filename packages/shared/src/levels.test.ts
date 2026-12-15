import { describe, expect, it } from "vitest";
import {
  LEVELS, LEVEL_ORDER, OPTIONAL_LEVELS, defaultYearChoice, hasYearBelow, headingYearsLabel, isValidYear, levelHeading, levelHeadings, levelsForSchool, levelsForTenant, levelsRun,
  nextYear, parseSchoolLevel, previousYear, subjectOffered, yearChoicesFor, yearLabel, yearMatches, yearRangeLabel, yearSortKey, yearsBackwards, yearsFor,
} from "./levels";

describe("yearLabel", () => {
  it("names a year the way the school does", () => {
    expect(yearLabel("pre_primary", 1)).toBe("PP1");
    expect(yearLabel("primary", 4)).toBe("Grade 4");
    expect(yearLabel("junior_secondary", 7)).toBe("Grade 7");
    expect(yearLabel("senior_school", 12)).toBe("Grade 12");
    expect(yearLabel("secondary", 3)).toBe("Form 3");
  });

  it("calls the one year of Playgroup by its name, with no number", () => {
    expect(yearLabel("playgroup", 1)).toBe("Playgroup");
  });
});

describe("yearRangeLabel", () => {
  it("writes a span the short way", () => {
    expect(yearRangeLabel("primary", 4, 6)).toBe("Grade 4–6");
    expect(yearRangeLabel("pre_primary", 1, 2)).toBe("PP1–PP2");
    expect(yearRangeLabel("secondary", 3, 3)).toBe("Form 3");
  });

  it("never writes a number after Playgroup, whatever span it is asked for", () => {
    expect(yearRangeLabel("playgroup", 1, 1)).toBe("Playgroup");
    expect(yearRangeLabel("playgroup", 1, 2)).toBe("Playgroup");
  });
});

describe("yearsFor / isValidYear", () => {
  it("matches level_year_valid() in the migration", () => {
    expect(yearsFor("pre_primary")).toEqual([1, 2]);
    expect(yearsFor("senior_school")).toEqual([10, 11, 12]);
    expect(isValidYear("junior_secondary", 6)).toBe(false);
    expect(isValidYear("secondary", 5)).toBe(false);
    expect(isValidYear("primary", 1.5)).toBe(false);
  });

  it("gives Playgroup exactly one year, 1, as the API's CHECK does (apps/api/migrations/180)", () => {
    expect(yearsFor("playgroup")).toEqual([1]);
    expect(isValidYear("playgroup", 1)).toBe(true);
    expect(isValidYear("playgroup", 0)).toBe(false);
    expect(isValidYear("playgroup", 2)).toBe(false);
    // PP1 and PP2 are untouched: Playgroup did not renumber Pre-primary.
    expect(yearsFor("pre_primary")).toEqual([1, 2]);
  });
});

describe("yearsBackwards", () => {
  it("is true only when both ends are set and the first is after the last (subjects_years_in_order in the migration)", () => {
    expect(yearsBackwards(4, 1)).toBe(true);
    expect(yearsBackwards(3, 2)).toBe(true);
    expect(yearsBackwards(1, 4)).toBe(false);
    expect(yearsBackwards(2, 2)).toBe(false);
    expect(yearsBackwards(3, null)).toBe(false);
    expect(yearsBackwards(null, 2)).toBe(false);
    expect(yearsBackwards(null, null)).toBe(false);
    expect(yearsBackwards(undefined, 1)).toBe(false);
  });
});

describe("nextYear", () => {
  it("moves up within a level", () => {
    expect(nextYear("primary", 3)).toEqual({ level: "primary", year: 4 });
    expect(nextYear("secondary", 2)).toEqual({ level: "secondary", year: 3 });
  });

  it("moves Playgroup up into PP1, never past it: PP1 still goes to PP2", () => {
    expect(nextYear("playgroup", 1)).toEqual({ level: "pre_primary", year: 1 });
    expect(nextYear("pre_primary", 1)).toEqual({ level: "pre_primary", year: 2 });
  });

  it("crosses into the next CBE level", () => {
    expect(nextYear("pre_primary", 2)).toEqual({ level: "primary", year: 1 });
    expect(nextYear("primary", 6)).toEqual({ level: "junior_secondary", year: 7 });
    expect(nextYear("junior_secondary", 9)).toEqual({ level: "senior_school", year: 10 });
  });

  it("returns null when learners leave: Grade 12 and Form 4", () => {
    expect(nextYear("senior_school", 12)).toBeNull();
    expect(nextYear("secondary", 4)).toBeNull();
  });

  it("never moves an 8-4-4 class onto the CBE track", () => {
    expect(nextYear("secondary", 3)?.level).toBe("secondary");
  });
});

describe("yearSortKey", () => {
  it("orders PP1 … Grade 12, then Form 1 … Form 4", () => {
    const classes: [Parameters<typeof yearSortKey>[0], number][] = [
      ["secondary", 1], ["primary", 1], ["senior_school", 10], ["pre_primary", 2], ["pre_primary", 1], ["junior_secondary", 9],
    ];
    const sorted = [...classes].sort((a, b) => yearSortKey(...a) - yearSortKey(...b)).map(([l, y]) => yearLabel(l, y));
    expect(sorted).toEqual(["PP1", "PP2", "Grade 1", "Grade 9", "Grade 10", "Form 1"]);
  });

  it("puts Playgroup before PP1", () => {
    const classes: [Parameters<typeof yearSortKey>[0], number][] = [["pre_primary", 1], ["primary", 1], ["playgroup", 1], ["pre_primary", 2]];
    const sorted = [...classes].sort((a, b) => yearSortKey(...a) - yearSortKey(...b)).map(([l, y]) => yearLabel(l, y));
    expect(sorted).toEqual(["Playgroup", "PP1", "PP2", "Grade 1"]);
  });
});

describe("levelsForTenant", () => {
  it("offers the levels a school of that kind runs", () => {
    expect(levelsForTenant("primary")).toEqual(["playgroup", "pre_primary", "primary", "junior_secondary"]);
    expect(levelsForTenant("secondary")).toEqual(["junior_secondary", "senior_school", "secondary"]);
    expect(levelsForTenant("combined")).toHaveLength(6);
    expect(levelsForTenant("combined")).toEqual(LEVEL_ORDER);
  });

  it("never offers a secondary school Playgroup", () => {
    expect(levelsForTenant("secondary")).not.toContain("playgroup");
  });
});

describe("OPTIONAL_LEVELS / levelsRun", () => {
  it("marks Playgroup as the one level a school may or may not run", () => {
    expect(OPTIONAL_LEVELS).toEqual(["playgroup"]);
  });

  it("counts an optional level as run only when the school has a class at it", () => {
    const primary = levelsForTenant("primary");
    expect(levelsRun(primary, [{ level: "pre_primary" }, { level: "primary" }])).toEqual(["pre_primary", "primary", "junior_secondary"]);
    expect(levelsRun(primary, [{ level: "playgroup" }, { level: "pre_primary" }])).toEqual(primary);
  });

  it("never adds a level the kind does not teach", () => {
    expect(levelsRun(levelsForTenant("secondary"), [{ level: "playgroup" }])).toEqual(levelsForTenant("secondary"));
  });
});

describe("levelsForSchool", () => {
  it("is the school kind's levels while the kind is the school's own (missing level_known counts as known: every Supabase row)", () => {
    expect(levelsForSchool({ level: "primary" })).toEqual(levelsForTenant("primary"));
    expect(levelsForSchool({ level: "primary", level_known: true })).toEqual(levelsForTenant("primary"));
    expect(levelsForSchool({ level: "secondary", level_known: true })).toEqual(levelsForTenant("secondary"));
  });
  it("lists every level when the kind is not on record, so Pre-primary and Primary are never hidden by a guess", () => {
    const unknown = levelsForSchool({ level: "secondary", level_known: false });
    expect(unknown).toEqual(LEVEL_ORDER);
    expect(unknown).toContain("primary");
    expect(unknown).toContain("pre_primary");
    expect(unknown).toContain("playgroup");
  });
});

describe("parseSchoolLevel", () => {
  it("takes the three kinds, forgiving case and stray spaces", () => {
    expect(parseSchoolLevel("primary")).toBe("primary");
    expect(parseSchoolLevel(" Secondary ")).toBe("secondary");
    expect(parseSchoolLevel("COMBINED")).toBe("combined");
  });
  it("guesses nothing else: a blank, another word or a non-string is null", () => {
    for (const v of [null, undefined, "", "   ", "Mixed day", "primary school", "k12", 1, {}]) expect(parseSchoolLevel(v)).toBeNull();
  });
});

describe("subjectOffered", () => {
  const computer = { level: "secondary" as const, min_form_level: 1, max_form_level: 2 };
  it("reads a subject's range within its own level", () => {
    expect(subjectOffered(computer, { level: "secondary", year: 2 })).toBe(true);
    expect(subjectOffered(computer, { level: "secondary", year: 3 })).toBe(false);
    expect(subjectOffered(computer, { level: "primary", year: 1 })).toBe(false);
  });
  it("keeps a level-less subject's old meaning: any class in range", () => {
    expect(subjectOffered({ level: null, min_form_level: null, max_form_level: 2 }, { level: "primary", year: 1 })).toBe(true);
  });
});

describe("yearMatches", () => {
  it("tells Grade 1 and Form 1 apart once the target names its level", () => {
    expect(yearMatches({ level: "primary", year: 1 }, { level: "secondary", year: 1 })).toBe(false);
    expect(yearMatches({ level: "primary", year: 1 }, { level: "primary", year: 1 })).toBe(true);
  });

  it("keeps a pre-levels row (no level) matching any class of that year", () => {
    expect(yearMatches({ level: null, year: 1 }, { level: "secondary", year: 1 })).toBe(true);
    expect(yearMatches({ level: null, year: 2 }, { level: "secondary", year: 1 })).toBe(false);
  });
});

describe("previousYear and hasYearBelow", () => {
  it("steps one year-group down inside a level", () => {
    expect(previousYear("primary", 4)).toEqual({ level: "primary", year: 3 });
    expect(previousYear("pre_primary", 2)).toEqual({ level: "pre_primary", year: 1 });
    expect(previousYear("secondary", 3)).toEqual({ level: "secondary", year: 2 });
    expect(previousYear("senior_school", 11)).toEqual({ level: "senior_school", year: 10 });
  });

  it("crosses levels the way nextYear does, the other way: Grade 1 follows PP2, Grade 7 follows Grade 6, Grade 10 follows Grade 9", () => {
    expect(previousYear("primary", 1)).toEqual({ level: "pre_primary", year: 2 });
    expect(previousYear("junior_secondary", 7)).toEqual({ level: "primary", year: 6 });
    expect(previousYear("senior_school", 10)).toEqual({ level: "junior_secondary", year: 9 });
  });

  it("is null at the bottom of each track: Playgroup on CBE, Form 1 on 8-4-4 (the two tracks do not join)", () => {
    expect(previousYear("playgroup", 1)).toBeNull();
    expect(previousYear("secondary", 1)).toBeNull();
  });

  it("puts Playgroup below PP1, and PP1 below PP2", () => {
    expect(previousYear("pre_primary", 1)).toEqual({ level: "playgroup", year: 1 });
    expect(previousYear("pre_primary", 2)).toEqual({ level: "pre_primary", year: 1 });
  });

  it("undoes nextYear for every year of both tracks", () => {
    for (const level of LEVEL_ORDER) {
      for (const year of yearsFor(level)) {
        const up = nextYear(level, year);
        if (up) expect(previousYear(up.level, up.year)).toEqual({ level, year });
      }
    }
  });

  it("says whether the school teaches a year-group below: not for the entry year, and not when the level below is not taught", () => {
    expect(hasYearBelow("secondary", 1)).toBe(false);
    expect(hasYearBelow("secondary", 2)).toBe(true);
    expect(hasYearBelow("playgroup", 1)).toBe(false);
    expect(hasYearBelow("pre_primary", 2)).toBe(true);
    expect(hasYearBelow("primary", 1)).toBe(true);
    expect(hasYearBelow("primary", 1, ["primary", "junior_secondary"])).toBe(false);
    expect(hasYearBelow("junior_secondary", 7, levelsForTenant("secondary"))).toBe(false);
    expect(hasYearBelow("junior_secondary", 7, levelsForTenant("primary"))).toBe(true);
    expect(hasYearBelow("junior_secondary", 8, ["junior_secondary"])).toBe(true);
    expect(hasYearBelow("senior_school", 10, levelsForTenant("secondary"))).toBe(true);
  });

  it("keeps PP1 the entry year of a school that runs no Playgroup, and moves it up for one that does (the levels it RUNS, not its kind's)", () => {
    const primary = levelsForTenant("primary");
    const noPlaygroup = levelsRun(primary, [{ level: "pre_primary" }, { level: "primary" }]);
    const withPlaygroup = levelsRun(primary, [{ level: "playgroup" }, { level: "pre_primary" }]);
    expect(hasYearBelow("pre_primary", 1, noPlaygroup)).toBe(false);
    expect(hasYearBelow("pre_primary", 1, withPlaygroup)).toBe(true);
    // Every level on offer, as the default says: Playgroup is taught, so PP1 has a year below.
    expect(hasYearBelow("pre_primary", 1)).toBe(true);
  });
});

describe("pickers list Playgroup under Pre-primary", () => {
  const primaryOffer = levelsForTenant("primary");

  it("lists one Pre-primary heading for Playgroup and Pre-primary together, and every other level on its own", () => {
    expect(levelHeading("playgroup")).toBe("pre_primary");
    expect(levelHeading("pre_primary")).toBe("pre_primary");
    expect(levelHeading("primary")).toBe("primary");
    expect(levelHeadings(primaryOffer)).toEqual(["pre_primary", "primary", "junior_secondary"]);
    expect(levelHeadings(levelsForTenant("secondary"))).toEqual(["junior_secondary", "senior_school", "secondary"]);
  });

  it("lists the years of Pre-primary as Playgroup, PP1, PP2 and starts on PP1", () => {
    const choices = yearChoicesFor("pre_primary", primaryOffer);
    expect(choices.map((c) => yearLabel(c.level, c.year))).toEqual(["Playgroup", "PP1", "PP2"]);
    expect(choices.map((c) => [c.level, c.year, c.optional])).toEqual([["playgroup", 1, true], ["pre_primary", 1, false], ["pre_primary", 2, false]]);
    expect(choices.map((c) => c.key)).toEqual(["playgroup:1", "pre_primary:1", "pre_primary:2"]);
    expect(defaultYearChoice(choices)).toMatchObject({ level: "pre_primary", year: 1 });
  });

  it("leaves Pre-primary exactly as it was where Playgroup is not on offer", () => {
    const without = primaryOffer.filter((l) => l !== "playgroup");
    expect(yearChoicesFor("pre_primary", without).map((c) => yearLabel(c.level, c.year))).toEqual(["PP1", "PP2"]);
    expect(headingYearsLabel("pre_primary", without)).toBe("PP1–PP2");
  });

  it("writes the years under a heading for the Level list", () => {
    expect(headingYearsLabel("pre_primary", primaryOffer)).toBe("Playgroup, PP1–PP2");
    expect(headingYearsLabel("primary", primaryOffer)).toBe("Grade 1–6");
    expect(headingYearsLabel("junior_secondary", primaryOffer)).toBe("Grade 7–9");
    expect(`${LEVELS.pre_primary.label} (${headingYearsLabel("pre_primary", primaryOffer)})`).toBe("Pre-primary (Playgroup, PP1–PP2)");
  });

  it("starts on the only year when a heading has no optional one, and on the first when every year is optional", () => {
    expect(defaultYearChoice(yearChoicesFor("primary", primaryOffer))).toMatchObject({ level: "primary", year: 1 });
    expect(defaultYearChoice(yearChoicesFor("pre_primary", ["playgroup"]))).toMatchObject({ level: "playgroup", year: 1 });
    expect(defaultYearChoice([])).toBeUndefined();
  });
});
