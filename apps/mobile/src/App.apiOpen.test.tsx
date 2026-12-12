import { Pressable as MockPressable, Text as MockText } from "react-native";
import { act, configure, fireEvent, render, screen } from "@testing-library/react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as shared from "@figbloom/shared";
import App from "../App";
import { NO_CONNECTION_TITLE, SAVED_COPY_MESSAGE, TRY_AGAIN } from "./components/OfflineNotice";
import { clearSessionEnded, noteSessionEnded } from "./lib/apiSessionEnd";
import { prepareApiSession } from "./lib/apiSwitch";
import { signOutOfThisPhone } from "./lib/signOut";

// FIG-1907 (M3 wave 2): the phone opens for every role on an API build. Unlike App.api.test.tsx, nothing from @figbloom/shared is
// replaced here: the shared client, the session reads and the school reads run for real, over a fake `fetch` that answers as apps/api
// would, so what is tested is what the person ends up looking at.

jest.mock("react-native-safe-area-context", () => ({ SafeAreaProvider: ({ children }: { children: unknown }) => children, SafeAreaInsetsContext: jest.requireActual("react").createContext(null) }));
jest.mock("./lib/client", () => ({}));
jest.mock("./lib/signOut", () => ({ signOutOfThisPhone: jest.fn(() => Promise.resolve()) }));
jest.mock("./pushNotifications", () => ({ registerPushToken: jest.fn() }));
jest.mock("./screens/driver/locationTask", () => ({ stopLocationTracking: jest.fn() }));
jest.mock("./lib/apiSwitch", () => ({ prepareApiSession: jest.fn() }));
// The lock shows the school's colour the session carries, so the read of the school profile can be seen.
jest.mock("./components/FingerprintLock", () => ({
  FingerprintLock: ({ children, accent }: { children: unknown; accent: string }) => (<><MockText>{`ACCENT ${accent}`}</MockText>{children}</>),
}));
// The step-up sheets are tested in components/StepUpHost.test.tsx; App only has to mount the host.
jest.mock("./components/StepUpHost", () => ({ StepUpHost: () => null }));
jest.mock("./data", () => ({ ParentDataProvider: ({ children }: { children: unknown }) => children }));
jest.mock("./studentData", () => ({ StudentDataProvider: ({ children }: { children: unknown }) => children }));
jest.mock("./screens/SignIn", () => ({
  SignIn: ({ suspendedAtStart, unsupportedAtStart, endedAtStart }: { suspendedAtStart?: boolean; unsupportedAtStart?: boolean; endedAtStart?: string | null }) => (
    <>
      <MockText>SIGN-IN SCREEN</MockText>
      {suspendedAtStart && <MockText>SUSPENDED NOTICE</MockText>}
      {unsupportedAtStart && <MockText>NOT ON THE PHONE NOTICE</MockText>}
      {endedAtStart && <MockText>{`ENDED: ${endedAtStart}`}</MockText>}
    </>
  ),
}));
// The password screen is a marker with a button that stands for "the password was changed on the server".
jest.mock("./screens/ChoosePassword", () => ({
  ChoosePassword: ({ onDone }: { onDone: () => void }) => <MockPressable onPress={onDone}><MockText>CHOOSE-PASSWORD SCREEN</MockText></MockPressable>,
}));
jest.mock("./navigation", () => ({ Navigation: ({ role }: { role: string }) => <MockText>HOME OF THE {role.toUpperCase()}</MockText> }));
jest.mock("./teacherNavigation", () => {
  const { useConsoleSwitch } = jest.requireActual("./lib/consoleSwitch");
  return {
    TeacherNavigation: () => {
      const { canSwitch } = useConsoleSwitch();
      return (<><MockText>HOME OF THE TEACHER</MockText>{canSwitch && <MockText>CAN SWITCH TO ADMIN</MockText>}</>);
    },
  };
});
jest.mock("./adminNavigation", () => ({ AdminNavigation: ({ session }: { session: { school: { name: string } } }) => <MockText>{`ADMIN CONSOLE: ${session.school.name}`}</MockText> }));
jest.mock("./staffNavigation", () => ({ StaffNavigation: () => <MockText>STAFF CONSOLE</MockText> }));
jest.mock("./orgNavigation", () => ({ OrgNavigation: ({ session }: { session: { organizations: { name: string }[] } }) => <MockText>{`ORG CONSOLE: ${session.organizations.map((o) => o.name).join(", ")}`}</MockText> }));
jest.mock("./platformNavigation", () => ({ PlatformNavigation: ({ session }: { session: { fullName: string } }) => <MockText>{`PLATFORM CONSOLE: ${session.fullName}`}</MockText> }));

// The first test of a cold run pays for transforming the shared package inside its first wait.
configure({ asyncUtilTimeout: 8000 });

const SCHOOL = "11111111-1111-4111-8111-111111111111";
const ORG = "33333333-3333-4333-8333-333333333333";
const USER = "99999999-9999-4999-8999-999999999999";
const SESSION = { token: "tok-1", expiresAt: "2099-01-01T00:00:00.000Z", userId: USER };
const SAVED_KEY = `${shared.SAVED_SESSION_KEY}.${USER}`;

type Reply = { status?: number; body?: unknown; networkError?: boolean };
type Route = Reply | (() => Reply);

/** The server: answers by "METHOD /path", and records what it was asked. `down`: nothing can be reached. */
const server = { routes: {} as Record<string, Route>, calls: [] as string[], down: false };
const fakeFetch = async (input: unknown, init?: { method?: string }): Promise<unknown> => {
  const url = new URL(String(input));
  const key = `${(init?.method ?? "GET").toUpperCase()} ${url.pathname}`;
  server.calls.push(key);
  if (server.down) throw new TypeError("Network request failed");
  const route = server.routes[key];
  const reply: Reply = route ? (typeof route === "function" ? route() : route) : { status: 404, body: { error: { code: "not_found", message: `fake: no route ${key}` } } };
  if (reply.networkError) throw new TypeError("Network request failed");
  const status = reply.status ?? 200;
  return { ok: status < 400, status, headers: { get: () => null }, text: async () => (reply.body === undefined ? "" : JSON.stringify(reply.body)) };
};

const user = (over: Record<string, unknown> = {}) => ({ id: USER, full_name: "Wanjiru Kamau", email: "w@school.test", must_change_password: false, platform_role: null, ...over });
const membership = (role: string, over: Record<string, unknown> = {}) => ({ tenantId: SCHOOL, role, loginId: "XX-0001", tenantStatus: "active", ...over });
const me = (over: Record<string, unknown> = {}) => ({
  user: user(), session: { id: "s1", expiresAt: SESSION.expiresAt }, memberships: [membership("parent")], membershipsComplete: true,
  authz: { role: "parent", tenantId: SCHOOL, isSuperAdmin: false }, ...over,
});
const tenant = { id: SCHOOL, name: "Alliance High", slug: "alliance", status: "active", timezone: "Africa/Nairobi", organizationId: ORG };
const schoolProfile = { schoolProfile: { tenantId: SCHOOL, name: "Alliance High", slug: "alliance", status: "active", timezone: "Africa/Nairobi", organizationId: ORG, country: "ke", accent: "#112233" } };
const permissions = (items: string[]) => ({ body: { role: "teacher", tenantId: SCHOOL, mayAdminister: false, isOrgAdminForTenant: false, isSuperAdmin: false, delegatedPermissions: [], actingVia: "membership", items, page: { limit: 200, next_cursor: null } } });
const refused = (status: number, code: string): Reply => ({ status, body: { error: { code, message: "no" } } });

/** The server with the person `role` in the school, holding `areas` (permission codes `area.*`). */
function serveSchoolPerson(role: string, o: { areas?: string[]; mustChange?: boolean } = {}) {
  server.routes = {
    "GET /v1/auth/me": { body: me({ user: user({ must_change_password: o.mustChange ?? false }), memberships: [membership(role)], authz: { role, tenantId: SCHOOL, isSuperAdmin: false } }) },
    [`GET /v1/tenants/${SCHOOL}`]: { body: tenant },
    [`GET /v1/tenants/${SCHOOL}/school-profile`]: { body: schoolProfile },
    "GET /v1/rbac/permissions": permissions((o.areas ?? []).map((a) => `area.${a}`)),
  };
}

const prepare = prepareApiSession as unknown as jest.Mock;
const signOut = signOutOfThisPhone as unknown as jest.Mock;

beforeEach(async () => {
  await AsyncStorage.clear();
  clearSessionEnded();
  server.routes = {};
  server.calls = [];
  server.down = false;
  globalThis.fetch = fakeFetch as unknown as typeof fetch;
  shared.initBackend({ kind: "api", apiUrl: "https://api.example.test" });
  shared.resetApiClient();
  shared.forgetApiSchools();
  // What the phone's client does when the server ends the session (apiSessionEnd.ts), without the saved-copy clean-up, so a test can
  // tell "signed out" from "opened the saved copy".
  shared.setApiAuthHandlers({ onSignedOut: (reason) => noteSessionEnded(reason) });
  shared.setApiTokenStore(shared.createMemoryTokenStore(SESSION));
  prepare.mockReset().mockResolvedValue(undefined);
  signOut.mockClear();
});
afterEach(() => {
  shared.resetApiClient();
  shared.initBackend({ kind: "supabase" });
  clearSessionEnded();
});

const open = () => render(<App />);
const calledSchool = () => server.calls.filter((c) => c.startsWith("GET /v1/tenants/") || c.startsWith("GET /v1/rbac/") || c.startsWith("GET /v1/org/"));

describe("every role opens on an API build", () => {
  it.each([
    ["parent", "HOME OF THE PARENT"],
    ["student", "HOME OF THE STUDENT"],
    ["driver", "HOME OF THE DRIVER"],
    ["teacher", "HOME OF THE TEACHER"],
    ["staff", "STAFF CONSOLE"],
    ["school_admin", "ADMIN CONSOLE: Alliance High"],
  ])("opens a %s", async (role, home) => {
    serveSchoolPerson(role);
    open();
    expect(await screen.findByText(home)).toBeTruthy();
    expect(screen.queryByText("SIGN-IN SCREEN")).toBeNull();
    // The school and the person's role in it are what every later call is for.
    expect(shared.apiClient().activeTenant()).toBe(SCHOOL);
    expect(shared.apiActiveRole()).toBe(role);
  });

  it("opens a school administrator in the colour of their school's profile, and the others in the web's default", async () => {
    serveSchoolPerson("school_admin");
    open();
    expect(await screen.findByText("ADMIN CONSOLE: Alliance High")).toBeTruthy();
    expect(screen.getByText("ACCENT #112233")).toBeTruthy();
  });

  it("opens a parent in the default colour and reads no school profile", async () => {
    serveSchoolPerson("parent");
    open();
    expect(await screen.findByText("HOME OF THE PARENT")).toBeTruthy();
    expect(screen.getByText("ACCENT #1B4D2E")).toBeTruthy();
    expect(server.calls).not.toContain(`GET /v1/tenants/${SCHOOL}/school-profile`);
    expect(server.calls).not.toContain("GET /v1/rbac/permissions");
  });

  it("opens a teacher who holds admin areas with the way to the admin console, and one who holds none without", async () => {
    serveSchoolPerson("teacher", { areas: ["fees"] });
    const first = open();
    expect(await screen.findByText("CAN SWITCH TO ADMIN")).toBeTruthy();
    first.unmount();
    shared.forgetApiSchools(); // the person's permissions are kept for a few seconds per school

    serveSchoolPerson("teacher", { areas: [] });
    open();
    expect(await screen.findByText("HOME OF THE TEACHER")).toBeTruthy();
    expect(screen.queryByText("CAN SWITCH TO ADMIN")).toBeNull();
  });

  it("opens other staff who hold an area on the admin console, and the visitor log alone on their own", async () => {
    serveSchoolPerson("staff", { areas: ["fees"] });
    const first = open();
    expect(await screen.findByText("ADMIN CONSOLE: Alliance High")).toBeTruthy();
    first.unmount();
    shared.forgetApiSchools();

    serveSchoolPerson("staff", { areas: ["visitors"] });
    open();
    expect(await screen.findByText("STAFF CONSOLE")).toBeTruthy();
  });

  it("opens a parent and a learner from what the phone saved, and saves nothing for a teacher", async () => {
    serveSchoolPerson("parent");
    const first = open();
    await screen.findByText("HOME OF THE PARENT");
    expect(JSON.parse((await AsyncStorage.getItem(SAVED_KEY)) ?? "null")).toEqual({ role: "parent", accent: "#1B4D2E", profileId: USER, country: "KE", tenantId: SCHOOL });
    first.unmount();

    await AsyncStorage.clear();
    serveSchoolPerson("teacher");
    open();
    await screen.findByText("HOME OF THE TEACHER");
    expect(await AsyncStorage.getItem(SAVED_KEY)).toBeNull();
  });
});

describe("the people who belong to no school", () => {
  it("opens a platform administrator without reading any school", async () => {
    server.routes = { "GET /v1/auth/me": { body: me({ user: user({ platform_role: "super_admin" }), memberships: [], authz: { role: "super_admin", tenantId: null, isSuperAdmin: true } }) } };
    open();
    expect(await screen.findByText("PLATFORM CONSOLE: Wanjiru Kamau")).toBeTruthy();
    expect(calledSchool()).toEqual([]);
    expect(shared.apiClient().activeTenant()).toBeNull();
  });

  it("opens an organization administrator on the organizations they run, with no school", async () => {
    server.routes = {
      "GET /v1/auth/me": { body: me({ memberships: [], authz: { role: "org_admin", tenantId: null, isSuperAdmin: false } }) },
      "GET /v1/org/organizations": { body: { items: [{ id: ORG, name: "Kijani Schools Trust", slug: "kijani-trust", kind: "group_owner", status: "active" }], page: { limit: 200, next_cursor: null } } },
    };
    open();
    expect(await screen.findByText("ORG CONSOLE: Kijani Schools Trust")).toBeTruthy();
    expect(server.calls.filter((c) => c.startsWith("GET /v1/tenants/"))).toEqual([]);
    expect(shared.apiClient().activeTenant()).toBeNull();
  });

  it("refuses an organization administrator who runs no organization, with the notice, and signs the phone out", async () => {
    server.routes = {
      "GET /v1/auth/me": { body: me({ memberships: [], authz: { role: "org_admin", tenantId: null, isSuperAdmin: false } }) },
      "GET /v1/org/organizations": { body: { items: [], page: { limit: 200, next_cursor: null } } },
    };
    open();
    expect(await screen.findByText("NOT ON THE PHONE NOTICE")).toBeTruthy();
    expect(signOut).toHaveBeenCalled();
  });
});

describe("an account the phone cannot open", () => {
  it("is refused with the notice, not a crash, and signed out, when it has no profile row (no school, no organization)", async () => {
    server.routes = { "GET /v1/auth/me": { body: me({ memberships: [], authz: null }) } };
    open();
    expect(await screen.findByText("NOT ON THE PHONE NOTICE")).toBeTruthy();
    expect(screen.queryByText("HOME OF THE PARENT")).toBeNull();
    expect(signOut).toHaveBeenCalled();
  });

  it("is refused with the notice when its role is one the app does not know", async () => {
    server.routes = { "GET /v1/auth/me": { body: me({ memberships: [membership("auditor")] }) } };
    open();
    expect(await screen.findByText("NOT ON THE PHONE NOTICE")).toBeTruthy();
  });

  it("is signed out with the suspended notice when its school is suspended", async () => {
    server.routes = {
      "GET /v1/auth/me": { body: me({ memberships: [membership("parent", { tenantStatus: "suspended" })] }) },
      [`GET /v1/tenants/${SCHOOL}`]: refused(403, "forbidden"),
    };
    open();
    expect(await screen.findByText("SUSPENDED NOTICE")).toBeTruthy();
    expect(signOut).toHaveBeenCalled();
  });
});

describe("a session the server no longer honours", () => {
  it("shows sign-in with the reason when the server answers 401 to who is signed in", async () => {
    server.routes = { "GET /v1/auth/me": refused(401, "unauthorized") };
    open();
    expect(await screen.findByText("ENDED: unauthorized")).toBeTruthy();
    expect(shared.apiClient().store.get()).toBeNull();
  });

  it("shows sign-in, not the saved copy, when the 401 comes part-way through the read", async () => {
    await AsyncStorage.setItem(SAVED_KEY, JSON.stringify({ role: "parent", accent: "#7A1F2B", profileId: USER, country: "KE", tenantId: SCHOOL }));
    serveSchoolPerson("parent");
    server.routes[`GET /v1/tenants/${SCHOOL}`] = refused(401, "unauthorized");
    open();
    expect(await screen.findByText("ENDED: unauthorized")).toBeTruthy();
    expect(screen.queryByText("HOME OF THE PARENT")).toBeNull();
    expect(screen.queryByText(SAVED_COPY_MESSAGE)).toBeNull();
    expect(shared.apiClient().store.get()).toBeNull();
  });

  it("shows sign-in when nothing is kept on the phone", async () => {
    shared.setApiTokenStore(shared.createMemoryTokenStore(null));
    open();
    expect(await screen.findByText("SIGN-IN SCREEN")).toBeTruthy();
    expect(server.calls).toEqual([]);
  });
});

describe("with no signal", () => {
  const savedParent = { role: "parent", accent: "#7A1F2B", profileId: USER, country: "KE", tenantId: SCHOOL };

  it("opens a parent from the identity the phone saved, with the note that it may be out of date, and makes their school active", async () => {
    await AsyncStorage.setItem(SAVED_KEY, JSON.stringify(savedParent));
    server.down = true;
    open();
    expect(await screen.findByText("HOME OF THE PARENT")).toBeTruthy();
    expect(screen.getByText(SAVED_COPY_MESSAGE)).toBeTruthy();
    expect(screen.queryByText("SIGN-IN SCREEN")).toBeNull();
    expect(shared.apiClient().activeTenant()).toBe(SCHOOL);
    expect(shared.apiActiveRole()).toBe("parent");
    expect(shared.apiClient().store.get()).not.toBeNull();
  });

  it("opens the saved identity too when the server is reached for who is signed in but not for the school", async () => {
    await AsyncStorage.setItem(SAVED_KEY, JSON.stringify(savedParent));
    serveSchoolPerson("parent");
    server.routes[`GET /v1/tenants/${SCHOOL}`] = { networkError: true };
    open();
    expect(await screen.findByText(SAVED_COPY_MESSAGE)).toBeTruthy();
    expect(screen.getByText("HOME OF THE PARENT")).toBeTruthy();
  });

  it("says there is no connection, not sign-in, for a person with nothing saved (a teacher's screens are live data)", async () => {
    server.down = true;
    open();
    expect(await screen.findByText(NO_CONNECTION_TITLE)).toBeTruthy();
    expect(screen.queryByText("SIGN-IN SCREEN")).toBeNull();
  });

  it("goes back to normal when the school can be read again", async () => {
    await AsyncStorage.setItem(SAVED_KEY, JSON.stringify(savedParent));
    server.down = true;
    open();
    await screen.findByText(SAVED_COPY_MESSAGE);
    server.down = false;
    serveSchoolPerson("parent");
    await act(async () => { fireEvent.press(screen.getByText(TRY_AGAIN)); });
    await screen.findByText("HOME OF THE PARENT");
    expect(screen.queryByText(SAVED_COPY_MESSAGE)).toBeNull();
  });
});

describe("a school-issued password that has to be replaced", () => {
  it("opens on the password screen without asking the server for anything the password gate refuses, then reads the school once it is chosen", async () => {
    serveSchoolPerson("teacher", { areas: ["fees"], mustChange: true });
    open();
    expect(await screen.findByText("CHOOSE-PASSWORD SCREEN")).toBeTruthy();
    expect(calledSchool()).toEqual([]);

    // The server now lets the person in: the screen's work is done, and the phone reads the school for the full session.
    serveSchoolPerson("teacher", { areas: ["fees"] });
    await act(async () => { fireEvent.press(screen.getByText("CHOOSE-PASSWORD SCREEN")); });
    expect(await screen.findByText("CAN SWITCH TO ADMIN")).toBeTruthy();
    expect(screen.queryByText("CHOOSE-PASSWORD SCREEN")).toBeNull();
    expect(calledSchool()).toContain(`GET /v1/tenants/${SCHOOL}`);
  });

  it("opens a parent on the password screen too, and is not asked again once it is chosen", async () => {
    serveSchoolPerson("parent", { mustChange: true });
    open();
    expect(await screen.findByText("CHOOSE-PASSWORD SCREEN")).toBeTruthy();
    serveSchoolPerson("parent", { mustChange: true }); // the server's answer lags: the choice already made is not undone
    await act(async () => { fireEvent.press(screen.getByText("CHOOSE-PASSWORD SCREEN")); });
    expect(await screen.findByText("HOME OF THE PARENT")).toBeTruthy();
    expect(screen.queryByText("CHOOSE-PASSWORD SCREEN")).toBeNull();
  });
});
