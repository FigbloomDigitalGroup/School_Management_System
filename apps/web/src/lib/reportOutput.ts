import type { ReactNode } from "react";
import { toSpreadsheetCsv } from "@figbloom/shared";

/**
 * The common shape of a school report: a title, columns, and rows (optionally in groups: a class, a term, an activity). One spec feeds the three
 * ways a report leaves the screen, so they can never disagree: the table on the screen (ReportTable), the printed sheet (ReportSheet) and the
 * spreadsheet download (reportCsv). A page builds a spec from its loaded data and hands it to ReportActions; nothing here fetches or decides what
 * a number means. Pure, so it is tested without a browser (reportOutput.test.ts).
 */

export type ReportAlign = "left" | "right" | "center";

export interface ReportColumn<T> {
  key: string;
  header: string;
  align?: ReportAlign;
  /** The cell as plain text: what the printed sheet shows and what goes in the CSV. Money and dates are formatted here, once. */
  text: (row: T) => string;
  /** How the screen draws the cell when it is more than text (a badge, a link, a button). The sheet and the CSV never use it. */
  render?: (row: T) => ReactNode;
}

export interface ReportGroup<T> {
  /** "Form 1 East", "Term 2": shown above the group's rows, and the first CSV column. Leave out for an ungrouped report. */
  heading?: string;
  rows: T[];
  /** A closing line for the group (totals), one text per column in the same order; empty strings for columns with no total. */
  totals?: string[];
}

export interface ReportSpec<T> {
  title: string;
  /** The line under the title: the term, the class picked, "as at 12 Nov". */
  subtitle?: string;
  columns: ReportColumn<T>[];
  groups: ReportGroup<T>[];
  /** A report-wide closing line (grand totals), one text per column. */
  totals?: string[];
  /**
   * For a statement: the line it ends with, under every group, in words of its own ("Left over"), one text per column. Its groups' totals and
   * this line are what the report is about, so they are in the download too (a list's totals are not: a spreadsheet adds its own).
   */
  closing?: string[];
  /** Printed as the last line of the sheet and nowhere else ("Fees owing are for the term only."). */
  note?: string;
  /** Several things to know about the figures, printed under the note, each on a line of its own. */
  notes?: readonly string[];
  /**
   * A wide table (many columns of figures) is set a little smaller on the printed sheet, so it fits A4 portrait at full size. Without it the
   * browser scales a sheet that is too wide for the page down to fit, which makes every line of it smaller than the other reports'.
   */
  dense?: boolean;
  /** Printed on A4 turned sideways: for a table with more columns of figures than a portrait sheet holds (a column per fee). */
  landscape?: boolean;
  /** What one row is, for the count beside a group's heading on the screen ("6 learners"): singular and plural. "row"/"rows" when left out. */
  rowNoun?: readonly [one: string, many: string];
}

/** "6 learners", "1 payment": a group's row count in the words of its spec (`rowNoun`), else in rows. */
export function reportRowCountText(count: number, noun: ReportSpec<unknown>["rowNoun"]): string {
  const [one, many] = noun ?? ["row", "rows"];
  return `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
}

/** A column whose every value is at most this long holds codes, dates, short names or figures: it is kept on one line on the screen. */
const SHORT_TEXT = 16;
/** How many rows are looked at to decide: enough for a big report without reading thousands of rows on every change. */
const SHORT_SAMPLE = 1000;

/**
 * For each column, whether the screen table keeps its cells on one line: figures (right-aligned) always, and any column whose values are all
 * short ("ADM-1007", "31 Mar 2026", "Form 2 East"), so a code or a date is never split over two lines. A column with longer text (a title, a
 * reason, a long name) may wrap, and gives way first when the table is narrow.
 */
export function reportNoWrapColumns<T>(spec: Pick<ReportSpec<T>, "columns" | "groups">): boolean[] {
  const longest = spec.columns.map(() => 0);
  let seen = 0;
  for (const g of spec.groups) {
    for (const row of g.rows) {
      if (seen >= SHORT_SAMPLE) break;
      seen += 1;
      spec.columns.forEach((c, i) => { longest[i] = Math.max(longest[i]!, c.text(row).length); });
    }
  }
  return spec.columns.map((c, i) => c.align === "right" || longest[i]! <= SHORT_TEXT);
}

/** A report with nothing to print: no groups, or only empty ones. */
export function reportIsEmpty<T>(spec: Pick<ReportSpec<T>, "groups">): boolean {
  return spec.groups.every((g) => g.rows.length === 0);
}

/** How many rows the whole report has. */
export function reportRowCount<T>(spec: Pick<ReportSpec<T>, "groups">): number {
  return spec.groups.reduce((n, g) => n + g.rows.length, 0);
}

/**
 * The report as CSV for a spreadsheet (see toSpreadsheetCsv: byte order mark, formulas defused). When any group has a heading, that heading is the
 * first column, named `groupLabel` ("Class"), so one file serves every group. The totals lines are left out: a spreadsheet adds its own. Only a
 * statement (a report with a `closing` line) keeps them.
 */
export function reportCsv<T>(spec: ReportSpec<T>, groupLabel = "Group"): string {
  const grouped = spec.groups.some((g) => g.heading !== undefined && g.heading !== "");
  const line = (heading: string | undefined, cells: readonly string[]) => [...(grouped ? [heading ?? ""] : []), ...cells];
  const rows = spec.groups.flatMap((g) => [
    ...g.rows.map((row) => line(g.heading, spec.columns.map((c) => c.text(row)))),
    ...(spec.closing && g.totals ? [line(g.heading, g.totals)] : []),
  ]);
  if (spec.closing) rows.push(line("", spec.closing));
  return toSpreadsheetCsv(line(groupLabel, spec.columns.map((c) => c.header)), rows);
}

/**
 * A file name from its parts: lower case, letters and digits, parts joined by dashes ("Kijani Ridge", "Term 2", "fee balances" ->
 * kijani-ridge-term-2-fee-balances.csv). Empty parts are skipped. Nothing the school typed can reach the name as a path or an extension.
 */
export function reportFileName(parts: ReadonlyArray<string | null | undefined>, ext = "csv"): string {
  const stem = parts
    .map((p) => (p ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, ""))
    .filter((p) => p !== "")
    .join("-");
  return `${stem === "" ? "report" : stem}.${ext.replace(/[^a-z0-9]/gi, "") || "csv"}`;
}

/** "Fee balances, Kijani Ridge, Term 2 2026": the print window's proposed file name (document.title). Empty parts are skipped. */
export function reportPrintTitle(parts: ReadonlyArray<string | null | undefined>): string {
  return parts.map((p) => (p ?? "").trim()).filter((p) => p !== "").join(" · ");
}

/** Today as it is written at the top of a printed sheet. */
export function printedOnText(now: Date = new Date()): string {
  return now.toLocaleDateString("en-KE", { day: "numeric", month: "long", year: "numeric" });
}

// ---------------------------------------------------------------- browser side (not tested: it is the browser's own print and download)

/** Hands text to the browser as a file download. */
export function downloadText(text: string, fileName: string, mime = "text/csv;charset=utf-8"): void {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/**
 * Prints the report sheet under <body> and nothing else: while `body.printing-report` is set, index.css hides everything but `.report-print-root`
 * (see ReportActions, which renders it). The title becomes the PDF's proposed file name. `done` runs once the print window has closed; the
 * returned function cancels and cleans up (for an effect's cleanup).
 */
export function printReportPage(title: string, done: () => void): () => void {
  const previousTitle = document.title;
  document.title = title;
  document.body.classList.add("printing-report");
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    document.body.classList.remove("printing-report");
    document.title = previousTitle;
    window.removeEventListener("afterprint", finish);
    done();
  };
  window.addEventListener("afterprint", finish);
  window.print();
  // browsers whose print() returns only after the dialog closes, and those that never fire afterprint
  const timer = setTimeout(finish, 1000);
  return () => {
    clearTimeout(timer);
    finish();
  };
}
