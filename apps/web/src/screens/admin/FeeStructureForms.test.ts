import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ApiFee, ApiFeeCategory, YearGroup } from "@figbloom/shared";
import { FeeFormModal, HeadingsModal, YearGroupPicker } from "./FeeStructureForms";
import { yearChoices, type SheetTerm } from "./FeeStructureView";

const terms: SheetTerm[] = [{ id: "t1", label: "Term 1" }, { id: "t2", label: "Term 2" }, { id: "t3", label: "Term 3" }];
const groups: YearGroup[] = [{ key: "primary:4", level: "primary", year: 4 }, { key: "primary:5", level: "primary", year: 5 }];
const heading = (id: string, name: string, sort_order: number, active = true, fee_count = 0): ApiFeeCategory => ({
  id, name, sort_order, active, fee_count, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
});
const categories = [heading("cat-c", "Compulsory", 10, true, 3), heading("cat-o", "Optional", 20), heading("cat-x", "Retired", 30, false)];
const fee = (over: Partial<ApiFee> = {}): ApiFee => ({
  id: "f1", name: "Maintenance", category_id: "cat-c", category_name: "Compulsory", category_order: 10, frequency: "year", new_learners_only: false, optional: false,
  source: "fixed", unit_period: "term", unit_count: 1, applies_to: "all", form_level: null, active: true, archived_at: null, choices_count: 0,
  items: [{ id: "i1", term_id: "t1", amount_minor: 50000 }], created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", ...over,
});
const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");

const form = (over: Partial<Parameters<typeof FeeFormModal>[0]> = {}) =>
  renderToStaticMarkup(createElement(FeeFormModal, {
    tenantId: "t", fee: null, presetCategoryId: null, terms, yearName: "2027", categories, groups, onClose: () => {}, onSaved: () => {}, onAdded: () => {}, ...over,
  }));
/** The checkbox <input> written just before a label's words. */
const checkboxBefore = (markup: string, label: string) => new RegExp(`<input[^>]*type="checkbox"[^>]*>(?=<span[^>]*>${label})`).exec(markup)?.[0] ?? "";

describe("the fee form", () => {
  it("adds a fee: a box for each term of the year, blank, with the options for how often and who pays", () => {
    const out = form();
    expect(text(out)).toContain("Add a fee");
    expect(text(out)).toContain("Amount per term, 2027");
    for (const t of ["Term 1", "Term 2", "Term 3"]) expect(out).toContain(`aria-label="Amount for ${t}"`);
    expect(out.match(/placeholder="Not billed"/g)).toHaveLength(3);
    for (const word of ["Every term", "Once a year", "Every learner", "Boarders only", "Day scholars only", "One year group"]) expect(out).toContain(`>${word}</option>`);
    expect(text(out)).toContain("Whole shillings, no cents.");
    // nothing is typed yet, so there is nothing to copy into the other terms
    expect(text(out)).not.toMatch(/in every term$/);
    expect(out).not.toContain('id="fee-year"');
  });

  it("offers the headings in use, none for a fee that has none, and starts under the heading it was opened from", () => {
    const out = form({ presetCategoryId: "cat-o" });
    expect(out).toContain(">No heading (Other)</option>");
    expect(out).toContain(">Compulsory</option>");
    expect(out).toContain('<option value="cat-o" selected="">Optional</option>');
    expect(out).not.toContain("Retired");
  });

  it("keeps a fee's own heading on offer even when it is not in use, so editing never moves it silently", () => {
    expect(form({ fee: fee({ category_id: "cat-x", category_name: "Retired" }) })).toContain('<option value="cat-x" selected="">Retired (not in use)</option>');
  });

  it("edits a fee: its name and amounts filled in, a shortcut for the same amount in every term, and the once-a-year advice", () => {
    const out = form({ fee: fee() });
    expect(text(out)).toContain("Edit Maintenance");
    expect(out).toContain('value="Maintenance"');
    expect(out).toContain('value="500"');
    expect(text(out)).toContain("Use 500 in every term");
    expect(text(out)).toContain("fill every term so a learner who joins later is still charged");
    expect(text(out)).toContain("A new name or a different Who pays applies to every term of this fee.");
  });

  it("gives no once-a-year advice for a fee billed every term", () => {
    expect(text(form({ fee: fee({ frequency: "term" }) }))).not.toContain("fill every term");
  });

  it("shows the year group, as the school names it, for a fee aimed at one", () => {
    const out = form({ fee: fee({ applies_to: "form_level", form_level: 5, education_level: "primary" }) });
    expect(out).toContain('id="fee-year"');
    expect(out).toContain('<option value="primary:5" selected="">Grade 5</option>');
    expect(out).toContain('<option value="primary:4">Grade 4</option>');
    // changing a fee keeps the single select: the ticks are for adding
    expect(out).not.toContain('id="fee-years-note"');
  });

  it("shows a fee that names no level as 'every class at that year number', selected, so saving it untouched changes nothing", () => {
    const out = form({ fee: fee({ applies_to: "form_level", form_level: 5 }) });
    expect(out).toContain('<option value="5" selected="">Every class at year 5 (Grade 5)</option>');
    expect(out).toContain('<option value="primary:5">Grade 5</option>');
  });

  it("ticks optional and new comers only as the fee has them, and does not let a transport or activity fee be made optional", () => {
    const ticked = form({ fee: fee({ optional: true, new_learners_only: true }) });
    expect(checkboxBefore(ticked, "Optional")).toContain('checked=""');
    expect(checkboxBefore(ticked, "New comers only")).toContain('checked=""');
    expect(checkboxBefore(form({ fee: fee() }), "Optional")).not.toContain('checked=""');
    expect(checkboxBefore(form({ fee: fee({ source: "transport" }) }), "Optional")).toContain('disabled=""');
    expect(checkboxBefore(form({ fee: fee() }), "Optional")).not.toContain('disabled=""');
  });

  it("says what a year with no terms means, rather than showing no boxes", () => {
    expect(text(form({ terms: [] }))).toContain("This academic year has no terms yet. Set them up under School settings first.");
  });
});

describe("the headings window", () => {
  const draw = (list: ApiFeeCategory[]) => renderToStaticMarkup(createElement(HeadingsModal, { tenantId: "t", categories: list, onChanged: () => {}, onClose: () => {} }));

  it("lists every heading in order, with how many fees are under it, and whether it can be stopped or used again", () => {
    const out = draw([categories[2]!, categories[1]!, categories[0]!]);
    expect(out.indexOf('aria-label="Name of Compulsory"')).toBeLessThan(out.indexOf('aria-label="Name of Optional"'));
    expect(out.indexOf('aria-label="Name of Optional"')).toBeLessThan(out.indexOf('aria-label="Name of Retired"'));
    expect(text(out)).toContain("3 fees");
    expect(text(out)).toContain("0 fees");
    expect(text(out)).toContain("Stop using");
    expect(text(out)).toContain("Use again");
  });

  it("cannot move the first heading up or the last down", () => {
    const out = draw(categories);
    const button = (label: string) => new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`).exec(out)![0];
    expect(button("Move Compulsory up")).toContain('disabled=""');
    expect(button("Move Compulsory down")).not.toContain('disabled=""');
    expect(button("Move Retired down")).toContain('disabled=""');
    expect(button("Move Optional up")).not.toContain('disabled=""');
  });

  it("says where fees with no heading go when there are none, and asks for a first one", () => {
    const out = text(draw([]));
    expect(out).toContain("No headings yet.");
    expect(out).toContain("Fees with no heading are shown under “Other”.");
    expect(out).toContain("New heading");
  });
});

describe("the fee form for transport", () => {
  const transportFee = (over: Partial<ApiFee> = {}) => fee({
    id: "f-bus", name: "Transport", category_id: null, category_name: null, frequency: "term", source: "transport", unit_period: "month", unit_count: 3,
    items: [{ id: "i1", term_id: "t1", amount_minor: 0 }, { id: "i2", term_id: "t2", amount_minor: 0 }], ...over,
  });

  it("offers Transport as a kind of fee when adding, next to a fee with an amount", () => {
    const out = form();
    expect(out).toContain('id="fee-kind"');
    expect(out).toContain(">A fee with an amount</option>");
    expect(out).toContain(">Transport (priced by route band)</option>");
    // a fixed fee is still the starting point: boxes for amounts, no terms to tick
    expect(out).toContain('aria-label="Amount for Term 1"');
    expect(out).not.toContain("Billed in Term 1");
  });

  it("edits a transport fee with the terms to tick and the unit, no amount boxes, and Optional switched off", () => {
    const out = form({ fee: transportFee() });
    expect(text(out)).toContain("Edit Transport");
    expect(out).not.toContain('id="fee-kind"');
    expect(out).not.toContain('aria-label="Amount for Term 1"');
    expect(text(out)).toContain("Billed in, 2027");
    expect(out).toMatch(/aria-label="Billed in Term 1"[^>]*checked|checked[^>]*aria-label="Billed in Term 1"/);
    expect(out).not.toMatch(/aria-label="Billed in Term 3"[^>]*checked|checked[^>]*aria-label="Billed in Term 3"/);
    expect(out).toContain('id="fee-unit-count"');
    expect(out).toContain('value="3"');
    expect(text(out)).toContain("No amount is typed here.");
    expect(text(out)).toContain("A rider with no priced stop blocks billing");
    expect(checkboxBefore(out, "Optional")).toContain("disabled");
  });

  it("asks for months only when the price covers a number of months", () => {
    expect(form({ fee: transportFee({ unit_period: "term", unit_count: 1 }) })).not.toContain('id="fee-unit-count"');
  });
});

describe("the fee form for an activity", () => {
  const activityFee = (over: Partial<ApiFee> = {}) => fee({
    id: "f-act", name: "Activity fee", category_id: null, category_name: null, frequency: "term", source: "activity",
    items: [{ id: "i1", term_id: "t1", amount_minor: 150000 }, { id: "i2", term_id: "t2", amount_minor: 150000 }], ...over,
  });
  const note = "Members of an activity linked to this fee are billed the activity's own price, or this amount if the activity has none. Link activities on the Activities page.";

  it("offers Activity as a third kind of fee when adding, and says nothing about activities until a fee is one", () => {
    const out = form();
    expect(out).toContain('id="fee-kind"');
    for (const label of ["A fee with an amount", "Transport (priced by route band)", "Activity (billed to its members)"]) expect(out).toContain(`>${label}</option>`);
    expect(out).not.toContain('id="fee-activity-note"');
    expect(text(out)).not.toContain("Link activities on the Activities page.");
  });

  it("edits an activity fee with an amount box per term like a fixed fee (not the transport ticks), the one-line note, and Optional switched off", () => {
    const out = form({ fee: activityFee() });
    expect(text(out)).toContain("Edit Activity fee");
    expect(out).not.toContain('id="fee-kind"');
    expect(text(out)).toContain("Amount per term, 2027");
    for (const t of ["Term 1", "Term 2", "Term 3"]) expect(out).toContain(`aria-label="Amount for ${t}"`);
    expect(out).toContain('value="1500"');
    expect(out).not.toContain("Billed in Term 1");
    expect(out).not.toContain('id="fee-unit-count"');
    expect(text(out)).toContain(note);
    expect(out.match(/id="fee-activity-note"/g)).toHaveLength(1);
    expect(checkboxBefore(out, "Optional")).toContain('disabled=""');
    expect(checkboxBefore(out, "Optional")).not.toContain('checked=""');
  });

  it("gives the note to no other kind of fee", () => {
    expect(text(form({ fee: fee() }))).not.toContain("Link activities on the Activities page.");
    expect(text(form({ fee: fee({ source: "transport" }) }))).not.toContain("Link activities on the Activities page.");
  });
});

describe("the year groups ticked when adding a fee", () => {
  const SCHOOL: YearGroup[] = [
    { key: "playgroup:1", level: "playgroup", year: 1 }, { key: "pre_primary:1", level: "pre_primary", year: 1 }, { key: "primary:1", level: "primary", year: 1 }, { key: "secondary:1", level: "secondary", year: 1 },
  ];
  const picker = (ticked: string[], over: Partial<Parameters<typeof YearGroupPicker>[0]> = {}) =>
    renderToStaticMarkup(createElement(YearGroupPicker, { choices: yearChoices(SCHOOL), ticked, onChange: () => {}, ...over }));
  const box = (out: string, label: string) => new RegExp(`<input[^>]*type="checkbox"[^>]*>(?=${label}</label>)`).exec(out)?.[0] ?? "";

  it("lists every year group by its own name, so Grade 1 is not one box with Playgroup, PP1 and Form 1", () => {
    const out = picker([]);
    expect(text(out)).toContain("Year groups");
    for (const label of ["Playgroup", "PP1", "Grade 1", "Form 1"]) expect(box(out, label), label).toContain('type="checkbox"');
    expect(out.match(/type="checkbox"/g)).toHaveLength(4);
    expect(out).not.toContain("<select");
    expect(text(out)).toContain("Tick all");
    expect(text(out)).toContain("Each one gets its own fee that reaches that year group only.");
  });

  it("shows which are ticked, and says how many fees that makes", () => {
    const out = picker(["primary:1", "playgroup:1"]);
    expect(box(out, "Grade 1")).toContain('checked=""');
    expect(box(out, "Playgroup")).toContain('checked=""');
    expect(box(out, "PP1")).not.toContain('checked=""');
    expect(text(out)).toContain("2 year groups ticked: each gets its own fee with this name and these amounts");
  });

  it("words the notes for what is being added: the Uniform prices form says item, price and size, not fee and amounts", () => {
    const notes = { none: "Tick every year group this item is sold to.", many: (n: number) => `${n} year groups ticked: each gets its own item.` };
    expect(text(picker([], { notes }))).toContain("Tick every year group this item is sold to.");
    expect(text(picker([], { notes }))).not.toContain("fee");
    expect(text(picker(["primary:1", "playgroup:1"], { notes }))).toContain("2 year groups ticked: each gets its own item.");
  });

  it("offers Clear all once every year group is ticked", () => {
    const out = picker(yearChoices(SCHOOL).map((c) => c.value));
    expect(text(out)).toContain("Clear all");
    expect(text(out)).not.toContain("Tick all");
  });

  it("says what is wrong when nothing is ticked, and that there are no classes when the school has none", () => {
    expect(text(picker([], { error: "Pick which year group pays this fee." }))).toContain("Pick which year group pays this fee.");
    const none = text(picker([], { choices: [] }));
    expect(none).toContain("No classes yet.");
    expect(none).not.toContain("Tick all");
  });
});
