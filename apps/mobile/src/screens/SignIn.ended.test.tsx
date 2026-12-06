import { act, fireEvent, render, screen } from "@testing-library/react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as shared from "@figbloom/shared";
import { LAST_LOGIN_KEY, saveLastLogin } from "../lib/lastLogin";
import { ThemeProvider } from "../ui/ThemeContext";
import { SignIn } from "./SignIn";

// FIG-1907: on an API build, a session the server (or its own expiry) ended brings the person back to sign-in with a short
// notice and the school and login ID of the last sign-in filled in; the password is never kept.

jest.mock("lucide-react-native", () => new Proxy({}, { get: (_target, name) => (name === "__esModule" ? true : () => null) }));
jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  signInWithEmail: jest.fn(),
  resolveLoginId: jest.fn(),
  searchSchools: jest.fn(),
}));

const signInWithEmail = shared.signInWithEmail as unknown as jest.Mock;
const resolveLoginId = shared.resolveLoginId as unknown as jest.Mock;
const searchSchools = shared.searchSchools as unknown as jest.Mock;

const SCHOOL: shared.SchoolSearchResult = { id: "tenant-1", name: "Kijani Ridge Academy", slug: "kijani", county: "Nairobi" };

beforeEach(async () => {
  await AsyncStorage.clear();
  signInWithEmail.mockReset().mockResolvedValue("user-1");
  resolveLoginId.mockReset().mockResolvedValue({ display_name: "Rose A.", email: "pt-0002@login.kijani.figbloom.internal" });
  searchSchools.mockReset().mockResolvedValue([SCHOOL]);
});
afterEach(() => shared.initBackend({ kind: "supabase" }));

const open = (props: { endedAtStart?: shared.SignOutReason | null } = {}) => render(<ThemeProvider><SignIn {...props} /></ThemeProvider>);

describe("after a session ended by itself", () => {
  it.each([
    ["unauthorized", "Your session ended. Sign in again to continue."],
    ["expired", "Your 8-hour session ended. Sign in again to continue."],
  ] as const)("says so, in short, for %s", async (reason, text) => {
    open({ endedAtStart: reason });
    // The first render of the file can run into a cold Babel cache, which is slower than findBy's default second.
    expect(await screen.findByText("Signed out", {}, { timeout: 8000 })).toBeTruthy();
    expect(screen.getByText(text)).toBeTruthy();
  });

  it("has no notice and fills in nothing when nothing ended, even if a last login is kept", async () => {
    await saveLastLogin({ kind: "id", school: SCHOOL, loginId: "PT-0002" });
    open();
    expect(await screen.findByText("Sign in with the login your school gave you.")).toBeTruthy();
    expect(screen.queryByText("Signed out")).toBeNull();
    expect(screen.getByText("School")).toBeTruthy();
    expect(screen.queryByText("Kijani Ridge Academy")).toBeNull();
    expect(resolveLoginId).not.toHaveBeenCalled();
  });

  it("fills in the school and ID of the last sign-in, looks the ID up, and is ready for the password", async () => {
    await saveLastLogin({ kind: "id", school: SCHOOL, loginId: "PT-0002" });
    open({ endedAtStart: "unauthorized" });
    expect(await screen.findByText("Kijani Ridge Academy")).toBeTruthy();
    expect(await screen.findByText("Signing in as Rose A.")).toBeTruthy();
    expect(resolveLoginId).toHaveBeenCalledTimes(1);
    expect(resolveLoginId).toHaveBeenCalledWith("tenant-1", "PT-0002");
    expect(screen.getByDisplayValue("PT-0002")).toBeTruthy();
    expect(screen.getByPlaceholderText("••••••••")).toBeTruthy();
    expect(screen.getByDisplayValue("")).toBeTruthy(); // the password field: empty, never prefilled
  });

  it("fills in a school admin's e-mail on the e-mail form", async () => {
    await saveLastLogin({ kind: "email", email: "grace@kijani.sc.ke" });
    open({ endedAtStart: "expired" });
    expect(await screen.findByDisplayValue("grace@kijani.sc.ke")).toBeTruthy();
    expect(screen.getByText("School admins sign in with the email they were set up with.")).toBeTruthy();
    expect(resolveLoginId).not.toHaveBeenCalled();
  });

  it("shows the plain form with the notice when there is no last login", async () => {
    open({ endedAtStart: "unauthorized" });
    expect(await screen.findByText("Signed out")).toBeTruthy();
    expect(screen.getByText("School")).toBeTruthy();
    expect(resolveLoginId).not.toHaveBeenCalled();
  });

  it("shows the notice and the plain form when the last login is unreadable", async () => {
    await AsyncStorage.setItem(LAST_LOGIN_KEY, "{oops");
    open({ endedAtStart: "unauthorized" });
    expect(await screen.findByText("Signed out")).toBeTruthy();
    expect(screen.getByText("School")).toBeTruthy();
  });

  it("takes the notice away when the person signs in", async () => {
    await saveLastLogin({ kind: "email", email: "grace@kijani.sc.ke" });
    open({ endedAtStart: "unauthorized" });
    await screen.findByDisplayValue("grace@kijani.sc.ke");
    fireEvent.changeText(screen.getByPlaceholderText("••••••••"), "s3cret-pass");
    await act(async () => { fireEvent.press(screen.getByText("Sign in")); });
    expect(signInWithEmail).toHaveBeenCalledWith("grace@kijani.sc.ke", "s3cret-pass");
    expect(screen.queryByText("Signed out")).toBeNull();
  });
});

describe("keeping the last login for next time", () => {
  async function signInWithSchoolAndId() {
    open();
    fireEvent.changeText(await screen.findByPlaceholderText("Start typing your school's name"), "Kijani");
    fireEvent.press(await screen.findByText("Kijani Ridge Academy"));
    const id = await screen.findByPlaceholderText("e.g. PT-0029");
    fireEvent.changeText(id, "PT-0002");
    fireEvent(id, "blur");
    await screen.findByText("Signing in as Rose A.");
    fireEvent.changeText(screen.getByPlaceholderText("••••••••"), "s3cret-pass");
    await act(async () => { fireEvent.press(screen.getByText("Sign in")); });
  }

  it("on an API build keeps the school and ID after a sign-in, and never the password", async () => {
    shared.initBackend({ kind: "api", apiUrl: "https://api.example.test" });
    await signInWithSchoolAndId();
    expect(signInWithEmail).toHaveBeenCalledWith("pt-0002@login.kijani.figbloom.internal", "s3cret-pass");
    const raw = (await AsyncStorage.getItem(LAST_LOGIN_KEY)) ?? "";
    expect(JSON.parse(raw)).toEqual({ kind: "id", school: SCHOOL, loginId: "PT-0002" });
    expect(raw).not.toContain("s3cret-pass");
    expect(raw).not.toContain("figbloom.internal");
  });

  it("on an API build keeps a school admin's e-mail, and never the password", async () => {
    shared.initBackend({ kind: "api", apiUrl: "https://api.example.test" });
    open();
    fireEvent.press(await screen.findByText("School admin? Sign in with your email"));
    fireEvent.changeText(screen.getByPlaceholderText("you@school.sc.ke"), " grace@kijani.sc.ke ");
    fireEvent.changeText(screen.getByPlaceholderText("••••••••"), "s3cret-pass");
    await act(async () => { fireEvent.press(screen.getByText("Sign in")); });
    const raw = (await AsyncStorage.getItem(LAST_LOGIN_KEY)) ?? "";
    expect(JSON.parse(raw)).toEqual({ kind: "email", email: "grace@kijani.sc.ke" });
    expect(raw).not.toContain("s3cret-pass");
  });

  it("keeps nothing when the sign-in is refused", async () => {
    shared.initBackend({ kind: "api", apiUrl: "https://api.example.test" });
    signInWithEmail.mockRejectedValue({ code: "unauthorized", message: "wrong password" });
    await signInWithSchoolAndId();
    expect(await AsyncStorage.getItem(LAST_LOGIN_KEY)).toBeNull();
  });

  it("on a Supabase build keeps nothing at all", async () => {
    await signInWithSchoolAndId();
    expect(signInWithEmail).toHaveBeenCalledTimes(1);
    expect(await AsyncStorage.getItem(LAST_LOGIN_KEY)).toBeNull();
  });
});
