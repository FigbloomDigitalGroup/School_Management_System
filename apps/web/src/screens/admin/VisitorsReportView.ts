import { VISIT_STATUS_LABEL, visitHostLabel, type Visit } from "@figbloom/shared";
import type { ReportColumn, ReportGroup, ReportSpec } from "../../lib/reportOutput";

/**
 * Visitors log: everyone recorded at the gate or reception between two days, a table for each day with who they came to see, why, when they came in
 * and when they left. It lists what the admin Visitors screen shows (the visitor's name, phone, ID number and number plate, who they came to see and
 * why, the status and the in and out times); the phone, ID number and number plate can be left off the sheet. Days are the school's local days.
 * Pure: see VisitorsReportView.test.ts. The page (VisitorsReport.tsx) fetches the visits, newest first, page by page to the start of the range.
 */

export interface VisitorRow {
  visitor: string;
  phone: string;
  idNumber: string;
  vehicle: string;
  hereToSee: string;
  purpose: string;
  /** "09:05": local time. */
  inTime: string;
  /** "—" while the visitor has not signed out. */
  outTime: string;
  status: string;
}

const DASH = "—";
const DAY = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTH = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const two = (v: number) => String(v).padStart(2, "0");

/** A local date as YYYY-MM-DD (what a date input holds). */
export const dateInputValue = (d: Date): string => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;

/** "Monday 15 December 2026": the heading of a day's table. */
export const dayHeading = (d: Date): string => `${DAY[d.getDay()]} ${d.getDate()} ${MONTH[d.getMonth()]} ${d.getFullYear()}`;

const clock = (iso: string | null): string => {
  if (!iso) return DASH;
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? `${two(d.getHours())}:${two(d.getMinutes())}` : DASH;
};

/** Local midnight at the start of a YYYY-MM-DD day; null for text that is not a date. */
export function startOfDay(ymd: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(d.getTime()) && dateInputValue(d) === ymd ? d : null;
}

/** The last seven days, today included: the range the report opens on. */
export function defaultRange(now: Date = new Date()): { from: string; to: string } {
  const from = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6);
  return { from: dateInputValue(from), to: dateInputValue(now) };
}

/** What is wrong with a range, in words; null when it can be read. The range runs from the start of `from` to the end of `to`. */
export function rangeProblem(from: string, to: string): string | null {
  const a = startOfDay(from);
  const b = startOfDay(to);
  if (!a || !b) return "Pick both days.";
  if (a.getTime() > b.getTime()) return "The first day is after the last day.";
  return null;
}

/** The instants the range covers: the start of `from` up to (not including) the start of the day after `to`. Null when the range cannot be read. */
export function rangeBounds(from: string, to: string): { since: Date; until: Date } | null {
  if (rangeProblem(from, to) !== null) return null;
  const since = startOfDay(from)!;
  const last = startOfDay(to)!;
  return { since, until: new Date(last.getFullYear(), last.getMonth(), last.getDate() + 1) };
}

const upperFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function visitorRow(v: Visit): VisitorRow {
  return {
    visitor: v.visitor_name.trim(),
    phone: v.visitor_phone?.trim() || DASH,
    idNumber: v.id_number?.trim() || DASH,
    vehicle: v.vehicle_plate?.trim() || DASH,
    hereToSee: upperFirst(visitHostLabel(v)),
    purpose: v.purpose.trim() || DASH,
    inTime: clock(v.arrived_at),
    outTime: clock(v.left_at),
    status: VISIT_STATUS_LABEL[v.status],
  };
}

export const visitorsCountText = (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? "visit" : "visits"}`;

/**
 * The report for the visits fetched: oldest first, a group for each local day that had a visit. `from` and `to` only word the subtitle. With
 * `includeContact` false the phone, ID number and number plate columns are left out.
 */
export function visitorsSpec(visits: readonly Visit[], from: string, to: string, includeContact: boolean): ReportSpec<VisitorRow> {
  const sorted = [...visits].sort((a, b) => a.arrived_at.localeCompare(b.arrived_at) || a.id.localeCompare(b.id));
  const days = new Map<string, { heading: string; visits: Visit[] }>();
  for (const v of sorted) {
    const d = new Date(v.arrived_at);
    if (!Number.isFinite(d.getTime())) continue;
    const key = dateInputValue(d);
    const day = days.get(key) ?? { heading: dayHeading(d), visits: [] };
    day.visits.push(v);
    days.set(key, day);
  }
  const columns: ReportColumn<VisitorRow>[] = [
    { key: "visitor", header: "Visitor", text: (r) => r.visitor },
    ...(includeContact
      ? [
          { key: "phone", header: "Phone", text: (r: VisitorRow) => r.phone },
          { key: "id", header: "ID number", text: (r: VisitorRow) => r.idNumber },
          { key: "vehicle", header: "Number plate", text: (r: VisitorRow) => r.vehicle },
        ]
      : []),
    { key: "see", header: "Here to see", text: (r) => r.hereToSee },
    { key: "purpose", header: "Purpose", text: (r) => r.purpose },
    { key: "in", header: "In", text: (r) => r.inTime },
    { key: "out", header: "Out", text: (r) => r.outTime },
    { key: "status", header: "Status", text: (r) => r.status },
  ];
  const groups: ReportGroup<VisitorRow>[] = [...days.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, day]) => ({
      heading: day.heading,
      rows: day.visits.map(visitorRow),
      totals: columns.map((_c, i) => (i === 0 ? visitorsCountText(day.visits.length) : "")),
    }));
  const range = from === to ? from : `${from} to ${to}`;
  const startDay = startOfDay(from);
  const endDay = startOfDay(to);
  const wording = startDay && endDay ? (from === to ? dayHeading(startDay) : `${dayHeading(startDay)} to ${dayHeading(endDay)}`) : range;
  return {
    title: "Visitors log",
    rowNoun: ["visit", "visits"],
    subtitle: `${wording} · ${visitorsCountText(sorted.length)}`,
    columns,
    groups,
    note: "Everyone recorded at the gate or reception on these days, oldest first. Times are local. A dash under Out means the visitor had not been signed out.",
  };
}
