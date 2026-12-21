import { render, screen } from "@testing-library/react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as shared from "@figbloom/shared";
import { saveLastLogin } from "../lib/lastLogin";
import { ThemeProvider } from "../ui/ThemeContext";
import { SignIn } from "./SignIn";

// FIG-1907: on an API build, a session the server (or its own expiry) ended brings the person back to sign-in with a short
// notice and the school and login ID of the last sign-in filled in; the password is never kept.

jest.mock("lucide-react-native", () => new Proxy({}, { get: (_target, name) => (name === "__esModule" ? true : () => null) }));

beforeEach(async () => {
  await AsyncStorage.clear();
  shared.initBackend({ kind: "api", apiUrl: "https://api.example.test" });
});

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

  it("fills in a school admin's e-mail on the e-mail form", async () => {
    await saveLastLogin({ kind: "email", email: "grace@kijani.sc.ke" });
    open({ endedAtStart: "expired" });
    expect(await screen.findByDisplayValue("grace@kijani.sc.ke")).toBeTruthy();
    expect(screen.getByText("School admins sign in with the email they were set up with.")).toBeTruthy();
  });
});
