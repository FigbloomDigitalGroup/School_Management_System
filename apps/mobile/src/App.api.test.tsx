import { Text as MockText } from "react-native";
import { act, render, screen } from "@testing-library/react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as shared from "@figbloom/shared";
import App from "../App";
import { clearSessionEnded, noteSessionEnded, sessionEndedReason } from "./lib/apiSessionEnd";
import { prepareApiSession } from "./lib/apiSwitch";

// FIG-1907: how App.tsx opens on an API build. It waits for the keychain (behind the loading screen) before the first call to
// the server, and when the server or the token's own expiry ends the session it goes back to sign-in and says why. The rest of
// opening (saved copies, no signal, the consoles) is App.test.tsx, which this slice leaves as it was.

jest.mock("react-native-safe-area-context", () => ({ SafeAreaProvider: ({ children }: { children: unknown }) => children, SafeAreaInsetsContext: jest.requireActual("react").createContext(null) }));
jest.mock("./lib/client", () => ({}));
jest.mock("./lib/signOut", () => ({ signOutOfThisPhone: jest.fn(() => Promise.resolve()) }));
jest.mock("./pushNotifications", () => ({ registerPushToken: jest.fn() }));
jest.mock("./screens/driver/locationTask", () => ({ stopLocationTracking: jest.fn() }));
jest.mock("./components/FingerprintLock", () => ({ FingerprintLock: ({ children }: { children: unknown }) => children }));
// The step-up sheets are tested in components/StepUpHost.test.tsx; App only has to mount the host.
jest.mock("./components/StepUpHost", () => ({ StepUpHost: () => null }));
jest.mock("./data", () => ({ ParentDataProvider: ({ children }: { children: unknown }) => children }));
jest.mock("./studentData", () => ({ StudentDataProvider: ({ children }: { children: unknown }) => children }));
jest.mock("./screens/SignIn", () => ({
  SignIn: ({ endedAtStart }: { endedAtStart?: string | null }) => <MockText>{endedAtStart ? `SIGN-IN SCREEN, ENDED: ${endedAtStart}` : "SIGN-IN SCREEN"}</MockText>,
}));
jest.mock("./screens/ChoosePassword", () => ({ ChoosePassword: () => <MockText>CHOOSE-PASSWORD SCREEN</MockText> }));
jest.mock("./navigation", () => ({ Navigation: ({ role }: { role: string }) => <MockText>HOME OF THE {role.toUpperCase()}</MockText> }));
jest.mock("./teacherNavigation", () => ({ TeacherNavigation: () => null }));
jest.mock("./adminNavigation", () => ({ AdminNavigation: () => null }));
jest.mock("./staffNavigation", () => ({ StaffNavigation: () => null }));
jest.mock("./orgNavigation", () => ({ OrgNavigation: () => null }));
jest.mock("./platformNavigation", () => ({ PlatformNavigation: () => null }));
jest.mock("./lib/apiSwitch", () => ({ prepareApiSession: jest.fn() }));
jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  askWhoIsSignedIn: jest.fn(), fetchPhoneProfile: jest.fn(), fetchPhoneSchool: jest.fn(), onSessionChange: jest.fn(), fetchMyAdminAreas: jest.fn(),
  fetchMyOrganizations: jest.fn(),
}));

const askWhoIsSignedIn = shared.askWhoIsSignedIn as unknown as jest.Mock;
const fetchPhoneProfile = shared.fetchPhoneProfile as unknown as jest.Mock;
const fetchPhoneSchool = shared.fetchPhoneSchool as unknown as jest.Mock;
const onSessionChange = shared.onSessionChange as unknown as jest.Mock;
const prepare = prepareApiSession as unknown as jest.Mock;

const parentProfile = { role: "parent", tenant_id: "school-1", full_name: "Rose A.", login_id: "PT-0002", must_change_password: false, staff_title: null };

let signedIn: boolean;
/** The listener App gave to onSessionChange: calling it is the shared client telling the app the login changed. */
let sessionChanged: () => void;

beforeEach(async () => {
  await AsyncStorage.clear();
  clearSessionEnded();
  signedIn = true;
  shared.initBackend({ kind: "api", apiUrl: "https://api.example.test" });
  prepare.mockReset().mockResolvedValue(undefined);
  askWhoIsSignedIn.mockReset().mockImplementation(async () => (signedIn ? { id: "api-ann" } : "signed-out"));
  fetchPhoneProfile.mockReset().mockResolvedValue(parentProfile);
  fetchPhoneSchool.mockReset().mockResolvedValue({ accent: "#7A1F2B", country: "KE", name: "Kijani Ridge", slug: "kijani", timezone: null });
  onSessionChange.mockReset().mockImplementation((listener: () => void) => { sessionChanged = listener; return () => {}; });
});
afterEach(() => {
  shared.initBackend({ kind: "supabase" });
  clearSessionEnded();
});

describe("opening on an API build", () => {
  it("shows the loading screen, and asks the server nothing, until the keychain has been read", async () => {
    let release!: () => void;
    prepare.mockReturnValue(new Promise<void>((r) => { release = r; }));
    render(<App />);
    await act(async () => { await new Promise<void>((r) => { setTimeout(() => r(), 30); }); });
    expect(prepare).toHaveBeenCalled();
    expect(askWhoIsSignedIn).not.toHaveBeenCalled();
    expect(screen.queryByText(/SIGN-IN SCREEN/)).toBeNull();
    expect(screen.queryByText("HOME OF THE PARENT")).toBeNull();

    await act(async () => { release(); });
    expect(await screen.findByText("HOME OF THE PARENT")).toBeTruthy();
    expect(askWhoIsSignedIn).toHaveBeenCalled();
    expect(prepare.mock.invocationCallOrder[0]).toBeLessThan(askWhoIsSignedIn.mock.invocationCallOrder[0]!);
  });

  it("opens the sign-in screen, with no notice, when the keychain held no session", async () => {
    signedIn = false;
    render(<App />);
    expect(await screen.findByText("SIGN-IN SCREEN")).toBeTruthy();
  });

  it("opens the sign-in screen with the notice when the session ran out while the app was closed", async () => {
    signedIn = false;
    prepare.mockImplementation(async () => { noteSessionEnded("expired"); });
    render(<App />);
    expect(await screen.findByText("SIGN-IN SCREEN, ENDED: expired")).toBeTruthy();
  });

  it("forgets an earlier reason once the person is signed in and their screens are open", async () => {
    noteSessionEnded("unauthorized");
    render(<App />);
    expect(await screen.findByText("HOME OF THE PARENT")).toBeTruthy();
    expect(sessionEndedReason()).toBeNull();
  });
});

describe("when the session ends while the app is open", () => {
  async function openHome() {
    render(<App />);
    expect(await screen.findByText("HOME OF THE PARENT")).toBeTruthy();
  }

  it("goes back to sign-in and says the session ended", async () => {
    await openHome();
    await act(async () => {
      // What the shared client does on a 401: clears the token (which tells the app the login changed) and calls onSignedOut.
      signedIn = false;
      noteSessionEnded("unauthorized");
      sessionChanged();
    });
    expect(await screen.findByText("SIGN-IN SCREEN, ENDED: unauthorized")).toBeTruthy();
    expect(screen.queryByText("HOME OF THE PARENT")).toBeNull();
  });

  it("says the same once when onSignedOut fires twice", async () => {
    await openHome();
    await act(async () => {
      signedIn = false;
      noteSessionEnded("unauthorized");
      noteSessionEnded("unauthorized");
      sessionChanged();
      sessionChanged();
    });
    expect(await screen.findAllByText("SIGN-IN SCREEN, ENDED: unauthorized")).toHaveLength(1);
  });
});

describe("on a Supabase build", () => {
  it("does not wait for, or even call, the API start-up", async () => {
    shared.initBackend({ kind: "supabase" });
    render(<App />);
    expect(await screen.findByText("HOME OF THE PARENT")).toBeTruthy();
    expect(prepare).not.toHaveBeenCalled();
  });
});
