import { act, fireEvent, render, screen } from "@testing-library/react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as shared from "@figbloom/shared";
import { commitSignIn, discardSignIn, holdSignIn } from "../lib/signInHold";
import { LAST_LOGIN_KEY, saveLastLogin } from "../lib/lastLogin";
import { ThemeProvider } from "../ui/ThemeContext";
import { ApiSignIn } from "./ApiSignIn";
import { SignIn } from "./SignIn";

// FIG-1907: the sign-in screen of an API build. A school is found by its address, then a login ID (or a school admin's e-mail) and a
// password; after the password the server's steps are shown in order (a new password, two-step set-up or answer) until it says "open".

jest.mock("lucide-react-native", () => jest.requireActual("../components/kitTestUtils").lucideStandIns());
jest.mock("../ui/useReducedMotion", () => ({ useReducedMotion: jest.fn(() => false) }));
jest.mock("../lib/signInHold", () => ({ holdSignIn: jest.fn(), commitSignIn: jest.fn(() => true), discardSignIn: jest.fn() }));
jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  apiLookupSchool: jest.fn(),
  apiSearchSchools: jest.fn(),
  apiLoginWithLoginId: jest.fn(),
  signInWithEmail: jest.fn(),
  apiMe: jest.fn(),
  apiLogout: jest.fn(),
  continueSignIn: jest.fn(),
  apiRequestPasswordReset: jest.fn(),
  apiChangePassword: jest.fn(),
  apiMfaEnroll: jest.fn(),
  apiMfaVerify: jest.fn(),
  apiMfaChallenge: jest.fn(),
}));

const m = (fn: unknown) => fn as jest.Mock;
const apiLookupSchool = m(shared.apiLookupSchool);
const apiSearchSchools = m(shared.apiSearchSchools);
const apiLoginWithLoginId = m(shared.apiLoginWithLoginId);
const signInWithEmail = m(shared.signInWithEmail);
const apiMe = m(shared.apiMe);
const apiLogout = m(shared.apiLogout);
const continueSignIn = m(shared.continueSignIn);
const apiRequestPasswordReset = m(shared.apiRequestPasswordReset);
const apiChangePassword = m(shared.apiChangePassword);
const apiMfaEnroll = m(shared.apiMfaEnroll);
const apiMfaVerify = m(shared.apiMfaVerify);
const apiMfaChallenge = m(shared.apiMfaChallenge);

const TENANT = "11111111-2222-4333-8444-555555555555";
const ENROLMENT: shared.MfaEnrolment = {
  factorId: "f1",
  secret: "JBSWY3DPEHPK3PXP",
  otpauthUri: "otpauth://totp/Figbloom:grace?secret=JBSWY3DPEHPK3PXP&issuer=Figbloom",
  recoveryCodes: ["a1b2c3-d4e5f6", "0f9e8d-7c6b5a", "111111-222222", "333333-444444", "555555-666666", "777777-888888", "999999-aaaaaa", "bbbbbb-cccccc"],
};

const apiErr = (status: number, code: shared.ApiErrorCode, extra: { retryAfterSeconds?: number } = {}) =>
  new shared.ApiError({ status, code, message: `server said ${code}`, ...extra });

function meAnswer(over: { status?: string; must?: boolean; platform?: string | null; memberships?: boolean } = {}) {
  return {
    user: { id: "user-1", full_name: "Grace Wanjiru", email: "grace@kijani.sc.ke", must_change_password: over.must ?? false, platform_role: over.platform ?? null },
    memberships: over.memberships === false ? [] : [{ tenantId: TENANT, role: "teacher", loginId: "TC-0001", tenantStatus: over.status ?? "active" }],
    authz: null,
  };
}

beforeEach(async () => {
  await AsyncStorage.clear();
  shared.initBackend({ kind: "api", apiUrl: "https://api.example.test" });
  for (const fn of [apiLookupSchool, apiSearchSchools, apiLoginWithLoginId, signInWithEmail, apiMe, apiLogout, continueSignIn, apiRequestPasswordReset, apiChangePassword, apiMfaEnroll, apiMfaVerify, apiMfaChallenge, m(holdSignIn), m(commitSignIn), m(discardSignIn)]) fn.mockReset();
  m(commitSignIn).mockReturnValue(true);
  apiLookupSchool.mockResolvedValue({ tenantId: TENANT, name: "Kijani Ridge Academy" });
  apiSearchSchools.mockResolvedValue([]);
  apiLoginWithLoginId.mockResolvedValue({});
  signInWithEmail.mockResolvedValue("user-1");
  apiMe.mockResolvedValue(meAnswer());
  apiLogout.mockResolvedValue(undefined);
  continueSignIn.mockResolvedValue({ kind: "open", path: "/s/kijani" });
  apiRequestPasswordReset.mockResolvedValue(undefined);
  apiChangePassword.mockResolvedValue({ ok: true });
  apiMfaEnroll.mockResolvedValue(ENROLMENT);
  apiMfaVerify.mockResolvedValue(undefined);
  apiMfaChallenge.mockResolvedValue(undefined);
});
afterEach(() => { jest.useRealTimers(); shared.initBackend({ kind: "supabase" }); });

/** Renders the screen and waits for the theme to load (the provider shows nothing until it has), so the form can be typed into at once. */
const open = async (props: React.ComponentProps<typeof ApiSignIn> = {}) => {
  const view = render(<ThemeProvider><ApiSignIn {...props} /></ThemeProvider>);
  await screen.findByText("Figbloom", {}, { timeout: 8000 });
  return view;
};
const find = (text: string | RegExp) => screen.findByText(text, {}, { timeout: 8000 });
const press = async (text: string) => { await act(async () => { fireEvent.press(screen.getByText(text)); }); };
const type = (placeholder: string, value: string) => fireEvent.changeText(screen.getByPlaceholderText(placeholder), value);

/** The school address, "Find my school", the login ID and the password, then Sign in. */
async function fillIdAndPassword(password = "s3cret-pass") {
  type("e.g. alliance", "  Kijani ");
  await press("Find my school");
  await find("Kijani Ridge Academy");
  type("e.g. PT-0029", "TC-0001");
  type("••••••••", password);
}
const signIn = () => press("Sign in");

async function openEmailMode(props: React.ComponentProps<typeof ApiSignIn> = {}) {
  await open(props);
  fireEvent.press(await screen.findByText("School admin? Sign in with your email", {}, { timeout: 8000 }));
}

describe("the school", () => {
  it("is found by its address, shows its name, and can be changed", async () => {
    await open();
    expect(await find("Sign in with the login your school gave you.")).toBeTruthy();
    expect(screen.getByText("School address")).toBeTruthy();
    type("e.g. alliance", "  Kijani ");
    await press("Find my school");
    expect(apiLookupSchool).toHaveBeenCalledWith("Kijani");
    expect(await find("Kijani Ridge Academy")).toBeTruthy();
    expect(screen.getByText("Your ID")).toBeTruthy();
    fireEvent.press(screen.getByText("Change"));
    expect(screen.getByText("School address")).toBeTruthy();
    expect(screen.queryByText("Your ID")).toBeNull();
  });

  it("shows live school-name search suggestions and selects one on tap", async () => {
    jest.useFakeTimers();
    apiSearchSchools.mockResolvedValueOnce([{ tenantId: TENANT, slug: "kijani", name: "Kijani Ridge Academy" }]);
    await open();
    type("e.g. alliance", "Kijani");
    await act(async () => {
      jest.advanceTimersByTime(350);
    });
    expect(apiSearchSchools).toHaveBeenCalledWith("Kijani");
    expect(await find("Kijani Ridge Academy")).toBeTruthy();
    fireEvent.press(screen.getByLabelText("Select Kijani Ridge Academy"));
    expect(screen.getByText("Your ID")).toBeTruthy();
    expect(apiLookupSchool).not.toHaveBeenCalled();
  });

  it("says plainly when there is no school at that address, and offers no list to pick from", async () => {
    apiLookupSchool.mockRejectedValue(new shared.SchoolNotFoundError());
    await open();
    type("e.g. alliance", "nowhere");
    await press("Find my school");
    expect(await find("We could not find a school with that address. Check it with your school.")).toBeTruthy();
    expect(screen.queryByText("Your ID")).toBeNull();
  });

  it("counts down when the look-up is throttled", async () => {
    apiLookupSchool.mockRejectedValue(apiErr(429, "rate_limited", { retryAfterSeconds: 42 }));
    await open();
    type("e.g. alliance", "kijani");
    await press("Find my school");
    expect(await find("Too many tries. Wait before you try again.")).toBeTruthy();
    expect(screen.getAllByText("Try again in 0:42").length).toBeGreaterThan(0);
  });

  it("says there is no signal when the look-up cannot reach the server", async () => {
    apiLookupSchool.mockRejectedValue(apiErr(0, "network_error"));
    await open();
    type("e.g. alliance", "kijani");
    await press("Find my school");
    expect(await find("Can't reach the server. Check your connection and try again.")).toBeTruthy();
  });
});

describe("signing in with a login ID", () => {
  it("holds the session, sends the school's id with the ID and password, and commits it when the server says open", async () => {
    await open();
    await fillIdAndPassword();
    await signIn();
    expect(apiLoginWithLoginId).toHaveBeenCalledWith(TENANT, "TC-0001", "s3cret-pass", { kind: "device", label: expect.any(String) });
    expect(m(holdSignIn).mock.invocationCallOrder[0]).toBeLessThan(apiLoginWithLoginId.mock.invocationCallOrder[0]!);
    expect(continueSignIn).toHaveBeenCalledTimes(1);
    expect(commitSignIn).toHaveBeenCalledTimes(1);
    expect(apiLogout).not.toHaveBeenCalled();
  });

  it("keeps the school and ID for next time, never the password", async () => {
    await open();
    await fillIdAndPassword();
    await signIn();
    const raw = (await AsyncStorage.getItem(LAST_LOGIN_KEY)) ?? "";
    expect(JSON.parse(raw)).toEqual({ kind: "id", school: { id: TENANT, name: "Kijani Ridge Academy", slug: "kijani", county: null }, loginId: "TC-0001" });
    expect(raw).not.toContain("s3cret-pass");
  });

  it("says the ID or password is wrong without saying which, drops the hold and keeps nothing", async () => {
    apiLoginWithLoginId.mockRejectedValue(apiErr(401, "unauthorized"));
    await open();
    await fillIdAndPassword("wrong-password");
    await signIn();
    expect(await find("Check your ID and password.")).toBeTruthy();
    expect(discardSignIn).toHaveBeenCalled();
    expect(continueSignIn).not.toHaveBeenCalled();
    expect(commitSignIn).not.toHaveBeenCalled();
    expect(await AsyncStorage.getItem(LAST_LOGIN_KEY)).toBeNull();
  });

  it("locks the button with a countdown when the server throttles the attempt, and clears the password", async () => {
    apiLoginWithLoginId.mockRejectedValue(apiErr(429, "rate_limited", { retryAfterSeconds: 42 }));
    await open();
    await fillIdAndPassword();
    await signIn();
    expect(await find("Too many tries. Wait before you try again.")).toBeTruthy();
    expect(screen.getByText("Try again in 0:42")).toBeTruthy();
    expect(screen.queryByText("Check your ID and password.")).toBeNull();
    expect(screen.getByPlaceholderText("••••••••").props.value).toBe("");
  });

  it("says there is no signal when the password could not be sent, and nothing is held", async () => {
    apiLoginWithLoginId.mockRejectedValue(apiErr(0, "timeout"));
    await open();
    await fillIdAndPassword();
    await signIn();
    expect(await find("The server took too long to answer. Try again.")).toBeTruthy();
    expect(discardSignIn).toHaveBeenCalled();
  });

  it("drops a held half sign-in when the screen goes away", async () => {
    const view = await open();
    await find("School address");
    m(discardSignIn).mockClear();
    view.unmount();
    expect(discardSignIn).toHaveBeenCalledTimes(1);
  });
});

describe("a school admin signing in with an e-mail", () => {
  it("signs in with exactly the e-mail and password typed, keeps the e-mail for next time, and commits", async () => {
    await openEmailMode();
    expect(screen.getByText("School admins sign in with the email they were set up with.")).toBeTruthy();
    expect(screen.queryByText("School address")).toBeNull();
    type("you@school.sc.ke", "  grace@kijani.sc.ke ");
    type("••••••••", "s3cret-pass");
    await signIn();
    expect(signInWithEmail).toHaveBeenCalledWith("grace@kijani.sc.ke", "s3cret-pass", { kind: "device", label: expect.any(String) });
    expect(m(holdSignIn).mock.invocationCallOrder[0]).toBeLessThan(signInWithEmail.mock.invocationCallOrder[0]!);
    expect(commitSignIn).toHaveBeenCalledTimes(1);
    const raw = (await AsyncStorage.getItem(LAST_LOGIN_KEY)) ?? "";
    expect(JSON.parse(raw)).toEqual({ kind: "email", email: "grace@kijani.sc.ke" });
    expect(raw).not.toContain("s3cret-pass");
  });

  it("says the e-mail or password is wrong", async () => {
    signInWithEmail.mockRejectedValue(apiErr(401, "unauthorized"));
    await openEmailMode();
    type("you@school.sc.ke", "grace@kijani.sc.ke");
    type("••••••••", "wrong");
    await signIn();
    expect(await find("Check the email and password.")).toBeTruthy();
    expect(commitSignIn).not.toHaveBeenCalled();
  });

  it("emails a reset link and does not say whether the address has an account", async () => {
    await openEmailMode();
    fireEvent.press(screen.getByText("Forgot password?"));
    type("you@school.sc.ke", "grace@kijani.sc.ke");
    await press("Email me a link");
    expect(apiRequestPasswordReset).toHaveBeenCalledWith("grace@kijani.sc.ke");
    expect(await find("If that email has an account, a link to choose a new password is on its way.")).toBeTruthy();
  });

  it("says when the reset is throttled", async () => {
    apiRequestPasswordReset.mockRejectedValue(apiErr(429, "rate_limited", { retryAfterSeconds: 60 }));
    await openEmailMode();
    fireEvent.press(screen.getByText("Forgot password?"));
    type("you@school.sc.ke", "grace@kijani.sc.ke");
    await press("Email me a link");
    expect(await find("Too many tries. Wait before you try again.")).toBeTruthy();
  });

  it("sends a login-ID account to the school office for a new password, and asks the API for nothing", async () => {
    await open();
    await find("School address");
    fireEvent.press(screen.getByText("Forgot password?"));
    expect(await find(/Ask your school office for a new password/)).toBeTruthy();
    expect(apiRequestPasswordReset).not.toHaveBeenCalled();
  });
});

describe("a suspended school", () => {
  it("is told so, the half sign-in is ended, and nothing opens", async () => {
    apiMe.mockResolvedValue(meAnswer({ status: "suspended" }));
    await openEmailMode();
    type("you@school.sc.ke", "grace@kijani.sc.ke");
    type("••••••••", "s3cret-pass");
    await signIn();
    expect(await screen.findByTestId("suspended-notice")).toBeTruthy();
    expect(apiLogout).toHaveBeenCalledTimes(1);
    expect(continueSignIn).not.toHaveBeenCalled();
    expect(commitSignIn).not.toHaveBeenCalled();
  });

  it("shows the notice App asks for", async () => {
    await open({ suspendedAtStart: true });
    expect(await screen.findByTestId("suspended-notice", {}, { timeout: 8000 })).toBeTruthy();
  });

  it("does not take a platform administrator for a suspended school", async () => {
    apiMe.mockResolvedValue(meAnswer({ status: "suspended", platform: "super_admin" }));
    await openEmailMode();
    type("you@school.sc.ke", "root@figbloom.org");
    type("••••••••", "s3cret-pass");
    await signIn();
    expect(commitSignIn).toHaveBeenCalledTimes(1);
  });
});

describe("the steps after the password", () => {
  async function signInAsTeacher() {
    await open();
    await fillIdAndPassword();
    await signIn();
  }

  it("a new password, then two-step set-up, then open: each step asks the server again", async () => {
    apiMe.mockResolvedValue(meAnswer({ must: true }));
    continueSignIn
      .mockResolvedValueOnce({ kind: "step", step: "change-password" })
      .mockResolvedValueOnce({ kind: "step", step: "mfa-enroll" })
      .mockResolvedValueOnce({ kind: "open", path: "/s/kijani" });
    await signInAsTeacher();

    // 1. the password the school handed out
    expect(await find("Welcome, Grace")).toBeTruthy();
    expect(commitSignIn).not.toHaveBeenCalled();
    fireEvent.changeText(screen.getByLabelText("The password you were given"), "s3cret-pass");
    fireEvent.changeText(screen.getByLabelText("New password"), "Brand-new-pass-1");
    fireEvent.changeText(screen.getByLabelText("Type it again"), "Brand-new-pass-1");
    await press("Save and continue");
    expect(apiChangePassword).toHaveBeenCalledWith("s3cret-pass", "Brand-new-pass-1");

    // 2. two-step set-up, with the recovery codes
    expect(await find("Set up two-step verification")).toBeTruthy();
    expect(commitSignIn).not.toHaveBeenCalled();
    await press("Start");
    expect(await find("Add this account to your authenticator app")).toBeTruthy();
    expect(screen.getByText("a1b2c3-d4e5f6")).toBeTruthy();
    fireEvent.press(screen.getByRole("checkbox", { name: "I have saved my recovery codes" }));
    fireEvent.changeText(screen.getByLabelText("6-digit code"), "123456");
    await press("Turn on and continue");
    expect(apiMfaVerify).toHaveBeenCalledWith("123456");

    // 3. the server says it is settled
    expect(continueSignIn).toHaveBeenCalledTimes(3);
    expect(commitSignIn).toHaveBeenCalledTimes(1);
  });

  it("a two-step challenge is answered, then open", async () => {
    continueSignIn
      .mockResolvedValueOnce({ kind: "step", step: "mfa-challenge" })
      .mockResolvedValueOnce({ kind: "open", path: "/s/kijani" });
    await signInAsTeacher();
    expect(await find("Enter the 6-digit code from your authenticator app.")).toBeTruthy();
    expect(commitSignIn).not.toHaveBeenCalled();
    fireEvent.changeText(screen.getByLabelText("6-digit code"), "654321");
    await press("Continue");
    expect(apiMfaChallenge).toHaveBeenCalledWith({ code: "654321" });
    expect(commitSignIn).toHaveBeenCalledTimes(1);
  });

  it("a wrong new password is said in words and nothing moves on", async () => {
    apiMe.mockResolvedValue(meAnswer({ must: true }));
    continueSignIn.mockResolvedValueOnce({ kind: "step", step: "change-password" });
    await signInAsTeacher();
    await find("Welcome, Grace");
    fireEvent.changeText(screen.getByLabelText("The password you were given"), "s3cret-pass");
    fireEvent.changeText(screen.getByLabelText("New password"), "short");
    fireEvent.changeText(screen.getByLabelText("Type it again"), "short");
    await press("Save and continue");
    expect(await find("The new password needs at least 10 characters.")).toBeTruthy();
    expect(apiChangePassword).not.toHaveBeenCalled();
  });

  it("the way out of a step ends the session and goes back to the form", async () => {
    continueSignIn.mockResolvedValueOnce({ kind: "step", step: "mfa-challenge" });
    await signInAsTeacher();
    await find("Enter the 6-digit code from your authenticator app.");
    await press("Sign out and start again");
    expect(apiLogout).toHaveBeenCalledTimes(1);
    expect(discardSignIn).toHaveBeenCalled();
    // Back on the form, with the school still chosen and the password empty.
    expect(await find("Sign in")).toBeTruthy();
    expect(screen.getByText("Kijani Ridge Academy")).toBeTruthy();
    expect(screen.getByPlaceholderText("••••••••").props.value).toBe("");
    expect(commitSignIn).not.toHaveBeenCalled();
  });

  it("a refusal shows its message, ends the held session and goes back to the form", async () => {
    continueSignIn.mockResolvedValueOnce({ kind: "refused", message: "Could not find your school. Contact Figbloom support." });
    await signInAsTeacher();
    expect(await find("Could not find your school. Contact Figbloom support.")).toBeTruthy();
    expect(screen.getByText("Could not sign you in")).toBeTruthy();
    expect(discardSignIn).toHaveBeenCalled();
    expect(commitSignIn).not.toHaveBeenCalled();
    expect(screen.getByText("Sign in")).toBeTruthy();
  });

  it("a session the server ended on the way goes back to the form (the app says why)", async () => {
    continueSignIn.mockRejectedValueOnce(apiErr(401, "unauthorized"));
    await signInAsTeacher();
    expect(await find("Sign in")).toBeTruthy();
    expect(discardSignIn).toHaveBeenCalled();
    expect(commitSignIn).not.toHaveBeenCalled();
  });

  it("no signal after a good password offers to try again, and the session is still held", async () => {
    continueSignIn.mockRejectedValueOnce(apiErr(0, "network_error")).mockResolvedValueOnce({ kind: "open", path: "/s/kijani" });
    await signInAsTeacher();
    expect(await find("Can't reach the server. Check your connection and try again.")).toBeTruthy();
    expect(commitSignIn).not.toHaveBeenCalled();
    expect(apiLogout).not.toHaveBeenCalled();
    await press("Try again");
    expect(commitSignIn).toHaveBeenCalledTimes(1);
  });
});

describe("after a session ended by itself", () => {
  it("says so, and fills in the school and ID of the last sign-in, ready for the password", async () => {
    await saveLastLogin({ kind: "id", school: { id: TENANT, name: "Kijani Ridge Academy", slug: "kijani", county: null }, loginId: "PT-0002" });
    await open({ endedAtStart: "unauthorized" });
    expect(await find("Signed out")).toBeTruthy();
    expect(screen.getByText("Your session ended. Sign in again to continue.")).toBeTruthy();
    expect(await find("Kijani Ridge Academy")).toBeTruthy();
    expect(screen.getByDisplayValue("PT-0002")).toBeTruthy();
    expect(screen.getByPlaceholderText("••••••••").props.value).toBe("");
    expect(apiLookupSchool).not.toHaveBeenCalled();
    // The filled-in school is the one the password goes to.
    type("••••••••", "s3cret-pass");
    await signIn();
    expect(apiLoginWithLoginId).toHaveBeenCalledWith(TENANT, "PT-0002", "s3cret-pass", { kind: "device", label: expect.any(String) });
  });

  it("fills in a school admin's e-mail on the e-mail form", async () => {
    await saveLastLogin({ kind: "email", email: "grace@kijani.sc.ke" });
    await open({ endedAtStart: "expired" });
    expect(await screen.findByDisplayValue("grace@kijani.sc.ke", {}, { timeout: 8000 })).toBeTruthy();
    expect(screen.getByText("Your 8-hour session ended. Sign in again to continue.")).toBeTruthy();
  });

  it("shows the plain form with the notice when nothing was kept, and takes the notice away on sign-in", async () => {
    await openEmailMode({ endedAtStart: "unauthorized" });
    expect(screen.getByText("Signed out")).toBeTruthy();
    type("you@school.sc.ke", "grace@kijani.sc.ke");
    type("••••••••", "s3cret-pass");
    await signIn();
    expect(screen.queryByText("Signed out")).toBeNull();
  });

  it("fills in nothing when nothing ended, even if a last login is kept", async () => {
    await saveLastLogin({ kind: "id", school: { id: TENANT, name: "Kijani Ridge Academy", slug: "kijani", county: null }, loginId: "PT-0002" });
    await open();
    expect(await find("School address")).toBeTruthy();
    expect(screen.queryByText("Kijani Ridge Academy")).toBeNull();
  });

  it("tells someone whose account has no screens in the app yet", async () => {
    await open({ unsupportedAtStart: true });
    expect(await find("Not on the phone yet")).toBeTruthy();
  });
});

describe("which sign-in screen a build gets", () => {
  it("an API build gets this one", async () => {
    render(<ThemeProvider><SignIn /></ThemeProvider>);
    expect(await find("School address")).toBeTruthy();
    expect(screen.queryByPlaceholderText("Start typing your school's name")).toBeNull();
  });

  it("a Supabase build keeps the school search", async () => {
    shared.initBackend({ kind: "supabase" });
    render(<ThemeProvider><SignIn /></ThemeProvider>);
    expect(await screen.findByPlaceholderText("Start typing your school's name", {}, { timeout: 8000 })).toBeTruthy();
    expect(screen.queryByText("School address")).toBeNull();
  });
});
