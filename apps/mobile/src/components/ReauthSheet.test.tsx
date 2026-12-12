import { AccessibilityInfo, Modal, StyleSheet } from "react-native";
import { act, fireEvent, render, screen, within } from "@testing-library/react-native";
import * as shared from "@figbloom/shared";
import { themes } from "../theme";
import { ReauthSheet } from "../ui/ReauthSheet";
import { renderIn } from "./kitTestUtils";

jest.mock("lucide-react-native", () => jest.requireActual("./kitTestUtils").lucideStandIns());
jest.mock("../ui/useReducedMotion", () => ({ useReducedMotion: jest.fn(() => false) }));
jest.mock("@figbloom/shared", () => ({ ...jest.requireActual("@figbloom/shared"), apiReauth: jest.fn() }));

const apiReauth = shared.apiReauth as unknown as jest.Mock;

const wrongPassword = () => new shared.ApiError({ status: 401, code: "unauthorized", message: "Invalid credentials" });
const throttled = (seconds: number | null) => new shared.ApiError({ status: 429, code: "rate_limited", message: "Too many attempts.", retryAfterSeconds: seconds });

type Props = Partial<React.ComponentProps<typeof ReauthSheet>>;
const sheet = (props: Props = {}) => <ReauthSheet visible onConfirmed={() => {}} onCancel={() => {}} {...props} />;
const open = (props: Props = {}) => {
  const onConfirmed = jest.fn();
  const onCancel = jest.fn();
  const view = render(sheet({ onConfirmed, onCancel, ...props }));
  return { onConfirmed, onCancel, view };
};
const typePassword = (text: string) => fireEvent.changeText(screen.getByLabelText("Password"), text);
const confirm = () => screen.getByRole("button", { name: /^(Confirm|Try again in .*)$/ });
const press = async (el: ReturnType<typeof confirm>) => { await act(async () => { fireEvent.press(el); }); };

beforeEach(() => {
  apiReauth.mockReset().mockResolvedValue({ ok: true, valid_for_seconds: 300 });
  jest.mocked(AccessibilityInfo.announceForAccessibility).mockClear();
});
afterEach(() => { jest.useRealTimers(); });

describe("ReauthSheet", () => {
  it("is not on screen while it is closed", () => {
    open({ visible: false });
    expect(screen.queryByText("Confirm your password")).toBeNull();
    expect(screen.queryByLabelText("Password")).toBeNull();
  });

  it("asks for the password: title, why, a password field with the right autofill hints, Confirm and Cancel", () => {
    open({ reason: "to set up two-step verification" });
    expect(screen.getByText("Confirm your password")).toBeTruthy();
    expect(screen.getByText("Confirm your password to set up two-step verification.")).toBeTruthy();
    const field = screen.getByLabelText("Password");
    expect(field.props).toMatchObject({ secureTextEntry: true, autoComplete: "current-password", textContentType: "password", autoCapitalize: "none" });
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
  });

  it("says something general when no reason is given", () => {
    open();
    expect(screen.getByText("This needs your password confirmed again before it goes on.")).toBeTruthy();
  });

  it("keeps Confirm off until a password is typed", async () => {
    const { onConfirmed } = open();
    expect(confirm().props.accessibilityState).toMatchObject({ disabled: true });
    await press(confirm());
    expect(apiReauth).not.toHaveBeenCalled();
    typePassword("hunter2hunter2");
    expect(confirm().props.accessibilityState).toMatchObject({ disabled: false });
    expect(onConfirmed).not.toHaveBeenCalled();
  });

  it("confirms the password with the server and reports how long the window is open", async () => {
    const { onConfirmed, onCancel } = open();
    typePassword("correct-horse-9");
    await press(confirm());
    expect(apiReauth).toHaveBeenCalledTimes(1);
    expect(apiReauth).toHaveBeenCalledWith("correct-horse-9");
    expect(onConfirmed).toHaveBeenCalledTimes(1);
    expect(onConfirmed).toHaveBeenCalledWith(300);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("a wrong password is said under the field, the sheet stays open and nothing is confirmed", async () => {
    apiReauth.mockRejectedValue(wrongPassword());
    const { onConfirmed } = open();
    typePassword("nope-nope-nope");
    await press(confirm());
    expect(screen.getByText("That password is not right.")).toBeTruthy();
    expect(screen.queryByText("Invalid credentials")).toBeNull();
    expect(screen.getByText("Confirm your password")).toBeTruthy();
    expect(onConfirmed).not.toHaveBeenCalled();
    // Typing again clears the message, and the button works again.
    typePassword("nope-nope-nope2");
    expect(screen.queryByText("That password is not right.")).toBeNull();
    expect(confirm().props.accessibilityState).toMatchObject({ disabled: false });
  });

  it("says plainly that the server could not be reached", async () => {
    apiReauth.mockRejectedValue(new shared.ApiError({ status: 0, code: "network_error", message: "Can't reach the server." }));
    open();
    typePassword("correct-horse-9");
    await press(confirm());
    expect(screen.getByText("Can't reach the server. Check your connection and try again.")).toBeTruthy();
  });

  it("while checking: Confirm is busy and off, Cancel is off, the sheet cannot be dismissed, and a second press does nothing", async () => {
    let finish: (v: { ok: boolean; valid_for_seconds: number }) => void = () => {};
    apiReauth.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const { onConfirmed, onCancel } = open();
    typePassword("correct-horse-9");
    await press(confirm());
    expect(confirm().props.accessibilityState).toMatchObject({ disabled: true, busy: true });
    expect(screen.getByRole("button", { name: "Cancel" }).props.accessibilityState).toMatchObject({ disabled: true });
    fireEvent.press(confirm());
    fireEvent.press(screen.getByRole("button", { name: "Cancel" }));
    fireEvent(screen.UNSAFE_getByType(Modal), "requestClose");
    expect(apiReauth).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
    await act(async () => { finish({ ok: true, valid_for_seconds: 120 }); });
    expect(onConfirmed).toHaveBeenCalledWith(120);
  });

  it("Cancel, the close control, the back button and the backdrop all cancel, and nothing is sent", () => {
    const { onConfirmed, onCancel } = open();
    typePassword("something");
    fireEvent.press(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.press(screen.getByLabelText("Close"));
    fireEvent(screen.UNSAFE_getByType(Modal), "requestClose");
    fireEvent.press(screen.getByTestId("sheet-backdrop", { includeHiddenElements: true }));
    expect(onCancel).toHaveBeenCalledTimes(4);
    expect(apiReauth).not.toHaveBeenCalled();
    expect(onConfirmed).not.toHaveBeenCalled();
  });

  it("is fresh each time it opens: the password typed before is not still there", () => {
    const view = render(sheet());
    typePassword("secret-secret-1");
    view.rerender(sheet({ visible: false }));
    view.rerender(sheet({ visible: true }));
    expect(screen.getByLabelText("Password").props.value).toBe("");
  });

  describe("when the server throttles the attempt", () => {
    it("shows the time to wait, turns the button off and counts down on the Retry-After it was given", async () => {
      jest.useFakeTimers();
      apiReauth.mockRejectedValueOnce(throttled(65));
      const { onConfirmed } = open();
      typePassword("correct-horse-9");
      await press(confirm());
      expect(screen.getByText("Too many tries. Wait before you try again.")).toBeTruthy();
      expect(screen.getByText("Time left: 1:05")).toBeTruthy();
      expect(within(confirm()).getByText("Try again in 1:05")).toBeTruthy();
      expect(confirm().props.accessibilityState).toMatchObject({ disabled: true });
      // No error line: the notice says it.
      expect(screen.queryByText("That password is not right.")).toBeNull();

      await press(confirm());
      expect(apiReauth).toHaveBeenCalledTimes(1);

      await act(async () => { await jest.advanceTimersByTimeAsync(5000); });
      expect(screen.getByText("Time left: 1:00")).toBeTruthy();
      expect(within(confirm()).getByText("Try again in 1:00")).toBeTruthy();

      await act(async () => { await jest.advanceTimersByTimeAsync(60_000); });
      expect(screen.queryByText(/Time left/)).toBeNull();
      expect(within(confirm()).getByText("Confirm")).toBeTruthy();
      expect(confirm().props.accessibilityState).toMatchObject({ disabled: false });
      expect(AccessibilityInfo.announceForAccessibility).toHaveBeenCalledWith("You can try again now.");

      await press(confirm());
      expect(apiReauth).toHaveBeenCalledTimes(2);
      expect(onConfirmed).toHaveBeenCalledWith(300);
    });

    it("uses a short fixed wait when the server throttled without saying for how long", async () => {
      jest.useFakeTimers();
      apiReauth.mockRejectedValueOnce(throttled(null));
      open();
      typePassword("correct-horse-9");
      await press(confirm());
      expect(screen.getByText("Time left: 0:30")).toBeTruthy();
    });
  });

  it.each(["light", "dark"] as const)("draws its text from the %s tokens", async (scheme) => {
    const view = await renderIn(scheme, sheet({ reason: "to do it" }));
    const ink = themes[scheme].t.appSurface.ink;
    expect(StyleSheet.flatten(screen.getByText("Confirm your password to do it.").props.style).color).toBe(ink);
    expect(StyleSheet.flatten(screen.getByText("Confirm your password").props.style).color).toBe(ink);
    await act(async () => { view.unmount(); });
  });

  it.each(["light", "dark"] as const)("draws the wrong-password message in the %s warning colour", async (scheme) => {
    apiReauth.mockRejectedValue(wrongPassword());
    const view = await renderIn(scheme, sheet());
    typePassword("nope-nope-nope");
    await press(confirm());
    expect(StyleSheet.flatten(screen.getByText("That password is not right.").props.style).color).toBe(themes[scheme].t.status.warnInk);
    await act(async () => { view.unmount(); });
  });
});
