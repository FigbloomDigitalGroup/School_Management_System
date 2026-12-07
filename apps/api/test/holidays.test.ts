import { describe, expect, it } from "vitest";
import type { Tx } from "../src/db/sql.js";
import {
  archiveSchoolDayOff,
  assertDayOffRange,
  assertHolidayDate,
  createSchoolDayOff,
  listSchoolHolidays,
} from "../src/modules/academics/holidays.js";

describe("Decision #1: Kenya public holidays and per-school days off", () => {
  it("validates calendar dates and date range ordering", () => {
    expect(assertHolidayDate("2027-06-01", "holiday_date")).toBe("2027-06-01");
    expect(() => assertHolidayDate("2027-02-30", "holiday_date")).toThrow(/valid calendar date/);
    expect(() => assertDayOffRange("2027-06-15", "2027-06-10")).toThrow(/on or after/);
  });

  it("returns shared Kenya statutory holidays alongside active school days off", async () => {
    const tenantId = "11111111-1111-4111-8111-111111111111";
    const tx = {
      async query(sql: string) {
        if (sql.includes("FROM school_profiles")) {
          return { rowCount: 1, rows: [{ country: "ke" }] };
        }
        if (sql.includes("FROM public_holidays")) {
          return {
            rowCount: 2,
            rows: [
              { id: "h1", country_code: "KE", holiday_date: "2027-05-01", name: "Labour Day", created_at: new Date("2027-01-01T00:00:00Z") },
              { id: "h2", country_code: "KE", holiday_date: "2027-06-01", name: "Madaraka Day", created_at: new Date("2027-01-01T00:00:00Z") },
            ],
          };
        }
        if (sql.includes("FROM school_days_off")) {
          return {
            rowCount: 1,
            rows: [
              {
                id: "d1",
                tenant_id: tenantId,
                starts_on: "2027-05-28",
                ends_on: "2027-05-31",
                name: "Term 2 Mid-Term Break",
                kind: "mid_term",
                created_at: new Date("2027-01-15T00:00:00Z"),
                archived_at: null,
              },
            ],
          };
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      },
    } as unknown as Tx;

    const result = await listSchoolHolidays(tx, { tenantId, from: "2027-05-01", to: "2027-06-30" });
    expect(result.country_code).toBe("KE");
    expect(result.public_holidays).toHaveLength(2);
    expect(result.school_days_off).toHaveLength(1);
    expect(result.school_days_off[0]?.name).toBe("Term 2 Mid-Term Break");
  });

  it("creates and archives a school day off with security audit events", async () => {
    const tenantId = "11111111-1111-4111-8111-111111111111";
    const actorUserId = "22222222-2222-4222-8222-222222222222";
    const events: string[] = [];
    let archivedAt: Date | null = null;

    const tx = {
      async query(sql: string) {
        if (sql.includes("INSERT INTO school_days_off")) {
          return {
            rowCount: 1,
            rows: [
              {
                id: "d1",
                tenant_id: tenantId,
                starts_on: "2027-07-10",
                ends_on: "2027-07-10",
                name: "Founder's Day",
                kind: "school_holiday",
                created_at: new Date("2027-01-15T00:00:00Z"),
                archived_at: null,
              },
            ],
          };
        }
        if (sql.includes("FROM school_days_off")) {
          return {
            rowCount: 1,
            rows: [
              {
                id: "d1",
                tenant_id: tenantId,
                starts_on: "2027-07-10",
                ends_on: "2027-07-10",
                name: "Founder's Day",
                kind: "school_holiday",
                created_at: new Date("2027-01-15T00:00:00Z"),
                archived_at: archivedAt,
              },
            ],
          };
        }
        if (sql.includes("UPDATE school_days_off SET archived_at = now()")) {
          archivedAt = new Date("2027-02-01T09:00:00Z");
          return { rowCount: 1, rows: [{ archived_at: archivedAt }] };
        }
        if (sql.includes("INSERT INTO security_audit_events")) {
          events.push("audit");
          return { rowCount: 1, rows: [] };
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      },
    } as unknown as Tx;

    const created = await createSchoolDayOff(tx, {
      tenantId,
      actorUserId,
      starts_on: "2027-07-10",
      ends_on: "2027-07-10",
      name: "  Founder's Day  ",
      kind: "school_holiday",
      ip: null,
    });
    expect(created.name).toBe("Founder's Day");
    expect(created.archived_at).toBeNull();

    const archived = await archiveSchoolDayOff(tx, { tenantId, actorUserId, dayOffId: "d1", ip: null });
    expect(archived.archived_at).toBe("2027-02-01T09:00:00.000Z");
    expect(events).toHaveLength(2);
  });
});
