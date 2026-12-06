import { act, fireEvent, render, screen } from "@testing-library/react-native";
import * as shared from "@figbloom/shared";
import { ThemeProvider } from "../ui/ThemeContext";
import { ChoosePassword } from "./ChoosePassword";

// FIG-1907: the school-issued password is changed on the API with the given password as well (POST /v1/auth/password/change); the
// server ends the person's other sessions and keeps this one, so the screen just says it is done. On Supabase nothing changed.

jest.mock("lucide-react-native", () => jest.requireActual("../components/kitTestUtils").lucideStandIns());
jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  apiChangePassword: jest.fn(),
  setMyPassword: jest.fn(),
}));

const apiChangePassword = shared.apiChangePassword as unknown as jest.Mock;
const setMyPassword = shared.setMyPassword as unknown as jest.Mock;

const apiErr = (status: number, code: shared.ApiErrorCode, retryAfterSeconds?: number) =>
  new shared.ApiError({ status, code, message: `server said ${code}`, retryAfterSeconds });

beforeEach(() => {
  apiChangePassword.mockReset().mockResolvedValue({ ok: true });
  setMyPassword.mockReset().mockResolvedValue(undefined);
});
afterEach(() => shared.initBackend({ kind: "supabase" }));

function open(onApiBuild: boolean) {
  shared.initBackend(onApiBuild ? { kind: "api", apiUrl: "https://api.example.test" } : { kind: "supabase" });
  const onDone = jest.fn();
  const onLeave = jest.fn();
  render(<ThemeProvider><ChoosePassword profileId="user-1" fullName="Grace Wanjiru" loginId="TC-0001" onDone={onDone} onLeave={onLeave} /></ThemeProvider>);
  return { onDone, onLeave };
}
const find = (label: string) => screen.findByLabelText(label, {}, { timeout: 8000 });
const fill = async (given: string, next: string, again: string) => {
  fireEvent.changeText(await find("The password you were given"), given);
  fireEvent.changeText(screen.getByLabelText("New password"), next);
  fireEvent.changeText(screen.getByLabelText("Type it again"), again);
};
const save = async () => { await act(async () => { fireEvent.press(screen.getByText("Save and continue")); }); };

describe("on an API build", () => {
  it("sends the given password and the new one, then says it is done", async () => {
    const { onDone } = open(true);
    await fill("s3cret-pass", "Brand-new-pass-1", "Brand-new-pass-1");
    await save();
    expect(apiChangePassword).toHaveBeenCalledWith("s3cret-pass", "Brand-new-pass-1");
    expect(setMyPassword).not.toHaveBeenCalled();
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("holds the button until the given password is typed", async () => {
    open(true);
    fireEvent.changeText(await find("New password"), "Brand-new-pass-1");
    fireEvent.changeText(screen.getByLabelText("Type it again"), "Brand-new-pass-1");
    await save();
    expect(apiChangePassword).not.toHaveBeenCalled();
  });

  it.each([
    ["too short", "short1", "short1", "The new password needs at least 10 characters."],
    ["without a number", "only-letters-here", "only-letters-here", "The new password needs letters and numbers."],
    ["the same as the given one", "s3cret-pass", "s3cret-pass", "Choose a password different from the one you were given."],
    ["not typed the same twice", "Brand-new-pass-1", "Brand-new-pass-2", "The passwords don't match."],
  ])("refuses a new password that is %s, in words, without asking the server", async (_name, next, again, words) => {
    const { onDone } = open(true);
    await fill("s3cret-pass", next, again);
    await save();
    expect(await screen.findByText(words)).toBeTruthy();
    expect(apiChangePassword).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
  });

  it("says the given password is wrong, under that field", async () => {
    apiChangePassword.mockRejectedValue(apiErr(401, "unauthorized"));
    const { onDone } = open(true);
    await fill("not-the-one", "Brand-new-pass-1", "Brand-new-pass-1");
    await save();
    expect(await screen.findByText("The password you were given is not right.")).toBeTruthy();
    expect(onDone).not.toHaveBeenCalled();
  });

  it("says a server refusal or no signal in words and does not move on", async () => {
    apiChangePassword.mockRejectedValue(apiErr(0, "network_error"));
    const { onDone } = open(true);
    await fill("s3cret-pass", "Brand-new-pass-1", "Brand-new-pass-1");
    await save();
    expect(await screen.findByText("Can't reach the server. Check your connection and try again.")).toBeTruthy();
    expect(onDone).not.toHaveBeenCalled();
  });

  it("the way out is the one it is given (the sign-in's own)", async () => {
    const { onLeave } = open(true);
    await find("New password");
    await act(async () => { fireEvent.press(screen.getByText("Not you? Sign out")); });
    expect(onLeave).toHaveBeenCalledTimes(1);
  });
});

describe("on a Supabase build (unchanged)", () => {
  it("asks only for the new password, with the 8-character rule, and sets it through setMyPassword", async () => {
    const { onDone } = open(false);
    fireEvent.changeText(await find("New password"), "eightchr");
    fireEvent.changeText(screen.getByLabelText("Type it again"), "eightchr");
    expect(screen.queryByLabelText("The password you were given")).toBeNull();
    await save();
    expect(setMyPassword).toHaveBeenCalledWith("user-1", "eightchr");
    expect(apiChangePassword).not.toHaveBeenCalled();
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("the way out is the one it is given (App passes the phone's sign-out)", async () => {
    const { onLeave } = open(false);
    await find("New password");
    await act(async () => { fireEvent.press(screen.getByText("Not you? Sign out")); });
    expect(onLeave).toHaveBeenCalledTimes(1);
  });
});
