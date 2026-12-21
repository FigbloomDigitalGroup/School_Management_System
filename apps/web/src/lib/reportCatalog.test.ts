import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { ReportLibrary } from "../components/report/ReportLibrary";
import { REPORT_GROUPS, groupReportEntries, type ReportEntry } from "../components/report/reportCatalog";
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
});
