import type { ReportAlign, ReportSpec } from "../../lib/reportOutput";

const ALIGN: Record<ReportAlign, string> = { left: "text-left", right: "text-right", center: "text-center" };

/**
 * A report on the screen, drawn from the same spec that is printed and downloaded: a card per group (heading, rows, totals line) in the
 * look of the other report tables. A column may give `render` for a richer cell; otherwise its `text` is shown. Wide tables scroll
 * sideways inside their card.
 */
export function ReportTable<T>({ spec, rowKey, empty, minWidth = "560px" }: {
  spec: ReportSpec<T>;
  rowKey: (row: T, groupIndex: number, rowIndex: number) => string;
  /** Shown when no group has a row: what to do about it, not "No data". */
  empty: { title: string; body?: string };
  minWidth?: string;
}) {
  const none = spec.groups.every((g) => g.rows.length === 0);
  if (none) {
    return (
      <div className="rounded-lg border border-line bg-white px-5 py-8 text-center">
        <p className="text-[13.5px] font-semibold">{empty.title}</p>
        {empty.body && <p className="mt-1 text-[12.5px] text-ink-muted">{empty.body}</p>}
      </div>
    );
  }
  return (
    <div className="grid gap-4">
      {spec.groups.map((g, gi) => (
        <div key={g.heading ?? gi} className="overflow-x-auto rounded-lg border border-line bg-white">
          {g.heading !== undefined && g.heading !== "" && (
            <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-line bg-sunken px-4 py-2.5">
              <h3 className="text-[13px] font-semibold">{g.heading}</h3>
              <span className="text-[12px] text-ink-muted">{g.rows.length.toLocaleString()} {g.rows.length === 1 ? "row" : "rows"}</span>
            </div>
          )}
          {g.rows.length === 0 ? (
            <p className="px-4 py-3 text-[12.5px] text-ink-muted">Nothing to list.</p>
          ) : (
            <table className="w-full border-collapse text-left text-[13px]" style={{ minWidth }}>
              <thead>
                <tr className="border-b border-line text-[11.5px] font-semibold text-ink-muted">
                  {spec.columns.map((c) => <th key={c.key} scope="col" className={`px-4 py-2 ${ALIGN[c.align ?? "left"]}`}>{c.header}</th>)}
                </tr>
              </thead>
              <tbody>
                {g.rows.map((row, ri) => (
                  <tr key={rowKey(row, gi, ri)} className="border-b border-line-soft last:border-0">
                    {spec.columns.map((c) => (
                      <td key={c.key} className={`px-4 py-2 text-[12.5px] ${ALIGN[c.align ?? "left"]}`}>{c.render ? c.render(row) : c.text(row)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
              {g.totals && (
                <tfoot>
                  <tr className="border-t border-line bg-sunken font-semibold">
                    {spec.columns.map((c, ci) => <td key={c.key} className={`px-4 py-2 text-[12.5px] ${ALIGN[c.align ?? "left"]}`}>{g.totals?.[ci] ?? ""}</td>)}
                  </tr>
                </tfoot>
              )}
            </table>
          )}
        </div>
      ))}
    </div>
  );
}
