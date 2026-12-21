import { Pressable as MockPressable, Text as MockText } from "react-native";
import { act, fireEvent, render, screen } from "@testing-library/react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as shared from "@figbloom/shared";
import App from "../App";
import { NO_CONNECTION_TITLE, SAVED_COPY_MESSAGE, TRY_AGAIN } from "./components/OfflineNotice";

// FIG-1487: opening the app with no signal showed the sign-in screen, so the saved fees and results could never be
// reached. "Cannot reach the server" is not "signed out".

// Everything the App renders around the sign-in decision is replaced by a marker: what is tested is which one shows.
jest.mock("react-native-safe-area-context", () => ({ SafeAreaProvider: ({ children }: { children: unknown }) => children, SafeAreaInsetsContext: jest.requireActual("react").createContext(null) }));
jest.mock("./lib/client", () => ({}));
// The keychain read and the clearing of the Supabase-era login are tested in lib/apiSwitch.test.ts; here the test stands in for the keychain.
jest.mock("./lib/apiSwitch", () => ({ prepareApiSession: jest.fn(() => Promise.resolve()) }));
jest.mock("./lib/signOut", () => ({ signOutOfThisPhone: jest.fn(() => Promise.resolve()) }));
const { signOutOfThisPhone } = jest.requireMock("./lib/signOut") as { signOutOfThisPhone: jest.Mock };
jest.mock("./pushNotifications", () => ({ registerPushToken: jest.fn() }));
const { registerPushToken } = jest.requireMock("./pushNotifications") as { registerPushToken: jest.Mock };
jest.mock("./screens/driver/locationTask", () => ({ stopLocationTracking: jest.fn() }));
// The lock is replaced by a marker that says whether it was told to be required (the admin screens), then shows its children.
jest.mock("./components/FingerprintLock", () => ({
  FingerprintLock: ({ children, required, onLeave }: { children: unknown; required?: boolean; onLeave?: { label: string } }) => (
    <>
      <MockText>{required ? "LOCK REQUIRED" : "LOCK OPTIONAL"}</MockText>
      {onLeave && <MockText>{`LEAVE: ${onLeave.label}`}</MockText>}
      {children}
    </>
  ),
}));
// The step-up sheets are tested in components/StepUpHost.test.tsx; App only has to mount the host.
jest.mock("./components/StepUpHost", () => ({ StepUpHost: () => null }));
jest.mock("./data", () => ({ ParentDataProvider: ({ children }: { children: unknown }) => children }));
jest.mock("./studentData", () => ({ StudentDataProvider: ({ children }: { children: unknown }) => children }));
jest.mock("./screens/SignIn", () => ({
  SignIn: ({ unsupportedAtStart }: { unsupportedAtStart?: boolean }) => (
    <>
      <MockText>SIGN-IN SCREEN</MockText>
      {unsupportedAtStart && <MockText>NOT ON THE PHONE NOTICE</MockText>}
    </>
  ),
}));
jest.mock("./screens/ChoosePassword", () => ({ ChoosePassword: () => <MockText>CHOOSE-PASSWORD SCREEN</MockText> }));
jest.mock("./navigation", () => ({ Navigation: ({ role }: { role: string }) => <MockText>HOME OF THE {role.toUpperCase()}</MockText> }));
// The two staff consoles are markers too; the teacher's has the "Admin screens" row a real More screen has.
jest.mock("./teacherNavigation", () => {
  const { useConsoleSwitch } = jest.requireActual("./lib/consoleSwitch");
  return {
    TeacherNavigation: () => {
      const { canSwitch, switchTo } = useConsoleSwitch();
      return (
        <>
          <MockText>HOME OF THE TEACHER</MockText>
          {canSwitch && <MockPressable onPress={() => switchTo("admin")}><MockText>Admin screens</MockText></MockPressable>}
        </>
      );
    },
  };
});
// The admin console is a marker with the way back the real Home screen has: to the console the person came from.
jest.mock("./adminNavigation", () => {
  const { useConsoleSwitch } = jest.requireActual("./lib/consoleSwitch");
  return {
    AdminNavigation: () => {
      const { consoles, canSwitch, switchTo } = useConsoleSwitch();
      const back = consoles.find((c: string) => c !== "admin");
      return (
        <>
          <MockText>ADMIN CONSOLE</MockText>
          {canSwitch && <MockPressable onPress={() => switchTo(back)}><MockText>Back from admin</MockText></MockPressable>}
        </>
      );
    },
  };
});
// Staff's own console is a marker with the way to the admin screens, which a member of staff who holds areas has (the switcher's job).
jest.mock("./staffNavigation", () => {
  const { useConsoleSwitch } = jest.requireActual("./lib/consoleSwitch");
  return {
    StaffNavigation: () => {
      const { canSwitch, switchTo } = useConsoleSwitch();
      return (
        <>
          <MockText>STAFF CONSOLE</MockText>
          {canSwitch && <MockPressable onPress={() => switchTo("admin")}><MockText>Switch to admin</MockText></MockPressable>}
        </>
      );
    },
  };
});
jest.mock("./orgNavigation", () => ({ OrgNavigation: ({ session }: { session: { organizations: { name: string }[] } }) => <MockText>{`ORG CONSOLE: ${session.organizations.map((o) => o.name).join(", ")}`}</MockText> }));
jest.mock("./platformNavigation", () => ({ PlatformNavigation: ({ session }: { session: { fullName: string } }) => <MockText>{`PLATFORM CONSOLE: ${session.fullName}`}</MockText> }));
// The phone's own calls are shared functions (packages/shared session.ts), so those are what stands in for the server here.
jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  askWhoIsSignedIn: jest.fn(), fetchPhoneProfile: jest.fn(), fetchPhoneSchool: jest.fn(), onSessionChange: jest.fn(), fetchMyAdminAreas: jest.fn(),
  fetchMyOrganizations: jest.fn(),
}));

const askWhoIsSignedIn = shared.askWhoIsSignedIn as unknown as jest.Mock;
const fetchPhoneProfile = shared.fetchPhoneProfile as unknown as jest.Mock;
const fetchPhoneSchool = shared.fetchPhoneSchool as unknown as jest.Mock;
const onSessionChange = shared.onSessionChange as unknown as jest.Mock;
const fetchMyAdminAreas = shared.fetchMyAdminAreas as unknown as jest.Mock;
const fetchMyOrganizations = shared.fetchMyOrganizations as unknown as jest.Mock;
const ORG = { id: "org-1", name: "Kijani Schools Trust", slug: "kijani-trust", status: "active" };

const REFUSED = { name: "AuthApiError", message: "invalid JWT", status: 401 };
const NO_LOGIN = { name: "AuthSessionMissingError", message: "Auth session missing!" };

type Profile = { role: string; tenant_id: string | null; full_name: string; login_id: string | null; must_change_password: boolean; staff_title?: string | null };
const parentProfile: Profile = { role: "parent", tenant_id: "school-1", full_name: "Rose A.", login_id: "PT-0002", must_change_password: false };

/** The server, with what it would answer when it is up. `down`: nothing can be reached. `refuses`: it answers, and says no. */
const server = { down: false, refuses: null as null | typeof REFUSED | typeof NO_LOGIN, profile: parentProfile as Profile | null };

/** What shared's askWhoIsSignedIn answers: no signal, a login the server refuses or does not have, or the person. */
const whoIsSignedIn = async () => {
  if (server.down) return "no-signal";
  if (server.refuses) return "signed-out";
  return { id: "ann" };
};
/** What fetchPhoneProfile does: throws when the read fails (no signal), answers null for no profile row. */
const profileRead = async () => {
  if (server.down) throw new Error("TypeError: Network request failed");
  return server.profile;
};

const SAVED_KEY = "figbloom.session.v1.ann";
const savedParent = { role: "parent", accent: "#7A1F2B", profileId: "ann", country: "KE", tenantId: "school-1" };
/** A session in the keychain's token store (the API build's login), with the person's user id stored at sign-in. */
const storeLogin = () => shared.setApiTokenStore(shared.createMemoryTokenStore({ token: "t", expiresAt: "2999-01-01T00:00:00Z", userId: "ann" }));
const savePhoneIdentity = () => AsyncStorage.setItem(SAVED_KEY, JSON.stringify(savedParent));

beforeEach(async () => {
  await AsyncStorage.clear();
  shared.resetApiClient();
  shared.initBackend({ kind: "api", apiUrl: "https://api.example.test" });
  shared.setApiTokenStore(shared.createMemoryTokenStore(null)); // nobody signed in until a test calls storeLogin()
  server.down = false;
  server.refuses = null;
  server.profile = parentProfile;
  askWhoIsSignedIn.mockReset().mockImplementation(whoIsSignedIn);
  fetchPhoneProfile.mockReset().mockImplementation(profileRead);
  fetchPhoneSchool.mockReset().mockResolvedValue({ accent: "#7A1F2B", country: "KE", name: "Kijani Ridge", slug: "kijani", timezone: null });
  onSessionChange.mockReset().mockReturnValue(() => {});
  fetchMyAdminAreas.mockReset().mockResolvedValue([]);
  fetchMyOrganizations.mockReset().mockResolvedValue([ORG]);
  registerPushToken.mockClear();
  signOutOfThisPhone.mockClear();
});

const open = () => render(<App />);

describe("opening the app", () => {
  it("shows the sign-in screen when the server says nobody is signed in", async () => {
    server.refuses = NO_LOGIN;
    open();
    expect(await screen.findByText("SIGN-IN SCREEN")).toBeTruthy();
  });

  it("opens the person's home and saves who they are when the server answers", async () => {
    await storeLogin();
    open();
    expect(await screen.findByText("HOME OF THE PARENT")).toBeTruthy();
    expect(screen.queryByText(SAVED_COPY_MESSAGE)).toBeNull();
    expect(JSON.parse((await AsyncStorage.getItem(SAVED_KEY)) ?? "null")).toEqual(savedParent);
  });

  it("with no signal, opens the saved home with a note that it may be out of date, not the sign-in screen", async () => {
    await storeLogin();
    await savePhoneIdentity();
    server.down = true;
    open();
    expect(await screen.findByText("HOME OF THE PARENT")).toBeTruthy();
    expect(screen.getByText(SAVED_COPY_MESSAGE)).toBeTruthy();
    expect(screen.queryByText("SIGN-IN SCREEN")).toBeNull();
  });

  it("goes back to normal when Try again finds the server", async () => {
    await storeLogin();
    await savePhoneIdentity();
    server.down = true;
    open();
    await screen.findByText(SAVED_COPY_MESSAGE);

    server.down = false;
    await act(async () => { fireEvent.press(screen.getByText(TRY_AGAIN)); });

    await screen.findByText("HOME OF THE PARENT");
    expect(screen.queryByText(SAVED_COPY_MESSAGE)).toBeNull();
  });

  it("with no signal and nothing saved yet, says there is no connection instead of asking for a password", async () => {
    await storeLogin();
    server.down = true;
    open();
    expect(await screen.findByText(NO_CONNECTION_TITLE)).toBeTruthy();
    expect(screen.queryByText("SIGN-IN SCREEN")).toBeNull();
  });

  it("shows the sign-in screen with no signal when nobody is signed in on the phone", async () => {
    await savePhoneIdentity(); // left over, with no login to go with it: it must not open anything
    server.down = true;
    open();
    expect(await screen.findByText("SIGN-IN SCREEN")).toBeTruthy();
  });

  it("does not open a saved home for a login the server refuses", async () => {
    await storeLogin();
    await savePhoneIdentity();
    server.refuses = REFUSED;
    open();
    expect(await screen.findByText("SIGN-IN SCREEN")).toBeTruthy();
    expect(screen.queryByText("HOME OF THE PARENT")).toBeNull();
  });

  it("opens the saved home when the login is confirmed but the profile cannot be read", async () => {
    await storeLogin();
    await savePhoneIdentity();
    // The login check gets through, then the profile read fails.
    fetchPhoneProfile.mockRejectedValue(new Error("Network request failed"));
    open();
    expect(await screen.findByText(SAVED_COPY_MESSAGE)).toBeTruthy();
    expect(screen.getByText("HOME OF THE PARENT")).toBeTruthy();
  });

  it("opens a driver's home when the server answers, but saves nothing for a driver", async () => {
    await storeLogin();
    server.profile = { ...parentProfile, role: "driver", full_name: "James Kariuki" };
    open();
    expect(await screen.findByText("HOME OF THE DRIVER")).toBeTruthy();
    expect(await AsyncStorage.getItem(SAVED_KEY)).toBeNull();
  });

  it("gives a driver the no-connection page with no signal: the driver's screen is all live data", async () => {
    await storeLogin();
    server.down = true;
    server.profile = { ...parentProfile, role: "driver", full_name: "James Kariuki" };
    open();
    expect(await screen.findByText(NO_CONNECTION_TITLE)).toBeTruthy();
    expect(screen.queryByText("SIGN-IN SCREEN")).toBeNull();
  });

  it("opens a teacher's home when the server answers, but saves nothing for a teacher", async () => {
    await storeLogin();
    server.profile = { ...parentProfile, role: "teacher", full_name: "Ann Wanjiru", login_id: "TC-0002" };
    open();
    expect(await screen.findByText("HOME OF THE TEACHER")).toBeTruthy();
    expect(screen.getByText("LOCK OPTIONAL")).toBeTruthy();
    expect(screen.queryByText("Admin screens")).toBeNull();
    expect(await AsyncStorage.getItem(SAVED_KEY)).toBeNull();
  });

  it("gives a teacher who holds admin areas a way to the admin screens, which are behind a required lock, and a way back", async () => {
    await storeLogin();
    server.profile = { ...parentProfile, role: "teacher", full_name: "Ann Wanjiru" };
    fetchMyAdminAreas.mockResolvedValue(["leave", "fees"]);
    open();
    await screen.findByText("HOME OF THE TEACHER");
    expect(screen.getByText("LOCK OPTIONAL")).toBeTruthy();

    await act(async () => { fireEvent.press(screen.getByText("Admin screens")); });
    expect(screen.getByText("ADMIN CONSOLE")).toBeTruthy();
    expect(screen.getByText("LOCK REQUIRED")).toBeTruthy();
    expect(screen.getByText("LEAVE: Back to teacher screens")).toBeTruthy();
    expect(screen.queryByText("HOME OF THE TEACHER")).toBeNull();
  });

  it("keeps a teacher whose areas cannot be read on their own screens only", async () => {
    await storeLogin();
    server.profile = { ...parentProfile, role: "teacher" };
    fetchMyAdminAreas.mockRejectedValue(new Error("Network request failed"));
    open();
    expect(await screen.findByText("HOME OF THE TEACHER")).toBeTruthy();
    expect(screen.queryByText("Admin screens")).toBeNull();
  });

  it("opens the admin console, behind a required lock, for a school admin, and saves nothing", async () => {
    await storeLogin();
    server.profile = { ...parentProfile, role: "school_admin", full_name: "Grace Njeri", staff_title: "Principal" };
    open();
    expect(await screen.findByText("ADMIN CONSOLE")).toBeTruthy();
    expect(screen.getByText("LOCK REQUIRED")).toBeTruthy();
    expect(screen.queryByText("LEAVE: Back to teacher screens")).toBeNull();
    expect(fetchMyAdminAreas).not.toHaveBeenCalled(); // a school admin has all of it by role
    expect(await AsyncStorage.getItem(SAVED_KEY)).toBeNull();
  });

  it("opens other staff who hold an area on the admin console, as before, and gives those who hold none their own staff console", async () => {
    await storeLogin();
    server.profile = { ...parentProfile, role: "staff", full_name: "Peter Otieno" };
    fetchMyAdminAreas.mockResolvedValue(["fees"]);
    const first = open();
    expect(await screen.findByText("ADMIN CONSOLE")).toBeTruthy();
    expect(screen.getByText("LOCK REQUIRED")).toBeTruthy();
    first.unmount();

    fetchMyAdminAreas.mockResolvedValue([]);
    open();
    expect(await screen.findByText("STAFF CONSOLE")).toBeTruthy();
    expect(screen.getByText("LOCK OPTIONAL")).toBeTruthy();
    expect(screen.queryByText("SIGN-IN SCREEN")).toBeNull();
    expect(screen.queryByText("NOT ON THE PHONE NOTICE")).toBeNull();
    expect(screen.queryByText("Switch to admin")).toBeNull();
  });

  it("does not open an empty admin console for staff whose only area is the visitor log, which the phone has no screen for: they have their staff console", async () => {
    await storeLogin();
    server.profile = { ...parentProfile, role: "staff", full_name: "Rose Atieno" };
    fetchMyAdminAreas.mockResolvedValue(["visitors"]);
    open();
    expect(await screen.findByText("STAFF CONSOLE")).toBeTruthy();
    expect(screen.queryByText("ADMIN CONSOLE")).toBeNull();
    expect(screen.queryByText("Switch to admin")).toBeNull();
  });

  it("lets other staff who hold an area switch between the admin console (behind a required lock) and their staff console", async () => {
    await storeLogin();
    server.profile = { ...parentProfile, role: "staff", full_name: "Peter Otieno" };
    fetchMyAdminAreas.mockResolvedValue(["fees"]);
    open();
    await screen.findByText("ADMIN CONSOLE");
    expect(screen.getByText("LEAVE: Back to staff screens")).toBeTruthy();

    await act(async () => { fireEvent.press(screen.getByText("Back from admin")); });
    expect(screen.getByText("STAFF CONSOLE")).toBeTruthy();
    expect(screen.getByText("LOCK OPTIONAL")).toBeTruthy();
    expect(screen.queryByText("ADMIN CONSOLE")).toBeNull();

    await act(async () => { fireEvent.press(screen.getByText("Switch to admin")); });
    expect(screen.getByText("ADMIN CONSOLE")).toBeTruthy();
    expect(screen.getByText("LOCK REQUIRED")).toBeTruthy();
  });

  it("keeps a teacher whose only area is the visitor log on their own screens, with no way to an empty admin console", async () => {
    await storeLogin();
    server.profile = { ...parentProfile, role: "teacher" };
    fetchMyAdminAreas.mockResolvedValue(["visitors"]);
    open();
    expect(await screen.findByText("HOME OF THE TEACHER")).toBeTruthy();
    expect(screen.queryByText("Admin screens")).toBeNull();
  });

  it("says there is no connection, not 'sign in', when the areas of other staff cannot be read", async () => {
    await storeLogin();
    server.profile = { ...parentProfile, role: "staff" };
    fetchMyAdminAreas.mockRejectedValue(new Error("Network request failed"));
    open();
    expect(await screen.findByText(NO_CONNECTION_TITLE)).toBeTruthy();
    expect(screen.queryByText("SIGN-IN SCREEN")).toBeNull();
  });

  it("gives a school admin the no-connection page with no signal: the admin screens are all live data", async () => {
    await storeLogin();
    server.down = true;
    server.profile = { ...parentProfile, role: "school_admin" };
    open();
    expect(await screen.findByText(NO_CONNECTION_TITLE)).toBeTruthy();
    expect(screen.queryByText("SIGN-IN SCREEN")).toBeNull();
  });

  it("gives a teacher the no-connection page with no signal, not 'sign in': the teacher's screens are all live data", async () => {
    await storeLogin();
    server.down = true;
    server.profile = { ...parentProfile, role: "teacher" };
    open();
    expect(await screen.findByText(NO_CONNECTION_TITLE)).toBeTruthy();
    expect(screen.queryByText("SIGN-IN SCREEN")).toBeNull();
  });

  it("goes to the teacher's home when Try again finds the server", async () => {
    await storeLogin();
    server.down = true;
    server.profile = { ...parentProfile, role: "teacher" };
    open();
    await screen.findByText(NO_CONNECTION_TITLE);

    server.down = false;
    await act(async () => { fireEvent.press(screen.getByText(TRY_AGAIN)); });

    expect(await screen.findByText("HOME OF THE TEACHER")).toBeTruthy();
    expect(screen.queryByText(NO_CONNECTION_TITLE)).toBeNull();
  });

  it("keeps a teacher with no school (a data problem, not a session) on the sign-in screen", async () => {
    await storeLogin();
    server.profile = { ...parentProfile, role: "teacher", tenant_id: null };
    open();
    expect(await screen.findByText("SIGN-IN SCREEN")).toBeTruthy();
  });

  it("opens an org admin on their organization's console, with the fingerprint lock optional, and saves nothing", async () => {
    await storeLogin();
    server.profile = { ...parentProfile, role: "org_admin", tenant_id: null, full_name: "Joyce Mwangi" };
    open();
    expect(await screen.findByText("ORG CONSOLE: Kijani Schools Trust")).toBeTruthy();
    expect(screen.getByText("LOCK OPTIONAL")).toBeTruthy();
    expect(screen.queryByText("SIGN-IN SCREEN")).toBeNull();
    expect(screen.queryByText("NOT ON THE PHONE NOTICE")).toBeNull();
    expect(signOutOfThisPhone).not.toHaveBeenCalled();
    expect(fetchMyOrganizations).toHaveBeenCalledWith("ann");
    expect(fetchPhoneSchool).not.toHaveBeenCalled(); // they belong to no school
    expect(registerPushToken).not.toHaveBeenCalled(); // the school sends them nothing
    expect(await AsyncStorage.getItem(SAVED_KEY)).toBeNull();
  });

  it("opens an org admin who runs several organizations on the one console, with all of them", async () => {
    await storeLogin();
    server.profile = { ...parentProfile, role: "org_admin", tenant_id: null };
    fetchMyOrganizations.mockResolvedValue([ORG, { ...ORG, id: "org-2", name: "Coast Academies" }]);
    open();
    expect(await screen.findByText("ORG CONSOLE: Kijani Schools Trust, Coast Academies")).toBeTruthy();
  });

  it("opens a platform admin on the platform console, and saves nothing", async () => {
    await storeLogin();
    server.profile = { ...parentProfile, role: "super_admin", tenant_id: null, full_name: "Mike Otieno" };
    open();
    expect(await screen.findByText("PLATFORM CONSOLE: Mike Otieno")).toBeTruthy();
    expect(screen.getByText("LOCK OPTIONAL")).toBeTruthy();
    expect(screen.queryByText("NOT ON THE PHONE NOTICE")).toBeNull();
    expect(signOutOfThisPhone).not.toHaveBeenCalled();
    expect(fetchMyOrganizations).not.toHaveBeenCalled();
    expect(registerPushToken).not.toHaveBeenCalled();
    expect(await AsyncStorage.getItem(SAVED_KEY)).toBeNull();
  });

  it("still signs out an org admin who runs no organization (no membership), and says so on the sign-in screen", async () => {
    await storeLogin();
    server.profile = { ...parentProfile, role: "org_admin", tenant_id: null };
    fetchMyOrganizations.mockResolvedValue([]);
    open();
    expect(await screen.findByText("SIGN-IN SCREEN")).toBeTruthy();
    expect(await screen.findByText("NOT ON THE PHONE NOTICE")).toBeTruthy();
    expect(signOutOfThisPhone).toHaveBeenCalledTimes(1);
  });

  it("says there is no connection, not 'sign in', when an org admin's organizations cannot be read", async () => {
    await storeLogin();
    server.profile = { ...parentProfile, role: "org_admin", tenant_id: null };
    fetchMyOrganizations.mockRejectedValue(new Error("Network request failed"));
    open();
    expect(await screen.findByText(NO_CONNECTION_TITLE)).toBeTruthy();
    expect(screen.queryByText("SIGN-IN SCREEN")).toBeNull();
    expect(signOutOfThisPhone).not.toHaveBeenCalled();
  });

  it("gives an org admin and a platform admin the no-connection page with no signal: their consoles are live data", async () => {
    for (const role of ["org_admin", "super_admin"]) {
      await AsyncStorage.clear();
      await storeLogin();
      server.down = true;
      server.profile = { ...parentProfile, role, tenant_id: null };
      const view = open();
      expect(await screen.findByText(NO_CONNECTION_TITLE)).toBeTruthy();
      expect(screen.queryByText("SIGN-IN SCREEN")).toBeNull();
      view.unmount();
    }
  });

  it("opens again when the login changes (through shared's onSessionChange), and stops listening when the app closes", async () => {
    const stop = jest.fn();
    onSessionChange.mockReturnValue(stop);
    await storeLogin();
    const view = open();
    await screen.findByText("HOME OF THE PARENT");
    expect(onSessionChange).toHaveBeenCalledTimes(1);

    server.refuses = NO_LOGIN;
    await act(async () => { onSessionChange.mock.calls[0][0]({ event: "signed-out", userId: null }); });
    expect(await screen.findByText("SIGN-IN SCREEN")).toBeTruthy();

    view.unmount();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("says nothing about 'not on the phone' to someone who is simply not signed in", async () => {
    server.refuses = NO_LOGIN;
    open();
    expect(await screen.findByText("SIGN-IN SCREEN")).toBeTruthy();
    expect(screen.queryByText("NOT ON THE PHONE NOTICE")).toBeNull();
    expect(signOutOfThisPhone).not.toHaveBeenCalled();
  });
});
