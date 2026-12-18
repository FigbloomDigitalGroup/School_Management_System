import { describe, expect, it } from "vitest";
import type { ApiUniformItem, YearGroup } from "@figbloom/shared";
import {
  PRICE_LIST_NOTE, UNIFORM_INVOICE_NOTE, emptyItemForm, filterItems, formFromItem, itemAudience, itemChange, itemLabel, listSummary, newItemInput, sortItems,
  splitByActive, type ItemForm,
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
