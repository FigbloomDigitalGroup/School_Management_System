import { describe, expect, it } from "vitest";
import { pages } from "../../api/pages/uniform.pages";

/** What the API build registers for Uniform (docs/handoffs/FEE-STRUCTURE-DESIGN.md, slice 4). */
describe("Uniform on the API build", () => {
  it("registers the price list, the report and the orders, gated by the Fees entry and with no menu entry of their own", () => {
    expect(pages.admin!.map((p) => [p.path, p.menu, p.inMenu])).toEqual([
      ["admin/uniform-prices", "admin/fees", false],
      ["admin/uniform-report", "admin/fees", false],
      ["admin/uniform-orders", "admin/fees", false],
    ]);
    expect(pages.parent ?? []).toEqual([]);
    expect(pages.student ?? []).toEqual([]);
    expect(pages.teacher ?? []).toEqual([]);
    expect(pages.staff ?? []).toEqual([]);
  });

  it("has a screen for each address", () => {
    for (const p of pages.admin!) expect(p.element).toBeTruthy();
  });
});
