import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";
import * as shared from "@figbloom/shared";
import { renderIn } from "../../components/kitTestUtils";
import { AdminOperations } from "./AdminOperations";

jest.mock("lucide-react-native", () => jest.requireActual("../../components/kitTestUtils").lucideStandIns());
jest.mock("../../ui/useReducedMotion", () => ({ useReducedMotion: jest.fn(() => false) }));
jest.mock("@react-navigation/native", () => ({ useNavigation: () => ({ goBack: jest.fn(), canGoBack: () => true }) }));
jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  apiListExeats: jest.fn(),
  apiTransitionExeat: jest.fn(),
  apiListLibraryBooks: jest.fn(),
  apiListLibraryLoans: jest.fn(),
  apiReturnLibraryLoan: jest.fn(),
  apiListBoardingHouses: jest.fn(),
  apiListBoardingAllocations: jest.fn(),
  apiVacateBoardingAllocation: jest.fn(),
}));

const api = {
  exeats: shared.apiListExeats as unknown as jest.Mock,
  transition: shared.apiTransitionExeat as unknown as jest.Mock,
  books: shared.apiListLibraryBooks as unknown as jest.Mock,
  loans: shared.apiListLibraryLoans as unknown as jest.Mock,
  returnLoan: shared.apiReturnLibraryLoan as unknown as jest.Mock,
  houses: shared.apiListBoardingHouses as unknown as jest.Mock,
  allocations: shared.apiListBoardingAllocations as unknown as jest.Mock,
  vacate: shared.apiVacateBoardingAllocation as unknown as jest.Mock,
};

beforeEach(() => {
  api.exeats.mockResolvedValue([{
    id: "ex1", learner_id: "l1", learner_name: "Faith Wanjiku", reason: "Clinic", destination: "Kijabe",
    guardian_contact: null, departure_at: "2026-11-22T08:00:00Z", expected_return_at: "2026-11-23T17:00:00Z",
    returned_at: null, status: "requested", decision_note: null, created_at: "2026-11-21T08:00:00Z",
  }]);
  api.transition.mockResolvedValue({});
  api.books.mockResolvedValue([{
    id: "bk1", isbn: null, title: "River and the Source", author: "Margaret Ogola", category: "Literature",
    accession_code: "LIB-001", copies_total: 5, copies_available: 4, shelf_location: "A2", created_at: "2026-01-01T00:00:00Z",
  }]);
  api.loans.mockResolvedValue([{
    id: "ln1", book_id: "bk1", book_title: "River and the Source", accession_code: "LIB-001",
    learner_id: "l1", staff_user_id: null, borrowed_at: "2026-11-10T08:00:00Z", due_at: "2026-11-24T08:00:00Z",
    returned_at: null, status: "borrowed",
  }]);
  api.returnLoan.mockResolvedValue({});
  api.houses.mockResolvedValue([{
    id: "h1", name: "Kilimanjaro", gender: "girls", capacity: 40, occupied: 32, patron_user_id: null, active: true, created_at: "2026-01-01T00:00:00Z",
  }]);
  api.allocations.mockResolvedValue([{
    id: "al1", house_id: "h1", house_name: "Kilimanjaro", learner_id: "l1", learner_name: "Faith Wanjiku",
    academic_year_id: null, bed_label: "Bed 14", allocated_at: "2026-01-10T00:00:00Z", vacated_at: null, status: "active", notes: null,
  }]);
  api.vacate.mockResolvedValue({});
});

describe("AdminOperations", () => {
  it("handles exeats transitions, library returns, and boarding vacates", async () => {
    await renderIn("light", <AdminOperations session={{ accent: "forest", tenantId: "t1" }} />);
    await act(async () => {});
    expect(await screen.findByText("Faith Wanjiku")).toBeTruthy();

    fireEvent.press(screen.getByText("Faith Wanjiku"));
    fireEvent.press(await screen.findByText("Approve"));
    await waitFor(() => expect(api.transition).toHaveBeenCalledWith("t1", "ex1", { status: "approved" }));

    fireEvent.press(screen.getByText("Library (1)"));
    fireEvent.press(await screen.findByText("Mark returned"));
    await waitFor(() => expect(api.returnLoan).toHaveBeenCalledWith("t1", "ln1", { outcome: "returned" }));

    fireEvent.press(screen.getByText("Boarding (1)"));
    fireEvent.press(await screen.findByText("Vacate bed"));
    await waitFor(() => expect(api.vacate).toHaveBeenCalledWith("t1", "al1"));
  });
});
