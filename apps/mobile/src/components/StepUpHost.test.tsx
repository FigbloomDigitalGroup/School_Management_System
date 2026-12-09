import { act, fireEvent, screen } from "@testing-library/react-native";
import * as shared from "@figbloom/shared";
import { requestStepUp } from "../lib/stepUp";
import { StepUpHost } from "./StepUpHost";
import { renderIn } from "./kitTestUtils";

// The sheet over the open screen that answers the API's "confirm your password" and "two-step code" refusals.

jest.mock("lucide-react-native", () => jest.requireActual("./kitTestUtils").lucideStandIns());
jest.mock("../ui/useReducedMotion", () => ({ useReducedMotion: jest.fn(() => false) }));
jest.mock("@figbloom/shared", () => ({ ...jest.requireActual("@figbloom/shared"), apiReauth: jest.fn(), apiMfaChallenge: jest.fn() }));

const apiReauth = shared.apiReauth as unknown as jest.Mock;
const apiMfaChallenge = shared.apiMfaChallenge as unknown as jest.Mock;

beforeEach(() => {
  apiReauth.mockReset().mockResolvedValue({ ok: true, valid_for_seconds: 300 });
  apiMfaChallenge.mockReset().mockResolvedValue({ ok: true });
});

const wrongPassword = () => new shared.ApiError({ status: 401, code: "unauthorized", message: "Invalid credentials" });
const settle = () => act(async () => {});

async function mounted() {
  const view = await renderIn("light", <StepUpHost />);
  return view;
}

describe("StepUpHost", () => {
  it("draws nothing until a prompt is asked for", async () => {
    await mounted();
    expect(screen.queryByText("Confirm your password")).toBeNull();
    expect(screen.queryByText("Two-step verification")).toBeNull();
  });

  it("asks for the password when a call needs it, and answers true (so the call goes again) once the password is confirmed", async () => {
    await mounted();
    let answer: boolean | null = null;
    await act(async () => { void requestStepUp("reauth").then((ok) => { answer = ok; }); });
    expect(await screen.findByText("Confirm your password")).toBeTruthy();

    fireEvent.changeText(screen.getByLabelText("Password"), "correct horse");
    await act(async () => { fireEvent.press(screen.getByRole("button", { name: "Confirm" })); });
    await settle();

    expect(apiReauth).toHaveBeenCalledWith("correct horse");
    expect(answer).toBe(true);
    expect(screen.queryByText("Confirm your password")).toBeNull();
  });

  it("answers false when the person cancels, without calling the API", async () => {
    await mounted();
    let answer: boolean | null = null;
    await act(async () => { void requestStepUp("reauth").then((ok) => { answer = ok; }); });
    await screen.findByText("Confirm your password");
    await act(async () => { fireEvent.press(screen.getByRole("button", { name: "Cancel" })); });
    await settle();
    expect(answer).toBe(false);
    expect(apiReauth).not.toHaveBeenCalled();
    expect(screen.queryByText("Confirm your password")).toBeNull();
  });

  it("keeps the sheet open and the call waiting after a wrong password", async () => {
    apiReauth.mockRejectedValue(wrongPassword());
    await mounted();
    let answer: boolean | null = null;
    await act(async () => { void requestStepUp("reauth").then((ok) => { answer = ok; }); });
    await screen.findByText("Confirm your password");
    fireEvent.changeText(screen.getByLabelText("Password"), "nope");
    await act(async () => { fireEvent.press(screen.getByRole("button", { name: "Confirm" })); });
    await settle();
    expect(answer).toBeNull();
    expect(screen.getByText("Confirm your password")).toBeTruthy();
  });

  it("shows the two-step code screen for an mfa_required call and answers true once the code is accepted", async () => {
    await mounted();
    let answer: boolean | null = null;
    await act(async () => { void requestStepUp("mfa").then((ok) => { answer = ok; }); });
    expect(await screen.findByText("Two-step verification")).toBeTruthy();

    fireEvent.changeText(screen.getByLabelText("6-digit code"), "123456");
    await act(async () => { fireEvent.press(screen.getByRole("button", { name: "Continue" })); });
    await settle();

    expect(apiMfaChallenge).toHaveBeenCalledWith({ code: "123456" });
    expect(answer).toBe(true);
    expect(screen.queryByText("Two-step verification")).toBeNull();
  });

  it("answers false when the two-step screen is cancelled, and says Cancel (not the sign-in wording)", async () => {
    await mounted();
    let answer: boolean | null = null;
    await act(async () => { void requestStepUp("mfa").then((ok) => { answer = ok; }); });
    await screen.findByText("Two-step verification");
    expect(screen.queryByText("Sign out and start again")).toBeNull();
    await act(async () => { fireEvent.press(screen.getByRole("button", { name: "Cancel" })); });
    await settle();
    expect(answer).toBe(false);
    expect(apiMfaChallenge).not.toHaveBeenCalled();
  });

  it("refuses a waiting prompt when it is unmounted (signed out, or the app locked) and shows nothing after", async () => {
    const view = await mounted();
    let answer: boolean | null = null;
    await act(async () => { void requestStepUp("reauth").then((ok) => { answer = ok; }); });
    await screen.findByText("Confirm your password");
    view.unmount();
    await settle();
    expect(answer).toBe(false);
    await expect(requestStepUp("reauth")).resolves.toBe(false);
  });
});
