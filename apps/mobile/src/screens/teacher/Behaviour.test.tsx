import { act, fireEvent, screen, waitFor } from "@testing-library/react-native";
import * as shared from "@figbloom/shared";
import { renderIn } from "../../components/kitTestUtils";
import type { TeacherSession } from "../../teacherNavigation";
import { TeacherBehaviour } from "./Behaviour";

jest.mock("lucide-react-native", () => jest.requireActual("../../components/kitTestUtils").lucideStandIns());
jest.mock("../../ui/useReducedMotion", () => ({ useReducedMotion: jest.fn(() => false) }));
jest.mock("@react-navigation/native", () => ({ useNavigation: () => ({ goBack: jest.fn(), canGoBack: () => true }) }));
jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  fetchBehaviourClasses: jest.fn(),
  fetchBehaviourEntriesPage: jest.fn(),
  fetchBehaviourCategories: jest.fn(),
  fetchClassLearners: jest.fn(),
  recordBehaviour: jest.fn(),
}));

const api = {
  classes: shared.fetchBehaviourClasses as unknown as jest.Mock,
  entries: shared.fetchBehaviourEntriesPage as unknown as jest.Mock,
  categories: shared.fetchBehaviourCategories as unknown as jest.Mock,
  learners: shared.fetchClassLearners as unknown as jest.Mock,
  record: shared.recordBehaviour as unknown as jest.Mock,
};

const session: TeacherSession = {
  profileId: "u1", tenantId: "t1", fullName: "Teacher One", accent: "forest", country: "KE", timezone: "Africa/Nairobi",
};

beforeEach(() => {
  api.classes.mockResolvedValue([{ id: "c1", name: "Grade 6" }]);
  api.entries.mockResolvedValue({
    rows: [{
      id: "b1", tenant_id: "t1", student_id: "l1", category_id: "cat1", kind: "merit", points: 3, severity: null,
      note: "Helped clean lab", occurred_on: "2026-11-20", class_id: "c1", subject_id: null, recorded_by: "u1",
      created_at: "2026-11-20T09:00:00Z", voided_at: null, void_reason: null, action_taken: null,
      follow_up_status: null, resolved_at: null, parent_notified_at: null,
      studentName: "Amina Ochieng", admissionNo: "ADM-1", categoryName: "Teamwork", className: "Grade 6",
    }],
    total: 1,
  });
  api.categories.mockResolvedValue([{ id: "cat1", tenant_id: "t1", kind: "merit", name: "Teamwork", points: 3, severity: null, sort_order: 1, archived_at: null }]);
  api.learners.mockResolvedValue([{ id: "l1", full_name: "Amina Ochieng", admission_no: "ADM-1", class_id: "c1" }]);
  api.record.mockResolvedValue(1);
});

describe("TeacherBehaviour", () => {
  it("lists behaviour entries and records a new entry via the sheet", async () => {
    await renderIn("light", <TeacherBehaviour session={session} />);
    await act(async () => {});
    expect(await screen.findByText("Amina Ochieng")).toBeTruthy();

    fireEvent.press(screen.getByText("Record entry"));
    await waitFor(() => expect(api.learners).toHaveBeenCalledWith("c1"));
    fireEvent.changeText(screen.getByLabelText("Note"), "Outstanding lab work");
    fireEvent.press(screen.getByText("Save entry"));

    await waitFor(() => expect(api.record).toHaveBeenCalledWith(expect.objectContaining({
      studentIds: ["l1"],
      kind: "merit",
      note: "Outstanding lab work",
    })));
  });
});
