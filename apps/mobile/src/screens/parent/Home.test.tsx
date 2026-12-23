import { screen, waitFor } from "@testing-library/react-native";
import * as shared from "@figbloom/shared";
import { initBackend } from "@figbloom/shared";
import { renderIn } from "../../components/kitTestUtils";
import { ParentHome } from "./Home";

// the school's own answer to "can it send a prompt?" (the real one asks the API): each test says what it is
jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  fetchMpesaPromptAvailable: jest.fn(),
}));
const askMock = shared.fetchMpesaPromptAvailable as unknown as jest.Mock;

jest.mock("lucide-react-native", () => jest.requireActual("../../components/kitTestUtils").lucideStandIns());
jest.mock("@react-navigation/native", () => ({ useNavigation: () => ({ navigate: jest.fn() }) }));
jest.mock("../../components/ChatsCard", () => ({ ChatsCard: () => null }));
jest.mock("../../components/ChildBioCard", () => ({ ChildBioCard: () => null }));
jest.mock("../../components/ChildHealthCard", () => ({ ChildHealthCard: () => null }));
jest.mock("../../components/ChildSwitcher", () => ({ ChildSwitcher: () => null }));
jest.mock("../../calls/LiveClassBanner", () => ({ LiveClassBanner: () => null }));
jest.mock("../../components/PendingSignatures", () => ({ PendingSignatures: () => null }));
jest.mock("../../lib/useChildSignOuts", () => ({ useChildSignOuts: () => new Map() }));
jest.mock("../../lib/medicalUnread", () => ({ useMedicalUnread: () => 0 }));
// the unread alerts count (the real one asks the API and polls): each test says what it is
let mockAlertsUnread = 0;
jest.mock("../../lib/alertsUnread", () => ({ useAlertsUnread: () => mockAlertsUnread }));
jest.mock("../../lib/useCbeResults", () => ({ useCbeResults: () => ({ results: [], failed: false }) }));
jest.mock("../../lib/useParentHomework", () => ({ useParentHomework: () => ({ byChild: null, failed: false }) }));

let mockChild = {
  id: "c1", first: "Amina", cls: "Grade 6", adm: "101", classId: "cls-1",
  balance: 0, billed: 0, dueOn: null, attendance: null, absentDates: [],
  mean: null, examName: null, exams: [],
};

jest.mock("../../data", () => ({
  useChild: () => ({ child: mockChild, index: 0, setIndex: jest.fn(), accent: "forest", country: "KE" }),
  useChildren: () => [mockChild],
  useMessages: () => [],
  useParentProfileId: () => "p1",
  useTenantId: () => "t1",
  useTermLabel: () => "Term 1",
}));

beforeEach(() => {
  mockAlertsUnread = 0;
  askMock.mockReset();
  askMock.mockResolvedValue(false);
  mockChild = {
    id: "c1", first: "Amina", cls: "Grade 6", adm: "101", classId: "cls-1",
    balance: 0, billed: 0, dueOn: null, attendance: null, absentDates: [],
    mean: null, examName: null, exams: [],
  };
});

describe("ParentHome", () => {
  it("shows No fees billed yet when billed and balance are 0", async () => {
    await renderIn("light", <ParentHome />);
    expect(await screen.findByText("No fees billed yet")).toBeTruthy();
    expect(screen.queryByText("Cleared")).toBeNull();
  });

  it("shows How to pay instead of Pay with M-Pesa and links Timetable + Behaviour on API", async () => {
    initBackend({ kind: "api", apiUrl: "https://api.test" });
    mockChild = { ...mockChild, balance: 500_000, billed: 1_000_000 };
    await renderIn("light", <ParentHome />);
    expect(await screen.findByText("How to pay")).toBeTruthy();
    expect(screen.queryByText("Pay with M-Pesa")).toBeNull();
    expect(screen.getByLabelText("Timetable")).toBeTruthy();
    expect(screen.getByLabelText("Behaviour")).toBeTruthy();
  });

  it("on the API offers Pay with M-Pesa only once the school's own answer says it has connected, and asks about that school", async () => {
    initBackend({ kind: "api", apiUrl: "https://api.test" });
    askMock.mockResolvedValue(true);
    mockChild = { ...mockChild, balance: 500_000, billed: 1_000_000 };
    await renderIn("light", <ParentHome />);
    await waitFor(() => expect(screen.getByText("Pay with M-Pesa")).toBeTruthy());
    expect(screen.queryByText("How to pay")).toBeNull();
    expect(askMock).toHaveBeenCalledWith("t1", true);
  });

  it("offers Alerts from Home, with how many are unread when some are", async () => {
    mockAlertsUnread = 2;
    await renderIn("light", <ParentHome />);
    expect(await screen.findByLabelText("Alerts, 2 new")).toBeTruthy();
    expect(screen.getByText("Absence notices and other updates from the school.")).toBeTruthy();
  });

  it("offers Alerts with no count when nothing is unread", async () => {
    await renderIn("light", <ParentHome />);
    expect(await screen.findByLabelText("Alerts")).toBeTruthy();
  });
});
