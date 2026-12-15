import { Linking, Text as MockText } from "react-native";
import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { NAV, type AdminArea } from "@figbloom/shared";
import { ConsoleSwitchProvider, type Console } from "./lib/consoleSwitch";
import type { OrgSession, PlatformSession } from "./lib/outsideSession";
import type { StaffSession } from "./lib/staffSession";
import { OrgNavigation } from "./orgNavigation";
import { PlatformNavigation } from "./platformNavigation";
import { StaffNavigation } from "./staffNavigation";
import { ThemeProvider } from "./ui/ThemeContext";

// Each console's shell opens for its role: its name and context, its areas as cards, "not on the phone yet" for those with no
// screen, the switcher for someone who holds more than one console, and sign-out on the Account tab. The navigators are stand-ins (navTestUtils.tsx); everything the shells draw is real.

jest.mock("@react-navigation/native", () => jest.requireActual("./navTestUtils").fakeNative());
jest.mock("@react-navigation/bottom-tabs", () => jest.requireActual("./navTestUtils").fakeTabs());
jest.mock("@react-navigation/native-stack", () => jest.requireActual("./navTestUtils").fakeStack());
jest.mock("lucide-react-native", () => new Proxy({}, { get: (_target, name) => (name === "__esModule" ? true : () => null) }));
jest.mock("./calls/CallProvider", () => ({ CallProvider: ({ children }: { children: unknown }) => children }));
jest.mock("./lib/signOut", () => ({ signOutOfThisPhone: jest.fn(() => Promise.resolve()) }));
const { signOutOfThisPhone } = jest.requireMock("./lib/signOut") as { signOutOfThisPhone: jest.Mock };
jest.mock("./components/FingerprintSetting", () => ({ FingerprintSetting: () => null }));
jest.mock("./components/PrivacyLinks", () => ({ PrivacyLinks: () => null }));
// The phone's own screens that staff reach from their console are tested on their own; here each is a marker.
jest.mock("./screens/chat/ChatList", () => ({ ChatList: () => <MockText>THE CHAT LIST</MockText> }));
jest.mock("./screens/chat/ChatThread", () => ({ ChatThread: () => null }));
jest.mock("./screens/teacher/Items", () => ({ TeacherItems: () => <MockText>MY ITEMS</MockText> }));
jest.mock("./screens/admin/MyLeave", () => ({ MyLeave: () => <MockText>MY LEAVE</MockText> }));
jest.mock("./screens/staff/StaffVisitors", () => ({ StaffVisitors: () => <MockText>STAFF VISITORS</MockText> }));
jest.mock("./screens/teacher/Notices", () => ({ TeacherNotices: () => <MockText>TEACHER NOTICES</MockText> }));
jest.mock("./screens/org/OrgDashboard", () => ({ OrgDashboard: () => <MockText>ORG DASHBOARD</MockText> }));
jest.mock("./screens/org/OrgSchools", () => ({
  OrgSchools: ({ onActInsideSchool }: { onActInsideSchool?: (target: { orgId: string; orgName: string; schoolId: string; schoolName: string }) => void }) => (
    <>
      <MockText>ORG SCHOOLS</MockText>
      {onActInsideSchool && (
        <MockText onPress={() => onActInsideSchool({ orgId: "org-1", orgName: "Kijani Schools Trust", schoolId: "t-1", schoolName: "Kijani Ridge High" })}>
          ACT INSIDE TEST SCHOOL
        </MockText>
      )}
    </>
  ),
}));
jest.mock("./screens/org/OrgAdmins", () => ({ OrgAdmins: () => <MockText>ORG ADMINS</MockText> }));
jest.mock("./screens/org/OrgAudit", () => ({ OrgAudit: () => <MockText>ORG AUDIT</MockText> }));
jest.mock("./screens/platform/PlatformTenants", () => ({ PlatformTenants: () => <MockText>PLATFORM TENANTS</MockText> }));
jest.mock("./screens/platform/PlatformOrganizations", () => ({ PlatformOrganizations: () => <MockText>PLATFORM ORGANIZATIONS</MockText> }));
jest.mock("./screens/platform/PlatformHealth", () => ({ PlatformHealth: () => <MockText>PLATFORM HEALTH</MockText> }));
jest.mock("./screens/platform/PlatformUsage", () => ({ PlatformUsage: () => <MockText>PLATFORM USAGE</MockText> }));
jest.mock("./screens/platform/PlatformIncidents", () => ({ PlatformIncidents: () => <MockText>PLATFORM INCIDENTS</MockText> }));
jest.mock("./screens/platform/PlatformBilling", () => ({
  PlatformSubscriptions: () => <MockText>PLATFORM SUBSCRIPTIONS</MockText>,
  PlatformInvoices: () => <MockText>PLATFORM INVOICES</MockText>,
}));
jest.mock("./screens/platform/PlatformAudit", () => ({ PlatformAudit: () => <MockText>PLATFORM AUDIT</MockText> }));
jest.mock("./screens/teacher/Account", () => ({ TeacherAccount: () => <MockText>STAFF ACCOUNT</MockText> }));
jest.mock("./lib/useHrLeaveAccess", () => ({ useHrLeaveAccess: jest.fn() }));
const { useHrLeaveAccess } = jest.requireMock("./lib/useHrLeaveAccess") as { useHrLeaveAccess: jest.Mock };

const ORG: OrgSession["organizations"][number] = { id: "org-1", name: "Kijani Schools Trust", slug: "kijani-trust", status: "active" };
const orgSession = (organizations = [ORG]): OrgSession => ({ role: "org_admin", accent: "#7A1F2B", profileId: "joyce", fullName: "Joyce Mwangi", organizations });
const platformSession: PlatformSession = { role: "super_admin", accent: "#7A1F2B", profileId: "mike", fullName: "Mike Otieno" };
const staffSession = (adminAreas: AdminArea[] = []): StaffSession => ({
  role: "staff", accent: "#7A1F2B", profileId: "peter", tenantId: "school-1", fullName: "Peter Otieno", country: "KE", adminAreas,
  school: { name: "Kijani Ridge", slug: "kijani" }, title: "Bursar",
});

/** The theme shows nothing until it has read the person's saved choice, so each test waits for the console's own title. */
async function open(ui: React.ReactElement, title: string, held: { current: Console; consoles: Console[]; switchTo?: jest.Mock } ) {
  const switchTo = held.switchTo ?? jest.fn();
  render(
    <ThemeProvider>
      <ConsoleSwitchProvider value={{ current: held.current, consoles: held.consoles, canSwitch: held.consoles.length > 1, switchTo }}>{ui}</ConsoleSwitchProvider>
    </ThemeProvider>,
  );
  await act(async () => {});
  await screen.findByText(title, {}, { timeout: 5000 });
  return switchTo;
}

const press = async (text: string) => { await act(async () => { fireEvent.press(screen.getByText(text)); }); };

let openURL: jest.SpyInstance;
beforeEach(() => {
  signOutOfThisPhone.mockClear();
  useHrLeaveAccess.mockReset().mockReturnValue(null);
  openURL = jest.spyOn(Linking, "openURL").mockResolvedValue(true);
});
afterEach(() => openURL.mockRestore());

describe("the organization console", () => {
  it("opens for an org admin with its name, the organization and every area of the web console as a card", async () => {
    await open(<OrgNavigation session={orgSession()} />, "Organization console", { current: "org", consoles: ["org"] });
    expect(screen.getByText("Joyce Mwangi · Kijani Schools Trust")).toBeTruthy();
    for (const item of NAV.org_admin) expect(screen.getByText(item.label)).toBeTruthy();
    expect(screen.queryByText("On the web")).toBeNull();
  });

  it("has no switcher for someone who holds only this console", async () => {
    await open(<OrgNavigation session={orgSession()} />, "Organization console", { current: "org", consoles: ["org"] });
    expect(screen.queryByText("Switch console")).toBeNull();
  });

  it("opens the phone's own Schools screen directly without the web fallback", async () => {
    await open(<OrgNavigation session={orgSession()} />, "Organization console", { current: "org", consoles: ["org"] });
    await press("Schools");
    expect(await screen.findByText("ORG SCHOOLS")).toBeTruthy();
    expect(screen.queryByText("Schools is not on the phone yet")).toBeNull();
  });

  it("says how many organizations an org admin runs, and opens the phone's Dashboard screen", async () => {
    const two = orgSession([ORG, { ...ORG, id: "org-2", name: "Coast Academies", slug: "coast" }]);
    await open(<OrgNavigation session={two} />, "Organization console", { current: "org", consoles: ["org"] });
    expect(screen.getByText("Joyce Mwangi · 2 organizations")).toBeTruthy();
    await press("Dashboard");
    expect(await screen.findByText("ORG DASHBOARD")).toBeTruthy();
  });

  it("says when the organization is still waiting for Figbloom to approve it", async () => {
    await open(<OrgNavigation session={orgSession([{ ...ORG, status: "pending" }])} />, "Organization console", { current: "org", consoles: ["org"] });
    expect(screen.getByText(/Kijani Schools Trust is waiting for Figbloom to approve it/)).toBeTruthy();
  });

  it("shows and clears the ActingForBanner when an org admin acts inside a member school", async () => {
    await open(<OrgNavigation session={orgSession()} />, "Organization console", { current: "org", consoles: ["org"] });
    await press("Schools");
    await press("ACT INSIDE TEST SCHOOL");

    expect(await screen.findByText(/Acting for/)).toBeTruthy();
    expect(screen.getByText(/Kijani Ridge High/)).toBeTruthy();

    await press("Exit to organization");
    expect(screen.queryByText(/Exit to organization/)).toBeNull();
  });

  it("signs out from the Account tab", async () => {
    await open(<OrgNavigation session={orgSession()} />, "Organization console", { current: "org", consoles: ["org"] });
    await press("Account");
    expect(await screen.findByText("Organization administrator")).toBeTruthy();
    await press("Sign out");
    expect(signOutOfThisPhone).toHaveBeenCalledTimes(1);
  });
});

describe("the platform console", () => {
  it("opens for a platform admin with its name and every area of the web console, under the web's headings", async () => {
    await open(<PlatformNavigation session={platformSession} />, "Platform console", { current: "platform", consoles: ["platform"] });
    expect(screen.getByText("Mike Otieno · Figbloom")).toBeTruthy();
    for (const item of NAV.super_admin) expect(screen.getByText(item.label)).toBeTruthy();
    for (const heading of ["Customers", "Content", "Operations", "Billing", "Security"]) expect(screen.getByText(heading)).toBeTruthy();
    expect(screen.queryByText("Switch console")).toBeNull();
  });

  it("opens active areas on the phone and leaves web-only areas on the web", async () => {
    await open(<PlatformNavigation session={platformSession} />, "Platform console", { current: "platform", consoles: ["platform"] });
    await press("System health");
    expect(await screen.findByText("PLATFORM HEALTH")).toBeTruthy();
  });

  it("opens web-only platform pages like Impersonation log on the web at the platform's own address", async () => {
    await open(<PlatformNavigation session={platformSession} />, "Platform console", { current: "platform", consoles: ["platform"] });
    await press("Impersonation log");
    expect(await screen.findByText("Impersonation log is not on the phone yet")).toBeTruthy();
    await press("Open it on the web");
    expect(openURL).toHaveBeenCalledWith("https://schoolmanagement.figbloom.org/platform/impersonation");
  });

  it("signs out from the Account tab", async () => {
    await open(<PlatformNavigation session={platformSession} />, "Platform console", { current: "platform", consoles: ["platform"] });
    await press("Account");
    expect(await screen.findByText("Platform administrator")).toBeTruthy();
    await press("Sign out");
    expect(signOutOfThisPhone).toHaveBeenCalledTimes(1);
  });
});

describe("the staff console", () => {
  it("opens for other staff with its name, the school and the pages every member of staff has", async () => {
    await open(<StaffNavigation session={staffSession()} />, "Staff console", { current: "staff", consoles: ["staff"] });
    expect(screen.getByText("Peter Otieno · Kijani Ridge")).toBeTruthy();
    for (const label of ["Notices", "Chats", "Loans", "My items"]) expect(screen.getByText(label)).toBeTruthy();
    // As on the web: the visitor log only for those who hold that area, leave only where HR runs it.
    expect(screen.queryByText("Visitors")).toBeNull();
    expect(screen.queryByText("Leave")).toBeNull();
    expect(screen.queryByText("Switch console")).toBeNull();
  });

  it("lists Visitors for those who hold the visitors area, and Leave where Figbloom HR runs the school's leave", async () => {
    useHrLeaveAccess.mockReturnValue({ status: "available", approver: false });
    await open(<StaffNavigation session={staffSession(["visitors"])} />, "Staff console", { current: "staff", consoles: ["staff"] });
    expect(screen.getByText("Visitors")).toBeTruthy();
    expect(screen.getByText("Leave")).toBeTruthy();
  });

  it.each([["Notices", "TEACHER NOTICES"], ["Chats", "THE CHAT LIST"], ["My items", "MY ITEMS"], ["Leave", "MY LEAVE"]])("opens the phone's own screen for %s, not the not-on-the-phone page", async (row, marker) => {
    useHrLeaveAccess.mockReturnValue({ status: "available", approver: false });
    await open(<StaffNavigation session={staffSession()} />, "Staff console", { current: "staff", consoles: ["staff"] });
    await press(row);
    expect(await screen.findByText(marker)).toBeTruthy();
    expect(screen.queryByText(`${row} is not on the phone yet`)).toBeNull();
  });

  it("opens Visitors on the phone for staff who hold the visitors area", async () => {
    await open(<StaffNavigation session={staffSession(["visitors"])} />, "Staff console", { current: "staff", consoles: ["staff"] });
    await press("Visitors");
    expect(await screen.findByText("STAFF VISITORS")).toBeTruthy();
    expect(screen.queryByText("Visitors is not on the phone yet")).toBeNull();
  });

  it("says a page the phone has no screen for is not on the phone yet, and opens it in this school on the web", async () => {
    await open(<StaffNavigation session={staffSession()} />, "Staff console", { current: "staff", consoles: ["staff"] });
    await press("Loans");
    expect(await screen.findByText("Loans is not on the phone yet")).toBeTruthy();
    await press("Open it on the web");
    expect(openURL).toHaveBeenCalledWith("https://schoolmanagement.figbloom.org/s/kijani/staff/loans");
  });

  it("offers the switcher to staff who hold admin areas, and switches to the admin console from it", async () => {
    const switchTo = await open(<StaffNavigation session={staffSession(["fees"])} />, "Staff console", { current: "staff", consoles: ["admin", "staff"] });
    await press("Switch console");
    await press("School admin");
    expect(switchTo).toHaveBeenCalledWith("admin");
  });

  it("shows the account screen staff have in the other consoles on the Account tab", async () => {
    await open(<StaffNavigation session={staffSession()} />, "Staff console", { current: "staff", consoles: ["staff"] });
    await press("Account");
    expect(await screen.findByText("STAFF ACCOUNT")).toBeTruthy();
  });
});
