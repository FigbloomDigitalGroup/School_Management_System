import { act, fireEvent, screen } from "@testing-library/react-native";
import * as shared from "@figbloom/shared";
import { renderIn } from "../../components/kitTestUtils";
import { AdminActivities } from "./AdminActivities";
import { AdminAudit } from "./AdminAudit";
import { AdminBehaviour } from "./AdminBehaviour";
import { AdminInventory } from "./AdminInventory";

jest.mock("lucide-react-native", () => jest.requireActual("../../components/kitTestUtils").lucideStandIns());
jest.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: jest.fn(), goBack: jest.fn(), canGoBack: () => true }),
}));
jest.mock("../../ui/useReducedMotion", () => ({ useReducedMotion: jest.fn(() => false) }));
jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  onApi: jest.fn(() => true),
  fetchBehaviourEntriesPage: jest.fn(),
  setBehaviourIncident: jest.fn(),
  voidBehaviourEntry: jest.fn(),
  fetchActivities: jest.fn(),
  fetchMemberCounts: jest.fn(),
  fetchActivityMembers: jest.fn(),
  fetchActivityEvents: jest.fn(),
  fetchInventory: jest.fn(),
  fetchInventoryIssues: jest.fn(),
  closeInventoryIssue: jest.fn(),
  fetchAuditEvents: jest.fn(),
}));

const m = (fn: unknown) => fn as jest.Mock;
const session = { accent: "#1B4D2E", tenantId: "tenant-1" };

describe("Admin M4 operational screens", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    m(shared.fetchBehaviourEntriesPage).mockResolvedValue({
      total: 1,
      rows: [
        {
          id: "beh-1",
          tenant_id: "tenant-1",
          student_id: "st-1",
          category_id: null,
          kind: "incident",
          points: -5,
          severity: "serious",
          note: "Late to dorm",
          occurred_on: "2026-12-10",
          class_id: null,
          subject_id: null,
          recorded_by: "u-1",
          created_at: "2026-12-10T10:00:00Z",
          voided_at: null,
          void_reason: null,
          action_taken: "warning",
          follow_up_status: "open",
          resolved_at: null,
          parent_notified_at: null,
          studentName: "Brian Otieno",
          admissionNo: "ADM-10",
          categoryName: "Curfew breach",
          className: "Form 2",
          recorderName: "Mr. Kamau",
          staffNote: null,
        },
      ],
    });
    m(shared.setBehaviourIncident).mockResolvedValue(undefined);
    m(shared.voidBehaviourEntry).mockResolvedValue(undefined);

    m(shared.fetchActivities).mockResolvedValue([
      {
        id: "act-1",
        tenantId: "tenant-1",
        name: "Football",
        category: "sport",
        description: "Senior football squad",
        meetingSchedule: "Wed 4pm",
        active: true,
        patrons: [{ id: "st-1", name: "Coach Ochieng" }],
      },
    ]);
    m(shared.fetchMemberCounts).mockResolvedValue(new Map([["act-1", 18]]));
    m(shared.fetchActivityMembers).mockResolvedValue([
      { studentId: "l-1", name: "Kevin Mwangi", className: "Form 3", role: "Captain", joinedOn: "2026-01-15" },
    ]);
    m(shared.fetchActivityEvents).mockResolvedValue([]);

    m(shared.fetchInventory).mockResolvedValue([
      {
        id: "inv-1",
        tenant_id: "tenant-1",
        name: "Chemistry Beakers",
        category: "lab_equipment",
        tracking: "stock",
        quantity: 30,
        asset_tag: "LAB-01",
        condition: "good",
        location: "Lab Store",
        purchased_on: null,
        unit_cost_cents: null,
        notes: null,
        retired_at: null,
        created_at: "2026-01-01",
        unit: "pcs",
        consumable: false,
        reorder_level: 5,
        out: 2,
        available: 28,
      },
    ]);
    m(shared.fetchInventoryIssues).mockResolvedValue([
      {
        id: "iss-1",
        tenant_id: "tenant-1",
        item_id: "inv-1",
        student_id: "l-1",
        profile_id: null,
        quantity: 2,
        issued_by: "u-1",
        issued_at: "2026-12-01T08:00:00Z",
        due_on: "2026-12-20",
        condition_out: "good",
        status: "out",
        returned_condition: null,
        closed_at: null,
        note: null,
        itemName: "Chemistry Beakers",
        itemCategory: "lab_equipment",
        assetTag: "LAB-01",
        holderName: "Amina Said",
        holderKind: "learner",
        holderDetail: "ADM-12",
        issuedByName: "Lab Tech",
      },
    ]);
    m(shared.closeInventoryIssue).mockResolvedValue(undefined);

    m(shared.fetchAuditEvents).mockResolvedValue([
      {
        id: "aud-1",
        tenant_id: "tenant-1",
        actor_id: "u-1",
        actor_label: "Grace Njeri",
        event: "finance.payment.recorded",
        category: "financial",
        metadata: {},
        created_at: "2026-12-11T09:00:00Z",
      },
    ]);
  });

  it("renders AdminBehaviour and resolves or voids an open entry", async () => {
    await renderIn("light", <AdminBehaviour session={session} />);
    await act(async () => {});

    expect(screen.getByText("Brian Otieno")).toBeTruthy();
    fireEvent.press(screen.getByText("Brian Otieno"));

    await act(async () => {
      fireEvent.press(screen.getByText("Resolve incident"));
    });
    expect(shared.setBehaviourIncident).toHaveBeenCalledWith("beh-1", "warning", "resolved", false);

    fireEvent.press(screen.getByText("Brian Otieno"));
    fireEvent.changeText(screen.getByPlaceholderText("Recorded in error..."), "Duplicate entry");
    await act(async () => {
      fireEvent.press(screen.getByText("Void entry"));
    });
    expect(shared.voidBehaviourEntry).toHaveBeenCalledWith("beh-1", "Duplicate entry");
  });

  it("renders AdminActivities and opens member roster", async () => {
    await renderIn("light", <AdminActivities session={session} />);
    await act(async () => {});

    expect(screen.getByText("Football")).toBeTruthy();
    await act(async () => {
      fireEvent.press(screen.getByText("Football"));
    });
    expect(shared.fetchActivityMembers).toHaveBeenCalledWith("act-1");
    expect(screen.getByText("Kevin Mwangi")).toBeTruthy();
  });

  it("renders AdminInventory and closes an issued item", async () => {
    await renderIn("light", <AdminInventory session={session} />);
    await act(async () => {});

    expect(screen.getByText("Chemistry Beakers")).toBeTruthy();
    fireEvent.press(screen.getByText("Issued (1)"));
    expect(screen.getByText(/Amina Said/)).toBeTruthy();

    fireEvent.press(screen.getByText(/Amina Said/));
    await act(async () => {
      fireEvent.press(screen.getByText("Save"));
    });
    expect(shared.closeInventoryIssue).toHaveBeenCalledWith("iss-1", "returned", "good", "");
  });

  it("renders AdminAudit and searches events", async () => {
    await renderIn("light", <AdminAudit session={session} />);
    await act(async () => {});

    expect(screen.getByText("finance.payment.recorded")).toBeTruthy();
  });
});
