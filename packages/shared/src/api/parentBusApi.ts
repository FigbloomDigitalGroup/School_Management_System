import type { BusUpdate, ChildBus } from "../fleet";
import type { Vehicle } from "../types";
import { apiClient } from "./client";
import { familyTenantId } from "./parentApi";
import { API_PAGE_LIMIT, listAllPages } from "./paging";
import { POLL_MS, pollNewItems } from "./poll";

/**
 * Where each of a parent's children's buses is, from `GET .../me/transport` (the API side of the parent Bus page).
 *
 * The API answers a guardian with one row per linked child: their route, their own stop (a name only: no coordinates and no list of
 * the route's stops), the bus's number plate, the driver's first name, the running trip, and the bus's position while the trip runs
 * ("live" when under a minute old or so, "stale" after that, nothing once the child has got off). The OpenAPI file leaves the answer
 * untyped, so it is read defensively here (finding parent-2, docs/web-on-api/parent-pages.md).
 */

export type RideStatus = "waiting" | "boarded" | "dropped_off" | "not_boarded";

export interface FamilyRide {
  learnerId: string;
  learnerName: string;
  /** False when the child has no route. */
  assigned: boolean;
  route: { id: string; name: string } | null;
  stop: { id: string; name: string } | null;
  vehiclePlate: string | null;
  driverFirstName: string | null;
  trip: { id: string; direction: string; startedAt: string; status: RideStatus; statusAt: string | null } | null;
  location: { status: "live" | "stale" | "unavailable"; lat: number | null; lng: number | null; recordedAt: string | null; ageSeconds: number | null } | null;
}

export interface FamilyTransportNotification {
  id: string;
  kind: string;
  title: string;
  body: string;
  learnerId: string | null;
  deliveryStatus: string;
  inAppReadAt: string | null;
  createdAt: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const ref = (v: unknown): { id: string; name: string } | null => (isRecord(v) && str(v.id) ? { id: str(v.id)!, name: str(v.name) ?? "" } : null);
const STATUSES: readonly RideStatus[] = ["waiting", "boarded", "dropped_off", "not_boarded"];

/** Reads the answer of `GET .../me/transport`; a row without a learner is dropped. */
export function ridesFromTransport(body: unknown): FamilyRide[] {
  const rows = isRecord(body) && Array.isArray(body.children) ? body.children : [];
  const out: FamilyRide[] = [];
  for (const r of rows) {
    if (!isRecord(r) || !str(r.learner_id)) continue;
    const t = isRecord(r.active_trip) ? r.active_trip : null;
    const l = isRecord(r.location) ? r.location : null;
    const status = str(t?.learner_status);
    out.push({
      learnerId: str(r.learner_id)!,
      learnerName: str(r.learner_name) ?? "",
      assigned: r.assigned === true,
      route: ref(r.route),
      stop: ref(r.stop),
      vehiclePlate: str(r.vehicle_plate),
      driverFirstName: str(r.driver_first_name),
      trip: t && str(t.id)
        ? { id: str(t.id)!, direction: str(t.direction) ?? "", startedAt: str(t.started_at) ?? "", status: (STATUSES as readonly string[]).includes(status ?? "") ? (status as RideStatus) : "waiting", statusAt: str(t.learner_status_at) }
        : null,
      location: l
        ? { status: l.status === "live" || l.status === "stale" ? l.status : "unavailable", lat: num(l.lat), lng: num(l.lng), recordedAt: str(l.recorded_at), ageSeconds: num(l.age_seconds) }
        : null,
    });
  }
  return out;
}

export async function apiFetchFamilyRides(): Promise<FamilyRide[]> {
  const tenantId = familyTenantId();
  return ridesFromTransport(await apiClient().get("/v1/tenants/{tenantId}/me/transport", { path: { tenantId }, tenantId }));
}

/** Reads the signed-in guardian's transport notifications, following the API cursor to the end. */
export async function apiFetchTransportNotifications(): Promise<FamilyTransportNotification[]> {
  const tenantId = familyTenantId();
  const rows = await listAllPages<unknown>(async (cursor) => {
    const body = await apiClient().get("/v1/tenants/{tenantId}/me/transport/notifications", {
      path: { tenantId }, query: { limit: API_PAGE_LIMIT, cursor }, tenantId,
    });
    const value = isRecord(body) ? body : {};
    const page: Record<string, unknown> = isRecord(value.page) ? value.page : {};
    return {
      items: Array.isArray(value.notifications) ? value.notifications : [],
      page: { limit: typeof page.limit === "number" ? page.limit : API_PAGE_LIMIT, next_cursor: str(page.next_cursor) },
    };
  });
  return transportNotificationsFromApi(rows);
}

/** Parses the API's intentionally open notification response without trusting optional fields. */
export function transportNotificationsFromApi(value: unknown): FamilyTransportNotification[] {
  const rows = Array.isArray(value) ? value : [];
  return rows.flatMap((row) => {
    if (!isRecord(row) || !str(row.id)) return [];
    return [{
      id: str(row.id)!,
      kind: str(row.kind) ?? "transport_update",
      title: str(row.title) ?? "Bus update",
      body: str(row.body) ?? "",
      learnerId: str(row.learner_id),
      deliveryStatus: str(row.delivery_status) ?? "unknown",
      inAppReadAt: str(row.in_app_read_at),
      createdAt: str(row.created_at) ?? "",
    }];
  });
}

/** A guardian can mark only their own notification read; the API enforces ownership. */
export async function apiMarkTransportNotificationRead(notificationId: string): Promise<void> {
  const tenantId = familyTenantId();
  await apiClient().post("/v1/tenants/{tenantId}/me/transport/notifications/{notificationId}/read", {
    path: { tenantId, notificationId }, tenantId,
  });
}

/** "Boarded at 7:42", "Waiting to be picked up": what the trip says about this child, in words. */
export function rideStatusText(ride: FamilyRide): string {
  if (!ride.trip) return "The bus is not on a trip right now.";
  const at = ride.trip.statusAt ? new Date(ride.trip.statusAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }) : "";
  switch (ride.trip.status) {
    case "boarded": return at ? `On the bus (got on at ${at}).` : "On the bus.";
    case "dropped_off": return at ? `Got off the bus at ${at}.` : "Got off the bus.";
    case "not_boarded": return at ? `Did not get on the bus (marked at ${at}).` : "Did not get on the bus.";
    default: return "On the trip, waiting to be picked up.";
  }
}

// ---------------------------------------------------------------- the phone's Bus screen, in the shapes the Supabase path gives

let familyRidesInFlight: Promise<FamilyRide[]> | null = null;

/** The family read, shared by callers that ask at the same moment: the Bus screen asks once per child, and the answer holds every child. */
function sharedFamilyRides(): Promise<FamilyRide[]> {
  if (!familyRidesInFlight) familyRidesInFlight = apiFetchFamilyRides().finally(() => { familyRidesInFlight = null; });
  return familyRidesInFlight;
}

/**
 * `myChildBus` on the API: the child's route, their own stop, the bus and where it is, from `GET .../me/transport`. Null when the child has no
 * route, as on Supabase. What the family read does not carry is left empty or null, not made up: no stops of the route (`bus.stops` is
 * empty), no coordinates for the child's stop, no driver photo or title (`bus.driver` is null), no vehicle id (the trip's id stands in for it,
 * as on the web's family page, and nothing on the family screens looks a vehicle up by it), no make, capacity or creation time.
 */
export async function apiMyChildBus(studentId: string): Promise<ChildBus | null> {
  const ride = (await sharedFamilyRides()).find((r) => r.learnerId === studentId);
  if (!ride || !ride.assigned) return null;
  const l = ride.location;
  const routeName = ride.route?.name ?? "Route";
  const vehicle: Vehicle | null = ride.vehiclePlate !== null || l !== null
    ? {
      id: ride.trip?.id ?? ride.learnerId, tenant_id: familyTenantId(), plate_number: ride.vehiclePlate ?? "Bus", make_model: null, capacity: null, active: true,
      last_lat: l?.lat ?? null, last_lng: l?.lng ?? null, last_ping_at: l?.recordedAt ?? null, created_at: "",
    }
    : null;
  const direction = ride.trip?.direction === "to_school" || ride.trip?.direction === "from_school" ? ride.trip.direction : null;
  return {
    routeName,
    driverName: ride.driverFirstName,
    vehicle,
    stop: ride.stop ? { id: ride.stop.id, name: ride.stop.name, lat: null, lng: null } : null,
    bus: vehicle ? { vehicle, driverName: ride.driverFirstName, driver: null, route: ride.route, stops: [], direction } : null,
  };
}

/** The kinds the API writes (migration 086) in the words the family screens use. A trip cancelled has no word of its own there: it shows as a delay, in the API's own title and text. */
const BUS_UPDATE_KIND: Record<string, BusUpdate["kind"]> = {
  trip_started: "trip_started", learner_boarded: "boarded", learner_dropped_off: "alighted", learner_not_boarded: "absent",
  school_arrived: "arrived", trip_delayed: "delay", trip_cancelled: "delay",
};

/** A notification as a bus update. A row of a kind this does not know, or without an id or a time, is left out rather than guessed at. */
export function busUpdatesFromNotifications(body: unknown): BusUpdate[] {
  const rows = isRecord(body) && Array.isArray(body.notifications) ? body.notifications : [];
  return rows.flatMap((r): BusUpdate[] => {
    if (!isRecord(r)) return [];
    const id = str(r.id);
    const createdAt = str(r.created_at);
    const kind = BUS_UPDATE_KIND[str(r.kind) ?? ""];
    if (!id || !createdAt || !kind) return [];
    const learner = str(r.learner_id);
    return [{
      id, trip_id: str(r.trip_id) ?? "", vehicle_id: null, stop_id: null, student_ids: learner ? [learner] : [], kind,
      title: str(r.title) ?? "Bus update", body: str(r.body) ?? "", distance_m: null, eta_at: null, created_at: createdAt,
    }];
  });
}

/** The newest notifications of the signed-in guardian, newest first: one page, never the whole history. */
async function newestNotifications(limit: number, signal?: AbortSignal, poll = false): Promise<BusUpdate[]> {
  const tenantId = familyTenantId();
  return busUpdatesFromNotifications(await apiClient().get("/v1/tenants/{tenantId}/me/transport/notifications", { path: { tenantId }, query: { limit }, tenantId, signal, poll }));
}

/** How many of the newest notifications "today" and the live feed look at (the API's page is at most 200). */
const TODAY_NOTIFICATIONS = 100;
const FEED_NOTIFICATIONS = 50;

/** `listBusUpdates` on the API: today's updates for these children, newest first, at most 50 (as the Supabase read). */
export async function apiListBusUpdates(studentIds: string[], since: Date): Promise<BusUpdate[]> {
  if (!studentIds.length) return [];
  const mine = new Set(studentIds);
  const from = since.getTime();
  return (await newestNotifications(TODAY_NOTIFICATIONS))
    .filter((u) => u.student_ids.some((id) => mine.has(id)) && new Date(u.created_at).getTime() >= from)
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, 50);
}

/** `subscribeBusUpdates` on the API: the newest notifications every 10 s, each one new since the last answer handed over, oldest first. Returns the stop function. */
export function apiPollBusUpdates(onInsert: (u: BusUpdate) => void): () => void {
  return pollNewItems(
    async (signal) => (await newestNotifications(FEED_NOTIFICATIONS, signal, true)).reverse(),
    (u) => u.id,
    onInsert,
    { intervalMs: POLL_MS.live },
  );
}
