import type { Visit } from "@figbloom/shared";
import { describe, expect, it } from "vitest";
import { reportCsv, reportIsEmpty, reportRowCount } from "../../lib/reportOutput";
import { dayHeading, defaultRange, rangeBounds, rangeProblem, startOfDay, visitorRow, visitorsSpec } from "./VisitorsReportView";

/** A local time on a December 2026 day, as the ISO instant the API sends. */
const at = (day: number, h: number, min: number) => new Date(2026, 11, day, h, min).toISOString();

function visit(over: Partial<Visit> & Pick<Visit, "id">): Visit {
  return {
    tenant_id: "t", visitor_name: "Visitor", visitor_phone: null, id_number: null, vehicle_plate: null, purpose: "Delivery", host_kind: "office",
    host_id: null, student_id: null, host_name: null, student_name: null, entry_point: "gate", status: "left", escalated: false, escalated_at: null,
    note: null, recorded_by: null, arrived_at: at(15, 9, 5), reception_at: null, with_host_at: null, left_at: at(15, 9, 40), updated_at: at(15, 9, 40), ...over,
  };
}

describe("visitorRow", () => {
  it("words who they came to see, formats local times, and dashes what is missing", () => {
    const r = visitorRow(visit({ id: "1", visitor_name: " Mary Akinyi ", host_kind: "teacher", host_name: "Mr Otieno", visitor_phone: "0712 345 678", left_at: null, status: "with_host" }));
    expect(r).toMatchObject({ visitor: "Mary Akinyi", phone: "0712 345 678", idNumber: "—", vehicle: "—", hereToSee: "Mr Otieno", inTime: "09:05", outTime: "—", status: "With host" });
  });

  it("starts the host with a capital: the office, the principal, about a learner", () => {
    expect(visitorRow(visit({ id: "1" })).hereToSee).toBe("The office");
    expect(visitorRow(visit({ id: "2", host_kind: "principal" })).hereToSee).toBe("The principal");
    expect(visitorRow(visit({ id: "3", host_kind: "learner", student_name: "Amani Wanjiru" })).hereToSee).toBe("About Amani Wanjiru");
  });
});

describe("visitorsSpec", () => {
  const visits = [
    visit({ id: "c", visitor_name: "Third", arrived_at: at(16, 8, 0), left_at: null, status: "at_reception" }),
    visit({ id: "a", visitor_name: "First", arrived_at: at(15, 9, 5), visitor_phone: "0700 000 001", id_number: "12345678", vehicle_plate: "KDA 123A" }),
    visit({ id: "b", visitor_name: "Second", arrived_at: at(15, 11, 30), left_at: at(15, 12, 0) }),
  ];

  it("has a table per day, oldest first, each closing with its count", () => {
    const spec = visitorsSpec(visits, "2026-12-15", "2026-12-16", true);
    expect(spec.groups.map((g) => g.heading)).toEqual(["Tuesday 15 December 2026", "Wednesday 16 December 2026"]);
    expect(spec.groups[0]!.rows.map((r) => r.visitor)).toEqual(["First", "Second"]);
    expect(spec.groups[0]!.totals![0]).toBe("2 visits");
    expect(spec.groups[1]!.totals![0]).toBe("1 visit");
    expect(spec.subtitle).toBe("Tuesday 15 December 2026 to Wednesday 16 December 2026 · 3 visits");
    expect(reportRowCount(spec)).toBe(3);
  });

  it("leaves the phone, ID number and number plate off when asked", () => {
    const full = visitorsSpec(visits, "2026-12-15", "2026-12-16", true);
    const bare = visitorsSpec(visits, "2026-12-15", "2026-12-16", false);
    expect(full.columns.map((c) => c.header)).toEqual(["Visitor", "Phone", "ID number", "Number plate", "Here to see", "Purpose", "In", "Out", "Status"]);
    expect(bare.columns.map((c) => c.header)).toEqual(["Visitor", "Here to see", "Purpose", "In", "Out", "Status"]);
    expect(reportCsv(bare, "Day")).not.toContain("12345678");
    expect(reportCsv(full, "Day")).toContain("12345678");
    expect(bare.groups[0]!.totals).toHaveLength(bare.columns.length);
  });

  it("is empty when nobody came, and words a one-day range as one day", () => {
    const spec = visitorsSpec([], "2026-12-15", "2026-12-15", true);
    expect(reportIsEmpty(spec)).toBe(true);
    expect(spec.subtitle).toBe("Tuesday 15 December 2026 · 0 visits");
  });

  it("writes the day in the first CSV column and keeps a tricky name and purpose intact", () => {
    const tricky = [visit({ id: "x", visitor_name: 'Odhiambo, "Joe"', purpose: "=cmd|' /C calc'!A0" })];
    const csv = reportCsv(visitorsSpec(tricky, "2026-12-15", "2026-12-15", false), "Day").replace(/^\uFEFF/, "").split("\r\n");
    expect(csv[0]).toBe("Day,Visitor,Here to see,Purpose,In,Out,Status");
    expect(csv[1]!.startsWith('Tuesday 15 December 2026,"Odhiambo, ""Joe""",The office,')).toBe(true);
    expect(csv[1]).toContain("'=cmd");
  });
});

describe("the date range", () => {
  it("opens on the last seven days, today included", () => {
    expect(defaultRange(new Date(2026, 11, 22, 15, 0))).toEqual({ from: "2026-12-16", to: "2026-12-22" });
  });

  it("runs from the start of the first day to the start of the day after the last", () => {
    const b = rangeBounds("2026-12-15", "2026-12-16")!;
    expect(b.since.getTime()).toBe(new Date(2026, 11, 15).getTime());
    expect(b.until.getTime()).toBe(new Date(2026, 11, 17).getTime());
  });

  it("crosses a month and a year end", () => {
    expect(rangeBounds("2026-12-31", "2026-12-31")!.until.getTime()).toBe(new Date(2027, 0, 1).getTime());
    expect(defaultRange(new Date(2027, 0, 3))).toEqual({ from: "2026-12-28", to: "2027-01-03" });
  });

  it("says what is wrong with a range that cannot be read", () => {
    expect(rangeProblem("", "2026-12-16")).toBe("Pick both days.");
    expect(rangeProblem("2026-02-30", "2026-03-01")).toBe("Pick both days.");
    expect(rangeProblem("2026-12-16", "2026-12-15")).toBe("The first day is after the last day.");
    expect(rangeProblem("2026-12-15", "2026-12-15")).toBeNull();
    expect(rangeBounds("2026-12-16", "2026-12-15")).toBeNull();
  });

  it("reads and words a day", () => {
    expect(startOfDay("2026-12-15")!.getDate()).toBe(15);
    expect(dayHeading(new Date(2026, 11, 15))).toBe("Tuesday 15 December 2026");
  });
});
