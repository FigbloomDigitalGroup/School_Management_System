import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initBackend } from "../backend";
import { isNotOnApiError } from "../capabilities";
import { fetchCallLog, fetchRunningLiveClasses, setCallStatus, subscribeLiveClasses, subscribeMyCalls } from "../calls";
import { listBusUpdates, myChildBus, subscribeBusUpdates } from "../fleet";
import { subscribeVisits } from "../visitors";
import { BASE, createFakeApi, type FakeApi, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { createMemoryTokenStore } from "./tokenStore";
import { apiMyChildBus, busUpdatesFromNotifications } from "./parentBusApi";

const T = "11111111-1111-4111-8111-111111111111";
const K1 = "a1111111-1111-4111-8111-111111111111";
const K2 = "a2222222-2222-4222-8222-222222222222";
const TRIP = "e1111111-1111-4111-8111-111111111111";
const P = `/v1/tenants/${T}`;

let api: FakeApi;

function boot(routes: Record<string, FakeRoute>) {
  api = createFakeApi(routes);
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  setApiTokenStore(createMemoryTokenStore({ token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: "u1" }));
  setApiActiveTenant(T);
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetApiClient();
  initBackend({ kind: "supabase" });
});

const ride = (o: Record<string, unknown> = {}) => ({
  learner_id: K1, learner_name: "Amina Otieno", assigned: true,
  route: { id: "r1", name: "Route A" }, stop: { id: "s1", name: "Gate 4" }, vehicle_plate: "KDA 214B", driver_first_name: "Joseph",
  active_trip: { id: TRIP, direction: "to_school", started_at: "2026-12-01T05:30:00Z", learner_status: "waiting", learner_status_at: null },
  location: { status: "live", lat: -1.28, lng: 36.82, recorded_at: "2026-12-01T05:41:00Z", age_seconds: 20 },
  ...o,
});
const rides = (...rows: unknown[]) => ({ body: { children: rows } });

const note = (o: Record<string, unknown> = {}) => ({
  id: "n1", trip_id: TRIP, event_id: "ev1", learner_id: K1, kind: "learner_boarded", title: "Amina's bus: she got on", body: "Amina boarded at 6:12.",
  delivery_status: "in_app_only", in_app_read_at: null, created_at: "2026-12-01T06:12:00Z", ...o,
});
const notes = (...rows: unknown[]) => ({ body: { notifications: rows, page: { limit: 100, next_cursor: null } } });

describe("myChildBus on the API", () => {
  it("reads the child's route, stop and bus from the family read, and leaves out what that read does not hold", async () => {
    boot({ [`GET ${P}/me/transport`]: rides(ride(), ride({ learner_id: K2, assigned: false, route: null, stop: null, vehicle_plate: null, active_trip: null, location: null })) });
    const one = await myChildBus(K1);
    expect(one).toMatchObject({
      routeName: "Route A", driverName: "Joseph", stop: { id: "s1", name: "Gate 4", lat: null, lng: null },
      bus: { driverName: "Joseph", driver: null, route: { id: "r1", name: "Route A" }, stops: [], direction: "to_school" },
    });
    expect(one!.bus!.vehicle).toMatchObject({ plate_number: "KDA 214B", last_lat: -1.28, last_lng: 36.82, last_ping_at: "2026-12-01T05:41:00Z" });
    expect(await myChildBus(K2)).toBeNull();
    expect(await myChildBus("a9999999-9999-4999-8999-999999999999")).toBeNull();
  });

  it("answers a route with no bus and a bus with no position", async () => {
    boot({ [`GET ${P}/me/transport`]: rides(ride({ vehicle_plate: null, active_trip: null, location: null }), ride({ learner_id: K2, location: null, active_trip: null })) });
    expect(await apiMyChildBus(K1)).toMatchObject({ routeName: "Route A", vehicle: null, bus: null });
    const parked = await apiMyChildBus(K2);
    expect(parked!.bus!.vehicle).toMatchObject({ plate_number: "KDA 214B", last_lat: null, last_lng: null, last_ping_at: null });
    expect(parked!.bus!.direction).toBeNull();
  });

  it("asks once for the whole family when several children are read at the same moment", async () => {
    boot({ [`GET ${P}/me/transport`]: rides(ride(), ride({ learner_id: K2 })) });
    await Promise.all([myChildBus(K1), myChildBus(K2)]);
    expect(api.callsTo(`GET ${P}/me/transport`)).toHaveLength(1);
    await myChildBus(K1);
    expect(api.callsTo(`GET ${P}/me/transport`)).toHaveLength(2);
  });

  it("lets the next read try again after a failed one", async () => {
    let n = 0;
    boot({ [`GET ${P}/me/transport`]: () => (++n === 1 ? { status: 500, body: { error: { code: "internal", message: "no" } } } : rides(ride())) });
    await expect(myChildBus(K1)).rejects.toBeDefined();
    expect(await myChildBus(K1)).toMatchObject({ routeName: "Route A" });
  });
});

describe("today's bus updates on the API", () => {
  it("shows the family's own children's notifications since midnight in the phone's words, newest first", async () => {
    boot({
      [`GET ${P}/me/transport/notifications`]: notes(
        note({ id: "n1", created_at: "2026-12-01T06:12:00Z" }),
        note({ id: "n2", kind: "school_arrived", learner_id: K2, created_at: "2026-12-01T07:30:00Z" }),
        note({ id: "n3", kind: "trip_cancelled", created_at: "2026-12-01T06:50:00Z" }),
        note({ id: "n4", learner_id: "a7777777-7777-4777-8777-777777777777", created_at: "2026-12-01T06:55:00Z" }),
        note({ id: "n5", created_at: "2026-11-30T15:00:00Z" }),
        note({ id: "n6", kind: "something_new" }),
      ),
    });
    const got = await listBusUpdates([K1, K2], new Date("2026-12-01T00:00:00Z"));
    expect(got.map((u) => [u.id, u.kind])).toEqual([["n2", "arrived"], ["n3", "delay"], ["n1", "boarded"]]);
    expect(got[2]).toMatchObject({ student_ids: [K1], trip_id: TRIP, vehicle_id: null, stop_id: null, distance_m: null, eta_at: null, title: "Amina's bus: she got on" });
    expect(api.callsTo(`GET ${P}/me/transport/notifications`)[0]!.query.get("limit")).toBe("100");
  });

  it("asks nothing for no children", async () => {
    boot({});
    expect(await listBusUpdates([], new Date())).toEqual([]);
    expect(api.calls).toHaveLength(0);
  });

  it("leaves out a row without an id, a time or a known kind, and answers [] for a body it does not know", () => {
    expect(busUpdatesFromNotifications({ notifications: [note({ id: null }), note({ created_at: null }), note({ kind: null }), "x", note()] })).toHaveLength(1);
    expect(busUpdatesFromNotifications(null)).toEqual([]);
    expect(busUpdatesFromNotifications({ notifications: "x" })).toEqual([]);
    expect(busUpdatesFromNotifications({ notifications: [note({ learner_id: null, trip_id: null, title: null, body: null })] })[0]).toMatchObject({ student_ids: [], trip_id: "", title: "Bus update", body: "" });
  });
});

describe("the live bus-update feed on the API", () => {
  it("polls every 10 s, hands over each new notification once, oldest first, and stops when told", async () => {
    vi.useFakeTimers();
    const answers = [
      notes(note({ id: "n1", created_at: "2026-12-01T06:10:00Z" })),
      notes(note({ id: "n3", kind: "school_arrived", created_at: "2026-12-01T06:40:00Z" }), note({ id: "n2", created_at: "2026-12-01T06:20:00Z" }), note({ id: "n1", created_at: "2026-12-01T06:10:00Z" })),
      notes(note({ id: "n3", kind: "school_arrived", created_at: "2026-12-01T06:40:00Z" })),
    ];
    boot({ [`GET ${P}/me/transport/notifications`]: () => answers.shift() ?? notes() });
    const got: string[] = [];
    const stop = subscribeBusUpdates(T, (u) => got.push(`${u.id}:${u.kind}`));
    await vi.advanceTimersByTimeAsync(9_000);
    expect(api.callsTo(`GET ${P}/me/transport/notifications`)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(got).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(got).toEqual(["n2:boarded", "n3:arrived"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(got).toHaveLength(2);
    stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api.callsTo(`GET ${P}/me/transport/notifications`)).toHaveLength(3);
    expect(api.callsTo(`GET ${P}/me/transport/notifications`)[0]!.query.get("limit")).toBe("50");
  });

  it("keeps going after an ask fails, and never asks again once stopped mid-wait", async () => {
    vi.useFakeTimers();
    let n = 0;
    boot({ [`GET ${P}/me/transport/notifications`]: () => (++n === 1 ? { networkError: true } : notes(note({ id: `n${n}` }))) });
    const got: string[] = [];
    const stop = subscribeBusUpdates(T, (u) => got.push(u.id));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(n).toBe(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(n).toBe(2);
    stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(n).toBe(2);
  });
});

describe("what has no API behind it (calls and live classes are not in the contract, C13)", () => {
  it("refuses with NotOnApiError and asks nothing", async () => {
    boot({});
    await expect(fetchCallLog("p1")).rejects.toSatisfy(isNotOnApiError);
    await expect(setCallStatus("c1", "ended")).rejects.toSatisfy(isNotOnApiError);
    await expect(fetchRunningLiveClasses()).rejects.toSatisfy(isNotOnApiError);
    expect(() => subscribeMyCalls("p1", () => {})).toThrow(/not on the new system/);
    expect(() => subscribeLiveClasses(T, () => {})).toThrow(/not on the new system/);
    expect(api.calls).toHaveLength(0);
  });
});

describe("visits on the API", () => {
  it("polls at the interval the caller asks for instead of the gate's 10 s", async () => {
    vi.useFakeTimers();
    boot({ [`GET ${P}/gate-visits`]: { body: { visits: [], page: { limit: 200, next_cursor: null } } } });
    const stop = subscribeVisits(T, () => {}, { intervalMs: 30_000 });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(api.callsTo(`GET ${P}/gate-visits`)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(api.callsTo(`GET ${P}/gate-visits`)).toHaveLength(1);
    stop();
  });

  it("still polls every 10 s when nobody says otherwise", async () => {
    vi.useFakeTimers();
    boot({ [`GET ${P}/gate-visits`]: { body: { visits: [], page: { limit: 200, next_cursor: null } } } });
    const stop = subscribeVisits(T, () => {});
    await vi.advanceTimersByTimeAsync(10_000);
    expect(api.callsTo(`GET ${P}/gate-visits`)).toHaveLength(1);
    stop();
  });
});

beforeEach(() => {
  vi.useRealTimers();
});
