import { NAV } from "@figbloom/shared";
import { webUrlFor } from "./consoleScreens";
import { ORG_DETAILS, ORG_SCREENS, orgWebUrl } from "./orgScreens";
import { PLATFORM_DETAILS, PLATFORM_SCREENS, platformWebUrl } from "./platformScreens";
import { STAFF_DETAILS, staffScreensFor, staffWebUrl } from "./staffScreens";

// The console lists are the web console's own (NAV in packages/shared), so a page added there reaches the phone's list.

// lucide-react-native ships ES modules, which Jest does not transform; the icons are not what this test is about.
jest.mock("lucide-react-native", () => new Proxy({}, { get: (_target, name) => (name === "__esModule" ? true : () => null) }));

describe("the organization console's list", () => {
  it("has a card for every page of the web's organization console, in its order and under its headings", () => {
    expect(ORG_SCREENS.map((s) => [s.to, s.label, s.group])).toEqual(NAV.org_admin.map((i) => [i.to, i.label, i.group]));
  });
  it("says something about each page in its own words, rather than the fallback", () => {
    for (const item of NAV.org_admin) expect(ORG_DETAILS[item.to]).toBeDefined();
  });
  it("maps every page of the web's organization console to its phone screen", () => {
    expect(ORG_SCREENS.map((s) => [s.to, s.phone])).toEqual([
      ["dashboard", "OrgDashboard"],
      ["schools", "OrgSchools"],
      ["admins", "OrgAdmins"],
      ["audit", "OrgAudit"],
    ]);
  });
  it("sends a page to the organization's own address, the picker for several organizations, and sign-in for none", () => {
    expect(orgWebUrl(["kijani-trust"], "schools")).toBe("https://schoolmanagement.figbloom.org/org/kijani-trust/schools");
    expect(orgWebUrl(["a", "b"], "schools")).toBe("https://schoolmanagement.figbloom.org/org-picker");
    expect(orgWebUrl([], "schools")).toBe("https://schoolmanagement.figbloom.org/signin");
  });
});

describe("the platform console's list", () => {
  it("has a card for every page of the web's platform console, in its order and under its headings", () => {
    expect(PLATFORM_SCREENS.map((s) => [s.to, s.label, s.group])).toEqual(NAV.super_admin.map((i) => [i.to, i.label, i.group]));
  });
  it("says something about each page in its own words, rather than the fallback", () => {
    for (const item of NAV.super_admin) expect(PLATFORM_DETAILS[item.to]).toBeDefined();
  });
  it("maps every active platform page to its phone screen, keeps Curriculum, Impersonation and SMS on the web, and uses absolute addresses", () => {
    expect(PLATFORM_SCREENS.map((s) => [s.to, s.phone])).toEqual([
      ["/platform/tenants", "PlatformTenants"],
      ["/platform/organizations", "PlatformOrganizations"],
      ["/platform/curriculum", undefined],
      ["/platform/health", "PlatformHealth"],
      ["/platform/usage", "PlatformUsage"],
      ["/platform/incidents", "PlatformIncidents"],
      ["/platform/subscriptions", "PlatformSubscriptions"],
      ["/platform/invoices", "PlatformInvoices"],
      ["/platform/sms", undefined],
      ["/platform/impersonation", undefined],
      ["/platform/audit", "PlatformAudit"],
    ]);
    expect(platformWebUrl("/platform/tenants")).toBe("https://schoolmanagement.figbloom.org/platform/tenants");
  });
});

describe("the staff console's list", () => {
  const labels = (areas: Parameters<typeof staffScreensFor>[0]["adminAreas"], staffLeave: boolean) => staffScreensFor({ adminAreas: areas, staffLeave }).map((s) => s.label);

  it("lists what every member of staff has, in the web console's order, and never Account (a tab) or My HR (needs HR's own status)", () => {
    expect(labels([], false)).toEqual(["Notices", "Chats", "Loans", "My items"]);
  });
  it("adds Visitors only for the visitors area, and Leave only where HR runs the school's leave, as the web does", () => {
    expect(labels(["visitors"], false)).toEqual(["Visitors", "Notices", "Chats", "Loans", "My items"]);
    expect(labels(["fees"], true)).toEqual(["Notices", "Chats", "Leave", "Loans", "My items"]);
  });
  it("points Visitors, Notices, Chats, My items and Leave at the phone's own screens and leaves Loans for the web", () => {
    const phone = Object.fromEntries(staffScreensFor({ adminAreas: ["visitors"], staffLeave: true }).map((s) => [s.label, s.phone]));
    expect(phone).toEqual({
      Visitors: "Visitors",
      Notices: "Notices",
      Chats: "Chats",
      Leave: "MyLeave",
      Loans: undefined,
      "My items": "Items",
    });
  });
  it("only ever lists pages the web's staff console has", () => {
    const web = new Set(NAV.staff.map((i) => i.to));
    for (const to of Object.keys(STAFF_DETAILS)) expect(web.has(to)).toBe(true);
  });
  it("opens a page in the staff member's own school on the web", () => {
    expect(staffWebUrl("kijani", "staff/notices")).toBe("https://schoolmanagement.figbloom.org/s/kijani/staff/notices");
  });
});

describe("webUrlFor", () => {
  it("joins a relative page to the console's base, and leaves an absolute one as it is", () => {
    expect(webUrlFor("/org/acme", "audit")).toBe("https://schoolmanagement.figbloom.org/org/acme/audit");
    expect(webUrlFor("", "/platform/audit")).toBe("https://schoolmanagement.figbloom.org/platform/audit");
  });
});
