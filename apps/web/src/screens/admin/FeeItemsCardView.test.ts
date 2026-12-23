import { describe, expect, it } from "vitest";
import { itemsForStudent, totalCents, yearGroupsOf, type ApiFee, type ClassLevel, type FeeItem } from "@figbloom/shared";
import { LEFT_OUT_ORDER, audienceLine, cardBands, leftOutNote, leftOutReason, splitTermItems, totalsHeading } from "./FeeItemsCardView";

const TERM = "term-1";
const shillings = (n: number) => n * 100;

/** One fee and its one item in the term; the item id is `item-<name>`. */
function fee(name: string, amount: number, over: Partial<ApiFee> = {}): ApiFee {
  return {
    id: `fee-${name}`, name, category_id: null, category_name: null, category_order: null, frequency: "term", new_learners_only: false, optional: false,
    source: "fixed", unit_period: "term", unit_count: 1, applies_to: "all", form_level: null, active: true, archived_at: null, choices_count: 0,
    items: [{ id: `item-${name}`, term_id: TERM, amount_minor: shillings(amount) }], created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
    ...over,
  };
}
const itemOf = (f: ApiFee): FeeItem => ({
  id: f.items[0]!.id, tenant_id: "t", term_id: TERM, name: f.name, amount_cents: f.items[0]!.amount_minor, applies_to: f.applies_to, form_level: f.form_level, level: null,
});

/** The Lite View sheet as the Fees page read it: Term 1 of the walkthrough, 12 items that added up to KSh 20,500. */
const FEES: ApiFee[] = [
  fee("School fees", 12_500), fee("Coding and robotics", 1_500), fee("French", 500), fee("Exam", 500),
  fee("Maintenance", 500, { frequency: "year" }), fee("Assessment book", 500, { frequency: "year" }), fee("Diary", 500, { frequency: "year" }),
  fee("Admission", 1_000, { frequency: "year", new_learners_only: true }), fee("Interview", 500, { frequency: "year", new_learners_only: true }),
  fee("Remedial", 1_000, { optional: true }),
  fee("Activity fee", 1_500, { source: "activity" }),
  fee("Bus", 0, { source: "transport" }),
];
const ITEMS = FEES.map(itemOf);

describe("leftOutReason", () => {
  it("is null for a fixed, every-term fee that is not optional and not for new comers", () => {
    expect(leftOutReason(fee("School fees", 1))).toBeNull();
  });

  it("names the one thing that keeps a fee out of the totals", () => {
    expect(leftOutReason(fee("Diary", 1, { frequency: "year" }))).toBe("yearly");
    expect(leftOutReason(fee("Admission", 1, { new_learners_only: true }))).toBe("new_comers");
    expect(leftOutReason(fee("Remedial", 1, { optional: true }))).toBe("optional");
    expect(leftOutReason(fee("Activity fee", 1, { source: "activity" }))).toBe("activity");
    expect(leftOutReason(fee("Bus", 0, { source: "transport" }))).toBe("transport");
    expect(leftOutReason(fee("Lab kit", 1, { frequency: "one_off" }))).toBe("one_off");
    expect(leftOutReason(fee("Remedial maths", 1, { applies_to: "learner", learner_id: "amina" }))).toBe("learner");
  });

  it("names the most specific reason when a fee has more than one", () => {
    expect(leftOutReason(fee("Admission", 1, { frequency: "year", new_learners_only: true }))).toBe("new_comers");
    expect(leftOutReason(fee("Trip", 1, { frequency: "year", optional: true }))).toBe("optional");
    expect(leftOutReason(fee("Bus", 0, { source: "transport", frequency: "year" }))).toBe("transport");
    expect(leftOutReason(fee("Remedial maths", 1, { applies_to: "learner", learner_id: "amina", frequency: "one_off" }))).toBe("learner");
    expect(leftOutReason(fee("Admission", 1, { frequency: "one_off", new_learners_only: true }))).toBe("new_comers");
  });
});

describe("splitTermItems", () => {
  it("adds up only what a learner pays every term: KSh 15,000 here, not the KSh 20,500 of every item", () => {
    const { regular } = splitTermItems(ITEMS, FEES);
    expect(regular.map((i) => i.name)).toEqual(["School fees", "Coding and robotics", "French", "Exam"]);
    expect(totalCents(ITEMS)).toBe(shillings(20_500));
    expect(totalCents(regular)).toBe(shillings(15_000));
  });

  it("names what it leaves out, grouped by reason, in a fixed order, each name once and in order", () => {
    const { leftOut } = splitTermItems(ITEMS, FEES);
    expect(leftOut.map((g) => g.reason)).toEqual(["new_comers", "yearly", "optional", "activity", "transport"]);
    expect(leftOut.map((g) => g.reason)).toEqual(LEFT_OUT_ORDER.filter((r) => r !== "one_off" && r !== "learner"));
    expect(leftOut[0]!.names).toEqual(["Admission", "Interview"]);
    expect(leftOut[1]!.names).toEqual(["Assessment book", "Diary", "Maintenance"]);
    expect(leftOut[2]!.names).toEqual(["Remedial"]);
  });

  it("leaves a one-off fee and a fee for one learner out too, each in its place in the order", () => {
    const fees = [...FEES, fee("Lab kit", 2_000, { frequency: "one_off" }), fee("Remedial maths", 3_000, { applies_to: "learner", learner_id: "amina" })];
    const { regular, leftOut } = splitTermItems(fees.map(itemOf), fees);
    expect(totalCents(regular)).toBe(shillings(15_000));
    expect(leftOut.map((g) => g.reason)).toEqual([...LEFT_OUT_ORDER]);
    expect(leftOut.find((g) => g.reason === "one_off")!.names).toEqual(["Lab kit"]);
    expect(leftOut.find((g) => g.reason === "learner")!.names).toEqual(["Remedial maths"]);
    expect(leftOutNote(leftOut)).toContain("Lab kit (one-off)");
    expect(leftOutNote(leftOut)).toContain("Remedial maths (for one learner)");
  });

  it("leaves nothing out, and says nothing, when every item is a regular fee", () => {
    const plain = FEES.slice(0, 4);
    const { regular, leftOut } = splitTermItems(plain.map(itemOf), plain);
    expect(regular).toHaveLength(4);
    expect(leftOut).toEqual([]);
    expect(leftOutNote(leftOut)).toBe("");
  });

  it("keeps the audience: a boarders-only or one-year-group regular fee still counts, for those learners only", () => {
    const boarding = fee("Boarding", 8_000, { applies_to: "boarders" });
    const grade4 = fee("Trip", 700, { applies_to: "form_level", form_level: 4 });
    const fees = [FEES[0]!, boarding, grade4];
    const { regular } = splitTermItems(fees.map(itemOf), fees);
    expect(regular).toHaveLength(3);
    const day = itemsForStudent(regular, { boarding: false }, 4, null);
    const boarder = itemsForStudent(regular, { boarding: true }, 5, null);
    expect(totalCents(day)).toBe(shillings(12_500 + 700));
    expect(totalCents(boarder)).toBe(shillings(12_500 + 8_000));
  });

  it("keeps an item whose fee was not read as regular, rather than dropping it", () => {
    const orphan: FeeItem = { ...itemOf(FEES[0]!), id: "item-orphan", name: "Orphan" };
    const { regular, leftOut } = splitTermItems([orphan], FEES);
    expect(regular.map((i) => i.name)).toEqual(["Orphan"]);
    expect(leftOut).toEqual([]);
  });

  it("matches an item to its fee by the item's id, so two fees of the same name are told apart", () => {
    const a = fee("Remedial", 1_000, { id: "fee-a", optional: true, items: [{ id: "i-a", term_id: TERM, amount_minor: 100_000 }] });
    const b = fee("Remedial", 2_000, { id: "fee-b", items: [{ id: "i-b", term_id: TERM, amount_minor: 200_000 }] });
    const items: FeeItem[] = [{ ...itemOf(a), id: "i-a" }, { ...itemOf(b), id: "i-b" }];
    const { regular, leftOut } = splitTermItems(items, [a, b]);
    expect(regular.map((i) => i.id)).toEqual(["i-b"]);
    expect(leftOut).toHaveLength(1);
  });
});

describe("leftOutNote", () => {
  it("reads as one sentence naming each group's fees and why", () => {
    expect(leftOutNote(splitTermItems(ITEMS, FEES).leftOut)).toBe(
      "Not in these totals: Admission, Interview (new comers only); Assessment book, Diary, Maintenance (once a year); Remedial (optional); "
      + "Activity fee (billed to the members of its activity); Bus (priced by route band).",
    );
  });
});

describe("totalsHeading", () => {
  it("says regular fees only when something is left out", () => {
    expect(totalsHeading(false)).toBe("What each year group pays in total");
    expect(totalsHeading(true)).toBe("What each year group pays each term, regular fees");
  });
});

// ---------------------------------------------------------------- year groups in the school's own words

/** A year-group item as the API build reads it: the year NUMBER only, no level. */
const yearItem = (year: number, name = "Tuition", amount = 100): FeeItem => ({
  id: `item-${name}-${year}-${amount}`, tenant_id: "t", term_id: TERM, name, amount_cents: shillings(amount), applies_to: "form_level", form_level: year, level: null,
});
const wholeSchool = (): FeeItem => itemOf(fee("School fees", 12_500));
const yearGroups = (...years: [ClassLevel, number][]) => yearGroupsOf(years.map(([level, form_level]) => ({ level, form_level })));
const labels = (bands: { label: string }[]) => bands.map((b) => b.label);

/** The school this came from: PP2 and Grade 3 to 10 (primary 3 to 6, junior 7 to 9, senior 10), no Form class. */
const GRADE_SCHOOL = yearGroups(
  ["pre_primary", 2], ["primary", 3], ["primary", 3], ["primary", 4], ["primary", 5], ["primary", 6],
  ["junior_secondary", 7], ["junior_secondary", 8], ["junior_secondary", 9], ["senior_school", 10],
);
const YEARS = [2, 3, 5, 8, 9, 10];

describe("cardBands: years named as the school names them", () => {
  it("is not \"Form 2 / 3 / 5 / 8 / 9 / 10\" for a school with PP2 and Grade 3 to 10, and a year with its own fee is its own group", () => {
    const items = YEARS.map((y) => yearItem(y, "Tuition", 1_000 + y));
    const bands = cardBands([wholeSchool(), ...items], GRADE_SCHOOL);
    expect(labels(bands)).toEqual(["Every learner, boarders and day scholars", "PP2", "Grade 3", "Grade 5", "Grade 8", "Grade 9", "Grade 10"]);
    expect(labels(bands).some((l) => l.startsWith("Form"))).toBe(false);
  });

  it("names a year the classes cannot place the way the Fee structure sheet does", () => {
    const school = yearGroups(["playgroup", 1], ["pre_primary", 1], ["pre_primary", 2], ["primary", 1]);
    const bands = cardBands([yearItem(1, "Tuition", 100), yearItem(2, "Tuition", 200), yearItem(5, "Tuition", 300)], school);
    expect(labels(bands)).toEqual(["Playgroup / PP1 / Grade 1", "PP2", "Year 5"]);
  });

  it("keeps Form for an 8-4-4 school", () => {
    const school = yearGroups(["secondary", 1], ["secondary", 2], ["secondary", 3], ["secondary", 4]);
    expect(labels(cardBands([yearItem(2, "Tuition", 100), yearItem(4, "Tuition", 200)], school))).toEqual(["Form 2", "Form 4"]);
  });

  it("says Form N when the year groups could not be read (an empty list)", () => {
    expect(labels(cardBands([yearItem(2, "Tuition", 100), yearItem(5, "Tuition", 200)], []))).toEqual(["Form 2", "Form 5"]);
  });
});

describe("cardBands: years that pay the same share a group", () => {
  const junior = yearGroups(["junior_secondary", 7], ["junior_secondary", 8], ["junior_secondary", 9]);

  it("Grade 7 different, Grades 8 and 9 the same: \"Grade 7\" and \"Grade 8–9\", each total what one learner there pays", () => {
    const items = [yearItem(7, "Tuition", 10_000), yearItem(8, "Tuition", 12_000), yearItem(9, "Tuition", 12_000)];
    const bands = cardBands(items, junior);
    expect(labels(bands)).toEqual(["Grade 7", "Grade 8–9"]);
    expect(bands.map((b) => b.totalCents)).toEqual([shillings(10_000), shillings(12_000)]);
    expect(bands.map((b) => b.items.length)).toEqual([1, 1]);
  });

  it("joins a run of neighbours, and a fee that differs ends the run", () => {
    const school = yearGroups(["senior_school", 10], ["senior_school", 11], ["senior_school", 12], ["junior_secondary", 9]);
    const same = [9, 10, 11, 12].map((y) => yearItem(y));
    expect(labels(cardBands(same, school))).toEqual(["Grade 9–12"]);
    const lastDiffers = [yearItem(9), yearItem(10), yearItem(11), yearItem(12, "Tuition", 999)];
    expect(labels(cardBands(lastDiffers, school))).toEqual(["Grade 9–11", "Grade 12"]);
  });

  it("does not join years that are not neighbours, so a group never names a year its fees do not cover", () => {
    expect(labels(cardBands([yearItem(3), yearItem(5)], GRADE_SCHOOL))).toEqual(["Grade 3", "Grade 5"]);
  });

  it("needs the same fees, not just the same total: another name, another amount or another count keeps two years apart", () => {
    const apart = (a: FeeItem[], b: FeeItem[]) => labels(cardBands([...a, ...b], junior)).length;
    expect(apart([yearItem(8, "Tuition", 100)], [yearItem(9, "Tuition", 101)])).toBe(2);
    expect(apart([yearItem(8, "Tuition", 100)], [yearItem(9, "Lunch", 100)])).toBe(2);
    expect(apart([yearItem(8, "Tuition", 100), yearItem(8, "Lunch", 50)], [yearItem(9, "Tuition", 100)])).toBe(2);
    expect(apart([yearItem(8, "Tuition", 100)], [yearItem(9, "Tuition", 50), yearItem(9, "Lunch", 50)])).toBe(2);
    // the same name in another case or with spaces round it is the same fee
    expect(apart([yearItem(8, "Tuition", 100)], [yearItem(9, " tuition ", 100)])).toBe(1);
  });

  it("totals one year, not the years added together, and lists that year's fees once", () => {
    const items = [yearItem(8, "Tuition", 12_000), yearItem(8, "Exam", 500), yearItem(9, "Tuition", 12_000), yearItem(9, "Exam", 500)];
    const [band] = cardBands(items, junior);
    expect(band!.label).toBe("Grade 8–9");
    expect(band!.totalCents).toBe(shillings(12_500));
    expect(band!.items.map((i) => i.name).sort()).toEqual(["Exam", "Tuition"]);
  });

  it("names a run across levels and across pre-primary years", () => {
    const school = yearGroups(["primary", 5], ["primary", 6], ["junior_secondary", 7], ["pre_primary", 1], ["pre_primary", 2]);
    expect(labels(cardBands([yearItem(6), yearItem(7)], school))).toEqual(["Grade 6–7"]);
    expect(labels(cardBands([yearItem(1), yearItem(2)], yearGroups(["pre_primary", 1], ["pre_primary", 2])))).toEqual(["PP1–PP2"]);
    expect(labels(cardBands([yearItem(2), yearItem(3)], GRADE_SCHOOL))).toEqual(["PP2 to Grade 3"]);
  });

  it("puts the school-wide fees first, as one group, whatever the years do", () => {
    const boarders: FeeItem = { ...wholeSchool(), id: "b", name: "Boarding", applies_to: "boarders" };
    const bands = cardBands([yearItem(8), boarders, wholeSchool(), yearItem(9)], junior);
    expect(labels(bands)).toEqual(["Every learner, boarders and day scholars", "Grade 8–9"]);
    expect(bands[0]!.items.map((i) => i.name).sort()).toEqual(["Boarding", "School fees"]);
  });

  it("only regroups what it is given: no fee is added or changed, and the items passed in are untouched", () => {
    const items = [wholeSchool(), ...YEARS.map((y) => yearItem(y))];
    const before = JSON.stringify(items);
    const bands = cardBands(items, GRADE_SCHOOL);
    expect(JSON.stringify(items)).toBe(before);
    const shown = new Set(bands.flatMap((b) => b.items.map((i) => i.id)));
    for (const i of shown) expect(items.map((x) => x.id)).toContain(i);
  });
});

describe("cardBands: the school-wide group does not add up fees nobody pays together", () => {
  const schoolItem = (name: string, amount: number, applies_to: FeeItem["applies_to"]): FeeItem => ({
    id: `item-${name}`, tenant_id: "t", term_id: TERM, name, amount_cents: shillings(amount), applies_to, form_level: null, level: null,
  });
  /** Kijani Ridge's school-wide fees: 44,500 when every item is added, which no learner pays. */
  const KIJANI = [
    schoolItem("Activity fee", 2_500, "all"), schoolItem("Boarding fee", 32_000, "boarders"), schoolItem("Development levy", 2_000, "all"),
    schoolItem("Exam and assessment fee", 1_500, "all"), schoolItem("Lunch programme", 6_500, "day"),
  ];

  it("says what a day scholar and what a boarder pay, not the 44,500 of boarding and lunch together", () => {
    const [band] = cardBands(KIJANI, GRADE_SCHOOL);
    expect(totalCents(KIJANI)).toBe(shillings(44_500));
    expect(band!.byBoarding).toEqual({ day: shillings(12_500), boarder: shillings(38_000) });
    expect(band!.totalCents).toBe(shillings(6_000));
    expect(band!.items).toHaveLength(5);
  });

  it("agrees with what the Fees page works out for a learner of each kind, which is what the year-group table adds a year to", () => {
    const [band] = cardBands(KIJANI, GRADE_SCHOOL);
    expect(band!.byBoarding!.day).toBe(totalCents(itemsForStudent(KIJANI, { boarding: false }, 3, "primary")));
    expect(band!.byBoarding!.boarder).toBe(totalCents(itemsForStudent(KIJANI, { boarding: true }, 3, "primary")));
  });

  it("with only a boarding fee, a day scholar pays what everyone pays and a boarder pays that and the boarding fee", () => {
    const items = [schoolItem("Tuition", 10_000, "all"), schoolItem("Boarding", 8_000, "boarders")];
    expect(cardBands(items, GRADE_SCHOOL)[0]!.byBoarding).toEqual({ day: shillings(10_000), boarder: shillings(18_000) });
  });

  it("with only a day-scholar fee, a boarder pays what everyone pays and a day scholar pays that and the day fee", () => {
    const items = [schoolItem("Tuition", 10_000, "all"), schoolItem("Lunch", 3_000, "day")];
    expect(cardBands(items, GRADE_SCHOOL)[0]!.byBoarding).toEqual({ day: shillings(13_000), boarder: shillings(10_000) });
  });

  it("is one plain total, as before, when every school-wide fee is for every learner", () => {
    const items = [schoolItem("Activity fee", 2_500, "all"), schoolItem("Development levy", 2_000, "all")];
    const [band] = cardBands(items, GRADE_SCHOOL);
    expect(band!.byBoarding).toBeUndefined();
    expect(band!.totalCents).toBe(shillings(4_500));
  });

  it("leaves the year groups alone: they never carry a day and boarder pair, and their totals are unchanged", () => {
    const bands = cardBands([...KIJANI, ...YEARS.map((y) => yearItem(y, "Tuition", 1_000 + y))], GRADE_SCHOOL);
    expect(labels(bands)).toEqual(["Every learner, boarders and day scholars", "PP2", "Grade 3", "Grade 5", "Grade 8", "Grade 9", "Grade 10"]);
    expect(bands.slice(1).every((b) => b.byBoarding === undefined)).toBe(true);
    expect(bands.slice(1).map((b) => b.totalCents)).toEqual(YEARS.map((y) => shillings(1_000 + y)));
  });

  it("changes no item: the group lists every school-wide fee once and the items passed in are untouched", () => {
    const before = JSON.stringify(KIJANI);
    const [band] = cardBands(KIJANI, GRADE_SCHOOL);
    expect(JSON.stringify(KIJANI)).toBe(before);
    expect(band!.items.map((i) => i.name).sort()).toEqual(KIJANI.map((i) => i.name).sort());
  });
});

describe("audienceLine", () => {
  it("says who pays; a year-group item takes its group's name", () => {
    const band = { label: "Grade 8–9" };
    expect(audienceLine(wholeSchool(), band)).toBe("Every learner");
    expect(audienceLine({ ...wholeSchool(), applies_to: "boarders" }, band)).toBe("Boarders only");
    expect(audienceLine({ ...wholeSchool(), applies_to: "day" }, band)).toBe("Day scholars only");
    expect(audienceLine(yearItem(8), band)).toBe("Grade 8–9 only");
    expect(audienceLine(yearItem(3), { label: "Grade 3" })).toBe("Grade 3 only");
  });
});

// ---------------------------------------------------------------- a fee that names a level (migration 187)

/** A year-group item of a fee that names its level: Grade 1 alone, say, not every class at year 1. */
const leveledItem = (level: ClassLevel, year: number, name = "Tuition", amount = 100): FeeItem => ({ ...yearItem(year, name, amount), id: `item-${name}-${level}-${year}-${amount}`, level });

describe("cardBands once fees name a level", () => {
  const NURSERY = yearGroups(["playgroup", 1], ["pre_primary", 1], ["pre_primary", 2], ["primary", 1], ["primary", 2], ["primary", 3]);

  it("keeps Playgroup, PP1 and Grade 1 apart, each total what one learner of that year group pays", () => {
    const bands = cardBands([leveledItem("primary", 1, "Grade 1 levy", 1_000), leveledItem("playgroup", 1, "Snack", 300)], NURSERY);
    expect(labels(bands)).toEqual(["Playgroup", "Grade 1"]);
    expect(bands.map((b) => b.totalCents)).toEqual([shillings(300), shillings(1_000)]);
  });

  it("lists a fee that names no level under every year group at its number, so each group's total is what a learner there pays", () => {
    const books = yearItem(1, "Books", 200);
    const bands = cardBands([books, leveledItem("primary", 1, "Grade 1 levy", 1_000), leveledItem("playgroup", 1, "Snack", 300)], NURSERY);
    expect(labels(bands)).toEqual(["Playgroup", "PP1", "Grade 1"]);
    expect(bands.map((b) => b.totalCents)).toEqual([shillings(500), shillings(200), shillings(1_200)]);
    // the same totals the year-group table works out learner by learner
    for (const [band, level] of [[bands[0]!, "playgroup"], [bands[1]!, "pre_primary"], [bands[2]!, "primary"]] as const) {
      expect(band.totalCents).toBe(totalCents(itemsForStudent([books, leveledItem("primary", 1, "Grade 1 levy", 1_000), leveledItem("playgroup", 1, "Snack", 300)], { boarding: false }, 1, level)));
    }
  });

  it("joins neighbouring year groups across levels whose fees are the same, from one fee per year group of the same name and amount", () => {
    const fanned = [leveledItem("primary", 1), leveledItem("primary", 2), leveledItem("primary", 3)];
    const bands = cardBands(fanned, NURSERY);
    expect(labels(bands)).toEqual(["Grade 1–3"]);
    expect(bands[0]!.totalCents).toBe(shillings(100));
    expect(bands[0]!.items).toHaveLength(1);
    expect(labels(cardBands([leveledItem("pre_primary", 1), leveledItem("pre_primary", 2)], NURSERY))).toEqual(["PP1–PP2"]);
    expect(labels(cardBands([leveledItem("pre_primary", 2), leveledItem("primary", 1)], NURSERY))).toEqual(["PP2 to Grade 1"]);
  });

  it("does not join year groups that are not neighbours, or whose fees differ", () => {
    expect(labels(cardBands([leveledItem("primary", 1), leveledItem("primary", 3)], NURSERY))).toEqual(["Grade 1", "Grade 3"]);
    expect(labels(cardBands([leveledItem("primary", 1, "Tuition", 100), leveledItem("primary", 2, "Tuition", 101)], NURSERY))).toEqual(["Grade 1", "Grade 2"]);
    // Grade 12 and Form 1 are not neighbours: the 8-4-4 track starts again
    expect(labels(cardBands([leveledItem("senior_school", 12), leveledItem("secondary", 1)], yearGroups(["senior_school", 12], ["secondary", 1])))).toEqual(["Grade 12", "Form 1"]);
  });

  it("names a year group the classes cannot place, and a number with no class, in the school's words", () => {
    expect(labels(cardBands([leveledItem("primary", 5)], NURSERY))).toEqual(["Grade 5"]);
    expect(labels(cardBands([leveledItem("primary", 1), yearItem(9, "Tuition", 5)], NURSERY))).toEqual(["Grade 1", "Year 9"]);
    expect(labels(cardBands([leveledItem("primary", 1), yearItem(9, "Tuition", 5)], []))).toEqual(["Grade 1", "Form 9"]);
  });

  it("puts the school-wide fees first, as before, and leaves the items it is given as they were", () => {
    const items = [leveledItem("primary", 1), wholeSchool(), yearItem(1, "Books", 5)];
    const before = JSON.stringify(items);
    // Playgroup and PP1 pay the same (the fee with no level only), so they share a group; Grade 1 also pays its own
    expect(labels(cardBands(items, NURSERY))).toEqual(["Every learner, boarders and day scholars", "Playgroup to PP1", "Grade 1"]);
    expect(JSON.stringify(items)).toBe(before);
  });

  it("is the number-only grouping, exactly as before, while no fee names a level", () => {
    const items = [yearItem(1, "Tuition", 100), yearItem(2, "Tuition", 200)];
    expect(labels(cardBands(items, NURSERY))).toEqual(["Playgroup / PP1 / Grade 1", "PP2 / Grade 2"]);
  });

  it("says in each item's line who it is for: its year group, or every level at its number", () => {
    const nursery = yearGroups(["playgroup", 1], ["pre_primary", 1], ["primary", 1]);
    expect(audienceLine(leveledItem("primary", 1), { label: "Grade 1" }, nursery)).toBe("Grade 1 only");
    expect(audienceLine(leveledItem("primary", 1), { label: "Grade 1–3" }, NURSERY)).toBe("Grade 1–3 only");
    expect(audienceLine(yearItem(1, "Books", 5), { label: "Grade 1" }, nursery)).toBe("Playgroup / PP1 / Grade 1 only");
    // a number only one year group has: that year group's own name
    expect(audienceLine(yearItem(3, "Books", 5), { label: "Grade 3" }, NURSERY)).toBe("Grade 3 only");
  });
});
