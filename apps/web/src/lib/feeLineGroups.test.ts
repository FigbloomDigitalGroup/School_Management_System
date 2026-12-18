import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { formatMoney } from "@figbloom/shared";
import { FeeLineList, type FeeLineItem } from "../components/FeeLineList";
import { OTHER_HEADING, feeLinesView, groupFeeLines, hasHeadings } from "./feeLineGroups";

let seq = 0;
const line = (name: string, shillings: number, category_name?: string | null, category_order?: number): FeeLineItem => {
  seq += 1;
  return { id: `l${seq}`, name, amount_cents: shillings * 100, ...(category_name === undefined ? {} : { category_name }), ...(category_order === undefined ? {} : { category_order }) };
};
const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");

// The Lite View new comer from docs/handoffs/FEE-STRUCTURE-DESIGN.md: required fees 16,500 + admission 1,000 + interview 500, Karate 1,500.
const sheet = [
  line("Maintenance", 500, "Compulsory", 10),
  line("Assessment book", 500, "Compulsory", 10),
  line("School fees", 12_500, "Compulsory", 10),
  line("Karate", 1_500, "Optional", 20),
  line("Admission", 1_000, "New comers", 5),
  line("Diary", 500, null, 0),
];

describe("grouping invoice lines under their heading", () => {
  it("makes one group per heading in heading order, 'Other' last, each with its subtotal", () => {
    const groups = groupFeeLines(sheet);
    expect(groups.map((g) => [g.title, g.subtotalCents / 100, g.lines.map((l) => l.name)])).toEqual([
      ["New comers", 1_000, ["Admission"]],
      ["Compulsory", 13_500, ["Maintenance", "Assessment book", "School fees"]],
      ["Optional", 1_500, ["Karate"]],
      [OTHER_HEADING, 500, ["Diary"]],
    ]);
    expect(groups.at(-1)!.isOther).toBe(true);
    // the subtotals add up to the lines: nothing is lost or counted twice
    expect(groups.reduce((a, g) => a + g.subtotalCents, 0)).toBe(sheet.reduce((a, l) => a + l.amount_cents, 0));
  });

  it("puts 'Other' last even when the lines without a heading come first and carry a low order", () => {
    const groups = groupFeeLines([line("Diary", 500, null, 0), line("Fees", 1000, "Compulsory", 3)]);
    expect(groups.map((g) => g.title)).toEqual(["Compulsory", OTHER_HEADING]);
  });

  it("reads a blank, null or missing heading as no heading", () => {
    const groups = groupFeeLines([line("A", 1, null), line("B", 2, "   "), line("C", 3), line("D", 4, "Fees", 1)]);
    expect(groups.map((g) => [g.title, g.lines.map((l) => l.name)])).toEqual([["Fees", ["D"]], ["Other", ["A", "B", "C"]]]);
  });

  it("keeps two headings that share a name apart when their order differs, and orders equal orders by name", () => {
    const groups = groupFeeLines([line("A", 1, "Zed", 1), line("B", 2, "Alpha", 1), line("C", 3, "Zed", 2)]);
    expect(groups.map((g) => g.title)).toEqual(["Alpha", "Zed", "Zed"]);
    expect(groups.map((g) => g.subtotalCents)).toEqual([200, 100, 300]);
  });

  it("is empty for no lines, and a plain list when no line has a heading", () => {
    expect(groupFeeLines([])).toEqual([]);
    const plain = [line("Tuition", 40_000), line("Boarding", 5_000, null)];
    expect(hasHeadings(plain)).toBe(false);
    expect(feeLinesView(plain)).toEqual({ grouped: false, groups: [] });
    expect(feeLinesView(sheet).grouped).toBe(true);
  });
});

describe("FeeLineList", () => {
  const money = (shillings: number) => formatMoney(shillings * 100, "KE");

  it("draws each heading with its lines and subtotal, and 'Other' last", () => {
    const out = text(renderToStaticMarkup(createElement(FeeLineList, { lines: sheet, country: "KE" })));
    const at = (s: string) => out.indexOf(s);
    expect(at("New comers")).toBeGreaterThanOrEqual(0);
    expect(at("New comers")).toBeLessThan(at("Compulsory"));
    expect(at("Compulsory")).toBeLessThan(at("Optional"));
    expect(at("Optional")).toBeLessThan(at("Other"));
    expect(out).toContain(`Subtotal, Compulsory ${money(13_500)}`);
    expect(out).toContain(`Subtotal, Other ${money(500)}`);
    expect(out).toContain(`School fees ${money(12_500)}`);
  });

  it("draws the plain list, with no heading or subtotal, when no line has a heading", () => {
    const out = text(renderToStaticMarkup(createElement(FeeLineList, { lines: [line("Tuition", 40_000), line("Boarding", 5_000)], country: "KE" })));
    expect(out).toContain(`Tuition ${money(40_000)}`);
    expect(out).toContain(`Boarding ${money(5_000)}`);
    expect(out).not.toMatch(/Subtotal|Other/);
  });

  it("draws nothing for no lines", () => {
    expect(renderToStaticMarkup(createElement(FeeLineList, { lines: [], country: "KE" }))).toBe("");
  });
});
