import { act, fireEvent, screen } from "@testing-library/react-native";
import * as shared from "@figbloom/shared";
import { renderIn } from "../../components/kitTestUtils";
import { StaffVisitors } from "./StaffVisitors";

jest.mock("lucide-react-native", () => jest.requireActual("../../components/kitTestUtils").lucideStandIns());
jest.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: jest.fn(), goBack: jest.fn(), canGoBack: () => true }),
}));
jest.mock("../../ui/useReducedMotion", () => ({ useReducedMotion: jest.fn(() => false) }));
jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  listVisits: jest.fn(),
  subscribeVisits: jest.fn(() => () => {}),
  recordVisit: jest.fn(),
  setVisitStatus: jest.fn(),
  escalateVisit: jest.fn(),
  visitorsCapabilities: jest.fn(() => ({ escalateAfterArrival: true })),
}));

const m = (fn: unknown) => fn as jest.Mock;
const listVisits = m(shared.listVisits);
const recordVisit = m(shared.recordVisit);
const setVisitStatus = m(shared.setVisitStatus);
const escalateVisit = m(shared.escalateVisit);

const session = { accent: "#1B4D2E", tenantId: "tenant-1" };

const SAMPLE_VISIT = {
  id: "v-1",
  tenant_id: "tenant-1",
  visitor_name: "Grace Wanjiku",
  visitor_phone: "0712345678",
  id_number: "12345678",
  vehicle_plate: null,
  purpose: "Parent consultation",
  host_kind: "office" as const,
  host_id: null,
  host_name: null,
  student_id: null,
  student_name: null,
  entry_point: "gate" as const,
  status: "expected" as const,
  escalated: false,
  escalated_at: null,
  note: null,
  arrived_at: new Date().toISOString(),
  reception_at: null,
  with_host_at: null,
  left_at: null,
  updated_at: new Date().toISOString(),
  recorded_by: "staff-1",
};

describe("StaffVisitors", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    listVisits.mockResolvedValue([SAMPLE_VISIT]);
    recordVisit.mockResolvedValue(SAMPLE_VISIT);
    setVisitStatus.mockResolvedValue(undefined);
    escalateVisit.mockResolvedValue(undefined);
  });

  it("lists today's visits and advances or escalates an arrived visitor", async () => {
    await renderIn("light", <StaffVisitors session={session} />);
    await act(async () => {});

    expect(screen.getByText("Grace Wanjiku")).toBeTruthy();
    expect(screen.getByText("Parent consultation")).toBeTruthy();

    await act(async () => {
      fireEvent.press(screen.getByText("Arrived"));
    });
    expect(setVisitStatus).toHaveBeenCalledWith("v-1", "at_reception");

    await act(async () => {
      fireEvent.press(screen.getByText("Escalate"));
    });
    expect(escalateVisit).toHaveBeenCalledWith("v-1");
  });

  it("records a new visitor from the sheet", async () => {
    await renderIn("light", <StaffVisitors session={session} />);
    await act(async () => {});

    fireEvent.press(screen.getByText("Record visitor"));
    fireEvent.changeText(screen.getByPlaceholderText("Full name"), "Peter Otieno");
    fireEvent.changeText(screen.getByPlaceholderText("Parent meeting, delivery..."), "Book delivery");

    await act(async () => {
      fireEvent.press(screen.getByText("Check in"));
    });

    expect(recordVisit).toHaveBeenCalledWith(
      "tenant-1",
      expect.objectContaining({
        visitor_name: "Peter Otieno",
        purpose: "Book delivery",
        host_kind: "office",
      }),
      "gate",
    );
  });
});
