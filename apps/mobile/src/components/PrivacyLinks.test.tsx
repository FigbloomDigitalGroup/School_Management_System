import { act, fireEvent, screen } from "@testing-library/react-native";
import * as shared from "@figbloom/shared";
import { signOutOfThisPhone } from "../lib/signOut";
import { PrivacyLinks } from "./PrivacyLinks";
import { renderIn } from "./kitTestUtils";

jest.mock("lucide-react-native", () => jest.requireActual("./kitTestUtils").lucideStandIns());
jest.mock("../ui/useReducedMotion", () => ({ useReducedMotion: jest.fn(() => false) }));
jest.mock("../lib/signOut", () => ({ signOutOfThisPhone: jest.fn(async () => {}) }));
jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  apiDeleteOwnAccount: jest.fn(),
}));

const apiDeleteOwnAccount = shared.apiDeleteOwnAccount as unknown as jest.Mock;
const signOutMock = signOutOfThisPhone as unknown as jest.Mock;

beforeEach(() => {
  apiDeleteOwnAccount.mockReset().mockResolvedValue({ deleted: true });
  signOutMock.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  shared.initBackend({ kind: "supabase" });
});

describe("PrivacyLinks", () => {
  it("keeps Delete my account as an external link on Supabase builds", async () => {
    shared.initBackend({ kind: "supabase" });
    await renderIn("light", <PrivacyLinks tint="#1B4D2E" />);
    const row = screen.getByLabelText("Delete my account or data");
    expect(row.props.accessibilityRole).toBe("link");
    expect(screen.queryByText("Type DELETE to confirm")).toBeNull();
  });

  it("opens the in-app delete sheet on API builds, requires DELETE, calls apiDeleteOwnAccount, and signs out", async () => {
    shared.initBackend({ kind: "api", apiUrl: "https://api.example.test" });
    await renderIn("light", <PrivacyLinks tint="#1B4D2E" />);
    const row = screen.getByLabelText("Delete my account or data");
    expect(row.props.accessibilityRole).toBe("button");

    fireEvent.press(row);
    expect(await screen.findByText("Type DELETE to confirm")).toBeTruthy();

    fireEvent.changeText(screen.getByPlaceholderText("DELETE"), "DELETE");
    fireEvent.changeText(screen.getByPlaceholderText("Why are you leaving? (optional)"), "Finished school");

    await act(async () => {
      fireEvent.press(screen.getByText("Delete account"));
    });

    expect(apiDeleteOwnAccount).toHaveBeenCalledWith("Finished school");
    expect(signOutMock).toHaveBeenCalledTimes(1);
  });

  it("shows API refusal messages (such as sole-admin 409) inside the sheet without signing out", async () => {
    shared.initBackend({ kind: "api", apiUrl: "https://api.example.test" });
    apiDeleteOwnAccount.mockRejectedValueOnce(
      new shared.ApiError({ status: 409, code: "conflict", message: "You are the only active administrator of a school." }),
    );
    await renderIn("light", <PrivacyLinks tint="#1B4D2E" />);
    fireEvent.press(screen.getByLabelText("Delete my account or data"));
    await screen.findByText("Type DELETE to confirm");

    fireEvent.changeText(screen.getByPlaceholderText("DELETE"), "DELETE");
    await act(async () => {
      fireEvent.press(screen.getByText("Delete account"));
    });

    expect(await screen.findByText("You are the only active administrator of a school.")).toBeTruthy();
    expect(signOutMock).not.toHaveBeenCalled();
  });
});
