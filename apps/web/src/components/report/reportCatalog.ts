/**
 * The list of reports the School reports page offers ("All reports"). Each slice of reports registers its own entries in
 * `api/pages/reports-<area>.pages.tsx` (an exported `reportEntries` next to its `pages`), and allReportEntries.ts picks every such file up, so a
 * new report adds to its own file and edits nothing shared: no two slices change the same lines.
 */

export const REPORT_GROUPS = ["Finance", "Academic", "Attendance", "People and operations"] as const;
export type ReportGroupName = (typeof REPORT_GROUPS)[number];

export interface ReportEntry {
  /** Its address under /s/<slug>/, e.g. "admin/fee-balances". */
  path: string;
  title: string;
  /** One line: what the report answers, in the words a bursar or a principal would use. */
  blurb: string;
  group: ReportGroupName;
}

export interface ReportGroupView {
  group: ReportGroupName;
  entries: ReportEntry[];
}

/** The entries by group, in the groups' fixed order, each group's entries by title; empty groups are left out and a path listed twice shows once. */
export function groupReportEntries(entries: readonly ReportEntry[]): ReportGroupView[] {
  const seen = new Set<string>();
  const unique = entries.filter((e) => (seen.has(e.path) ? false : (seen.add(e.path), true)));
  return REPORT_GROUPS.map((group) => ({
    group,
    entries: unique.filter((e) => e.group === group).sort((a, b) => a.title.localeCompare(b.title)),
  })).filter((g) => g.entries.length > 0);
}
