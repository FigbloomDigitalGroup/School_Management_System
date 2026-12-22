import { LEAVE_STATUS_LABEL, type LeaveStatus } from "@figbloom/shared";
import type { ReportColumn, ReportSpec } from "../../lib/reportOutput";
import { dateInputValue, startOfDay } from "./VisitorsReportView";

/**
 * Leave register: the staff leave requests that fall in a range of days, optionally of one status, oldest first. It lists what the admin Leave
 * screen shows for a request (the member of staff, the dates, the reason and the status); the leave data has no "type" of leave, so none is
 * shown. A request is in the range when any of its days is. Days are CALENDAR days, the first and last day included: no weekend or holiday is
 * taken out, because the school has not said how it counts. Pure: see LeaveRegisterReportView.test.ts.
 */

export interface LeaveRegisterRequest {
  teacherName: string;
  /** YYYY-MM-DD. */
  starts_on: string;
  ends_on: string;
  reason: string | null;
  status: LeaveStatus;
  /** "hr" when it was approved or cancelled in Figbloom HR. */
  source?: "schools" | "hr";
}

export type LeaveStatusFilter = LeaveStatus | "all";

export interface LeaveRegisterRow {
  staff: string;
  from: string;
  to: string;
  /** Calendar days, or "—" when the dates cannot be read. */
  days: string;
  reason: string;
  status: string;
}

const DASH = "—";
const MONTH = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "15 Dec 2026" from YYYY-MM-DD; the text as it came when it is not a date. */
export function dateText(ymd: string): string {
  const d = startOfDay(ymd);
  return d ? `${d.getDate()} ${MONTH[d.getMonth()]} ${d.getFullYear()}` : ymd;
}

/** Calendar days from the first to the last day, both included; null when a date cannot be read or the last day is before the first. */
export function calendarDays(startsOn: string, endsOn: string): number | null {
  const a = startOfDay(startsOn);
  const b = startOfDay(endsOn);
  if (!a || !b) return null;
  const days = Math.round((Date.UTC(b.getFullYear(), b.getMonth(), b.getDate()) - Date.UTC(a.getFullYear(), a.getMonth(), a.getDate())) / 86_400_000) + 1;
  return days >= 1 ? days : null;
}

/** Any of the request's days is between `from` and `to` (both included). */
export const overlapsRange = (r: Pick<LeaveRegisterRequest, "starts_on" | "ends_on">, from: string, to: string): boolean => r.starts_on <= to && r.ends_on >= from;

export const statusText = (r: Pick<LeaveRegisterRequest, "status" | "source">): string => `${LEAVE_STATUS_LABEL[r.status]}${r.source === "hr" ? " · Figbloom HR" : ""}`;

export function leaveRegisterRow(r: LeaveRegisterRequest): LeaveRegisterRow {
  const days = calendarDays(r.starts_on, r.ends_on);
  return {
    staff: r.teacherName.trim(),
    from: dateText(r.starts_on),
    to: dateText(r.ends_on),
    days: days === null ? DASH : String(days),
    reason: r.reason?.trim() || DASH,
    status: statusText(r),
  };
}

const COLUMNS: ReportColumn<LeaveRegisterRow>[] = [
  { key: "staff", header: "Staff", text: (r) => r.staff },
  { key: "from", header: "From", text: (r) => r.from },
  { key: "to", header: "To", text: (r) => r.to },
  { key: "days", header: "Days", align: "right", text: (r) => r.days },
  { key: "reason", header: "Reason", text: (r) => r.reason },
  { key: "status", header: "Status", text: (r) => r.status },
];

export const requestsText = (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? "request" : "requests"}`;

/** "2 approved · 1 awaiting review", in the order the statuses are listed on the Leave screen. */
export function statusCountsText(requests: readonly Pick<LeaveRegisterRequest, "status">[]): string {
  const order: LeaveStatus[] = ["approved", "pending", "rejected", "cancelled"];
  return order
    .map((s) => [s, requests.filter((r) => r.status === s).length] as const)
    .filter(([, n]) => n > 0)
    .map(([s, n]) => `${n} ${LEAVE_STATUS_LABEL[s].toLowerCase()}`)
    .join(" · ");
}

/** The report for the requests loaded, narrowed to the range and the status; the oldest first (by first day, then name). */
export function leaveRegisterSpec(requests: readonly LeaveRegisterRequest[], from: string, to: string, status: LeaveStatusFilter): ReportSpec<LeaveRegisterRow> {
  const listed = requests
    .filter((r) => overlapsRange(r, from, to) && (status === "all" || r.status === status))
    .sort((a, b) => a.starts_on.localeCompare(b.starts_on) || a.ends_on.localeCompare(b.ends_on) || a.teacherName.localeCompare(b.teacherName));
  const rows = listed.map(leaveRegisterRow);
  // the days are only shown added up when the list is approved leave: adding those of a refused or still waiting request would mislead
  const listedDays = listed.reduce((n, r) => n + (calendarDays(r.starts_on, r.ends_on) ?? 0), 0);
  const startDay = startOfDay(from);
  const endDay = startOfDay(to);
  const range = startDay && endDay ? `${dateText(dateInputValue(startDay))} to ${dateText(dateInputValue(endDay))}` : `${from} to ${to}`;
  const which = status === "all" ? "all statuses" : LEAVE_STATUS_LABEL[status].toLowerCase();
  return {
    title: "Leave register",
    subtitle: `${range} · ${which} · ${requestsText(rows.length)}`,
    columns: COLUMNS,
    groups: [{
      rows,
      totals: rows.length === 0 ? undefined : [requestsText(rows.length), "", "", status === "approved" ? String(listedDays) : "", "", status === "all" ? statusCountsText(listed) : ""],
    }],
    note: "Staff leave requests with any day in this range. Days are calendar days, the first and last day included; weekends and holidays are not taken out. The days are added up for approved leave only.",
  };
}
