import { describe, expect, it } from "vitest";
import {
  ADMIN_AREAS, ADMIN_AREA_INFO, ADMIN_AREA_PAGES, ADMIN_PAGE_AREA, ADMIN_PRESETS, adminAccessFor, areasOfPresets, describeAreas,
  hasAdminConsole, isAdminArea, mayHoldAdminAreas, mayOpenAdminPage, phoneConsolesFor, presetsWithin, rolesHeldBy, effectiveAreas, showsAdminSwitch, sortAreas, togglePreset, type AdminArea,
} from "./adminAreas";
import { NAV } from "./auth";

describe("admin areas", () => {
  it("are the twelve a school can give (the database also knows \"audit\", which opens nothing: schools do not see the audit log)", () => {
    expect([...ADMIN_AREAS]).toEqual([
      "people", "fees", "academics", "attendance", "transport", "communication",
      "inventory", "activities", "visitors", "medical", "leave", "discipline",
    ]);
    expect(isAdminArea("audit")).toBe(false);
    for (const a of ADMIN_AREAS) expect(ADMIN_AREA_INFO[a].allows.length).toBeGreaterThan(10);
  });
  it("never include settings: that stays with full admins", () => {
    expect(isAdminArea("settings")).toBe(false);
    expect(isAdminArea("fees")).toBe(true);
  });
  it("sort into one order, drop unknowns and repeats", () => {
    expect(sortAreas(["visitors", "fees", "nonsense", "fees", "people"])).toEqual(["people", "fees", "visitors"]);
  });
  it("read as a short list", () => {
    expect(describeAreas(["fees", "people"])).toBe("People, Fees");
    expect(describeAreas([])).toBe("No admin access");
  });
});

describe("presets", () => {
  it("are the jobs the user listed, each with known areas", () => {
    expect(ADMIN_PRESETS.map((p) => p.label)).toEqual([
      "Deputy principal", "Director of studies", "Secretary", "Bursar / accounts", "Operator / data clerk",
      "Receptionist", "Nurse / matron", "Transport manager", "Storekeeper", "Games / clubs master", "Discipline master",
    ]);
    for (const p of ADMIN_PRESETS) for (const a of p.areas) expect(isAdminArea(a)).toBe(true);
  });
  it("give a deputy the running of the school, but not fees", () => {
    const deputy = areasOfPresets(["deputy"]);
    expect(deputy).toEqual(["people", "academics", "attendance", "communication", "activities", "leave"]);
    expect(deputy).not.toContain("fees");
  });
  it("give a bursar fees and nothing else", () => {
    expect(areasOfPresets(["bursar"])).toEqual(["fees"]);
  });
  it("combine as a union when someone holds several", () => {
    expect(areasOfPresets(["bursar", "secretary"])).toEqual(["people", "fees", "communication", "visitors"]);
  });
  it("show as on when every area is held, including smaller presets inside a bigger one", () => {
    const on = presetsWithin(areasOfPresets(["deputy"]));
    expect(on).toContain("deputy");
    expect(on).toContain("dos");
    expect(on).toContain("operator");
    expect(on).not.toContain("bursar");
  });
  it("add their areas when turned on", () => {
    expect(togglePreset(["fees"], "receptionist")).toEqual(["fees", "visitors"]);
  });
  it("take away only what no other held preset needs when turned off", () => {
    const deputyAndSecretary = areasOfPresets(["deputy", "secretary"]);
    expect(togglePreset(deputyAndSecretary, "secretary")).toEqual(areasOfPresets(["deputy"]));
    expect(togglePreset(deputyAndSecretary, "deputy")).toEqual(areasOfPresets(["secretary"]));
  });
  it("take the smaller presets inside them along when turned off", () => {
    expect(togglePreset(areasOfPresets(["deputy"]), "deputy")).toEqual([]);
    expect(togglePreset(areasOfPresets(["deputy", "bursar"]), "deputy")).toEqual(["fees"]);
  });
  it("leave a hand-ticked area alone", () => {
    expect(togglePreset(["fees", "transport"], "bursar")).toEqual(["transport"]);
  });
});

describe("who has the admin console", () => {
  it("is everything for full admins and an org admin acting for the school", () => {
    expect(adminAccessFor("school_admin", [])).toBe("all");
    expect(adminAccessFor("org_admin", [], true)).toBe("all");
    expect(adminAccessFor("org_admin", [])).toEqual([]);
    expect(adminAccessFor("teacher", ["fees"], true)).toBe("all");
  });
  it("limits an API delegated org admin to the explicitly granted areas", () => {
    expect(adminAccessFor("org_admin", ["fees", "attendance"], true, true)).toEqual(["fees", "attendance"]);
    expect(adminAccessFor("org_admin", [], true, true)).toEqual([]);
  });
  it("is their areas for a teacher or other staff", () => {
    expect(adminAccessFor("teacher", ["fees", "people"])).toEqual(["people", "fees"]);
    expect(adminAccessFor("staff", ["visitors"])).toEqual(["visitors"]);
    expect(hasAdminConsole(adminAccessFor("teacher", []))).toBe(false);
  });
  it("is nothing for parents, learners and drivers, whatever a stray row says", () => {
    expect(adminAccessFor("parent", ["fees"])).toEqual([]);
    expect(adminAccessFor("driver", ["transport"])).toEqual([]);
    expect(mayHoldAdminAreas("student")).toBe(false);
    expect(mayHoldAdminAreas("teacher")).toBe(true);
  });
});

describe("school roles", () => {
  const roles = [
    { id: "r1", name: "Exams officer", areas: ["academics", "attendance"] as AdminArea[], holderIds: ["p1"] },
    { id: "r2", name: "Boarding master", areas: ["people", "medical"] as AdminArea[], holderIds: ["p1", "p2"] },
  ];
  it("know who holds them", () => {
    expect(rolesHeldBy(roles, "p1")).toEqual(["r1", "r2"]);
    expect(rolesHeldBy(roles, "p2")).toEqual(["r2"]);
    expect(rolesHeldBy(roles, "p3")).toEqual([]);
  });
  it("add up with direct areas into what someone can do", () => {
    expect(effectiveAreas(["fees"], roles, ["r1"])).toEqual(["fees", "academics", "attendance"]);
    expect(effectiveAreas([], roles, ["r1", "r2"])).toEqual(["people", "academics", "attendance", "medical"]);
    expect(effectiveAreas(["people"], roles, [])).toEqual(["people"]);
  });
  it("are managed on a full-admin-only page", () => {
    expect(mayOpenAdminPage(adminAccessFor("teacher", ["people"]), "admin/access")).toBe(false);
    expect(mayOpenAdminPage("all", "admin/access")).toBe(true);
  });
});

describe("the Teacher | Admin switch", () => {
  it("shows for a teacher with any area", () => {
    expect(showsAdminSwitch("teacher", ["visitors"])).toBe(true);
    expect(showsAdminSwitch("teacher", [])).toBe(false);
  });
  it("shows for other staff only beyond the visitor log, which their own console already has", () => {
    expect(showsAdminSwitch("staff", ["visitors"])).toBe(false);
    expect(showsAdminSwitch("staff", ["visitors", "fees"])).toBe(true);
  });
  it("never shows for full admins or families", () => {
    expect(showsAdminSwitch("school_admin", ["fees"])).toBe(false);
    expect(showsAdminSwitch("parent", ["fees"])).toBe(false);
  });
});

describe("admin pages", () => {
  it("each area's links go to pages that area opens", () => {
    for (const area of ADMIN_AREAS) {
      for (const page of ADMIN_AREA_PAGES[area]) expect(ADMIN_PAGE_AREA[page.to]).toBe(area);
    }
  });
  it("each have an area or are marked full-admin or open", () => {
    for (const item of NAV.school_admin) expect(item.to in ADMIN_PAGE_AREA).toBe(true);
  });
  it("open exactly a bursar's areas", () => {
    const bursar = adminAccessFor("staff", ["fees"]);
    expect(mayOpenAdminPage(bursar, "admin/fees")).toBe(true);
    expect(mayOpenAdminPage(bursar, "admin")).toBe(true);
    expect(mayOpenAdminPage(bursar, "admin/account")).toBe(true);
    expect(mayOpenAdminPage(bursar, "admin/people")).toBe(false);
    expect(mayOpenAdminPage(bursar, "admin/exams")).toBe(false);
  });
  it("keep settings, reports and the assistant for full admins", () => {
    const deputy = adminAccessFor("teacher", areasOfPresets(["deputy"]));
    for (const page of ["admin/settings", "admin/reports", "admin/bloom", "admin/not-a-page"]) {
      expect(mayOpenAdminPage(deputy, page)).toBe(false);
      expect(mayOpenAdminPage("all", page)).toBe(true);
    }
  });
  it("are closed to a teacher without areas", () => {
    expect(mayOpenAdminPage([], "admin")).toBe(false);
    expect(mayOpenAdminPage([], "admin/account")).toBe(false);
  });
});

describe("the consoles the phone app opens", () => {
  it("is the whole admin console, and no teacher one, for a school admin", () => {
    expect(phoneConsolesFor("school_admin", [])).toEqual({ teacher: false, admin: "all" });
  });
  it("is a teacher's own console alone when they hold no areas", () => {
    expect(phoneConsolesFor("teacher", [])).toEqual({ teacher: true, admin: null });
  });
  it("adds the admin console, with exactly their areas, when a teacher holds some", () => {
    expect(phoneConsolesFor("teacher", ["leave", "fees"])).toEqual({ teacher: true, admin: ["fees", "leave"] });
  });
  it("is the admin console alone for other staff who hold areas", () => {
    expect(phoneConsolesFor("staff", ["fees"])).toEqual({ teacher: false, admin: ["fees"] });
  });
  it("keeps the visitors area in the list when it comes with another one", () => {
    expect(phoneConsolesFor("staff", ["visitors", "fees"])).toEqual({ teacher: false, admin: ["fees", "visitors"] });
    expect(phoneConsolesFor("teacher", ["visitors", "leave"])).toEqual({ teacher: true, admin: ["visitors", "leave"] });
  });
  it("is nothing for other staff with no areas, or with the visitors area alone: the phone has no visitor log", () => {
    expect(phoneConsolesFor("staff", [])).toEqual({ teacher: false, admin: null });
    expect(phoneConsolesFor("staff", ["visitors"])).toEqual({ teacher: false, admin: null });
  });
  it("leaves a teacher with only the visitors area on their own console, with no admin one to switch to", () => {
    expect(phoneConsolesFor("teacher", ["visitors"])).toEqual({ teacher: true, admin: null });
  });
  it("is nothing for families, drivers, org admins and super admins: the web is theirs, or another app", () => {
    for (const role of ["parent", "student", "driver", "org_admin", "super_admin"] as const) {
      expect(phoneConsolesFor(role, ["fees"])).toEqual({ teacher: false, admin: null });
    }
  });
});
