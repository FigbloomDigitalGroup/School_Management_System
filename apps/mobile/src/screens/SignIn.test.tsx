import { act, fireEvent, render, screen } from "@testing-library/react-native";
import * as shared from "@figbloom/shared";
import { ThemeProvider } from "../ui/ThemeContext";
import { SignIn } from "./SignIn";

// A school admin has a real email and no login ID, so the phone's sign-in has to take an email too.

// lucide-react-native ships ES modules, which Jest does not transform; the icons are not what this test is about.
jest.mock("lucide-react-native", () => new Proxy({}, { get: (_target, name) => (name === "__esModule" ? true : () => null) }));
jest.mock("@figbloom/shared", () => ({ ...jest.requireActual("@figbloom/shared"), signInWithEmail: jest.fn() }));

// The screen no longer talks to the login service itself: it calls this shared function (packages/shared),
// which throws the service's answer when it refuses.
const signInWithEmail = shared.signInWithEmail as unknown as jest.Mock;

beforeEach(() => {
  signInWithEmail.mockReset().mockResolvedValue("user-1");
});

async function openEmailMode(props: { unsupportedAtStart?: boolean } = {}) {
  render(<ThemeProvider><SignIn {...props} /></ThemeProvider>);
  fireEvent.press(await screen.findByText("School admin? Sign in with your email"));
}

describe("signing in with an email", () => {
  it("is offered under the school and ID form, and swaps it for an email and a password", async () => {
    await openEmailMode();
    expect(screen.getByText("School admins sign in with the email they were set up with.")).toBeTruthy();
    expect(screen.getByPlaceholderText("you@school.sc.ke")).toBeTruthy();
    expect(screen.getByPlaceholderText("••••••••")).toBeTruthy();
    expect(screen.queryByText("School")).toBeNull();
    expect(screen.queryByText("Your ID")).toBeNull();
  });

  it("does not offer Sign in until there is an email and a password", async () => {
    await openEmailMode();
    await act(async () => { fireEvent.press(screen.getByText("Sign in")); });
    expect(signInWithEmail).not.toHaveBeenCalled();
    fireEvent.changeText(screen.getByPlaceholderText("you@school.sc.ke"), "grace@kijani.sc.ke");
    await act(async () => { fireEvent.press(screen.getByText("Sign in")); });
    expect(signInWithEmail).not.toHaveBeenCalled();
  });

  it("goes back to the school and ID form", async () => {
    await openEmailMode();
    fireEvent.press(screen.getByText("Sign in with your school ID instead"));
    expect(screen.getByText("Sign in with the login your school gave you.")).toBeTruthy();
  });

  it("tells someone whose account has no screens in the app yet, until they start typing", async () => {
    render(<ThemeProvider><SignIn unsupportedAtStart /></ThemeProvider>);
    expect(await screen.findByText("Not on the phone yet")).toBeTruthy();
    fireEvent.press(screen.getByText("School admin? Sign in with your email"));
    expect(screen.queryByText("Not on the phone yet")).toBeNull();
  });
});
