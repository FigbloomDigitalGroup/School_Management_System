import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "../ui/Button";
import { downloadText, printReportPage, printedOnText, reportCsv, reportFileName, reportIsEmpty, reportPrintTitle, type ReportSpec } from "../../lib/reportOutput";
import { ReportSheet } from "./ReportSheet";

/**
 * The "Print" and "Download (CSV)" buttons of a report, and the printed sheet itself. Hand it the report's spec once it has loaded (null while
 * it has not: both buttons stay off). Print draws the sheet under <body> (a portal) and opens the browser's print window; index.css shows
 * only that sheet while `body.printing-report` is set, so it prints from the first line over as many pages as it needs, with the column
 * headings repeated and the totals once. The CSV is built from the same spec, so the two can not disagree.
 *
 * Put it in the page's `actions` or next to the filters. `fileParts` name the files (school, term, report); they are cleaned into a file name.
 */
export function ReportActions<T>({ spec, schoolName, fileParts, csvGroupLabel, breakBetweenGroups, numbered, csvLabel = "Download (CSV)", printLabel = "Print" }: {
  spec: ReportSpec<T> | null;
  schoolName: string;
  fileParts: ReadonlyArray<string | null | undefined>;
  /** Name of the first CSV column when the report has groups ("Class"). */
  csvGroupLabel?: string;
  breakBetweenGroups?: boolean;
  numbered?: boolean;
  csvLabel?: string;
  printLabel?: string;
}) {
  const [printing, setPrinting] = useState(false);
  const empty = spec === null || reportIsEmpty(spec);
  const title = spec ? reportPrintTitle([spec.title, schoolName, spec.subtitle]) : "";

  // the print window opens once the sheet is under <body> (this runs after the render that put it there)
  useEffect(() => {
    if (!printing) return undefined;
    return printReportPage(title, () => setPrinting(false));
  }, [printing, title]);

  return (
    <>
      <Button disabled={empty} onClick={() => setPrinting(true)}>{printLabel}</Button>
      <Button disabled={empty} onClick={() => spec && downloadText(reportCsv(spec, csvGroupLabel), reportFileName(fileParts))}>{csvLabel}</Button>
      {printing && spec &&
        createPortal(
          <div className="report-print-root" aria-hidden="true">
            {/* only while this sheet is printed, so no other print of the app is turned sideways */}
            {spec.landscape && <style>{"@page { size: A4 landscape; }"}</style>}
            <ReportSheet spec={spec} schoolName={schoolName} printedOn={printedOnText()} breakBetweenGroups={breakBetweenGroups} numbered={numbered} />
          </div>,
          document.body,
        )}
    </>
  );
}
