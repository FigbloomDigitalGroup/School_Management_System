import { screen } from "@testing-library/react-native";
import * as shared from "@figbloom/shared";
import { renderIn } from "../../components/kitTestUtils";
import { ParentBehaviour } from "./Behaviour";
import { StudentBehaviour } from "../student/Behaviour";

jest.mock("lucide-react-native", () => jest.requireActual("../../components/kitTestUtils").lucideStandIns());
jest.mock("@react-navigation/native", () => ({ useNavigation: () => ({ goBack: jest.fn(), canGoBack: () => true }) }));
jest.mock("../../data", () => ({
  useChild: () => ({ child: { id: "c1", name: "Amina Ochieng", first: "Amina" }, index: 0, setIndex: jest.fn(), accent: "forest" }),
  useChildren: () => [{ id: "c1", name: "Amina Ochieng", first: "Amina" }],
  useTenantId: () => "t1",
}));
jest.mock("../../studentData", () => ({
  useStudentData: () => ({ data: { studentId: "s1" }, accent: "forest", tenantId: "t1" }),
}));
jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  fetchFamilyBehaviour: jest.fn(),
}));

const fetchFamilyBehaviour = shared.fetchFamilyBehaviour as unknown as jest.Mock;

beforeEach(() => fetchFamilyBehaviour.mockReset());

describe("ParentBehaviour and StudentBehaviour", () => {
  it("renders conduct points and visible entries for parent", async () => {
    fetchFamilyBehaviour.mockResolvedValue({
      settings: {
        tenant_id: "t1", points_enabled: true, mode: "both", starting_points: 100, reset: "term",
        max_points_per_entry: 10, thresholds: [], parents_see_demerits: false, parents_see_incidents: true,
      },
      points: { student_id: "c1", period_start: null, period_end: null, merit_points: 8, demerit_points: 2, balance: 106 },
      entries: [
        { id: "e1", kind: "merit", points: 5, categoryName: "Helping peer", occurred_on: "2026-11-18", note: "Guided new student" },
        { id: "e2", kind: "demerit", points: 2, categoryName: "Late", occurred_on: "2026-11-17", note: "Hidden when demerits off" },
      ],
    });

    await renderIn("light", <ParentBehaviour />);
    expect(await screen.findByText("106")).toBeTruthy();
    expect(screen.getByText("Helping peer · +5 pts")).toBeTruthy();
    expect(screen.queryByText(/Late/)).toBeNull();
  });

  it("renders empty state for student when no entries are shared", async () => {
    fetchFamilyBehaviour.mockResolvedValue({
      settings: {
        tenant_id: "t1", points_enabled: false, mode: "both", starting_points: 100, reset: "term",
        max_points_per_entry: 10, thresholds: [], parents_see_demerits: false, parents_see_incidents: false,
      },
      points: undefined,
      entries: [],
    });

    await renderIn("light", <StudentBehaviour />);
    expect(await screen.findByText("No behaviour records")).toBeTruthy();
  });
});
