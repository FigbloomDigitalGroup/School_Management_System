import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReportSheet } from "../components/report/ReportSheet";
import { ReportTable } from "../components/report/ReportTable";
import { printedOnText, reportCsv, reportFileName, reportIsEmpty, reportNoWrapColumns, reportPrintTitle, reportRowCount, reportRowCountText, type ReportSpec } from "./reportOutput";

interface Row { name: string; owed: number; note?: string }

const BOM = String.fromCharCode(0xfeff);

const spec: ReportSpec<Row> = {
  title: "Fee balances",
  subtitle: "Term 2 2026",
  columns: [
    { key: "name", header: "Learner", text: (r) => r.name },
    { key: "owed", header: "Owed (KSh)", align: "right", text: (r) => r.owed.toLocaleString("en-US") },
  ],
  groups: [
    { heading: "Form 1 East", rows: [{ name: "Amina Ochieng", owed: 1200 }, { name: "Brian, Kamau", owed: 0 }], totals: ["2 learners", "1,200"] },
    { heading: "Form 1 West", rows: [{ name: "=cmd|' /C calc'!A0", owed: 300 }], totals: ["1 learner", "300"] },
  ],
  totals: ["3 learners", "1,500"],
  note: "Balances are for the term only.",
};

describe("reportCsv", () => {
  it("puts the group heading in the first column and writes every row once", () => {
    const lines = reportCsv(spec, "Class").split("\r\n");
    expect(lines[0]).toBe(`${BOM}Class,Learner,Owed (KSh)`);
    expect(lines[1]).toBe("Form 1 East,Amina Ochieng,\"1,200\"");
    expect(lines[2]).toBe("Form 1 East,\"Brian, Kamau\",0");
    expect(lines).toHaveLength(5); // the header, three rows, and the empty piece after the last CRLF
  });

  it("defuses a name that would run as a spreadsheet formula", () => {
    expect(reportCsv(spec, "Class")).toContain("'=cmd|' /C calc'!A0");
  });

  it("leaves the totals lines out: a spreadsheet adds its own", () => {
    const csv = reportCsv(spec, "Class");
    expect(csv).not.toContain("2 learners");
    expect(csv).not.toContain("1,500");
  });

  it("has no group column for an ungrouped report", () => {
    const flat: ReportSpec<Row> = { ...spec, groups: [{ rows: [{ name: "Amina", owed: 5 }] }] };
    expect(reportCsv(flat).split("\r\n").slice(0, 2)).toEqual([`${BOM}Learner,Owed (KSh)`, "Amina,5"]);
  });
});

/** A statement: two parts, each with its total, and a line at the end that is neither (Income and expenditure). */
const statement: ReportSpec<Row> = {
  ...spec, totals: undefined, note: undefined,
  groups: [
    { heading: "Income", rows: [{ name: "Fees", owed: 900 }], totals: ["Total income", "900"] },
    { heading: "Spending", rows: [{ name: "Food", owed: 400 }, { name: "Rent", owed: 200 }], totals: ["Total spent", "600"] },
  ],
  closing: ["Left over", "300"],
  notes: ["Left over is not the bank balance.", "Fees are one line."],
};

describe("a statement (a report with a closing line)", () => {
  it("keeps its totals and its last line in the download: they are what it is about", () => {
    expect(reportCsv(statement, "Part").trimEnd().split("\r\n")).toEqual([
      `${BOM}Part,Learner,Owed (KSh)`, "Income,Fees,900", "Income,Total income,900", "Spending,Food,400", "Spending,Rent,200", "Spending,Total spent,600", ",Left over,300",
    ]);
    const flat: ReportSpec<Row> = { ...statement, groups: [{ rows: [{ name: "Fees", owed: 900 }] }] };
    expect(reportCsv(flat).trimEnd().split("\r\n")).toEqual([`${BOM}Learner,Owed (KSh)`, "Fees,900", "Left over,300"]);
  });

  it("ends the screen's table with the line, and the printed sheet with the line and then the notes", () => {
    const screen = renderToStaticMarkup(createElement(ReportTable<Row>, { spec: statement, rowKey: (r) => r.name, empty: { title: "None" } }));
    expect(screen.match(/<table/g)).toHaveLength(1);
    expect(screen.indexOf("Left over")).toBeGreaterThan(screen.indexOf("Total spent"));
    expect(screen).not.toMatch(/\d rows?</); // the lines of a statement are not counted
    expect(screen).not.toContain("bank balance");
    const sheet = renderToStaticMarkup(createElement(ReportSheet<Row>, { spec: statement, schoolName: "S", printedOn: "d" }));
    const order = ["Total spent", "Left over", "Left over is not the bank balance.", "Fees are one line."].map((t) => sheet.indexOf(t));
    expect(order.every((at, i) => at > (order[i - 1] ?? 0))).toBe(true);
    // its two parts and its last line are three tables whose columns stand under each other
    expect(sheet.match(/<table [^>]*table-fixed/g)).toHaveLength(3);
  });

  it("changes nothing for a report without one", () => {
    const sheet = renderToStaticMarkup(createElement(ReportSheet<Row>, { spec, schoolName: "S", printedOn: "d" }));
    expect(sheet.match(/<table/g)).toHaveLength(2);
    expect(sheet).not.toContain("table-fixed");
    expect(reportCsv(spec, "Class")).not.toContain("1 learner");
  });
});

describe("reportIsEmpty and reportRowCount", () => {
  it("counts rows across groups and is empty only when every group is", () => {
    expect(reportRowCount(spec)).toBe(3);
    expect(reportIsEmpty(spec)).toBe(false);
    expect(reportIsEmpty({ groups: [] })).toBe(true);
    expect(reportIsEmpty({ groups: [{ heading: "A", rows: [] }, { heading: "B", rows: [] }] })).toBe(true);
  });
});

describe("reportFileName", () => {
  it("makes a plain lower-case name from its parts and skips empty ones", () => {
    expect(reportFileName(["Kijani Ridge", "Term 2", null, "fee balances"])).toBe("kijani-ridge-term-2-fee-balances.csv");
  });

  it("folds accents and drops anything that could be a path", () => {
    expect(reportFileName(["../Étoile/School"], "csv")).toBe("etoile-school.csv");
    expect(reportFileName(["a"], "x/../y")).toBe("a.xy");
  });

  it("never returns an empty stem", () => {
    expect(reportFileName([null, "", "///"])).toBe("report.csv");
  });
});

describe("print title and date", () => {
  it("joins the non-empty parts", () => {
    expect(reportPrintTitle(["Fee balances", " Kijani Ridge ", undefined, ""])).toBe("Fee balances · Kijani Ridge");
  });

  it("writes the printed-on date in full", () => {
    expect(printedOnText(new Date(2026, 11, 22))).toMatch(/22 December 2026/);
  });
});

describe("ReportSheet (the printed page)", () => {
  const html = renderToStaticMarkup(createElement(ReportSheet<Row>, { spec, schoolName: "Kijani Ridge", printedOn: "22 December 2026", breakBetweenGroups: true, numbered: true }));

  it("names the school, the report, the period and the date", () => {
    expect(html).toContain("Kijani Ridge");
    expect(html).toContain("Fee balances");
    expect(html).toContain("Term 2 2026 · printed 22 December 2026");
  });

  it("draws a table per group with its heading and totals, and the report-wide totals as one line", () => {
    expect(html).toContain("Form 1 East");
    expect(html).toContain("Form 1 West");
    expect(html).toContain("<tfoot>");
    expect(html).toContain("Total — Learner: 3 learners · Owed (KSh): 1,500");
    expect(html).toContain("Balances are for the term only.");
  });

  it("starts every group after the first on a new page, and numbers the rows from 1 in each group", () => {
    expect(html.match(/report-print-break/g)).toHaveLength(1);
    expect(html).toContain("No.");
  });

  it("does not break between groups unless asked to", () => {
    const flat = renderToStaticMarkup(createElement(ReportSheet<Row>, { spec, schoolName: "S", printedOn: "d" }));
    expect(flat).not.toContain("report-print-break");
  });

  it("says so when a group has nothing in it", () => {
    const one: ReportSpec<Row> = { ...spec, totals: undefined, groups: [{ heading: "Empty class", rows: [] }] };
    expect(renderToStaticMarkup(createElement(ReportSheet<Row>, { spec: one, schoolName: "S", printedOn: "d" }))).toContain("Nothing to list.");
  });
});

describe("ReportTable (the screen)", () => {
  it("draws the same rows, and a column's own render when it has one", () => {
    const withRender: ReportSpec<Row> = {
      ...spec,
      columns: [{ ...spec.columns[0]!, render: (r) => createElement("b", null, `*${r.name}*`) }, spec.columns[1]!],
    };
    const html = renderToStaticMarkup(createElement(ReportTable<Row>, { spec: withRender, rowKey: (r) => r.name, empty: { title: "None" } }));
    expect(html).toContain("<b>*Amina Ochieng*</b>");
    expect(html).toContain("1,200");
    expect(html).toContain("Form 1 West");
  });

  it("shows what to do about an empty report instead of an empty table", () => {
    const html = renderToStaticMarkup(createElement(ReportTable<Row>, {
      spec: { ...spec, groups: [] }, rowKey: (r) => r.name, empty: { title: "Nobody owes anything", body: "Every balance is cleared." },
    }));
    expect(html).toContain("Nobody owes anything");
    expect(html).toContain("Every balance is cleared.");
    expect(html).not.toContain("<table");
  });

  it("draws every group in one table, so a column is as wide in one class as in the next, with its headings for each group", () => {
    const html = renderToStaticMarkup(createElement(ReportTable<Row>, { spec, rowKey: (r) => r.name, empty: { title: "None" } }));
    expect(html.match(/<table/g)).toHaveLength(1);
    expect(html.match(/<tbody/g)).toHaveLength(2);
    expect(html.match(/scope="colgroup"/g)).toHaveLength(2);
    expect(html.match(/>Owed \(KSh\)</g)).toHaveLength(2);
  });

  it("says when a group has nothing in it, under its heading", () => {
    const html = renderToStaticMarkup(createElement(ReportTable<Row>, {
      spec: { ...spec, groups: [...spec.groups, { heading: "Form 2 East", rows: [] }] }, rowKey: (r) => r.name, empty: { title: "None" },
    }));
    expect(html).toContain("Form 2 East");
    expect(html).toContain("Nothing to list.");
  });

  it("counts a group's rows in the spec's own words, and sets figures in even-width digits", () => {
    const html = renderToStaticMarkup(createElement(ReportTable<Row>, { spec: { ...spec, rowNoun: ["learner", "learners"] }, rowKey: (r) => r.name, empty: { title: "None" } }));
    expect(html).toContain("2 learners");
    expect(html).toContain("1 learner<");
    expect(html).not.toContain(" rows");
    expect(html).toMatch(/text-right tabular-nums whitespace-nowrap[^>]*>1,200</);
  });
});

describe("reportRowCountText", () => {
  it("says rows when the spec names no noun, and picks singular or plural", () => {
    expect(reportRowCountText(1, undefined)).toBe("1 row");
    expect(reportRowCountText(1200, undefined)).toBe("1,200 rows");
    expect(reportRowCountText(1, ["payment", "payments"])).toBe("1 payment");
    expect(reportRowCountText(0, ["person", "people"])).toBe("0 people");
  });
});

describe("reportNoWrapColumns", () => {
  const two = (texts: string[][]): Pick<ReportSpec<string[]>, "columns" | "groups"> => ({
    columns: [{ key: "a", header: "Adm no", text: (r) => r[0]! }, { key: "b", header: "Reason", text: (r) => r[1]! }, { key: "c", header: "Days", align: "right", text: (r) => r[2]! }],
    groups: [{ rows: texts }],
  });

  it("keeps codes, dates and figures on one line, and lets a column of longer text wrap", () => {
    expect(reportNoWrapColumns(two([["ADM-1007", "Medical appointment, follow-up", "3"], ["ADM-1010", "Wedding", "12,000,000"]]))).toEqual([true, false, true]);
  });

  it("decides by the longest value in any group", () => {
    const s = two([["ADM-1", "short", "1"]]);
    expect(reportNoWrapColumns({ ...s, groups: [...s.groups, { rows: [["ADM-2", "a reason a good deal longer", "2"]] }] })).toEqual([true, false, true]);
  });

  it("keeps an empty report's columns on one line", () => {
    expect(reportNoWrapColumns(two([]))).toEqual([true, true, true]);
  });
});
