import { act, fireEvent, screen } from "@testing-library/react-native";
import * as shared from "@figbloom/shared";
import { renderIn } from "../../components/kitTestUtils";
import type { TeacherSession } from "../../teacherNavigation";
import { TeacherActivities } from "./Activities";

jest.mock("lucide-react-native", () => jest.requireActual("../../components/kitTestUtils").lucideStandIns());
jest.mock("../../ui/useReducedMotion", () => ({ useReducedMotion: jest.fn(() => false) }));
jest.mock("@react-navigation/native", () => ({ useNavigation: () => ({ goBack: jest.fn(), canGoBack: () => true }) }));
jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  fetchActivities: jest.fn(),
  fetchMemberCounts: jest.fn(),
  fetchMyPatronActivityIds: jest.fn(),
  fetchActivityEvents: jest.fn(),
  fetchActivityMembers: jest.fn(),
}));

const api = {
  activities: shared.fetchActivities as unknown as jest.Mock,
  counts: shared.fetchMemberCounts as unknown as jest.Mock,
  patrons: shared.fetchMyPatronActivityIds as unknown as jest.Mock,
  events: shared.fetchActivityEvents as unknown as jest.Mock,
  members: shared.fetchActivityMembers as unknown as jest.Mock,
};

const session: TeacherSession = {
  profileId: "u1", tenantId: "t1", fullName: "Coach Kariuki", accent: "forest", country: "KE",
};

beforeEach(() => {
  api.activities.mockResolvedValue([{
    id: "a1", tenantId: "t1", name: "Football", category: "sport", description: "School team",
    meetingSchedule: "Tue 4pm", active: true, patrons: [{ id: "u1", name: "Coach Kariuki" }],
  }]);
  api.counts.mockResolvedValue(new Map([["a1", 12]]));
  api.patrons.mockResolvedValue(new Set(["a1"]));
  api.events.mockResolvedValue([{
    id: "e1", activityId: "a1", title: "Regional Semi", kind: "fixture", level: null,
    startsAt: "2026-11-28T10:00:00Z", endsAt: null, venue: "Nyayo Stadium", opponent: "",
    status: "scheduled", score: "", outcome: null, position: null, notes: "", notifiedAt: null,
  }]);
  api.members.mockResolvedValue([{ studentId: "l1", name: "Brian Otieno", className: "Form 2", role: "Captain", joinedOn: "2026-01-15" }]);
});

describe("TeacherActivities", () => {
  it("shows clubs with patron indicator, switches to events, and opens member roster", async () => {
    await renderIn("light", <TeacherActivities session={session} />);
    await act(async () => {});
    expect(await screen.findByText("Football")).toBeTruthy();
    expect(screen.getByText("Patron")).toBeTruthy();

    fireEvent.press(screen.getByText("Football"));
    expect(await screen.findByText("Brian Otieno")).toBeTruthy();
    fireEvent.press(screen.getByText("Close"));

    fireEvent.press(screen.getByText("Events (1)"));
    expect(await screen.findByText("Regional Semi")).toBeTruthy();
  });
});
