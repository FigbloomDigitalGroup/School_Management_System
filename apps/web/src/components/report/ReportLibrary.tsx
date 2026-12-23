import { useId, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { Icon } from "../Icon";
import { filterReportEntries, groupReportEntries, type ReportEntry, type ReportGroupFilter, type ReportGroupName } from "./reportCatalog";

/** One glyph per group (the console's own glyph set, Icon.tsx), so the groups can be told apart at a glance. */
const GROUP_GLYPH: Record<ReportGroupName, string> = {
  Finance: "receipt",
  Academic: "chart",
  Attendance: "check",
  "People and operations": "people",
};

/**
 * "All reports": every report the school can open, by group, each with the question it answers, a search over the titles and lines, and a
 * choice of group. It is only a list of links: the pages themselves (and the API) decide who may read what, as they do when opened from their
 * own menu.
 */
export function ReportLibrary({ entries, slug }: { entries: readonly ReportEntry[]; slug: string }) {
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState<ReportGroupFilter>("all");
  const searchId = useId();
  const all = useMemo(() => groupReportEntries(entries), [entries]);
  const total = all.reduce((n, g) => n + g.entries.length, 0);
  const shown = useMemo(() => groupReportEntries(filterReportEntries(entries, query, group)), [entries, query, group]);
  const shownCount = shown.reduce((n, g) => n + g.entries.length, 0);
  if (all.length === 0) return null;
  const filtered = query.trim() !== "" || group !== "all";

  return (
    <section aria-labelledby="all-reports" className="grid gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id="all-reports" className="text-body font-semibold">All reports</h2>
          <p className="mt-0.5 text-[12.5px] text-ink-muted">
            {filtered ? `${shownCount} of ${total} reports` : `${total} reports`}. Each one prints, or downloads for a spreadsheet.
          </p>
        </div>
        <div className="w-full max-w-[340px]">
          <label htmlFor={searchId} className="sr-only">Find a report</label>
          <div className="relative">
            <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-faint"><Icon name="search" size={13} /></span>
            <input
              id={searchId}
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Find a report: fees, absent, class list…"
              className="w-full rounded-md border border-[#D3DAD5] bg-white py-2 pl-9 pr-3 text-[13px] outline-none focus:border-forest"
            />
          </div>
        </div>
      </div>

      <div role="group" aria-label="Report areas" className="flex flex-wrap gap-1.5">
        {(["all", ...all.map((g) => g.group)] as ReportGroupFilter[]).map((g) => {
          const count = g === "all" ? total : all.find((x) => x.group === g)?.entries.length ?? 0;
          const on = group === g;
          return (
            <button
              key={g}
              type="button"
              aria-pressed={on}
              onClick={() => setGroup(g)}
              className={`hit inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[12.5px] ${on ? "border-forest bg-forest font-semibold text-white" : "border-line bg-white text-ink hover:border-forest"}`}
            >
              {g === "all" ? "All areas" : g}
              <span className={`font-mono text-[11px] ${on ? "text-white/80" : "text-ink-faint"}`}>{count}</span>
            </button>
          );
        })}
      </div>

      {shown.length === 0 ? (
        <div className="rounded-lg border border-line bg-white px-5 py-8 text-center">
          <p className="text-[13.5px] font-semibold">No report matches {query.trim() !== "" ? `“${query.trim()}”` : "this choice"}.</p>
          <p className="mt-1 text-[12.5px] text-ink-muted">
            Try another word, or{" "}
            <button type="button" className="font-semibold text-forest hover:underline" onClick={() => { setQuery(""); setGroup("all"); }}>show every report</button>.
          </p>
        </div>
      ) : (
        <div className="grid gap-5">
          {shown.map(({ group: name, entries: list }) => (
            <div key={name}>
              <h3 className="flex items-center gap-2 font-mono text-micro tracking-[0.12em] text-ink-faint">
                {name.toUpperCase()}
                <span>· {list.length}</span>
              </h3>
              <ul className="mt-2 grid gap-3" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(250px, 1fr))" }}>
                {list.map((e) => (
                  <li key={e.path}>
                    <Link
                      to={`/s/${slug}/${e.path}`}
                      className="group flex h-full items-start gap-3 rounded-lg border border-line bg-white px-4 py-3.5 transition-colors hover:border-forest hover:bg-page focus-visible:border-forest"
                    >
                      <span aria-hidden className="mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-md bg-sunken text-forest">
                        <Icon name={GROUP_GLYPH[e.group]} size={14} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-baseline justify-between gap-2">
                          <span className="text-[13px] font-semibold text-ink">{e.title}</span>
                          <span aria-hidden className="text-ink-faint transition-transform group-hover:translate-x-0.5 group-hover:text-forest">→</span>
                        </span>
                        <span className="mt-1 block text-[12px] leading-snug text-ink-muted">{e.blurb}</span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
