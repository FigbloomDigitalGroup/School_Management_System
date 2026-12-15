import { fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import * as shared from "@figbloom/shared";
import { queue } from "../../storage";
import { TripRiders } from "./TripRiders";

// FIG-1907: the driver's rider list on an API build. A mark made with no signal is held as an API call with the key of the tap that
// failed (never as a Supabase row, which the API cannot take); one the server refuses is said out loud, not held; an Undo takes the mark
// back by its event id and is never held.

jest.mock("lucide-react-native", () => new Proxy({}, { get: (_t, name) => (name === "__esModule" ? false : () => null) }));
jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  listTripRiders: jest.fn(),
  markRider: jest.fn(),
  undoRiderMark: jest.fn(),
  pushRiderUpdates: jest.fn(),
  enqueueRiderMark: jest.fn(),
}));
jest.mock("../../storage", () => ({
  queue: { pendingFor: jest.fn(() => Promise.resolve([])), rejected: jest.fn(() => Promise.resolve([])), flush: jest.fn(() => Promise.resolve()), discard: jest.fn() },
}));

const m = (fn: unknown) => fn as jest.Mock;
const trip = { id: "trip-1", vehicle_id: "bus-1", route_id: "route-1", direction: "to_school", started_at: "2026-12-06T06:30:00Z" } as shared.Trip;
const rider = (over: Partial<shared.TripRider>): shared.TripRider => ({
  student_id: "s1", full_name: "Amani Otieno", stop_id: "stop-1", status: "expected", boarded_at: null, alighted_at: null, absent_from_class: false, ...over,
});

beforeEach(() => {
  m(shared.listTripRiders).mockReset().mockResolvedValue([rider({})]);
  m(shared.markRider).mockReset().mockResolvedValue(undefined);
  m(shared.undoRiderMark).mockReset().mockResolvedValue(undefined);
  m(shared.enqueueRiderMark).mockReset().mockResolvedValue({});
  m(queue.flush).mockClear();
});
afterEach(() => shared.initBackend({ kind: "supabase" }));

const open = async () => {
  render(<TripRiders trip={trip} tenantId="school-1" stops={[{ id: "stop-1", name: "Kahawa" }]} tint="#17402A" />);
  await screen.findByText("Amani Otieno");
};

describe("marking a child", () => {
  it("sends the mark with one key for the tap", async () => {
    await open();
    fireEvent.press(screen.getByLabelText("On bus: Amani Otieno"));
    await waitFor(() => expect(shared.markRider).toHaveBeenCalledTimes(1));
    expect(m(shared.markRider).mock.calls[0]![0]).toMatchObject({ tenantId: "school-1", tripId: "trip-1", studentId: "s1", status: "boarded", idempotencyKey: expect.stringMatching(/^[A-Za-z0-9._:-]{8,128}$/) });
    expect(shared.enqueueRiderMark).not.toHaveBeenCalled();
  });

  it("holds a mark that got no answer with the same key the live attempt used (not as a Supabase row)", async () => {
    m(shared.markRider).mockRejectedValue(new shared.WriteError("Can't reach the server.", true, 0));
    await open();
    fireEvent.press(screen.getByLabelText("On bus: Amani Otieno"));
    await waitFor(() => expect(shared.enqueueRiderMark).toHaveBeenCalledTimes(1));
    const live = m(shared.markRider).mock.calls[0]![0] as { idempotencyKey: string };
    expect(m(shared.enqueueRiderMark).mock.calls[0]![1]).toMatchObject({ studentId: "s1", status: "boarded", idempotencyKey: live.idempotencyKey });
    expect(await screen.findByText(/1 mark saved on this phone/)).toBeTruthy();
  });

  it("says so, and holds nothing, when the server refuses the mark for good", async () => {
    m(shared.markRider).mockRejectedValue(new shared.WriteError("The learner is not on this trip's route", false, 409));
    await open();
    fireEvent.press(screen.getByLabelText("On bus: Amani Otieno"));
    expect(await screen.findByText(/Could not mark Amani Otieno: The learner is not on this trip's route/)).toBeTruthy();
    expect(shared.enqueueRiderMark).not.toHaveBeenCalled();
  });
});

describe("taking a mark back on the API build", () => {
  it("takes back the mark in force by its event id, and sends no new mark", async () => {
    shared.initBackend({ kind: "api", apiUrl: "https://api.test" });
    m(shared.listTripRiders).mockResolvedValue([rider({ status: "alighted", alighted_at: "2026-12-06T07:00:00Z", undo_event_id: "event-9" })]);
    await open();
    fireEvent.press(screen.getByLabelText("Undo: Amani Otieno"));
    await waitFor(() => expect(shared.undoRiderMark).toHaveBeenCalledWith({ tenantId: "school-1", tripId: "trip-1", eventId: "event-9" }));
    expect(shared.markRider).not.toHaveBeenCalled();
    expect(shared.enqueueRiderMark).not.toHaveBeenCalled();
  });

  it("says so when the mark in force cannot be found, and sends nothing", async () => {
    shared.initBackend({ kind: "api", apiUrl: "https://api.test" });
    m(shared.listTripRiders).mockResolvedValue([rider({ status: "alighted", alighted_at: "2026-12-06T07:00:00Z", undo_event_id: null })]);
    await open();
    fireEvent.press(screen.getByLabelText("Undo: Amani Otieno"));
    expect(await screen.findByText(/That mark could not be found/)).toBeTruthy();
    expect(shared.undoRiderMark).not.toHaveBeenCalled();
  });

  it("on Supabase an Undo is still the earlier status written again", async () => {
    m(shared.listTripRiders).mockResolvedValue([rider({ status: "alighted", alighted_at: "2026-12-06T07:00:00Z" })]);
    await open();
    fireEvent.press(screen.getByLabelText("Undo: Amani Otieno"));
    await waitFor(() => expect(shared.markRider).toHaveBeenCalledTimes(1));
    expect(m(shared.markRider).mock.calls[0]![0]).toMatchObject({ status: "boarded" });
    expect(shared.undoRiderMark).not.toHaveBeenCalled();
  });
});
