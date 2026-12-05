import { AccessibilityInfo, Linking, StyleSheet } from "react-native";
import { act, fireEvent, render, screen, within } from "@testing-library/react-native";
import * as shared from "@figbloom/shared";
import { renderIn } from "../../components/kitTestUtils";
import { themes } from "../../theme";
import { copyText } from "../../ui/copyText";
import { MfaEnrol } from "./MfaEnrol";

jest.mock("lucide-react-native", () => jest.requireActual("../../components/kitTestUtils").lucideStandIns());
jest.mock("../../ui/useReducedMotion", () => ({ useReducedMotion: jest.fn(() => false) }));
jest.mock("../../ui/copyText", () => ({ copyText: jest.fn() }));
jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  apiMfaEnroll: jest.fn(),
  apiMfaVerify: jest.fn(),
  apiReauth: jest.fn(),
}));

const apiMfaEnroll = shared.apiMfaEnroll as unknown as jest.Mock;
const apiMfaVerify = shared.apiMfaVerify as unknown as jest.Mock;
const apiReauth = shared.apiReauth as unknown as jest.Mock;

const ENROLMENT: shared.MfaEnrolment = {
  factorId: "f1",
  secret: "JBSWY3DPEHPK3PXP",
  otpauthUri: "otpauth://totp/Figbloom:grace%40kijani.sc.ke?secret=JBSWY3DPEHPK3PXP&issuer=Figbloom",
  recoveryCodes: ["a1b2c3-d4e5f6", "0f9e8d-7c6b5a", "111111-222222", "333333-444444", "555555-666666", "777777-888888", "999999-aaaaaa", "bbbbbb-cccccc"],
};

const wrong = () => new shared.ApiError({ status: 401, code: "unauthorized", message: "Invalid MFA code" });
const throttled = (seconds: number | null) => new shared.ApiError({ status: 429, code: "rate_limited", message: "Too many incorrect verification codes. Try again later.", retryAfterSeconds: seconds });
const needsPassword = () => new shared.ApiError({ status: 403, code: "reauth_required", message: "Recent password confirmation required" });

type Props = Partial<React.ComponentProps<typeof MfaEnrol>>;
const page = (props: Props = {}) => <MfaEnrol onDone={() => {}} onCancel={() => {}} {...props} />;
const open = (props: Props = {}) => {
  const onDone = jest.fn();
  const onCancel = jest.fn();
  render(page({ onDone, onCancel, ...props }));
  return { onDone, onCancel };
};
const press = async (el: ReturnType<typeof screen.getByRole>) => { await act(async () => { fireEvent.press(el); }); };
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const start = async () => { await press(button("Start")); };
const codeField = () => screen.getByLabelText("6-digit code");
const turnOn = () => button(/^(Turn on and continue|Try again in .*)$/);
const tickSaved = () => fireEvent.press(screen.getByRole("checkbox", { name: "I have saved my recovery codes" }));

beforeEach(() => {
  apiMfaEnroll.mockReset().mockResolvedValue(ENROLMENT);
  apiMfaVerify.mockReset().mockResolvedValue(undefined);
  apiReauth.mockReset().mockResolvedValue({ ok: true, valid_for_seconds: 300 });
  jest.mocked(copyText).mockClear();
  jest.mocked(AccessibilityInfo.announceForAccessibility).mockClear();
});
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

describe("MfaEnrol: starting", () => {
  it("explains what is being asked and waits: nothing is requested until Start is pressed", () => {
    open();
    expect(screen.getByText("Set up two-step verification")).toBeTruthy();
    expect(screen.getByText(/a 6-digit code from an authenticator app on your phone/)).toBeTruthy();
    expect(apiMfaEnroll).not.toHaveBeenCalled();
    expect(screen.queryByTestId("mfa-secret")).toBeNull();
  });

  it("Start is busy while the key is made, and pressing it twice starts once", async () => {
    let finish: (v: shared.MfaEnrolment) => void = () => {};
    apiMfaEnroll.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    open();
    await start();
    expect(button("Start").props.accessibilityState).toMatchObject({ disabled: true, busy: true });
    fireEvent.press(button("Start"));
    expect(apiMfaEnroll).toHaveBeenCalledTimes(1);
    await act(async () => { finish(ENROLMENT); });
    expect(screen.getByTestId("mfa-secret")).toBeTruthy();
  });

  it("a failed start says why and Start can be pressed again", async () => {
    apiMfaEnroll.mockRejectedValueOnce(new shared.ApiError({ status: 0, code: "network_error", message: "Can't reach the server." }));
    open();
    await start();
    expect(screen.getByText("Can't reach the server. Check your connection and try again.")).toBeTruthy();
    expect(button("Start").props.accessibilityState).toMatchObject({ disabled: false });
    await start();
    expect(screen.getByTestId("mfa-secret")).toBeTruthy();
  });

  it("a throttled start counts down, and Start is off until it is over", async () => {
    jest.useFakeTimers();
    apiMfaEnroll.mockRejectedValueOnce(throttled(20));
    open();
    await start();
    expect(screen.getByText("Time left: 0:20")).toBeTruthy();
    expect(button(/^Try again in 0:20$/).props.accessibilityState).toMatchObject({ disabled: true });
    await press(button(/^Try again in 0:20$/));
    expect(apiMfaEnroll).toHaveBeenCalledTimes(1);
    await act(async () => { await jest.advanceTimersByTimeAsync(20_000); });
    expect(button("Start").props.accessibilityState).toMatchObject({ disabled: false });
  });

  it("before anything is shown, the way out goes straight to onCancel", async () => {
    const { onCancel } = open();
    await press(button("Sign out and start again"));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Leave set-up?")).toBeNull();
  });
});

describe("MfaEnrol: the password is needed first", () => {
  it("opens the password sheet, and once the password is confirmed starts again by itself", async () => {
    apiMfaEnroll.mockRejectedValueOnce(needsPassword());
    open();
    await start();
    expect(screen.getByText("Confirm your password")).toBeTruthy();
    expect(screen.getByText("Confirm your password to set up two-step verification.")).toBeTruthy();
    expect(screen.queryByTestId("mfa-secret")).toBeNull();

    fireEvent.changeText(screen.getByLabelText("Password"), "correct-horse-9");
    await press(button("Confirm"));
    expect(apiReauth).toHaveBeenCalledWith("correct-horse-9");
    expect(apiMfaEnroll).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("Confirm your password")).toBeNull();
    expect(screen.getByTestId("mfa-secret")).toBeTruthy();
  });

  it("a wrong password keeps the sheet and starts nothing; cancelling it leaves the start screen as it was", async () => {
    apiMfaEnroll.mockRejectedValueOnce(needsPassword());
    apiReauth.mockRejectedValueOnce(new shared.ApiError({ status: 401, code: "unauthorized", message: "bad" }));
    open();
    await start();
    fireEvent.changeText(screen.getByLabelText("Password"), "nope");
    await press(button("Confirm"));
    expect(screen.getByText("That password is not right.")).toBeTruthy();
    expect(apiMfaEnroll).toHaveBeenCalledTimes(1);
    fireEvent.press(button("Cancel"));
    expect(screen.queryByText("Confirm your password")).toBeNull();
    expect(screen.getByText("Set up two-step verification")).toBeTruthy();
    expect(apiMfaEnroll).toHaveBeenCalledTimes(1);
  });
});

describe("MfaEnrol: the key, the link, the QR code and the recovery codes", () => {
  it("shows the setup key in groups of four, a QR code, and the eight recovery codes", async () => {
    open();
    await start();
    expect(screen.getByText("Add this account to your authenticator app")).toBeTruthy();
    expect(screen.getByTestId("mfa-secret").props.children).toBe("JBSW Y3DP EHPK 3PXP");
    expect(screen.getByLabelText("Setup key: J B S W, Y 3 D P, E H P K, 3 P X P")).toBeTruthy();
    expect(screen.getByTestId("qr-code")).toBeTruthy();
    expect(screen.getByRole("image", { name: /QR code for your authenticator app/ })).toBeTruthy();
    const list = within(screen.getByTestId("recovery-codes"));
    for (const c of ENROLMENT.recoveryCodes) expect(list.getByText(c)).toBeTruthy();
    expect(list.getAllByText(/^\d\.$/)).toHaveLength(8);
  });

  it("copies the raw key, the link and all the codes, says so, and goes back to its label", async () => {
    jest.useFakeTimers();
    open();
    await start();

    await press(button("Copy setup key"));
    expect(copyText).toHaveBeenLastCalledWith("JBSWY3DPEHPK3PXP");
    expect(within(button("Copied")).getByText("Copied")).toBeTruthy();
    expect(AccessibilityInfo.announceForAccessibility).toHaveBeenCalledWith("Setup key copied");
    await act(async () => { await jest.advanceTimersByTimeAsync(3000); });
    expect(button("Copy setup key")).toBeTruthy();

    await press(button("Copy link"));
    expect(copyText).toHaveBeenLastCalledWith(ENROLMENT.otpauthUri);

    await press(button("Copy all codes"));
    expect(copyText).toHaveBeenLastCalledWith(ENROLMENT.recoveryCodes.join("\n"));
    expect(AccessibilityInfo.announceForAccessibility).toHaveBeenCalledWith("Recovery codes copied");
  });

  it("opens the otpauth link in the authenticator app, and says so when no app takes it", async () => {
    const openURL = jest.spyOn(Linking, "openURL").mockResolvedValueOnce(true).mockRejectedValueOnce(new Error("none"));
    open();
    await start();
    await press(button("Open in my authenticator app"));
    expect(openURL).toHaveBeenCalledWith(ENROLMENT.otpauthUri);
    expect(screen.queryByText(/No authenticator app opened/)).toBeNull();
    await press(button("Open in my authenticator app"));
    expect(screen.getByText("No authenticator app opened. Copy the setup key and add it by hand.")).toBeTruthy();
  });

  it("with a link too long for the QR encoder, says so and still shows the key", async () => {
    apiMfaEnroll.mockResolvedValueOnce({ ...ENROLMENT, otpauthUri: `otpauth://totp/x?secret=${"A".repeat(300)}` });
    open();
    await start();
    expect(screen.queryByTestId("qr-code")).toBeNull();
    expect(screen.getByText("The QR code could not be drawn. Use the setup key.")).toBeTruthy();
    expect(screen.getByTestId("mfa-secret")).toBeTruthy();
  });
});

describe("MfaEnrol: turning it on", () => {
  it("keeps the button off until the recovery codes are confirmed saved AND six digits are typed, and says what is missing", async () => {
    open();
    await start();
    expect(screen.getByText("Tick “I have saved my recovery codes” in step 2 to go on.")).toBeTruthy();
    fireEvent.changeText(codeField(), "123456");
    expect(turnOn().props.accessibilityState).toMatchObject({ disabled: true });
    await press(turnOn());
    expect(apiMfaVerify).not.toHaveBeenCalled();

    tickSaved();
    expect(screen.getByRole("checkbox", { name: "I have saved my recovery codes" }).props.accessibilityState).toMatchObject({ checked: true });
    expect(screen.queryByText(/to go on\.$/)).toBeNull();
    expect(turnOn().props.accessibilityState).toMatchObject({ disabled: false });
    fireEvent.changeText(codeField(), "12345");
    expect(turnOn().props.accessibilityState).toMatchObject({ disabled: true });
  });

  it("the code field keeps only digits, at most six, and takes a paste with a space", async () => {
    open();
    await start();
    expect(codeField().props).toMatchObject({ autoComplete: "one-time-code", textContentType: "oneTimeCode", keyboardType: "number-pad" });
    fireEvent.changeText(codeField(), "123 456");
    expect(codeField().props.value).toBe("123456");
    fireEvent.changeText(codeField(), "12ab34567890");
    expect(codeField().props.value).toBe("123456");
  });

  it("happy path: start, saved, first code verified, and only then onDone, once", async () => {
    const { onDone, onCancel } = open();
    await start();
    tickSaved();
    fireEvent.changeText(codeField(), "654321");
    expect(onDone).not.toHaveBeenCalled();
    await press(turnOn());
    expect(apiMfaEnroll).toHaveBeenCalledTimes(1);
    expect(apiMfaVerify).toHaveBeenCalledTimes(1);
    expect(apiMfaVerify).toHaveBeenCalledWith("654321");
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("a wrong first code is said under the field, the key and codes stay on screen, and onDone is not called", async () => {
    apiMfaVerify.mockRejectedValueOnce(wrong());
    const { onDone } = open();
    await start();
    tickSaved();
    fireEvent.changeText(codeField(), "111111");
    await press(turnOn());
    expect(screen.getByText("That code is not right. Wait for the next one and try again.")).toBeTruthy();
    expect(screen.queryByText("Invalid MFA code")).toBeNull();
    expect(screen.getByTestId("mfa-secret")).toBeTruthy();
    expect(screen.getByTestId("recovery-codes")).toBeTruthy();
    expect(onDone).not.toHaveBeenCalled();
    // Still ticked, still enabled: one more go.
    expect(turnOn().props.accessibilityState).toMatchObject({ disabled: false });
    fireEvent.changeText(codeField(), "222222");
    await press(turnOn());
    expect(apiMfaVerify).toHaveBeenLastCalledWith("222222");
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(apiMfaEnroll).toHaveBeenCalledTimes(1);
  });

  it("while the code is checked: the button is busy and off, and a second press sends nothing more", async () => {
    let finish: () => void = () => {};
    apiMfaVerify.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
    const { onDone } = open();
    await start();
    tickSaved();
    fireEvent.changeText(codeField(), "123456");
    await press(turnOn());
    expect(turnOn().props.accessibilityState).toMatchObject({ disabled: true, busy: true });
    expect(button("Sign out and start again").props.accessibilityState).toMatchObject({ disabled: true });
    fireEvent.press(turnOn());
    expect(apiMfaVerify).toHaveBeenCalledTimes(1);
    await act(async () => { finish(); });
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("a locked-out first code counts down, empties the field and keeps the button off until it is over", async () => {
    jest.useFakeTimers();
    apiMfaVerify.mockRejectedValueOnce(throttled(45));
    open();
    await start();
    tickSaved();
    fireEvent.changeText(codeField(), "123456");
    await press(turnOn());
    expect(screen.getByText("Too many tries. Wait before you try again.")).toBeTruthy();
    expect(screen.getByText("Time left: 0:45")).toBeTruthy();
    expect(within(turnOn()).getByText("Try again in 0:45")).toBeTruthy();
    expect(codeField().props.value).toBe("");
    fireEvent.changeText(codeField(), "654321");
    expect(turnOn().props.accessibilityState).toMatchObject({ disabled: true });
    await press(turnOn());
    expect(apiMfaVerify).toHaveBeenCalledTimes(1);

    await act(async () => { await jest.advanceTimersByTimeAsync(45_000); });
    expect(within(turnOn()).getByText("Turn on and continue")).toBeTruthy();
    expect(turnOn().props.accessibilityState).toMatchObject({ disabled: false });
    await press(turnOn());
    expect(apiMfaVerify).toHaveBeenLastCalledWith("654321");
  });
});

describe("MfaEnrol: leaving once the codes are on screen", () => {
  it("asks first, because the key and codes are shown once; Stay keeps everything, nothing is called", async () => {
    const { onCancel } = open();
    await start();
    await press(button("Sign out and start again"));
    expect(screen.getByText("Leave set-up?")).toBeTruthy();
    expect(screen.getByText(/shown only once/)).toBeTruthy();
    expect(onCancel).not.toHaveBeenCalled();
    fireEvent.press(button("Stay"));
    expect(screen.queryByText("Leave set-up?")).toBeNull();
    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.getByTestId("mfa-secret")).toBeTruthy();
  });

  it("Leave calls onCancel; it is not called before that", async () => {
    const { onCancel } = open({ cancelLabel: "Cancel set-up" });
    await start();
    await press(button("Cancel set-up"));
    expect(onCancel).not.toHaveBeenCalled();
    await press(button("Leave"));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("has no way to finish without turning it on: onDone is never called by leaving or by saving the codes", async () => {
    const { onDone } = open();
    await start();
    tickSaved();
    await press(button("Sign out and start again"));
    fireEvent.press(button("Stay"));
    expect(onDone).not.toHaveBeenCalled();
    expect(apiMfaVerify).not.toHaveBeenCalled();
  });
});

describe("MfaEnrol: secrets", () => {
  it("never writes the key, a code or a recovery code to the console", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
    apiMfaVerify.mockRejectedValueOnce(wrong());
    open();
    await start();
    tickSaved();
    fireEvent.changeText(codeField(), "135790");
    await press(turnOn());
    await press(button("Copy setup key"));
    await press(button("Copy all codes"));
    const logged = spies.flatMap((s) => s.mock.calls).map((args) => args.map(String).join(" ")).join("\n");
    for (const secret of ["JBSWY3DPEHPK3PXP", "135790", "a1b2c3-d4e5f6", "otpauth://"]) expect(logged).not.toContain(secret);
  });
});

describe("MfaEnrol: light and dark", () => {
  it.each(["light", "dark"] as const)("draws the key, codes and messages from the %s tokens, and the QR code on white either way", async (scheme) => {
    apiMfaVerify.mockRejectedValueOnce(wrong());
    const view = await renderIn(scheme, page());
    const { appSurface, status } = themes[scheme].t;
    const style = (el: { props: { style?: unknown } }) => StyleSheet.flatten(el.props.style as never) as Record<string, unknown>;

    expect(style(screen.getByText("Set up two-step verification")).color).toBe(appSurface.ink);
    await start();
    expect(style(screen.getByTestId("mfa-secret")).color).toBe(appSurface.ink);
    expect(style(screen.getByTestId("mfa-secret")).backgroundColor).toBe(appSurface.lineSoft);
    expect(style(within(screen.getByTestId("recovery-codes")).getByText(ENROLMENT.recoveryCodes[0]!)).color).toBe(appSurface.ink);
    expect(style(screen.getByTestId("qr-code")).backgroundColor).toBe("#ffffff");

    tickSaved();
    fireEvent.changeText(codeField(), "111111");
    await press(turnOn());
    expect(style(screen.getByText("That code is not right. Wait for the next one and try again.")).color).toBe(status.warnInk);
    await act(async () => { view.unmount(); });
  });
});
