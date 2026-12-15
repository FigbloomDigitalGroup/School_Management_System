import { describe, expect, it } from "vitest";
import { LEVEL_ORDER, hasYearBelow, isValidYear, levelsForSchool, levelsForTenant, nextYear, parseSchoolLevel, previousYear, subjectOffered, yearLabel, yearMatches, yearRangeLabel, yearSortKey, yearsBackwards, yearsFor } from "./levels";

describe("yearLabel", () => {
  it("names a year the way the school does", () => {
    expect(yearLabel("pre_primary", 1)).toBe("PP1");
    expect(yearLabel("primary", 4)).toBe("Grade 4");
    expect(yearLabel("junior_secondary", 7)).toBe("Grade 7");
    expect(yearLabel("senior_school", 12)).toBe("Grade 12");
    expect(yearLabel("secondary", 3)).toBe("Form 3");
  });
});

describe("yearRangeLabel", () => {
  it("writes a span the short way", () => {
    expect(yearRangeLabel("primary", 4, 6)).toBe("Grade 4–6");
    expect(yearRangeLabel("pre_primary", 1, 2)).toBe("PP1–PP2");
    expect(yearRangeLabel("secondary", 3, 3)).toBe("Form 3");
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
});

describe("levelsForTenant", () => {
  it("offers the levels a school of that kind runs", () => {
    expect(levelsForTenant("primary")).toEqual(["pre_primary", "primary", "junior_secondary"]);
    expect(levelsForTenant("secondary")).toEqual(["junior_secondary", "senior_school", "secondary"]);
    expect(levelsForTenant("combined")).toHaveLength(5);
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

  it("is null at the bottom of each track: PP1 on CBE, Form 1 on 8-4-4 (the two tracks do not join)", () => {
    expect(previousYear("pre_primary", 1)).toBeNull();
    expect(previousYear("secondary", 1)).toBeNull();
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
    expect(hasYearBelow("pre_primary", 1)).toBe(false);
    expect(hasYearBelow("pre_primary", 2)).toBe(true);
    expect(hasYearBelow("primary", 1)).toBe(true);
    expect(hasYearBelow("primary", 1, ["primary", "junior_secondary"])).toBe(false);
    expect(hasYearBelow("junior_secondary", 7, levelsForTenant("secondary"))).toBe(false);
    expect(hasYearBelow("junior_secondary", 7, levelsForTenant("primary"))).toBe(true);
    expect(hasYearBelow("junior_secondary", 8, ["junior_secondary"])).toBe(true);
    expect(hasYearBelow("senior_school", 10, levelsForTenant("secondary"))).toBe(true);
  });
});
