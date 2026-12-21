import {
  apiAcknowledgeAlert, apiActiveDirections, apiAssignDriver, apiCreateRoute, apiCreateVehicle, apiEndTrip, apiFetchTripPath, apiListActiveTrips,
  apiListAlerts, apiListAssignments, apiListBusesOnRoutes, apiListDrivers, apiListRouteStops, apiListRoutes, apiListTripRiders, apiListTrips, apiListVehicles,
  apiMarkRider, apiMyActiveTrip, apiMyAssignment, apiPingLocation, apiPollAlerts, apiPollVehiclePositions, apiReportBreakdown, apiStartTrip, apiUndoRiderMark,
  locationBody, riderMarkEventBody,
} from "./api/fleetApi";
import { apiListBusUpdates, apiMyChildBus, apiPollBusUpdates } from "./api/parentBusApi";
import { apiReplaceRouteStops } from "./api/modulesApi";
import { NotOnApiError } from "./capabilities";
import { type WriteQueue } from "./queue";
import type { Route, RouteStop, Trip, TripDirection, Vehicle, VehicleAlert, VehicleAssignment } from "./types";

/**
 * Fleet tracking, phase 1 (see supabase/migrations/20260903000003_fleet.sql
 * for the schema/RLS this sits on top of). A driver's phone reports location
 * through a plain browser page — it only reports while that page is open and
 * in the foreground, there is no background/native tracking.
 */

// ---------------------------------------------------------------- vehicles

export async function listVehicles(tenantId: string): Promise<Vehicle[]> {
  return apiListVehicles(tenantId);
}

/**
 * Live position updates for every vehicle in the caller's tenant, via
 * Supabase Realtime (see supabase/migrations/20260903000006_fleet_realtime.sql
 * — `vehicles` is the only table added to the realtime publication).
 * Realtime enforces the same `vehicles_read` RLS policy per subscriber, so
 * this never needs its own access check. Returns an unsubscribe function —
 * call it on unmount.
 */
export function subscribeVehiclePositions(tenantId: string, onUpdate: (vehicle: Vehicle) => void): () => void {
  // No realtime on the API: poll the newest position of each bus on a trip (about every 10 s).
  return apiPollVehiclePositions(tenantId, onUpdate);
}

export async function createVehicle(input: {
  tenantId: string; plateNumber: string; makeModel?: string; capacity?: number;
}): Promise<Vehicle> {
  return apiCreateVehicle(input);
}

export async function setVehicleActive(id: string, active: boolean): Promise<void> {
  throw new NotOnApiError("Changing a vehicle");
}

// ---------------------------------------------------------------- routes + stops

export async function listRoutes(tenantId: string): Promise<Route[]> {
  return apiListRoutes(tenantId);
}

export async function createRoute(input: { tenantId: string; name: string; description?: string }): Promise<Route> {
  return apiCreateRoute(input);
}

export async function listRouteStops(routeId: string): Promise<RouteStop[]> {
  // On the API a route's stops are read in order (W2.5, `GET .../transport-routes/{routeId}/stops`); a stop with no position is left out,
  // because nothing can be drawn or steered to it. Saving them is not possible there (fleetCapabilities().routeStopEditor).
  return apiListRouteStops(routeId);
}

/**
 * Saves a route's whole ordered stop list. A stop passed with its `id` is
 * updated in place, so the children on it stay on it; one without is added;
 * the route's stops left out are removed (their riders lose their stop). Goes
 * through save_route_stops (20261025050000_learner_address_health.sql): it
 * used to delete and re-insert every stop, which took every child off theirs.
 */
export async function replaceRouteStops(
  tenantId: string,
  routeId: string,
  /** `fare_band_id` (API only, ignored on Supabase): left out, a stop keeps its fare band; null takes it out of its band. */
  stops: { id?: string | null; name: string; lat: number; lng: number; fare_band_id?: string | null }[],
): Promise<void> {
  await apiReplaceRouteStops(
    routeId,
    stops.map((s) => ({ ...(s.id ? { id: s.id } : {}), name: s.name, lat: s.lat, lng: s.lng, ...(s.fare_band_id === undefined ? {} : { fare_band_id: s.fare_band_id }) })),
    undefined,
    tenantId,
  );
  return;
}

// ---------------------------------------------------------------- drivers + assignments

export interface DriverOption { id: string; full_name: string }

export async function listDrivers(tenantId: string): Promise<DriverOption[]> {
  return apiListDrivers(tenantId);
}

export interface AssignmentRow extends VehicleAssignment {
  vehicle: Pick<Vehicle, "plate_number"> | null;
  driver: DriverOption | null;
  route: Pick<Route, "name"> | null;
}

export async function listAssignments(tenantId: string): Promise<AssignmentRow[]> {
  return apiListAssignments(tenantId);
}

/** A vehicle may have only one active assignment (enforced by a DB constraint) — this replaces it. */
export async function assignDriver(input: {
  tenantId: string; vehicleId: string; driverId: string; routeId: string | null;
}): Promise<void> {
  return apiAssignDriver(input);
}

// ---------------------------------------------------------------- driver trip lifecycle

/** The vehicle+route a signed-in driver is currently assigned to, if any. */
export async function myAssignment(driverId: string): Promise<AssignmentRow | null> {
  return apiMyAssignment(driverId);
}

export async function myActiveTrip(driverId: string): Promise<Trip | null> {
  return apiMyActiveTrip(driverId);
}

export async function startTrip(input: {
  tenantId: string; vehicleId: string; routeId: string | null; driverId: string; direction: TripDirection;
}): Promise<Trip> {
  return apiStartTrip(input);
}

export async function endTrip(tripId: string, opts: { acknowledgeOpenRiders?: boolean } = {}): Promise<void> {
  // On the API an afternoon trip with children still marked on the bus is refused until the driver says so (OpenRidersError).
  return apiEndTrip(tripId, opts);
}

export interface LocationPingInput {
  tenantId: string; vehicleId: string; tripId: string; lat: number; lng: number; speedKmh?: number; heading?: number;
  /** When the GPS fix was actually taken. Pass this for a ping that might be queued and sent
   *  later — otherwise a dead-zone backlog lands with its flush time, not its fix time, and
   *  corrupts trip replay's timeline. Omit it for an always-live ping; the column then defaults
   *  to insert time, which is the fix time anyway. */
  recordedAt?: string;
  /**
   * API build only: made once per fix by the caller, sent with the live attempt and kept with the held copy (`enqueueLocationPing`), so
   * a live attempt that got no answer and the held retry of it are the same request. Left out, a held copy gets a key of its own.
   */
  idempotencyKey?: string;
}

/** The exact `vehicle_locations` row shape — shared with the offline queue (lib/queue.ts) so a
 *  ping written while offline lands in the same shape as one sent live. */
export function locationPingRow(input: LocationPingInput) {
  return {
    tenant_id: input.tenantId, vehicle_id: input.vehicleId, trip_id: input.tripId,
    lat: input.lat, lng: input.lng, speed_kmh: input.speedKmh ?? null, heading: input.heading ?? null,
    ...(input.recordedAt ? { recorded_at: input.recordedAt } : {}),
  };
}

/** One GPS reading: recorded to history and mirrored onto vehicles.last_lat/last_lng for a cheap "where is it now" read. */
export async function pingLocation(input: LocationPingInput): Promise<void> {
  return apiPingLocation(input);
  // Families' "1 km away" / "running late" updates are worked out server-side
  // from this new position (supabase/functions/bus-tick). Fire and forget: a
  // missed tick only delays an update to the next ping, never the ping itself.
}

// ---------------------------------------------------------------- bus updates

/** One update a family gets about their child's bus (see 20261007020000_bus_updates.sql). */
export interface BusUpdate {
  id: string;
  trip_id: string;
  /** null on the API build: the family's notification read does not say which vehicle. */
  vehicle_id: string | null;
  /** null for a rider update about a child with no stop (see 20261025020000_bus_riders_and_homes.sql) */
  stop_id: string | null;
  student_ids: string[];
  /** boarded / alighted / absent: the driver marked the child on, off, or not there.
   *  breakdown: the driver reported the bus broken down with the child on board or still to be picked up. */
  kind: "trip_started" | "distance" | "arrived" | "delay" | "boarded" | "alighted" | "absent" | "breakdown";
  /** Starts "Bus ...", so it reads as "Amani's bus ..." with personaliseBusTitle. */
  title: string;
  body: string;
  distance_m: number | null;
  eta_at: string | null;
  created_at: string;
}

/** Today's updates for these children, newest first. RLS limits a family to their own. */
export async function listBusUpdates(studentIds: string[], since: Date): Promise<BusUpdate[]> {
  return apiListBusUpdates(studentIds, since);
}

/** New updates as they're written. Realtime applies the same RLS, so only the family's own arrive. */
export function subscribeBusUpdates(tenantId: string, onInsert: (u: BusUpdate) => void): () => void {
  // No realtime on the API: the family's newest notifications every 10 s (api/parentBusApi.ts, api/poll.ts).
  return apiPollBusUpdates(onInsert);
}

/** "Bus is 1 km away" -> "Amani's bus is 1 km away" (bus-tick's personalise, client side). */
export function personaliseBusTitle(title: string, names: string[]): string {
  if (!names.length) return title;
  const who = names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return title.replace(/^Bus\b/, `${who}'s bus`);
}

// ---------------------------------------------------------------- the driver's rider list

export type RiderStatus = "expected" | "boarded" | "alighted" | "absent";

/** One child on the driver's list (trip_rider_list, see 20261027000000_bus_rider_list_breakdowns.sql). */
export interface TripRider {
  student_id: string;
  full_name: string;
  stop_id: string | null;
  status: RiderStatus;
  boarded_at: string | null;
  alighted_at: string | null;
  /** The learner's photo (20261104500000); null when there isn't one, or before that migration is applied. */
  avatar_url?: string | null;
  /** Evening trips only: marked absent or excused in class today, so not expected at the bus. */
  absent_from_class: boolean;
  /** API only: the name of the child's stop, from the trip's manifest. */
  stop_name?: string | null;
  /**
   * API only: the id of the child's "got off" or "not here" mark in force, which "Undo" takes back (`undoRiderMark`). Null for any
   * other state, and absent on Supabase, where Undo is just the earlier status written again.
   */
  undo_event_id?: string | null;
}

/** Everyone on, or assigned to, this trip's bus. */
export async function listTripRiders(tripId: string): Promise<TripRider[]> {
  return apiListTripRiders(tripId);
}

/** Where a child stands on the driver's list. */
export type RiderPlace = "on_bus" | "waiting" | "dropped" | "not_here" | "absent_from_class";

export interface ArrangedRider extends TripRider {
  place: RiderPlace;
  /** Done with, or never coming: shown greyed out, below everyone the driver still has to think about. */
  faded: boolean;
  /** Absent from class: struck through as well, so the driver doesn't wait for them. */
  struck: boolean;
}

export function riderPlace(r: Pick<TripRider, "status" | "absent_from_class">): RiderPlace {
  if (r.status === "boarded") return "on_bus";
  if (r.status === "alighted") return "dropped";
  if (r.status === "absent") return "not_here";
  // a child the register says went home, who turns up anyway, is marked on like anyone else
  return r.absent_from_class ? "absent_from_class" : "waiting";
}

const PLACE_ORDER: Record<RiderPlace, number> = { on_bus: 0, waiting: 1, dropped: 2, not_here: 3, absent_from_class: 4 };

/**
 * The driver's list in the order they need it: on the bus, then still to be
 * picked up (in the order the stops come), then the greyed-out rest: dropped
 * off, not here, absent from class. `stopOrder` is the route's stop ids in
 * travel order (stopsInTravelOrder); a child with no stop goes last in their group.
 */
export function arrangeRiders(riders: TripRider[], stopOrder: string[]): ArrangedRider[] {
  const stopIndex = new Map(stopOrder.map((id, i) => [id, i]));
  const at = (r: TripRider) => (r.stop_id != null ? stopIndex.get(r.stop_id) : undefined) ?? stopOrder.length;
  return riders
    .map((r) => {
      const place = riderPlace(r);
      return { ...r, place, faded: PLACE_ORDER[place] >= PLACE_ORDER.dropped, struck: place === "absent_from_class" };
    })
    .sort((a, b) => PLACE_ORDER[a.place] - PLACE_ORDER[b.place] || at(a) - at(b) || a.full_name.localeCompare(b.full_name));
}

const clock = (iso: string) => new Date(iso).toLocaleTimeString("en-KE", { hour: "numeric", minute: "2-digit", hour12: true, timeZone: "Africa/Nairobi" });

/** When the driver marked them, for the lists: "Dropped off 3:42 pm", "On since 7:12 am"; null while still waiting. */
export function riderMarkedAt(r: Pick<TripRider, "status" | "boarded_at" | "alighted_at">): string | null {
  if (r.status === "alighted" && r.alighted_at) return `Dropped off ${clock(r.alighted_at)}`;
  if (r.status === "boarded" && r.boarded_at) return `On since ${clock(r.boarded_at)}`;
  return null;
}

/** Whose families a breakdown reaches: on the bus, or still waiting for it. Mirrors report_breakdown(). */
export function breakdownAffected(riders: TripRider[]): TripRider[] {
  return riders.filter((r) => {
    const place = riderPlace(r);
    return place === "on_bus" || place === "waiting";
  });
}

export interface RiderMarkInput {
  tenantId: string; tripId: string; studentId: string; stopId: string | null; status: RiderStatus;
  /** When the driver tapped it, so a mark queued in a dead zone keeps its real time. */
  markedAt: string;
  /** API build only: made once per tap by the caller; the same use as `LocationPingInput.idempotencyKey`. */
  idempotencyKey?: string;
}

/** The `trip_riders` row a mark upserts, live or from the offline queue (keyed trip_id,student_id). */
export function riderMarkRow(input: RiderMarkInput): {
  tenant_id: string; trip_id: string; student_id: string; stop_id: string | null; status: RiderStatus; boarded_at?: string; alighted_at?: string;
} {
  return {
    tenant_id: input.tenantId, trip_id: input.tripId, student_id: input.studentId, stop_id: input.stopId, status: input.status,
    ...(input.status === "boarded" ? { boarded_at: input.markedAt } : input.status === "alighted" ? { alighted_at: input.markedAt } : {}),
  };
}

/** Pushes the trip's unsent rider and breakdown updates to families' phones. Fire and forget. */
export function pushRiderUpdates(tripId: string): void {
  // On the API the server tells the families itself, in the same request as the mark.
  return;
}

/**
 * Marks a child on, off, or not here. The family's update is written by a
 * trigger; this pushes it. A failure is a WriteError (see queue.ts), so a
 * screen can tell "no signal, hold it and send later" from "the server said
 * no" (the child isn't on this route), which holding would never fix.
 */
export async function markRider(input: RiderMarkInput): Promise<void> {
  return apiMarkRider(input);
}

/**
 * API only: takes back a child's "Dropped off" or "Not here" mark (`TripRider.undo_event_id`) while the trip is in progress. The
 * original event is kept; the child can be marked again. On Supabase "Undo" is `markRider` with the earlier status, so this throws there.
 */
export async function undoRiderMark(input: { tenantId: string; tripId: string; eventId: string }): Promise<void> {
  return apiUndoRiderMark(input);
}

/** Tells the office and the affected families the bus has broken down. Returns how many children's families were told. */
export async function reportBreakdown(input: { tripId: string; note: string; lat: number | null; lng: number | null }): Promise<number> {
  return apiReportBreakdown(input);
}

// ---------------------------------------------------------------- live route maps

/** One bus as the live maps draw it: where it is, who drives it, and its route's stops in order. */
export interface BusOnRoute {
  vehicle: Vehicle;
  driverName: string | null;
  /** Who's driving, as a family may see them: name, photo, title. Never contact details. */
  driver: DriverProfile | null;
  route: { id: string; name: string } | null;
  /** Ordered by sequence; empty when the bus has no route. */
  stops: RouteStop[];
  /** The running trip's direction, when one is running and the viewer may see it. */
  direction: TripDirection | null;
}

export interface DriverProfile { id: string; name: string; avatarUrl: string | null; title: string | null }

/**
 * Active trips' directions by vehicle — RLS limits a family to their own
 * child's route. trips isn't in the realtime publication, so live maps poll
 * this to notice a bus turning round.
 */
export async function activeDirections(): Promise<Map<string, TripDirection>> {
  return apiActiveDirections();
}

/** The trips on the road now, for the office's live rider lists (trips isn't in realtime, so it polls). */
export async function listActiveTrips(tenantId: string): Promise<Trip[]> {
  return apiListActiveTrips(tenantId);
}

/**
 * Stops in the order the bus will reach them. Sequence 1 is the school end of
 * a route (see the seeds), so a trip from school runs in sequence order and a
 * trip to school runs it backwards. Unknown direction: sequence order.
 */
export function stopsInTravelOrder<T extends { sequence: number }>(stops: T[], direction: TripDirection | null): T[] {
  const sorted = [...stops].sort((a, b) => a.sequence - b.sequence);
  return direction === "to_school" ? sorted.reverse() : sorted;
}

/** Every active vehicle in the school with its current assignment — the admin and teacher fleet maps. */
export async function listBusesOnRoutes(tenantId: string): Promise<BusOnRoute[]> {
  return apiListBusesOnRoutes(tenantId);
}

/** Metres between two points (haversine) — good to a few metres at bus-route scale. */
export function distanceM(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6_371_000;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Within this many metres of a stop counts as being at it. */
export const AT_STOP_M = 150;

/** Further than this from every stop is off route -- the same 1500m the off-route alert trigger uses. */
export const OFF_ROUTE_M = 1500;

/**
 * Where a bus is along its ordered stops, from position alone: the stop it's
 * at (within AT_STOP_M) or the one it's heading to. A bus between stops i and
 * i+1 is closer to i+1 than i is, which is what decides "passed i". Only
 * discrete stops are stored (no path), so this is a good guess, not a fact.
 */
export function routeProgress(
  stops: { lat: number; lng: number }[],
  pos: { lat: number; lng: number },
): { atIndex: number | null; nextIndex: number | null; offRouteM: number | null } {
  if (!stops.length) return { atIndex: null, nextIndex: null, offRouteM: null };
  let c = 0;
  for (let i = 1; i < stops.length; i++) if (distanceM(pos, stops[i]!) < distanceM(pos, stops[c]!)) c = i;
  const nearest = distanceM(pos, stops[c]!);
  // Nowhere near the route (still at the depot, or a detour): head for its first stop.
  if (nearest > OFF_ROUTE_M) return { atIndex: null, nextIndex: 0, offRouteM: nearest };
  if (nearest <= AT_STOP_M) {
    return { atIndex: c, nextIndex: c + 1 < stops.length ? c + 1 : null, offRouteM: null };
  }
  const next = stops[c + 1];
  const passed = next != null && distanceM(pos, next) < distanceM(stops[c]!, next);
  return { atIndex: null, nextIndex: passed ? c + 1 : c, offRouteM: null };
}

/** "2.4 km" / "800 m" */
export function fmtDistance(m: number): string {
  return m >= 1000 ? `${(m / 1000).toFixed(m >= 10_000 ? 0 : 1)} km` : `${Math.round(m / 50) * 50} m`;
}

/** How long a bus will take to get somewhere, and how far it is. `estimated` is true for a guess, false for a road time from a maps service. */
export type EtaResult = { minutes: number; km: number; estimated: boolean };

/** A rough ETA with no maps service to ask: road distance ~1.3x straight-line, at 25 km/h in town. */
export function roughEta(from: { lat: number; lng: number }, to: { lat: number; lng: number }): EtaResult {
  const km = (distanceM(from, to) * 1.3) / 1000;
  return { minutes: Math.max(1, Math.round((km / 25) * 60)), km, estimated: true };
}

/** "~12 min" for a guess, "12 min" for a road time, "—" when there is none. */
export function fmtEta(eta: EtaResult | null): string {
  if (!eta) return "—";
  return `${eta.estimated ? "~" : ""}${eta.minutes} min`;
}

/** A position this recent means the bus is on the road right now. */
export const LIVE_WITHIN_MS = 2 * 60_000;

export function isLive(lastPingAt: string | null, now = Date.now()): boolean {
  return lastPingAt != null && now - new Date(lastPingAt).getTime() <= LIVE_WITHIN_MS;
}

// ---------------------------------------------------------------- family view

/** What `myChildBus` answers. */
export interface ChildBus {
  routeName: string; driverName: string | null; vehicle: Vehicle | null;
  /** lat and lng are null on the API build: the family's read gives the stop's name, not where it is. */
  stop: { id: string; name: string; lat: number | null; lng: number | null } | null;
  bus: BusOnRoute | null;
}

/** The child's bus (as a BusOnRoute) and their own stop, via student_transport — null if not on a route. */
export async function myChildBus(studentId: string): Promise<ChildBus | null> {
  return apiMyChildBus(studentId);


  // A route can have more than one bus on it (a big route, a spare): follow the one most recently on the road.
}

// ---------------------------------------------------------------- alerts (phase 5)

export interface AlertRow extends VehicleAlert {
  vehicle: Pick<Vehicle, "plate_number"> | null;
}

/** Speeding or off-route alerts raised by the vehicle_locations trigger — see the fleet_alerts migration. */
export async function listAlerts(tenantId: string, onlyOpen = true): Promise<AlertRow[]> {
  // On the API the alerts are the drivers' breakdown reports (incidents); there are no speeding or off-route alerts.
  return apiListAlerts(tenantId, onlyOpen);
}

export async function acknowledgeAlert(alertId: string, byProfileId: string, tripId?: string | null): Promise<void> {
  return apiAcknowledgeAlert(alertId, tripId ?? undefined);
}

export function subscribeVehicleAlerts(tenantId: string, onInsert: (alert: VehicleAlert) => void): () => void {
  return apiPollAlerts(tenantId, onInsert);
}

// ---------------------------------------------------------------- trip history / replay

export interface TripRow extends Trip {
  vehicle: Pick<Vehicle, "plate_number"> | null;
  driver: Pick<DriverOption, "full_name"> | null;
  route: Pick<Route, "name"> | null;
  /** Speeding/off-route alerts the vehicle_locations trigger raised during this trip. */
  alertCount: number;
}

/** Most recent trips first, across the whole fleet or just one vehicle. */
export async function listTrips(tenantId: string, vehicleId?: string, limitTo = 50): Promise<TripRow[]> {
  return apiListTrips(tenantId, vehicleId, limitTo);
}

export interface TripPoint { lat: number; lng: number; speed_kmh: number | null; recorded_at: string }

/** The recorded path for one trip, oldest first — what a replay scrubs across. */
export async function fetchTripPath(tripId: string): Promise<TripPoint[]> {
  return apiFetchTripPath(tripId);
}

// ---------------------------------------------------------------- what the driver's screen holds for later, and what it shows from the manifest

/**
 * Holds a position for later. On Supabase it is the row to upsert; on the API it is the call to make, with the fix's own time
 * fixed now (the server refuses a fix older than 10 minutes, so a longer dead zone loses its history).
 */
export async function enqueueLocationPing(queue: Pick<WriteQueue, "enqueue" | "enqueueApi">, input: LocationPingInput): Promise<unknown> {
  return queue.enqueueApi("vehicle_locations", {
    op: "driver-location", params: { tenantId: input.tenantId, tripId: input.tripId }, body: locationBody(input), idempotencyKey: input.idempotencyKey,
  });
}

/** Holds a child's mark for later. An "Undo" is never held: it needs the server's answer, so it needs a signal. */
export async function enqueueRiderMark(queue: Pick<WriteQueue, "enqueue" | "enqueueApi">, input: RiderMarkInput): Promise<unknown> {
  return queue.enqueueApi("trip_riders", {
    op: "trip-event", params: { tenantId: input.tenantId, tripId: input.tripId }, body: riderMarkEventBody(input), idempotencyKey: input.idempotencyKey,
  });
}

/**
 * The driver's bus for the map when the driver may not read the fleet (on the API): the vehicle and route of their own assignment,
 * no position and no stops. The phone's own position is the bus's.
 */
export function busFromAssignment(a: AssignmentRow, direction: TripDirection | null): BusOnRoute {
  const vehicle: Vehicle = {
    id: a.vehicle_id, tenant_id: a.tenant_id, plate_number: a.vehicle?.plate_number ?? "", make_model: null, capacity: null, active: true,
    last_lat: null, last_lng: null, last_ping_at: null, created_at: "",
  };
  return { vehicle, driverName: null, driver: null, route: a.route_id ? { id: a.route_id, name: a.route?.name ?? "" } : null, stops: [], direction };
}

/**
 * The stops the children are at, in the order the trip reaches them, from the manifest (API only: the API cannot list a route's
 * stops). The manifest is in the route's stop order, sequence 1 being the school end, so a trip to school runs it backwards.
 */
export function stopsOfRiders(riders: TripRider[], direction: TripDirection | null): { id: string; name: string; sequence: number }[] {
  const seen = new Map<string, string>();
  for (const r of riders) if (r.stop_id && !seen.has(r.stop_id)) seen.set(r.stop_id, r.stop_name ?? "Stop");
  const stops = [...seen].map(([id, name], i) => ({ id, name, sequence: i + 1 }));
  return stopsInTravelOrder(stops, direction);
}
