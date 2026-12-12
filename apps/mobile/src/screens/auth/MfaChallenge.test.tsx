import { AccessibilityInfo, StyleSheet } from "react-native";
import { act, fireEvent, render, screen, within } from "@testing-library/react-native";
import * as shared from "@figbloom/shared";
import { renderIn } from "../../components/kitTestUtils";
import { themes } from "../../theme";
import { MfaChallenge } from "./MfaChallenge";

jest.mock("lucide-react-native", () => jest.requireActual("../../components/kitTestUtils").lucideStandIns());
jest.mock("@figbloom/shared", () => ({ ...jest.requireActual("@figbloom/shared"), apiMfaChallenge: jest.fn() }));

const apiMfaChallenge = shared.apiMfaChallenge as unknown as jest.Mock;

const wrong = () => new shared.ApiError({ status: 401, code: "unauthorized", message: "Invalid MFA code" });
const throttled = (seconds: number | null) => new shared.ApiError({ status: 429, code: "rate_limited", message: "Too many incorrect verification codes. Try again later.", retryAfterSeconds: seconds });

const page = (props: Partial<React.ComponentProps<typeof MfaChallenge>> = {}) => <MfaChallenge onDone={() => {}} onCancel={() => {}} {...props} />;
const open = (props: Partial<React.ComponentProps<typeof MfaChallenge>> = {}) => {
  const onDone = jest.fn();
  const onCancel = jest.fn();
  render(page({ onDone, onCancel, ...props }));
  return { onDone, onCancel };
};
const field = () => screen.getByLabelText(/^(6-digit code|Recovery code)$/);
const type = (text: string) => fireEvent.changeText(field(), text);
const cont = () => screen.getByRole("button", { name: /^(Continue|Try again in .*)$/ });
const press = async (el: ReturnType<typeof cont>) => { await act(async () => { fireEvent.press(el); }); };
const useRecoveryCode = () => fireEvent.press(screen.getByRole("button", { name: "I can't use my app: use a recovery code" }));

beforeEach(() => {
  apiMfaChallenge.mockReset().mockResolvedValue(undefined);
  jest.mocked(AccessibilityInfo.announceForAccessibility).mockClear();
});
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

describe("MfaChallenge: the 6-digit code", () => {
  it("asks for the code from the authenticator app, with a one-time-code field and the number keyboard", () => {
    open();
    expect(screen.getByText("Two-step verification")).toBeTruthy();
    expect(screen.getByText("Enter the 6-digit code from your authenticator app.")).toBeTruthy();
    expect(field().props).toMatchObject({ autoComplete: "one-time-code", textContentType: "oneTimeCode", keyboardType: "number-pad", autoCorrect: false });
  });

  it("keeps only digits, at most six, and a paste with spaces or dashes works", () => {
    open();
    type("12ab 34-56");
    expect(field().props.value).toBe("123456");
    type("123 456");
    expect(field().props.value).toBe("123456");
    type("987654321");
    expect(field().props.value).toBe("987654");
    type("abc");
    expect(field().props.value).toBe("");
  });

  it("keeps Continue off until all six digits are there", async () => {
    open();
    expect(cont().props.accessibilityState).toMatchObject({ disabled: true });
    type("12345");
    expect(cont().props.accessibilityState).toMatchObject({ disabled: true });
    await press(cont());
    expect(apiMfaChallenge).not.toHaveBeenCalled();
    type("123456");
    expect(cont().props.accessibilityState).toMatchObject({ disabled: false });
  });

  it("sends the code, and when the server accepts it, says so to the caller once", async () => {
    const { onDone, onCancel } = open();
    type("123456");
    await press(cont());
    expect(apiMfaChallenge).toHaveBeenCalledTimes(1);
    expect(apiMfaChallenge).toHaveBeenCalledWith({ code: "123456" });
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("a wrong code is said under the field in our words, the screen stays, and the person can try again", async () => {
    apiMfaChallenge.mockRejectedValueOnce(wrong());
    const { onDone } = open();
    type("111111");
    await press(cont());
    expect(screen.getByText("That code is not right. Wait for the next one and try again.")).toBeTruthy();
    expect(screen.queryByText("Invalid MFA code")).toBeNull();
    expect(onDone).not.toHaveBeenCalled();
    expect(field().props.value).toBe("111111");
    type("222222");
    expect(screen.queryByText("That code is not right. Wait for the next one and try again.")).toBeNull();
    await press(cont());
    expect(apiMfaChallenge).toHaveBeenLastCalledWith({ code: "222222" });
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("says plainly when the server cannot be reached", async () => {
    apiMfaChallenge.mockRejectedValueOnce(new shared.ApiError({ status: 0, code: "network_error", message: "Can't reach the server." }));
    const { onDone } = open();
    type("123456");
    await press(cont());
    expect(screen.getByText("Can't reach the server. Check your connection and try again.")).toBeTruthy();
    expect(onDone).not.toHaveBeenCalled();
  });

  it("while checking: Continue is busy and off, and pressing it again sends nothing more", async () => {
    let finish: () => void = () => {};
    apiMfaChallenge.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
    const { onDone } = open();
    type("123456");
    await press(cont());
    expect(cont().props.accessibilityState).toMatchObject({ disabled: true, busy: true });
    fireEvent.press(cont());
    expect(apiMfaChallenge).toHaveBeenCalledTimes(1);
    await act(async () => { finish(); });
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("shows the error and lets the person press again if the step after the code throws", async () => {
    const onDone = jest.fn().mockRejectedValueOnce(new shared.ApiError({ status: 0, code: "timeout", message: "slow" }));
    render(page({ onDone }));
    type("123456");
    await press(cont());
    expect(screen.getByText("The server took too long to answer. Try again.")).toBeTruthy();
    expect(cont().props.accessibilityState).toMatchObject({ disabled: false });
  });
});

describe("MfaChallenge: a recovery code", () => {
  it("switches to a recovery code: a text field, no number keyboard, its own wording, and back again", () => {
    open();
    type("123456");
    useRecoveryCode();
    expect(screen.getByText("Enter one of your recovery codes. Each one works once.")).toBeTruthy();
    expect(field().props).toMatchObject({ keyboardType: "default", autoCapitalize: "none", autoComplete: "one-time-code", value: "" });
    fireEvent.press(screen.getByRole("button", { name: "Use the code from my app instead" }));
    expect(screen.getByLabelText("6-digit code").props.value).toBe("");
    expect(screen.getByText("Enter the 6-digit code from your authenticator app.")).toBeTruthy();
  });

  it("sends the recovery code as typed, without spaces around it", async () => {
    const { onDone } = open();
    useRecoveryCode();
    type(" a1b2c3-d4e5f6\n");
    expect(field().props.value).toBe("a1b2c3-d4e5f6");
    await press(cont());
    expect(apiMfaChallenge).toHaveBeenCalledWith({ recoveryCode: "a1b2c3-d4e5f6" });
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("keeps Continue off until the code is long enough for the server to take", () => {
    open();
    useRecoveryCode();
    type("a1b2c");
    expect(cont().props.accessibilityState).toMatchObject({ disabled: true });
    type("a1b2c3");
    expect(cont().props.accessibilityState).toMatchObject({ disabled: false });
  });

  it("a wrong or used recovery code says so in its own words and stays", async () => {
    apiMfaChallenge.mockRejectedValueOnce(wrong());
    const { onDone } = open();
    useRecoveryCode();
    type("a1b2c3-d4e5f6");
    await press(cont());
    expect(screen.getByText("That recovery code is not right, or was used already.")).toBeTruthy();
    expect(onDone).not.toHaveBeenCalled();
  });
});

describe("MfaChallenge: when the server locks the attempts out", () => {
  it("shows the time left, empties the field, turns the button off, and counts down on the Retry-After it was given", async () => {
    jest.useFakeTimers();
    apiMfaChallenge.mockRejectedValueOnce(throttled(90));
    const { onDone } = open();
    type("123456");
    await press(cont());

    expect(screen.getByText("Too many tries. Wait before you try again.")).toBeTruthy();
    expect(screen.getByText("Time left: 1:30")).toBeTruthy();
    expect(screen.getByLabelText("Time left: 1 minute 30 seconds")).toBeTruthy();
    expect(within(cont()).getByText("Try again in 1:30")).toBeTruthy();
    expect(cont().props.accessibilityState).toMatchObject({ disabled: true });
    expect(field().props.value).toBe("");
    // The server's own sentence is not shown on top of the notice.
    expect(screen.queryByText("Too many incorrect verification codes. Try again later.")).toBeNull();

    // Even a full code cannot be sent while it lasts.
    type("654321");
    await press(cont());
    expect(apiMfaChallenge).toHaveBeenCalledTimes(1);

    await act(async () => { await jest.advanceTimersByTimeAsync(30_000); });
    expect(screen.getByText("Time left: 1:00")).toBeTruthy();
    expect(within(cont()).getByText("Try again in 1:00")).toBeTruthy();

    await act(async () => { await jest.advanceTimersByTimeAsync(59_000); });
    expect(screen.getByText("Time left: 0:01")).toBeTruthy();
    expect(cont().props.accessibilityState).toMatchObject({ disabled: true });
    expect(AccessibilityInfo.announceForAccessibility).not.toHaveBeenCalled();

    await act(async () => { await jest.advanceTimersByTimeAsync(1000); });
    expect(screen.queryByText(/Time left/)).toBeNull();
    expect(within(cont()).getByText("Continue")).toBeTruthy();
    expect(cont().props.accessibilityState).toMatchObject({ disabled: false });
    expect(AccessibilityInfo.announceForAccessibility).toHaveBeenCalledWith("You can try again now.");

    await press(cont());
    expect(apiMfaChallenge).toHaveBeenCalledTimes(2);
    expect(apiMfaChallenge).toHaveBeenLastCalledWith({ code: "654321" });
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("counts down for a recovery code too, and a moment before it ends the button is still off", async () => {
    jest.useFakeTimers();
    apiMfaChallenge.mockRejectedValueOnce(throttled(3));
    open();
    useRecoveryCode();
    type("a1b2c3-d4e5f6");
    await press(cont());
    expect(screen.getByText("Time left: 0:03")).toBeTruthy();
    type("a1b2c3-d4e5f6");
    await act(async () => { await jest.advanceTimersByTimeAsync(2000); });
    expect(cont().props.accessibilityState).toMatchObject({ disabled: true });
    await act(async () => { await jest.advanceTimersByTimeAsync(1000); });
    expect(cont().props.accessibilityState).toMatchObject({ disabled: false });
  });

  it("keeps time by the clock, not by ticks: a phone that slept for a minute comes back with a minute less to wait", async () => {
    jest.useFakeTimers();
    apiMfaChallenge.mockRejectedValueOnce(throttled(120));
    open();
    type("123456");
    await press(cont());
    expect(screen.getByText("Time left: 2:00")).toBeTruthy();
    await act(async () => { jest.setSystemTime(Date.now() + 60_000); await jest.advanceTimersByTimeAsync(1000); });
    expect(screen.getByText("Time left: 0:59")).toBeTruthy();
  });

  it("uses a short fixed wait when the throttle came with no time", async () => {
    jest.useFakeTimers();
    apiMfaChallenge.mockRejectedValueOnce(throttled(null));
    open();
    type("123456");
    await press(cont());
    expect(screen.getByText("Time left: 0:30")).toBeTruthy();
  });

  it("is not a lock-out when the server only says it is busy", async () => {
    apiMfaChallenge.mockRejectedValueOnce(new shared.ApiError({ status: 503, code: "service_unavailable", message: "busy", retryAfterSeconds: 1 }));
    open();
    type("123456");
    await press(cont());
    expect(screen.queryByText(/Time left/)).toBeNull();
    expect(screen.getByText("The service is busy. Try again in a moment.")).toBeTruthy();
  });
});

describe("MfaChallenge: leaving", () => {
  it("the way out calls onCancel, with the sign-in wording by default", async () => {
    const { onCancel } = open();
    await press(screen.getByRole("button", { name: "Sign out and start again" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(apiMfaChallenge).not.toHaveBeenCalled();
  });

  it("takes another label, for a step-up prompt where it only cancels", () => {
    open({ cancelLabel: "Cancel" });
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sign out and start again" })).toBeNull();
  });

  it("while signing out the button is busy, and the answer cannot be sent", async () => {
    let finish: () => void = () => {};
    const onCancel = jest.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    render(page({ onCancel }));
    await press(screen.getByRole("button", { name: "Sign out and start again" }));
    expect(screen.getByRole("button", { name: "Sign out and start again" }).props.accessibilityState).toMatchObject({ disabled: true, busy: true });
    await act(async () => { finish(); });
    expect(screen.getByRole("button", { name: "Sign out and start again" }).props.accessibilityState).toMatchObject({ busy: false });
  });
});

describe("MfaChallenge: secrets", () => {
  it("never writes a code to the console, however the attempt ends", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
    apiMfaChallenge.mockRejectedValueOnce(wrong()).mockRejectedValueOnce(throttled(5)).mockResolvedValueOnce(undefined);
    jest.useFakeTimers();
    open();
    type("135790");
    await press(cont());
    type("135790");
    await press(cont());
    await act(async () => { await jest.advanceTimersByTimeAsync(5000); });
    type("135790");
    await press(cont());
    useRecoveryCode();
    type("a1b2c3-d4e5f6");
    const logged = spies.flatMap((s) => s.mock.calls).map((args) => args.map(String).join(" ")).join("\n");
    expect(logged).not.toContain("135790");
    expect(logged).not.toContain("a1b2c3");
  });
});

describe("MfaChallenge: light and dark", () => {
  it.each(["light", "dark"] as const)("draws the title, lead, error and notice from the %s tokens", async (scheme) => {
    jest.useFakeTimers();
    apiMfaChallenge.mockRejectedValueOnce(wrong()).mockRejectedValueOnce(throttled(40));
    const view = await renderIn(scheme, page());
    const { appSurface, status, brand } = themes[scheme].t;
    const colour = (text: string) => StyleSheet.flatten(screen.getByText(text).props.style).color;

    expect(colour("Two-step verification")).toBe(appSurface.ink);
    expect(colour("Enter the 6-digit code from your authenticator app.")).toBe(appSurface.inkMuted);

    type("111111");
    await press(cont());
    expect(colour("That code is not right. Wait for the next one and try again.")).toBe(status.warnInk);

    type("222222");
    await press(cont());
    expect(colour("Too many tries. Wait before you try again.")).toBe(brand.orangeInk);
    expect(colour("Time left: 0:40")).toBe(brand.orangeInk);
    await act(async () => { view.unmount(); });
  });
});
