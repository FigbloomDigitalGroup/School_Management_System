import { describe, expect, it } from "vitest";
import { ADMIN_AREA_PAGES, ADMIN_PAGE_AREA, NAV, PAGE_ABOUT } from "@figbloom/shared";
import { pages } from "../../api/pages/expenses.pages";

/** What the API build registers for Expenses (apps/api/docs/EXPENSES.md). */
describe("Expenses on the API build", () => {
  it("registers one page for administrators, with a menu entry of its own, and none for anyone else", () => {
    expect(pages.admin!.map((p) => [p.path, p.menu, p.inMenu])).toEqual([["admin/expenses", undefined, undefined]]);
    expect(pages.admin![0]!.element).toBeTruthy();
    for (const portal of ["parent", "student", "teacher", "staff"] as const) expect(pages[portal] ?? [], portal).toEqual([]);
  });

  it("stands under Finance after Fees, and is opened by the Fees area", () => {
    const finance = NAV.school_admin.filter((n) => n.group === "Finance").map((n) => n.to);
    expect(finance.indexOf("admin/expenses")).toBe(finance.indexOf("admin/fees") + 1);
    expect(ADMIN_PAGE_AREA["admin/expenses"]).toBe("fees");
    expect(ADMIN_AREA_PAGES.fees).toContainEqual({ to: "admin/expenses", label: "Expenses" });
    expect(PAGE_ABOUT["admin/expenses"]).toBeTruthy();
  });

  it("is in nobody else's menu", () => {
    const others = Object.entries(NAV).filter(([role]) => role !== "school_admin");
    expect(others.length).toBeGreaterThan(4);
    for (const [role, items] of others) expect(items.some((n) => n.to.includes("expenses")), role).toBe(false);
  });
});
