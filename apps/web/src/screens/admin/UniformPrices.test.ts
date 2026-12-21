import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ApiUniformItem, YearGroup } from "@figbloom/shared";
import { UniformItemModal } from "./UniformPrices";

const SCHOOL: YearGroup[] = [
  { key: "playgroup:1", level: "playgroup", year: 1 }, { key: "pre_primary:1", level: "pre_primary", year: 1 }, { key: "primary:1", level: "primary", year: 1 }, { key: "secondary:1", level: "secondary", year: 1 },
];
const item = (over: Partial<ApiUniformItem> = {}): ApiUniformItem => ({
  id: "u1", name: "Jersey", size_label: "M", price_minor: 90_000, applies_to: "all", form_level: null, active: true,
  created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", ...over,
});
const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");
const modal = (over: Partial<Parameters<typeof UniformItemModal>[0]> = {}) =>
  renderToStaticMarkup(createElement(UniformItemModal, { tenantId: "t", item: null, groups: SCHOOL, onClose: () => {}, onSaved: () => {}, onAdded: () => {}, ...over }));

describe("the uniform item form", () => {
  it("adds an item: who it is for starts at every learner, with no year group to pick until One year group is chosen", () => {
    const out = modal();
    expect(text(out)).toContain("Add an item");
    for (const word of ["Every learner", "One year group"]) expect(out).toContain(`>${word}</option>`);
    expect(out).not.toContain('id="uniform-year"');
    expect(out).not.toContain("Year groups");
  });

  it("changes an item that names a level: its year group is one of the school's own (Playgroup, PP1, Grade 1, Form 1), selected, in a single select", () => {
    const out = modal({ item: item({ applies_to: "form_level", form_level: 1, education_level: "primary" }) });
    expect(text(out)).toContain("Edit Jersey (M)");
    expect(out).toContain('id="uniform-year"');
    for (const [value, label] of [["playgroup:1", "Playgroup"], ["pre_primary:1", "PP1"], ["primary:1", "Grade 1"], ["secondary:1", "Form 1"]]) {
      expect(out, label).toContain(`value="${value}"`);
      expect(out, label).toContain(`>${label}</option>`);
    }
    expect(out).toContain('<option value="primary:1" selected="">Grade 1</option>');
    // no tick list when changing one item, and no "every class at year 1" choice for an item that already names a level
    expect(out).not.toContain("Year groups");
    expect(out).not.toContain("Every class at year");
  });

  it("changes an item made before levels: 'every class at that year number' is its own choice, selected, so saving it untouched changes nothing", () => {
    const out = modal({ item: item({ applies_to: "form_level", form_level: 1 }) });
    expect(out).toContain('<option value="1" selected="">Every class at year 1 (Playgroup / PP1 / Grade 1 / Form 1)</option>');
    expect(out).toContain(">Grade 1</option>");
  });
});
