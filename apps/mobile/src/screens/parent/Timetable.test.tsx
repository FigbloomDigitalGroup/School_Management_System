import { fireEvent, screen } from "@testing-library/react-native";
import * as shared from "@figbloom/shared";
import { initBackend } from "@figbloom/shared";
import { renderIn } from "../../components/kitTestUtils";
import { ParentTimetable } from "./Timetable";

jest.mock("lucide-react-native", () => jest.requireActual("../../components/kitTestUtils").lucideStandIns());
jest.mock("@react-navigation/native", () => ({ useNavigation: () => ({ goBack: jest.fn(), canGoBack: () => true }) }));
jest.mock("../../data", () => ({
  useChild: () => ({
    child: { id: "c1", name: "Amina Ochieng", first: "Amina", cls: "Form 2 West", classId: "cls-1" },
    index: 0,
    setIndex: jest.fn(),
    accent: "forest",
  }),
  useChildren: () => [{ id: "c1", name: "Amina Ochieng", first: "Amina", cls: "Form 2 West" }],
}));
jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  apiFetchChildTimetable: jest.fn(),
  fetchClassTimetable: jest.fn(),
}));

const apiFetchChildTimetable = shared.apiFetchChildTimetable as unknown as jest.Mock;
const fetchClassTimetable = shared.fetchClassTimetable as unknown as jest.Mock;

const WEEK = {
  Mon: [["08:00", "Mathematics", "Room 4", "Mr Otieno"]],
  Tue: [["09:00", "Kiswahili", "Room 2", "Ms Wanjiku"]],
  Wed: [],
  Thu: [],
  Fri: [],
};

beforeEach(() => {
  initBackend({ kind: "supabase" });
  apiFetchChildTimetable.mockReset();
  fetchClassTimetable.mockReset();
});

afterEach(() => initBackend({ kind: "supabase" }));

describe("ParentTimetable", () => {
  it("loads the published child timetable on API and switches days", async () => {
    initBackend({ kind: "api", apiUrl: "https://api.test" });
    apiFetchChildTimetable.mockResolvedValue({ week: WEEK, className: "Form 2 West", publishedAt: "2026-11-20T08:00:00Z", periods: 2 });

    await renderIn("light", <ParentTimetable />);
    await screen.findByText("Mon");
    fireEvent.press(screen.getByText("Mon"));
    expect(screen.getByText("Mathematics")).toBeTruthy();
    fireEvent.press(screen.getByText("Tue"));
    expect(screen.getByText("Kiswahili")).toBeTruthy();
    fireEvent.press(screen.getByText("Wed"));
    expect(screen.getByText("No periods for Wednesday")).toBeTruthy();
  });

  it("shows empty state when no timetable is published yet on API", async () => {
    initBackend({ kind: "api", apiUrl: "https://api.test" });
    apiFetchChildTimetable.mockResolvedValue(null);

    await renderIn("light", <ParentTimetable />);
    expect(await screen.findByText("No timetable published yet")).toBeTruthy();
  });

  it("reads class timetable on Supabase", async () => {
    fetchClassTimetable.mockResolvedValue(WEEK);
    await renderIn("light", <ParentTimetable />);
    await screen.findByText("Mon");
    fireEvent.press(screen.getByText("Mon"));
    expect(screen.getByText("Mathematics")).toBeTruthy();
    expect(fetchClassTimetable).toHaveBeenCalledWith("cls-1");
  });
});
