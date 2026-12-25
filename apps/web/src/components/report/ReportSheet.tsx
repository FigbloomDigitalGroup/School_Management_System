import { Fragment } from "react";
import type { ReportAlign, ReportColumn, ReportSpec } from "../../lib/reportOutput";

const ALIGN: Record<ReportAlign, string> = { left: "text-left", right: "text-right", center: "text-center" };
const alignOf = (c: { align?: ReportAlign }) => ALIGN[c.align ?? "left"];
// A right-aligned column holds figures (money, counts, percentages, dates). On a narrow sheet the browser would otherwise split "KSh 13,250"
// at its space and leave "KSh" alone on a line above the number, so a figure stays on one line and the free-text columns give way instead.
// Headings are left out on purpose: a long heading may still wrap, and it cannot be misread the way a split figure can.
const cellClassOf = (c: { align?: ReportAlign }, pad: string) => `${pad} py-1.5 ${alignOf(c)}${c.align === "right" ? " whitespace-nowrap" : ""}`;

/**
 * A report as it is printed: black on white and plain, the school's name over the title, a table per group, the totals once under the last row
 * of their table (index.css makes the footer print once, not on every sheet) and a note at the foot. It is drawn from the same spec as the
 * screen table and the CSV. Rendered under <body> by ReportActions only while printing.
 *
 * `breakBetweenGroups` starts each group on a new sheet (a class list per class, a roster per activity).
 */
export function ReportSheet<T>({ spec, schoolName, printedOn, breakBetweenGroups = false, numbered = false }: {
  spec: ReportSpec<T>;
  schoolName: string;
  printedOn: string;
  breakBetweenGroups?: boolean;
  /** A "No." column counting the rows of each group from 1. */
  numbered?: boolean;
}) {
  const cols: ReportColumn<T>[] = spec.columns;
  // `dense` (see ReportSpec): a slightly smaller type and tighter cells, for a table whose figures would otherwise make it wider than the page
  const pad = spec.dense ? "px-1.5" : "px-2";
  // the report-wide totals read as one line ("Total — Billed: KSh 1,200 · Paid: KSh 900"): they never line up with a table's columns
  // when the report has several tables, so they are not drawn as a row
  const grandTotals = cols.flatMap((c, i) => (spec.totals?.[i] ? [{ header: c.header, text: spec.totals[i]! }] : []));
  // the parts of a statement are read against each other: columns of one width stand under each other from one part to the next
  const table = `w-full border-collapse text-left${spec.closing ? " table-fixed" : ""}`;
  return (
    <article className={`report-print bg-white p-5 ${spec.dense ? "text-[12px]" : "text-[13px]"} leading-snug text-black`} aria-label={spec.title}>
      <header className="mb-3 border-b-2 border-black pb-2">
        <p className="text-[12px] font-semibold uppercase tracking-wide">{schoolName}</p>
        <h2 className="mt-1 text-[22px] font-semibold">{spec.title}</h2>
        <p className="mt-1 text-[12px]">{spec.subtitle ? `${spec.subtitle} · ` : ""}printed {printedOn}</p>
      </header>

      {spec.groups.map((g, gi) => (
        <section key={g.heading ?? gi} className={`report-print-group${breakBetweenGroups && gi > 0 ? " report-print-break" : ""}`}>
          {g.heading !== undefined && g.heading !== "" && <h3 className="mb-1 mt-3 text-[15px] font-semibold">{g.heading}</h3>}
          {g.rows.length === 0 ? (
            <p className="py-1.5 text-[12.5px]">Nothing to list.</p>
          ) : (
            <table className={table}>
              <thead>
                <tr className={`border-b border-black ${spec.dense ? "text-[11px]" : "text-[12px]"} font-semibold`}>
                  {numbered && <th scope="col" className="w-8 py-1.5 pr-2 text-right">No.</th>}
                  {cols.map((c) => <th key={c.key} scope="col" className={`${pad} py-1.5 ${alignOf(c)}`}>{c.header}</th>)}
                </tr>
              </thead>
              <tbody>
                {g.rows.map((row, i) => (
                  <tr key={i} className="border-b border-[#BBB]">
                    {numbered && <td className="py-1.5 pr-2 text-right font-mono text-[12px]">{i + 1}</td>}
                    {cols.map((c) => <td key={c.key} className={cellClassOf(c, pad)}>{c.text(row)}</td>)}
                  </tr>
                ))}
              </tbody>
              {g.totals && (
                <tfoot>
                  <tr className="border-t-2 border-black font-semibold">
                    {numbered && <td />}
                    {cols.map((c, ci) => <td key={c.key} className={cellClassOf(c, pad)}>{g.totals?.[ci] ?? ""}</td>)}
                  </tr>
                </tfoot>
              )}
            </table>
          )}
        </section>
      ))}

      {grandTotals.length > 0 && (
        <p className="mt-3 border-y-2 border-black py-1.5 text-[13px] font-semibold">
          Total{grandTotals.map((t, i) => <Fragment key={t.header}>{i === 0 ? " — " : " · "}{t.header}: {t.text}</Fragment>)}
        </p>
      )}

      {spec.closing && (
        <table className={`mt-3 border-y-2 border-black text-[14px] font-semibold ${table}`}>
          <tbody>
            <tr>
              {numbered && <td />}
              {cols.map((c, ci) => <td key={c.key} className={cellClassOf(c, pad)}>{spec.closing?.[ci] ?? ""}</td>)}
            </tr>
          </tbody>
        </table>
      )}

      {spec.note && <p className="mt-3 text-[11.5px]">{spec.note}</p>}
      {spec.notes?.map((n) => <p key={n} className="mt-1.5 text-[11.5px]">{n}</p>)}
    </article>
  );
}
