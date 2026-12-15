import { describe, expect, it } from "vitest";
import { ADMIN_AREAS } from "./adminAreas";
import { CONSOLE_INFO, consolesFor, type ConsoleId } from "./consoles";
import type { Role } from "./types";

const ROLES: Role[] = ["super_admin", "school_admin", "teacher", "parent", "student", "driver", "org_admin", "staff"];

describe("consolesFor: every role", () => {
  it("gives a school admin the admin console, whatever areas are listed", () => {
    expect(consolesFor({ role: "school_admin" })).toEqual(["admin"]);
    expect(consolesFor({ role: "school_admin", adminAreas: [] })).toEqual(["admin"]);
    expect(consolesFor({ role: "school_admin", adminAreas: ["fees"] })).toEqual(["admin"]);
  });

  it("gives a teacher their own console, and the admin one as well once they hold an area", () => {
    expect(consolesFor({ role: "teacher" })).toEqual(["own"]);
    expect(consolesFor({ role: "teacher", adminAreas: [] })).toEqual(["own"]);
    expect(consolesFor({ role: "teacher", adminAreas: ["leave", "fees"] })).toEqual(["own", "admin"]);
  });

  it("opens a teacher on their own console, never the admin one (the first is where the phone opens)", () => {
    expect(consolesFor({ role: "teacher", adminAreas: ["people"] })[0]).toBe("own");
  });

  it("does not offer a teacher an empty admin console for the visitor log alone, which the phone has no screen for", () => {
    expect(consolesFor({ role: "teacher", adminAreas: ["visitors"] })).toEqual(["own"]);
    expect(consolesFor({ role: "teacher", adminAreas: ["visitors", "leave"] })).toEqual(["own", "admin"]);
  });

  it("gives other staff the staff console, and the admin one too for any area but the visitor log alone", () => {
    expect(consolesFor({ role: "staff" })).toEqual(["staff"]);
    expect(consolesFor({ role: "staff", adminAreas: [] })).toEqual(["staff"]);
    expect(consolesFor({ role: "staff", adminAreas: ["visitors"] })).toEqual(["staff"]);
    expect(consolesFor({ role: "staff", adminAreas: ["fees"] })).toEqual(["admin", "staff"]);
    expect(consolesFor({ role: "staff", adminAreas: ["visitors", "fees"] })).toEqual(["admin", "staff"]);
  });

  it("opens other staff who hold areas on the admin console, as they always have", () => {
    expect(consolesFor({ role: "staff", adminAreas: ["medical"] })[0]).toBe("admin");
  });

  it("gives an org admin the organization console and a platform administrator the platform console, areas or not", () => {
    expect(consolesFor({ role: "org_admin" })).toEqual(["org"]);
    expect(consolesFor({ role: "org_admin", adminAreas: ["fees"] })).toEqual(["org"]);
    expect(consolesFor({ role: "super_admin" })).toEqual(["platform"]);
    expect(consolesFor({ role: "super_admin", adminAreas: ["fees"] })).toEqual(["platform"]);
  });

  it("gives a parent, a learner and a driver no console: they have their own screens", () => {
    for (const role of ["parent", "student", "driver"] as const) {
      expect(consolesFor({ role })).toEqual([]);
      expect(consolesFor({ role, adminAreas: ["fees"] })).toEqual([]);
    }
  });
});

describe("consolesFor: switching", () => {
  const holds = (role: Role, adminAreas: Parameters<typeof consolesFor>[0]["adminAreas"] = []) => consolesFor({ role, adminAreas }).length;

  it("can switch only for a teacher or other staff member who holds a screen of the admin console", () => {
    expect(holds("teacher", ["fees"])).toBe(2);
    expect(holds("staff", ["fees"])).toBe(2);
    for (const none of [holds("teacher"), holds("teacher", ["visitors"]), holds("staff"), holds("staff", ["visitors"]), holds("school_admin"), holds("org_admin"), holds("super_admin")]) {
      expect(none).toBeLessThanOrEqual(1);
    }
  });

  it("lists each console once, and only ones that are named", () => {
    for (const role of ROLES) {
      const list = consolesFor({ role, adminAreas: ADMIN_AREAS });
      expect(new Set(list).size).toBe(list.length);
      for (const id of list) expect(CONSOLE_INFO[id as ConsoleId]).toBeDefined();
    }
  });

  it("hands back a list the caller may change without changing the next answer", () => {
    consolesFor({ role: "teacher", adminAreas: ["fees"] }).push("platform");
    expect(consolesFor({ role: "teacher", adminAreas: ["fees"] })).toEqual(["own", "admin"]);
  });
});

describe("CONSOLE_INFO", () => {
  it("names every console, with a label, a line about it and the words that lead back to it", () => {
    for (const info of Object.values(CONSOLE_INFO)) {
      expect(info.label).not.toBe("");
      expect(info.blurb).not.toBe("");
      expect(info.backLabel).toMatch(/^Back to /);
    }
    // The words the teacher's console has always used on the way back from the admin screens.
    expect(CONSOLE_INFO.own.backLabel).toBe("Back to teacher screens");
  });
});
