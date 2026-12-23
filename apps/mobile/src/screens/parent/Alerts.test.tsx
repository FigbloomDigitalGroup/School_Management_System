import { fireEvent, screen, waitFor } from "@testing-library/react-native";
import * as shared from "@figbloom/shared";
import type { InAppAlert } from "@figbloom/shared";
import { renderIn } from "../../components/kitTestUtils";
import { notifyAlertsRead } from "../../lib/alertsUnread";
import { ParentAlerts, ALERTS_EMPTY_BODY, ALERTS_EMPTY_TITLE } from "./Alerts";

// A parent's Alerts: what the school's system has told them, newest first, unread marked, tap to read, pull to refresh.

jest.mock("lucide-react-native", () => jest.requireActual("../../components/kitTestUtils").lucideStandIns());
// The skeleton pulses with a timer, which a test has no reason to wait on.
jest.mock("../../components/Skeleton", () => ({ Skeleton: () => null }));
jest.mock("@react-navigation/native", () => ({ useNavigation: () => ({ goBack: jest.fn(), navigate: jest.fn() }) }));
jest.mock("../../data", () => ({
  useChild: () => ({ index: 0, accent: "forest" }),
  useTenantId: () => "t1",
}));
jest.mock("../../lib/alertsUnread", () => ({ notifyAlertsRead: jest.fn() }));
jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  apiFetchAlertsPage: jest.fn(),
  apiMarkAlertRead: jest.fn(),
  apiMarkAllAlertsRead: jest.fn(),
}));

const fetchPage = shared.apiFetchAlertsPage as unknown as jest.Mock;
const markRead = shared.apiMarkAlertRead as unknown as jest.Mock;
const markAll = shared.apiMarkAllAlertsRead as unknown as jest.Mock;

const alert = (id: string, over: Partial<InAppAlert> = {}): InAppAlert => ({
  id, category: "attendance", eventType: "attendance.absence_notice", title: "Absent today",
  body: "Amina was marked absent today (Wed 23 Dec). If this is unexpected, please contact the school.",
  learnerId: null, readAt: null, createdAt: new Date().toISOString(), ...over,
});

beforeEach(() => {
  fetchPage.mockReset().mockResolvedValue({ alerts: [alert("a1"), alert("a2", { title: "Bus update", category: "transport", body: "The bus has left the stop.", readAt: "2026-12-23T09:00:00Z" })], nextCursor: null });
  markRead.mockReset().mockResolvedValue(undefined);
  markAll.mockReset().mockResolvedValue(2);
  (notifyAlertsRead as jest.Mock).mockReset();
});

describe("the parent's Alerts screen", () => {
  it("reads this school's alerts and shows each with what it is about, its title and its words", async () => {
    await renderIn("light", <ParentAlerts />);
    expect(await screen.findByText("Absent today")).toBeTruthy();
    expect(fetchPage).toHaveBeenCalledWith({ tenantId: "t1" });
    expect(screen.getByText("Amina was marked absent today (Wed 23 Dec). If this is unexpected, please contact the school.")).toBeTruthy();
    expect(screen.getByText("Bus update")).toBeTruthy();
    expect(screen.getByText("Attendance")).toBeTruthy();
    expect(screen.getByText("Bus")).toBeTruthy();
  });

  it("says how many are unread, and tapping an unread alert marks it read, once", async () => {
    await renderIn("light", <ParentAlerts />);
    expect(await screen.findByText("1 unread")).toBeTruthy();
    fireEvent.press(screen.getByLabelText(/^Unread\. Attendance/));
    await waitFor(() => expect(markRead).toHaveBeenCalledWith("a1", "t1"));
    expect(await screen.findByText("You're up to date.")).toBeTruthy();
    // the Home card's count is told to read again
    await waitFor(() => expect(notifyAlertsRead).toHaveBeenCalledTimes(1));
    // a read alert is not a button any more
    expect(screen.queryByLabelText(/^Unread\./)).toBeNull();
    expect(markRead).toHaveBeenCalledTimes(1);
  });

  it("marks every alert read with Mark all as read, and the button goes", async () => {
    await renderIn("light", <ParentAlerts />);
    fireEvent.press(await screen.findByText("Mark all as read"));
    await waitFor(() => expect(markAll).toHaveBeenCalledWith("t1"));
    expect(await screen.findByText("You're up to date.")).toBeTruthy();
    expect(screen.queryByText("Mark all as read")).toBeNull();
    expect(notifyAlertsRead).toHaveBeenCalled();
  });

  it("says why marking them all read failed, and keeps the alerts unread", async () => {
    markAll.mockRejectedValue(new Error("Check your connection."));
    await renderIn("light", <ParentAlerts />);
    fireEvent.press(await screen.findByText("Mark all as read"));
    expect(await screen.findByText("Couldn't mark them as read: Check your connection.")).toBeTruthy();
    expect(screen.getByText("1 unread")).toBeTruthy();
  });

  it("says plainly that there are no alerts yet, and what will appear here", async () => {
    fetchPage.mockResolvedValue({ alerts: [], nextCursor: null });
    await renderIn("light", <ParentAlerts />);
    expect(await screen.findByText(ALERTS_EMPTY_TITLE)).toBeTruthy();
    expect(ALERTS_EMPTY_TITLE).toBe("No alerts yet");
    expect(screen.getByText("You'll see absence notices from the school here.")).toBeTruthy();
    expect(ALERTS_EMPTY_BODY).toBe("You'll see absence notices from the school here.");
    expect(screen.queryByText("Mark all as read")).toBeNull();
  });

  it("offers a retry, not the empty message, when the first read fails", async () => {
    fetchPage.mockRejectedValueOnce(new Error("The server is not reachable."));
    await renderIn("light", <ParentAlerts />);
    expect(await screen.findByText("Couldn't load your alerts")).toBeTruthy();
    expect(screen.queryByText(ALERTS_EMPTY_TITLE)).toBeNull();
    fireEvent.press(screen.getByText("Try again"));
    expect(await screen.findByText("Absent today")).toBeTruthy();
  });

  it("loads the next page when asked, and keeps the first", async () => {
    fetchPage
      .mockResolvedValueOnce({ alerts: [alert("a1")], nextCursor: "c2" })
      .mockResolvedValueOnce({ alerts: [alert("a3", { title: "Fee invoice", category: "finance", body: "Invoice sent." })], nextCursor: null });
    await renderIn("light", <ParentAlerts />);
    fireEvent.press(await screen.findByText("Load more"));
    expect(await screen.findByText("Fee invoice")).toBeTruthy();
    expect(fetchPage).toHaveBeenLastCalledWith({ tenantId: "t1", cursor: "c2" });
    expect(screen.getByText("Absent today")).toBeTruthy();
    expect(screen.queryByText("Load more")).toBeNull();
  });

  it("works in the dark theme too", async () => {
    await renderIn("dark", <ParentAlerts />);
    expect(await screen.findByText("Absent today")).toBeTruthy();
    expect(screen.getByText("Mark all as read")).toBeTruthy();
  });
});
