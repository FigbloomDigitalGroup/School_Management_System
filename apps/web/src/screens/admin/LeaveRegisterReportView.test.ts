import { describe, expect, it } from "vitest";
import { reportCsv, reportIsEmpty } from "../../lib/reportOutput";
import { calendarDays, dateText, leaveRegisterRow, leaveRegisterSpec, overlapsRange, statusCountsText, type LeaveRegisterRequest } from "./LeaveRegisterReportView";

const req = (over: Partial<LeaveRegisterRequest> & Pick<LeaveRegisterRequest, "teacherName" | "starts_on" | "ends_on">): LeaveRegisterRequest => ({
  reason: "Family matter", status: "approved", source: "schools", ...over,
});

const requests: LeaveRegisterRequest[] = [
  req({ teacherName: "Zawadi Otieno", starts_on: "2026-12-20", ends_on: "2026-12-22", status: "pending" }),
  req({ teacherName: "Amina Hassan", starts_on: "2026-12-01", ends_on: "2026-12-05" }),
  req({ teacherName: "Brian Kamau", starts_on: "2026-11-28", ends_on: "2026-12-02", status: "rejected", reason: null }),
  req({ teacherName: "Cynthia Njeri", starts_on: "2027-01-04", ends_on: "2027-01-04", source: "hr" }),
  req({ teacherName: "Old Leave", starts_on: "2026-06-01", ends_on: "2026-06-03" }),
];

describe("calendarDays", () => {
  it("counts the first and last day, across a month and a year end", () => {
    expect(calendarDays("2026-12-01", "2026-12-01")).toBe(1);
    expect(calendarDays("2026-12-01", "2026-12-05")).toBe(5);
    expect(calendarDays("2026-12-30", "2027-01-02")).toBe(4);
  });

  it("is not thrown by the clocks going back or forward", () => {
    expect(calendarDays("2026-03-28", "2026-03-30")).toBe(3);
    expect(calendarDays("2026-10-24", "2026-10-26")).toBe(3);
  });

  it("gives null for a last day before the first, or a date that is not one", () => {
    expect(calendarDays("2026-12-05", "2026-12-01")).toBeNull();
    expect(calendarDays("soon", "2026-12-01")).toBeNull();
  });
});

describe("overlapsRange", () => {
  it("includes a request that starts before the range, ends after it, or touches its first or last day", () => {
    const range = ["2026-12-01", "2026-12-31"] as const;
    expect(overlapsRange({ starts_on: "2026-11-28", ends_on: "2026-12-01" }, ...range)).toBe(true);
    expect(overlapsRange({ starts_on: "2026-12-31", ends_on: "2027-01-03" }, ...range)).toBe(true);
    expect(overlapsRange({ starts_on: "2026-11-01", ends_on: "2027-02-01" }, ...range)).toBe(true);
    expect(overlapsRange({ starts_on: "2026-11-28", ends_on: "2026-11-30" }, ...range)).toBe(false);
    expect(overlapsRange({ starts_on: "2027-01-01", ends_on: "2027-01-02" }, ...range)).toBe(false);
  });
});

describe("leaveRegisterRow", () => {
  it("words dates with the year, dashes a missing reason, and names a request that came from Figbloom HR", () => {
    expect(leaveRegisterRow(requests[2]!)).toEqual({ staff: "Brian Kamau", from: "28 Nov 2026", to: "2 Dec 2026", days: "5", reason: "—", status: "Rejected" });
    expect(leaveRegisterRow(requests[3]!).status).toBe("Approved · Figbloom HR");
    expect(dateText("not a date")).toBe("not a date");
  });
});

describe("leaveRegisterSpec", () => {
  it("lists the requests that touch the range, oldest first, whatever their status", () => {
    const spec = leaveRegisterSpec(requests, "2026-12-01", "2026-12-31", "all");
    expect(spec.groups[0]!.rows.map((r) => r.staff)).toEqual(["Brian Kamau", "Amina Hassan", "Zawadi Otieno"]);
    expect(spec.subtitle).toBe("1 Dec 2026 to 31 Dec 2026 · all statuses · 3 requests");
    expect(spec.groups[0]!.totals).toEqual(["3 requests", "", "", "", "", "1 approved · 1 awaiting review · 1 rejected"]);
  });

  it("narrows to one status, and adds up days for approved leave only", () => {
    const approved = leaveRegisterSpec(requests, "2026-12-01", "2027-01-31", "approved");
    expect(approved.groups[0]!.rows.map((r) => r.staff)).toEqual(["Amina Hassan", "Cynthia Njeri"]);
    expect(approved.groups[0]!.totals![3]).toBe("6");
    const pending = leaveRegisterSpec(requests, "2026-12-01", "2026-12-31", "pending");
    expect(pending.groups[0]!.totals![3]).toBe("");
    expect(pending.subtitle).toContain("awaiting review");
  });

  it("is empty when nothing is in range, with no closing line", () => {
    const spec = leaveRegisterSpec(requests, "2025-01-01", "2025-01-31", "all");
    expect(reportIsEmpty(spec)).toBe(true);
    expect(spec.groups[0]!.totals).toBeUndefined();
  });

  it("writes the CSV with no type column, and keeps a tricky name and reason safe", () => {
    const tricky = [req({ teacherName: 'Mutua, "Mike"', starts_on: "2026-12-01", ends_on: "2026-12-02", reason: "=SUM(A1)" })];
    const csv = reportCsv(leaveRegisterSpec(tricky, "2026-12-01", "2026-12-31", "all")).replace(/^\uFEFF/, "").split("\r\n");
    expect(csv[0]).toBe("Staff,From,To,Days,Reason,Status");
    expect(csv[1]).toBe(`"Mutua, ""Mike""",1 Dec 2026,2 Dec 2026,2,'=SUM(A1),Approved`);
  });
});

describe("statusCountsText", () => {
  it("lists only the statuses that are there", () => {
    expect(statusCountsText([{ status: "approved" }, { status: "approved" }, { status: "cancelled" }])).toBe("2 approved · 1 cancelled");
  });
});
