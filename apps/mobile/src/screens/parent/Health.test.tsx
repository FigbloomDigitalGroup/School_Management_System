import { fireEvent, screen, waitFor } from "@testing-library/react-native";
import * as shared from "@figbloom/shared";
import { initBackend } from "@figbloom/shared";
import { renderIn } from "../../components/kitTestUtils";
import { ParentHealth } from "./Health";

jest.mock("lucide-react-native", () => jest.requireActual("../../components/kitTestUtils").lucideStandIns());
jest.mock("../../lib/pickFile", () => ({ pickFile: jest.fn(), readPickedFile: jest.fn() }));
jest.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ goBack: jest.fn(), canGoBack: () => true }),
  useRoute: () => ({ params: undefined }),
}));
jest.mock("../../data", () => ({
  useChild: () => ({ child: { id: "c1", name: "Amina Ochieng", first: "Amina" }, index: 0, setIndex: jest.fn(), accent: "forest" }),
  useChildren: () => [{ id: "c1", name: "Amina Ochieng", first: "Amina" }],
  useTenantId: () => "t1",
}));
jest.mock("../../lib/medicalUnread", () => ({ notifyMedicalRead: jest.fn() }));
jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  fetchChildMedical: jest.fn(),
  markMedicalNoticesRead: jest.fn(async () => {}),
  apiAnswerMedicationConsent: jest.fn(),
}));

const fetchChildMedical = shared.fetchChildMedical as unknown as jest.Mock;
const apiAnswerMedicationConsent = shared.apiAnswerMedicationConsent as unknown as jest.Mock;

beforeEach(() => {
  initBackend({ kind: "supabase" });
  fetchChildMedical.mockReset();
  apiAnswerMedicationConsent.mockReset().mockResolvedValue(undefined);
});
afterEach(() => initBackend({ kind: "supabase" }));

describe("ParentHealth", () => {
  it("hides medication request button and shows medication consent actions on API", async () => {
    initBackend({ kind: "api", apiUrl: "https://api.test" });
    fetchChildMedical.mockResolvedValue({
      visits: [],
      schedules: [],
      doses: [],
      requests: [],
      notices: [],
      family: {
        profile: null,
        authorizations: [{
          id: "auth-1",
          medication: "Amoxicillin",
          dosage: "250mg",
          frequency: "Twice daily",
          route: "oral",
          startDate: "2026-11-20",
          endDate: "2026-11-25",
          status: "active",
          consent: "pending",
          consentAt: null,
          rejectionReason: null,
        }],
      },
    });

    await renderIn("light", <ParentHealth />);
    expect(await screen.findByText("Amoxicillin 250mg")).toBeTruthy();
    expect(screen.queryByText("Ask the nurse to give a medicine")).toBeNull();

    fireEvent.press(screen.getByText("Approve"));
    await waitFor(() => expect(apiAnswerMedicationConsent).toHaveBeenCalledWith("auth-1", "granted"));
  });

  it("shows Ask the nurse to give a medicine on Supabase", async () => {
    fetchChildMedical.mockResolvedValue({ visits: [], schedules: [], doses: [], requests: [], notices: [] });
    await renderIn("light", <ParentHealth />);
    expect(await screen.findByText("Ask the nurse to give a medicine")).toBeTruthy();
  });
});
