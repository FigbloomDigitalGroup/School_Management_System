import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { ReportLibrary } from "../components/report/ReportLibrary";
import { REPORT_GROUPS, filterReportEntries, groupReportEntries, type ReportEntry } from "../components/report/reportCatalog";
import { reportEntries as existingEntries } from "../api/pages/reports-existing.pages";

const e = (path: string, title: string, group: ReportEntry["group"]): ReportEntry => ({ path, title, blurb: `${title} blurb`, group });

describe("groupReportEntries", () => {
  it("lists the groups in their fixed order, each group's reports by title, and drops empty groups", () => {
    const groups = groupReportEntries([
      e("admin/z", "Zebra", "Attendance"),
      e("admin/b", "Balances", "Finance"),
      e("admin/a", "Arrears", "Finance"),
    ]);
    expect(groups.map((g) => g.group)).toEqual(["Finance", "Attendance"]);
    expect(groups[0]!.entries.map((x) => x.title)).toEqual(["Arrears", "Balances"]);
  });

  it("shows a path that two slices both list once", () => {
    const groups = groupReportEntries([e("admin/a", "First", "Finance"), e("admin/a", "Second", "Finance")]);
    expect(groups[0]!.entries).toHaveLength(1);
    expect(groups[0]!.entries[0]!.title).toBe("First");
  });

  it("is empty for no reports", () => {
    expect(groupReportEntries([])).toEqual([]);
  });
});

describe("the reports that were already there", () => {
  it("are all in a known group, each with a unique address under admin/", () => {
    const paths = existingEntries.map((x) => x.path);
    expect(new Set(paths).size).toBe(paths.length);
    for (const x of existingEntries) {
      expect(REPORT_GROUPS).toContain(x.group);
      expect(x.path.startsWith("admin/")).toBe(true);
      expect(x.title.length).toBeGreaterThan(0);
      expect(x.blurb.length).toBeGreaterThan(0);
    }
  });
});

describe("ReportLibrary", () => {
  const html = (entries: ReportEntry[]) =>
    renderToStaticMarkup(createElement(MemoryRouter, null, createElement(ReportLibrary, { entries, slug: "kijani" })));

  it("links every report under the school's address", () => {
    const out = html([e("admin/fee-balances", "Fee balances", "Finance")]);
    expect(out).toContain('href="/s/kijani/admin/fee-balances"');
    expect(out).toContain("Fee balances blurb");
    expect(out).toContain("FINANCE");
  });

  it("draws nothing when there are no reports", () => {
    expect(html([])).toBe("");
  });

  it("has a labelled search and a choice of area, each area with its count", () => {
    const out = html([e("admin/a", "Arrears", "Finance"), e("admin/b", "Balances", "Finance"), e("admin/z", "Absentees", "Attendance")]);
    expect(out).toContain("Find a report");
    expect(out).toContain('type="search"');
    expect(out).toMatch(/All areas<span[^>]*>3</);
    expect(out).toMatch(/Finance<span[^>]*>2</);
    expect(out).toMatch(/Attendance<span[^>]*>1</);
    expect(out).toContain('aria-pressed="true"');
    expect(out).toContain("3 reports");
  });
});

describe("filterReportEntries", () => {
  const list = [
    { path: "admin/fee-balances", title: "Fee balances", blurb: "Who owes what for a term, by class.", group: "Finance" as const },
    { path: "admin/absentees", title: "Daily absentee list", blurb: "Who was absent, late or excused on a day.", group: "Attendance" as const },
    { path: "admin/class-list", title: "Class lists", blurb: "Who is in each class.", group: "People and operations" as const },
  ];

  it("keeps every report for an empty search and every area", () => {
    expect(filterReportEntries(list, "")).toHaveLength(3);
    expect(filterReportEntries(list, "   ")).toHaveLength(3);
  });

  it("finds a word in the title, the line or the area, in any case", () => {
    expect(filterReportEntries(list, "ABSENT").map((x) => x.title)).toEqual(["Daily absentee list"]);
    expect(filterReportEntries(list, "owes").map((x) => x.title)).toEqual(["Fee balances"]);
    expect(filterReportEntries(list, "finance").map((x) => x.title)).toEqual(["Fee balances"]);
  });

  it("needs every word typed, in any order", () => {
    expect(filterReportEntries(list, "class fee").map((x) => x.title)).toEqual(["Fee balances"]);
    expect(filterReportEntries(list, "class").map((x) => x.title)).toEqual(["Fee balances", "Class lists"]);
    expect(filterReportEntries(list, "class nothing")).toEqual([]);
  });

  it("keeps one area when one is chosen", () => {
    expect(filterReportEntries(list, "", "Attendance").map((x) => x.title)).toEqual(["Daily absentee list"]);
    expect(filterReportEntries(list, "class", "People and operations").map((x) => x.title)).toEqual(["Class lists"]);
  });
});
