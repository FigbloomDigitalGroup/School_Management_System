import { Link } from "react-router-dom";
import { groupReportEntries, type ReportEntry } from "./reportCatalog";

/**
 * "All reports": every report the school can open, by group, each with the question it answers. It is only a list of links: the pages
 * themselves (and the API) decide who may read what, as they do when opened from their own menu.
 */
export function ReportLibrary({ entries, slug }: { entries: readonly ReportEntry[]; slug: string }) {
  const groups = groupReportEntries(entries);
  if (groups.length === 0) return null;
  return (
    <section aria-labelledby="all-reports" className="mt-8">
      <h2 id="all-reports" className="text-small font-semibold">All reports</h2>
      <p className="mt-0.5 text-[12.5px] text-ink-muted">Each report can be printed or downloaded for a spreadsheet.</p>
      <div className="mt-3 grid gap-5">
        {groups.map(({ group, entries: list }) => (
          <div key={group}>
            <h3 className="font-mono text-micro tracking-[0.12em] text-ink-faint">{group.toUpperCase()}</h3>
            <ul className="mt-2 grid gap-3" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))" }}>
              {list.map((e) => (
                <li key={e.path}>
                  <Link to={`/s/${slug}/${e.path}`} className="block h-full rounded-lg border border-line bg-white px-4 py-3 hover:border-forest">
                    <span className="block text-[13px] font-semibold text-ink">{e.title}</span>
                    <span className="mt-1 block text-[12px] leading-snug text-ink-muted">{e.blurb}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}
