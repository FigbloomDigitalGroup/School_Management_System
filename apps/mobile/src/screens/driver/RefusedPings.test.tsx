import { render, screen } from "@testing-library/react-native";
import type { QueuedWrite } from "@figbloom/shared";
import { queue } from "../../storage";
import { RefusedPings } from "./RefusedPings";

jest.mock("lucide-react-native", () => new Proxy({}, { get: (_t, name) => (name === "__esModule" ? false : () => null) }));
jest.mock("../../storage", () => ({ queue: { rejected: jest.fn(), discard: jest.fn() } }));

const refusedWrite = (over: Partial<QueuedWrite>): QueuedWrite => ({
  id: "w", table: "vehicle_locations", rows: [], queuedAt: "2026-12-06T06:00:00Z", attempts: 1, rejected: { at: "2026-12-06T06:01:00Z", message: "The trip is not active" }, ...over,
});

describe("location updates the server turned down", () => {
  it("counts a position held for the API (a call with no rows) as one update each, not zero", async () => {
    const api = { op: "driver-location", params: { tenantId: "t", tripId: "x" }, idempotencyKey: "key-aaaaaaaa-1" };
    (queue.rejected as jest.Mock).mockResolvedValue([refusedWrite({ id: "a", api }), refusedWrite({ id: "b", api: { ...api, idempotencyKey: "key-bbbbbbbb-2" } })]);
    render(<RefusedPings />);
    expect(await screen.findByText(/^2 location updates/)).toBeTruthy();
  });

  it("counts the rows of a Supabase write, and says nothing for another table's refusals", async () => {
    (queue.rejected as jest.Mock).mockResolvedValue([refusedWrite({ id: "a", rows: [{}] }), refusedWrite({ id: "m", table: "trip_riders", rows: [{}, {}] })]);
    render(<RefusedPings />);
    expect(await screen.findByText(/^A location update/)).toBeTruthy();
  });
});
