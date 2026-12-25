import { useMemo } from "react";
import { reportNoWrapColumns, reportRowCountText, type ReportAlign, type ReportSpec } from "../../lib/reportOutput";

const ALIGN: Record<ReportAlign, string> = { left: "text-left", right: "text-right", center: "text-center" };
// A right-aligned column holds figures (money, counts, percentages): their digits are set the same width, so a column of amounts lines up on
// the units. A figure, and any short value, stays on one line (reportNoWrapColumns): "KSh 13,250" never breaks at its space, nor "ADM-1007".
const cellClass = (align: ReportAlign | undefined, noWrap: boolean | undefined) =>
  `${ALIGN[align ?? "left"]}${align === "right" ? " tabular-nums" : ""}${noWrap ? " whitespace-nowrap" : ""}`;

/** A cell's sides: closer together on a phone, where the figures need the room. */
const SIDES = "px-2.5 sm:px-4";

/**
 * A report on the screen, drawn from the same spec that is printed and downloaded: a band per group (heading and row count), the column
 * headings, the rows and the group's totals line, in the look of the other report tables. All the groups are one table, so a column is as
 * wide in "Form 2 West" as in "Form 1 East" and the figures line up from one class to the next; when room is short the browser wraps the long
 * text (a title, a reason) before a figure. A column may give `render` for a richer cell; otherwise its `text` is shown. A wide table scrolls
 * sideways inside its card.
 */
export function ReportTable<T>({ spec, rowKey, empty, minWidth = "560px" }: {
  spec: ReportSpec<T>;
  rowKey: (row: T, groupIndex: number, rowIndex: number) => string;
  /** Shown when no group has a row: what to do about it, not "No data". */
  empty: { title: string; body?: string };
  minWidth?: string;
}) {
  const noWrap = useMemo(() => reportNoWrapColumns(spec), [spec]);
  const none = spec.groups.every((g) => g.rows.length === 0);
  if (none) {
    return (
      <div className="rounded-lg border border-line bg-white px-5 py-8 text-center">
        <p className="text-[13.5px] font-semibold">{empty.title}</p>
        {empty.body && <p className="mt-1 text-[12.5px] text-ink-muted">{empty.body}</p>}
      </div>
    );
  }
  const span = spec.columns.length;
  return (
    <div className="overflow-x-auto rounded-lg border border-line bg-white">
      <table className="w-full border-collapse text-left text-[13px]" style={{ minWidth }}>
        {spec.groups.map((g, gi) => {
          const headed = g.heading !== undefined && g.heading !== "";
          return (
            <tbody key={g.heading ?? gi}>
              {headed && (
                <tr className={`bg-sunken ${gi > 0 ? "border-t-[3px] border-line" : ""}`}>
                  <th scope="colgroup" colSpan={span} className={`${SIDES} py-2.5 text-left font-normal`}>
                    <span className="flex flex-wrap items-baseline justify-between gap-2">
                      <span className="text-[13px] font-semibold">{g.heading}</span>
                      {/* the lines of a statement are not a list anyone counts */}
                      {!spec.closing && <span className="text-[12px] text-ink-muted">{reportRowCountText(g.rows.length, spec.rowNoun)}</span>}
                    </span>
                  </th>
                </tr>
              )}
              {g.rows.length === 0 ? (
                <tr><td colSpan={span} className={`${SIDES} py-3 text-[12.5px] text-ink-muted`}>Nothing to list.</td></tr>
              ) : (
                <>
                  <tr className="border-y border-line text-[11.5px] font-semibold text-ink-muted">
                    {spec.columns.map((c) => <th key={c.key} scope="col" className={`${SIDES} py-2 ${ALIGN[c.align ?? "left"]}`}>{c.header}</th>)}
                  </tr>
                  {g.rows.map((row, ri) => (
                    <tr key={rowKey(row, gi, ri)} className="border-b border-line-soft hover:bg-page">
                      {spec.columns.map((c, ci) => (
                        <td key={c.key} className={`${SIDES} py-2 text-[12.5px] ${cellClass(c.align, noWrap[ci])}`}>{c.render ? c.render(row) : c.text(row)}</td>
                      ))}
                    </tr>
                  ))}
                  {g.totals && (
                    <tr className="border-t border-line bg-sunken font-semibold">
                      {spec.columns.map((c, ci) => <td key={c.key} className={`${SIDES} py-2 text-[12.5px] ${cellClass(c.align, c.align === "right")}`}>{g.totals?.[ci] ?? ""}</td>)}
                    </tr>
                  )}
                </>
              )}
            </tbody>
          );
        })}
        {spec.closing && (
          <tbody>
            <tr className="border-t-[3px] border-line text-[13.5px] font-semibold">
              {spec.columns.map((c, ci) => <td key={c.key} className={`${SIDES} py-3 ${cellClass(c.align, c.align === "right")}`}>{spec.closing?.[ci] ?? ""}</td>)}
            </tr>
          </tbody>
        )}
      </table>
    </div>
  );
}
