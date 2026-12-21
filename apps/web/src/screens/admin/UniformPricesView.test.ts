import { describe, expect, it } from "vitest";
import type { ApiUniformItem, YearGroup } from "@figbloom/shared";
import { createEach, yearChoices } from "./FeeStructureView";
import {
  PRICE_LIST_NOTE, UNIFORM_INVOICE_NOTE, addedItemsMessage, emptyItemForm, filterItems, formFromItem, itemAudience, itemChange, itemLabel, listSummary, newItemInput,
  newItemInputs, partlyAddedItemsMessage, sortItems, splitByActive, type ItemForm,
} from "./UniformPricesView";

let seq = 0;
function item(over: Partial<ApiUniformItem> = {}): ApiUniformItem {
  seq += 1;
  return {
    id: `item-${String(seq).padStart(3, "0")}`, name: `Item ${seq}`, size_label: null, price_minor: 280_000, applies_to: "all", form_level: null, active: true,
    created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", ...over,
  };
}
const groups: YearGroup[] = [{ key: "primary:4", level: "primary", year: 4 }, { key: "primary:5", level: "primary", year: 5 }];
const form = (over: Partial<ItemForm> = {}): ItemForm => ({ ...emptyItemForm(), name: "Track suit", size: "32-34", price: "2,800", ...over });

describe("the words", () => {
  it("say where amounts come from, and how uniform reaches the family", () => {
    expect(PRICE_LIST_NOTE).toContain("Every uniform amount comes from this list");
    expect(PRICE_LIST_NOTE).toContain("nobody types an amount");
    expect(PRICE_LIST_NOTE).toContain("later sales only");
    expect(UNIFORM_INVOICE_NOTE).toContain("added to the learner's invoice");
    expect(UNIFORM_INVOICE_NOTE).toContain("normal payment screens");
    expect(UNIFORM_INVOICE_NOTE).toContain("Stock is not tracked");
  });

  it("names an item with its size, and who it is for in the school's own year words", () => {
    expect(itemLabel(item({ name: "Track suit", size_label: "32-34" }))).toBe("Track suit (32-34)");
    expect(itemLabel(item({ name: "Fleece jacket", size_label: null }))).toBe("Fleece jacket");
    expect(itemAudience(item(), groups)).toBe("Every learner");
    expect(itemAudience(item({ applies_to: "form_level", form_level: 4 }), groups)).toBe("Grade 4 only");
  });
});

describe("the list", () => {
  it("is in reading order: name, size in number order, every learner before a year group", () => {
    const a = item({ id: "a", name: "Track suit", size_label: "100" });
    const b = item({ id: "b", name: "Track suit", size_label: "28" });
    const c = item({ id: "c", name: "Track suit", size_label: "32-34" });
    const d = item({ id: "d", name: "Fleece jacket", size_label: null });
    const e = item({ id: "e", name: "fleece jacket", size_label: null, applies_to: "form_level", form_level: 5 });
    const f = item({ id: "f", name: "Fleece jacket", size_label: null, applies_to: "form_level", form_level: 4 });
    expect(sortItems([a, b, c, e, f, d]).map((i) => i.id)).toEqual(["d", "f", "e", "b", "c", "a"]);
  });

  it("does not change the list it is given", () => {
    const list = [item({ name: "B" }), item({ name: "A" })];
    sortItems(list);
    expect(list.map((i) => i.name)).toEqual(["B", "A"]);
  });

  it("separates what is on sale from what was taken off the list", () => {
    const on = item({ id: "on", name: "Tie" });
    const off = item({ id: "off", name: "Beret", active: false });
    expect(splitByActive([on, off])).toEqual({ onSale: [on], offList: [off] });
  });

  it("finds items by every word typed, in the name or the size, ignoring case", () => {
    const suit = item({ name: "Track suit", size_label: "32-34" });
    const jacket = item({ name: "Fleece jacket", size_label: null });
    expect(filterItems([suit, jacket], "")).toEqual([suit, jacket]);
    expect(filterItems([suit, jacket], "TRACK 32")).toEqual([suit]);
    expect(filterItems([suit, jacket], "jacket suit")).toEqual([]);
  });

  it("summarises the list", () => {
    expect(listSummary([])).toContain("price list is empty");
    expect(listSummary([item(), item()])).toBe("2 items on sale.");
    expect(listSummary([item()])).toBe("1 item on sale.");
    expect(listSummary([item(), item({ active: false })])).toBe("1 item on sale, 1 taken off the list.");
  });
});

describe("a new item", () => {
  it("is sent with the price in cents, a blank size as none, and no year group for every learner", () => {
    expect(newItemInput(form())).toEqual({ ok: true, input: { name: "Track suit", sizeLabel: "32-34", priceCents: 280_000, appliesTo: "all", formLevel: null } });
    expect(newItemInput(form({ size: "   ", name: "  Fleece jacket ", price: "2000" }))).toEqual({
      ok: true, input: { name: "Fleece jacket", sizeLabel: null, priceCents: 200_000, appliesTo: "all", formLevel: null },
    });
  });

  it("carries the year group number when it is for one year group", () => {
    expect(newItemInput(form({ appliesTo: "form_level", year: "4" }))).toMatchObject({ ok: true, input: { appliesTo: "form_level", formLevel: 4 } });
    // a year typed while it was for one year group is dropped when it goes back to every learner
    expect(newItemInput(form({ appliesTo: "all", year: "4" }))).toMatchObject({ ok: true, input: { appliesTo: "all", formLevel: null } });
  });

  it("says what is wrong: no name, a name or size that is too long, a price that is blank, zero, not whole shillings or too large, no year group", () => {
    expect(newItemInput(form({ name: " " }))).toEqual({ ok: false, errors: { name: "Give the item a name." } });
    expect(newItemInput(form({ name: "x".repeat(81) }))).toMatchObject({ ok: false, errors: { name: "Keep the name to 80 characters." } });
    expect(newItemInput(form({ size: "x".repeat(21) }))).toMatchObject({ ok: false, errors: { size: "Keep the size to 20 characters." } });
    expect(newItemInput(form({ price: "" }))).toMatchObject({ ok: false, errors: { price: "Enter the price in shillings." } });
    expect(newItemInput(form({ price: "0" }))).toMatchObject({ ok: false, errors: { price: "The price must be more than 0." } });
    expect(newItemInput(form({ price: "2800.50" }))).toMatchObject({ ok: false, errors: { price: expect.stringContaining("whole shillings") } });
    expect(newItemInput(form({ price: "12abc" }))).toMatchObject({ ok: false, errors: { price: expect.stringContaining("digits only") } });
    expect(newItemInput(form({ price: "2000000000" }))).toMatchObject({ ok: false, errors: { price: "That price is too large." } });
    expect(newItemInput(form({ appliesTo: "form_level", year: "" }))).toMatchObject({ ok: false, errors: { year: "Pick which year group this is for." } });
    expect(newItemInput(form({ appliesTo: "form_level", year: "13" }))).toMatchObject({ ok: false, errors: { year: "Pick which year group this is for." } });
  });

  it("reports every problem at once", () => {
    const r = newItemInput({ name: "", size: "", price: "", appliesTo: "form_level", year: "" });
    expect(r.ok).toBe(false);
    expect(r.ok ? [] : Object.keys(r.errors).sort()).toEqual(["name", "price", "year"]);
  });
});

describe("changing an item", () => {
  const original = item({ id: "x", name: "Track suit", size_label: "32-34", price_minor: 280_000, applies_to: "all", form_level: null });

  it("starts from the item as it is, and changes nothing when nothing is edited", () => {
    expect(formFromItem(original)).toEqual({ name: "Track suit", size: "32-34", price: "2800", appliesTo: "all", year: "" });
    expect(itemChange(original, formFromItem(original))).toEqual({ ok: true, change: null });
    // the same price typed with a thousands comma is the same price
    expect(itemChange(original, { ...formFromItem(original), price: "2,800" })).toEqual({ ok: true, change: null });
  });

  it("sends only what differs", () => {
    expect(itemChange(original, { ...formFromItem(original), price: "3000" })).toEqual({ ok: true, change: { priceCents: 300_000 } });
    expect(itemChange(original, { ...formFromItem(original), name: " Track suit set " })).toEqual({ ok: true, change: { name: "Track suit set" } });
    expect(itemChange(original, { ...formFromItem(original), size: "" })).toEqual({ ok: true, change: { sizeLabel: null } });
  });

  it("sends who it is for together with its year group, so the API can check the pair", () => {
    expect(itemChange(original, { ...formFromItem(original), appliesTo: "form_level", year: "5" })).toEqual({ ok: true, change: { appliesTo: "form_level", formLevel: 5 } });
    const forYear4 = item({ applies_to: "form_level", form_level: 4 });
    expect(itemChange(forYear4, { ...formFromItem(forYear4), year: "5" })).toEqual({ ok: true, change: { appliesTo: "form_level", formLevel: 5 } });
    expect(itemChange(forYear4, { ...formFromItem(forYear4), appliesTo: "all" })).toEqual({ ok: true, change: { appliesTo: "all", formLevel: null } });
  });

  it("refuses a form with a problem, in the same words as a new item", () => {
    expect(itemChange(original, { ...formFromItem(original), price: "" })).toEqual({ ok: false, errors: { price: "Enter the price in shillings." } });
  });
});

// ---------------------------------------------------------------- an item names a level as well as a year number (migration 189)

/** The year groups of a school with Playgroup, PP1, PP2, Grade 1 (all year 1 or 2) and a Form 1 class, as the Add item form offers them. */
const NURSERY_AND_FORMS: YearGroup[] = [
  { key: "primary:1", level: "primary", year: 1 }, { key: "secondary:1", level: "secondary", year: 1 }, { key: "playgroup:1", level: "playgroup", year: 1 },
  { key: "pre_primary:1", level: "pre_primary", year: 1 }, { key: "pre_primary:2", level: "pre_primary", year: 2 },
];

describe("who an item is for, by year group", () => {
  it("names the year group when the item names a level, and the number (every level) when it does not", () => {
    expect(itemAudience(item({ applies_to: "form_level", form_level: 1, education_level: "primary" }), NURSERY_AND_FORMS)).toBe("Grade 1 only");
    expect(itemAudience(item({ applies_to: "form_level", form_level: 1, education_level: "playgroup" }), NURSERY_AND_FORMS)).toBe("Playgroup only");
    expect(itemAudience(item({ applies_to: "form_level", form_level: 1, education_level: null }), NURSERY_AND_FORMS)).toBe("Playgroup / PP1 / Grade 1 / Form 1 only");
    expect(itemAudience(item({ applies_to: "form_level", form_level: 1 }), NURSERY_AND_FORMS)).toBe("Playgroup / PP1 / Grade 1 / Form 1 only");
  });

  it("lists items of one name and size youngest year group first: every learner, then the year groups, then an item that names only a number", () => {
    const all = item({ id: "all", name: "Jersey" });
    const number1 = item({ id: "n1", name: "Jersey", applies_to: "form_level", form_level: 1 });
    const form1 = item({ id: "f1", name: "Jersey", applies_to: "form_level", form_level: 1, education_level: "secondary" });
    const grade1 = item({ id: "g1", name: "Jersey", applies_to: "form_level", form_level: 1, education_level: "primary" });
    const pp2 = item({ id: "pp2", name: "Jersey", applies_to: "form_level", form_level: 2, education_level: "pre_primary" });
    const playgroup = item({ id: "pg", name: "Jersey", applies_to: "form_level", form_level: 1, education_level: "playgroup" });
    expect(sortItems([form1, number1, grade1, all, pp2, playgroup]).map((i) => i.id)).toEqual(["all", "pg", "pp2", "g1", "f1", "n1"]);
  });
});

describe("a new item for one year group", () => {
  it("reads the year group picked: a level and year, or a bare number for every class at that year number", () => {
    expect(newItemInput(form({ appliesTo: "form_level", year: "primary:1" }))).toMatchObject({
      ok: true, input: { appliesTo: "form_level", formLevel: 1, educationLevel: "primary" },
    });
    // a bare number names no level: nothing about a level is sent
    const bare = newItemInput(form({ appliesTo: "form_level", year: "1" }));
    expect(bare).toMatchObject({ ok: true, input: { appliesTo: "form_level", formLevel: 1 } });
    expect(bare.ok && "educationLevel" in bare.input).toBe(false);
    // a year the level does not take is not a year group
    expect(newItemInput(form({ appliesTo: "form_level", year: "playgroup:2" }))).toMatchObject({ ok: false, errors: { year: "Pick which year group this is for." } });
  });

  it("makes one item per year group ticked, youngest first, each with the same name, size and price", () => {
    const made = newItemInputs(form({ appliesTo: "form_level" }), ["secondary:1", "primary:1", "playgroup:1", "pre_primary:2"]);
    expect(made.ok).toBe(true);
    expect(made.ok ? made.inputs.map((i) => [i.educationLevel, i.formLevel, i.name, i.sizeLabel, i.priceCents]) : []).toEqual([
      ["playgroup", 1, "Track suit", "32-34", 280_000],
      ["pre_primary", 2, "Track suit", "32-34", 280_000],
      ["primary", 1, "Track suit", "32-34", 280_000],
      ["secondary", 1, "Track suit", "32-34", 280_000],
    ]);
    // the same year group ticked twice is one item
    expect(newItemInputs(form({ appliesTo: "form_level" }), ["primary:1", "primary:1"])).toMatchObject({ ok: true, inputs: [{ educationLevel: "primary" }] });
  });

  it("makes one item when it is for every learner, whatever was ticked before", () => {
    expect(newItemInputs(form(), ["primary:1", "secondary:1"])).toEqual({ ok: true, inputs: [{ name: "Track suit", sizeLabel: "32-34", priceCents: 280_000, appliesTo: "all", formLevel: null }] });
  });

  it("says once what is wrong, together with no year group ticked", () => {
    expect(newItemInputs(form({ appliesTo: "form_level" }), [])).toEqual({ ok: false, errors: { year: "Pick which year group this is for." } });
    expect(newItemInputs(form({ appliesTo: "form_level", name: "", price: "" }), ["primary:1", "bogus"])).toEqual({
      ok: false, errors: { name: "Give the item a name.", price: "Enter the price in shillings.", year: "Pick which year group this is for." },
    });
    expect(newItemInputs(form({ appliesTo: "form_level", price: "0" }), ["primary:1"])).toMatchObject({ ok: false, errors: { price: "The price must be more than 0." } });
  });

  it("offers the same tick list as the fee form: every year group by its own name", () => {
    expect(yearChoices(NURSERY_AND_FORMS).map((c) => c.label)).toEqual(["Playgroup", "PP1", "PP2", "Grade 1", "Form 1"]);
  });
});

describe("adding several items, one per year group", () => {
  const inputs = () => {
    const made = newItemInputs(form({ appliesTo: "form_level" }), ["playgroup:1", "primary:1", "pre_primary:2"]);
    if (!made.ok) throw new Error("form should be valid");
    return made.inputs;
  };
  const messageOf = (e: unknown) => (e as Error).message;

  it("adds them one after another and says so in the school's words", async () => {
    const seen: string[] = [];
    const outcome = await createEach(inputs(), async (i) => { seen.push(`${i.educationLevel}:${i.formLevel}`); }, messageOf);
    expect(seen).toEqual(["playgroup:1", "pre_primary:2", "primary:1"]);
    expect(outcome.failed).toEqual([]);
    expect(addedItemsMessage(outcome.added, NURSERY_AND_FORMS)).toBe("Track suit (32-34) added to the price list for Playgroup, PP2 and Grade 1.");
  });

  it("says plainly when only one year group or none was named", () => {
    expect(addedItemsMessage([{ name: "Tie", sizeLabel: null, priceCents: 50_000, appliesTo: "all", formLevel: null }], NURSERY_AND_FORMS)).toBe("Tie added to the price list.");
    expect(addedItemsMessage(inputs().slice(0, 1), NURSERY_AND_FORMS)).toBe("Track suit (32-34) added to the price list.");
  });

  it("keeps the ones that went in, and names which did not and why", async () => {
    const outcome = await createEach(inputs(), async (i) => { if (i.educationLevel === "primary") throw new Error("That item and size is already on the price list for the same learners."); }, messageOf);
    expect(outcome.added.map((i) => i.educationLevel)).toEqual(["playgroup", "pre_primary"]);
    expect(outcome.failed.map((f) => [f.input.educationLevel, f.input.formLevel])).toEqual([["primary", 1]]);
    expect(partlyAddedItemsMessage(outcome, NURSERY_AND_FORMS)).toBe(
      "Added for Playgroup and PP2. Could not add it for Grade 1: That item and size is already on the price list for the same learners. Those are still ticked: fix the problem and add again.",
    );
  });

  it("names the year groups when none went in", async () => {
    const outcome = await createEach(inputs().slice(0, 2), async () => { throw new Error("Not allowed"); }, messageOf);
    expect(outcome.added).toEqual([]);
    expect(partlyAddedItemsMessage(outcome, NURSERY_AND_FORMS)).toBe("Could not add the item for Playgroup and PP2: Not allowed");
  });
});

describe("changing an item that names a level", () => {
  const grade4 = item({ id: "g4", name: "Jersey", size_label: "M", applies_to: "form_level", form_level: 4, education_level: "primary" });
  const legacy = item({ id: "l4", name: "Jersey", size_label: "M", applies_to: "form_level", form_level: 4 });

  it("starts from the item's own year group, and changes nothing when nothing is edited", () => {
    expect(formFromItem(grade4)).toMatchObject({ appliesTo: "form_level", year: "primary:4" });
    expect(itemChange(grade4, formFromItem(grade4))).toEqual({ ok: true, change: null });
    // an item with no level starts from "every class at that year number" and saving it untouched changes nothing
    expect(formFromItem(legacy)).toMatchObject({ year: "4" });
    expect(itemChange(legacy, formFromItem(legacy))).toEqual({ ok: true, change: null });
  });

  it("sends the level with the year when the year group changes, and null when the level is taken off", () => {
    expect(itemChange(grade4, { ...formFromItem(grade4), year: "primary:5" })).toEqual({ ok: true, change: { appliesTo: "form_level", formLevel: 5, educationLevel: "primary" } });
    // the same year number at another level is another year group
    expect(itemChange(grade4, { ...formFromItem(grade4), year: "secondary:4" })).toEqual({ ok: true, change: { appliesTo: "form_level", formLevel: 4, educationLevel: "secondary" } });
    // "every class at year 4" for an item that named a level: the level goes, said as null
    expect(itemChange(grade4, { ...formFromItem(grade4), year: "4" })).toEqual({ ok: true, change: { appliesTo: "form_level", formLevel: 4, educationLevel: null } });
    expect(itemChange(grade4, { ...formFromItem(grade4), appliesTo: "all" })).toEqual({ ok: true, change: { appliesTo: "all", formLevel: null, educationLevel: null } });
    // an item that named none and still names none sends none; one that now names a level sends it
    expect(itemChange(legacy, { ...formFromItem(legacy), year: "primary:4" })).toEqual({ ok: true, change: { appliesTo: "form_level", formLevel: 4, educationLevel: "primary" } });
    expect(itemChange(legacy, { ...formFromItem(legacy), year: "5" })).toEqual({ ok: true, change: { appliesTo: "form_level", formLevel: 5 } });
  });

  it("does not send who it is for when only the price changed", () => {
    expect(itemChange(grade4, { ...formFromItem(grade4), price: "3000" })).toEqual({ ok: true, change: { priceCents: 300_000 } });
  });
});
