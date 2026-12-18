import type { Tx } from "../../db/sql.js";
import { notFound } from "../../http/errors.js";
import { parseSince, type PageInfo } from "../../http/pagination.js";
import { assertKnownQuery } from "../health/listQuery.js";
import { pageQuery, parsePage, type PageInput } from "../academics/pagination.js";
import type { LearnerTransport, RouteStop } from "./transport.js";

/**
 * The three office reads of W2.5 (docs/FLEET-READS.md): a route's stops, a route's riders, and who drives which vehicle. Read only,
 * paged, strict about their query (a parameter that is not named is a 400, because a misspelt filter that is silently ignored would
 * answer with more than was asked for), and the route layer calls the parser AFTER the permission check so a refused caller always
 * learns 403 and never a 400. Every query is bound to the school, so another school's route is "not found", never a different answer.
 */

/** `limit` and `cursor` only. These three lists take no filter. */
export function parseFleetListQuery(query: unknown): PageInput {
  assertKnownQuery(query, []);
  return parsePage(query);
}

/** `limit`, `cursor` and `since` only: the latest-positions read (FIG-1875). */
export function parseLatestLocationsQuery(query: unknown): { page: PageInput; since: string | null } {
  assertKnownQuery(query, ["since"]);
  return { page: parsePage(query), since: parseSince(query) };
}

/** Who is asking: the office (`resource.transport.read`) or a driver (`resource.transport.drive`, their own route only). */
export type RouteReader = { mode: "office" } | { mode: "driver"; userId: string };

const STOP_COLS = `s.id, s.tenant_id, s.route_id, s.name, s.sequence, s.lat, s.lng, s.fare_band_id`;
const NO_STOP = 2_147_483_647;

async function assertReadableRoute(tx: Tx, tenantId: string, routeId: string, reader: RouteReader): Promise<void> {
  const res =
    reader.mode === "office"
      ? await tx.query(`SELECT 1 FROM transport_routes WHERE tenant_id = $1 AND id = $2`, [tenantId, routeId])
      : // A driver reads the stops of the route of their own vehicle assignment, or of their own trip on the road. Any other route is
        // answered exactly like a route that does not exist.
        await tx.query(
          `SELECT 1 FROM transport_routes r
            WHERE r.tenant_id = $1 AND r.id = $2
              AND (EXISTS (SELECT 1 FROM vehicle_assignments va
                             JOIN vehicles v ON v.id = va.vehicle_id AND v.tenant_id = va.tenant_id AND v.active = true
                            WHERE va.tenant_id = r.tenant_id AND va.route_id = r.id AND va.driver_user_id = $3 AND va.active = true)
                OR EXISTS (SELECT 1 FROM trips t
                            WHERE t.tenant_id = r.tenant_id AND t.route_id = r.id AND t.driver_user_id = $3 AND t.status = 'active'))`,
          [tenantId, routeId, reader.userId],
        );
  if (!res.rows[0]) throw notFound("Route not found");
}

/** A route's stops in the order of their sequence (sequence 1 is the school end of the route). */
export async function listRouteStops(
  tx: Tx,
  input: { tenantId: string; routeId: string; reader: RouteReader; page: PageInput },
): Promise<{ stops: RouteStop[]; page: PageInfo }> {
  await assertReadableRoute(tx, input.tenantId, input.routeId, input.reader);
  const res = await pageQuery<RouteStop>(
    tx,
    `SELECT ${STOP_COLS} FROM route_stops s WHERE s.tenant_id = $1 AND s.route_id = $2`,
    [input.tenantId, input.routeId],
    { name: "route_stops_sequence_asc", expr: "q.sequence", type: "integer", dir: "asc" },
    input.page,
  );
  return { stops: res.rows.map(({ page_key: _pk, ...rest }) => rest), page: res.page };
}

/**
 * The learners on a route: the same record `PUT /learner-transport` answers (ids only; a name needs the People area), in the order of
 * their stop (a learner with no stop last), then by id. Learners who have left the school (archived) are not riders.
 */
export async function listRouteRiders(
  tx: Tx,
  input: { tenantId: string; routeId: string; page: PageInput },
): Promise<{ riders: LearnerTransport[]; page: PageInfo }> {
  await assertReadableRoute(tx, input.tenantId, input.routeId, { mode: "office" });
  const res = await pageQuery<LearnerTransport & { stop_order: number }>(
    tx,
    `SELECT lt.id, lt.tenant_id, lt.learner_id, lt.route_id, lt.stop_id, lt.trip, COALESCE(s.sequence, ${NO_STOP}) AS stop_order
       FROM learner_transport lt
       JOIN learners l ON l.id = lt.learner_id AND l.tenant_id = lt.tenant_id AND l.archived_at IS NULL
       LEFT JOIN route_stops s ON s.id = lt.stop_id AND s.tenant_id = lt.tenant_id
      WHERE lt.tenant_id = $1 AND lt.route_id = $2`,
    [input.tenantId, input.routeId],
    { name: "route_riders_stop_asc", expr: "q.stop_order", type: "integer", dir: "asc" },
    input.page,
  );
  return {
    riders: res.rows.map(({ page_key: _pk, stop_order: _so, ...rest }) => rest),
    page: res.page,
  };
}

export interface VehicleAssignmentRow {
  id: string;
  vehicle_id: string;
  plate_number: string;
  driver_user_id: string;
  driver_name: string | null;
  route_id: string | null;
  route_name: string | null;
  since: string;
}

/**
 * The current assignment of each active vehicle: who drives it and on which route, since when. A vehicle with no assignment is not
 * listed (the vehicle list has the vehicle). The office only: a driver reads their own through `GET /driver/assignments`.
 */
export async function listVehicleAssignments(
  tx: Tx,
  input: { tenantId: string; page: PageInput },
): Promise<{ assignments: VehicleAssignmentRow[]; page: PageInfo }> {
  const res = await pageQuery<VehicleAssignmentRow & { since: Date }>(
    tx,
    `SELECT va.id, va.vehicle_id, v.plate_number, va.driver_user_id, u.full_name AS driver_name,
            va.route_id, r.name AS route_name, va.created_at AS since
       FROM vehicle_assignments va
       JOIN vehicles v ON v.id = va.vehicle_id AND v.tenant_id = va.tenant_id AND v.active = true
       LEFT JOIN transport_routes r ON r.id = va.route_id AND r.tenant_id = va.tenant_id
       LEFT JOIN users u ON u.id = va.driver_user_id
      WHERE va.tenant_id = $1 AND va.active = true`,
    [input.tenantId],
    { name: "vehicle_assignments_plate_asc", expr: "q.plate_number", type: "text", dir: "asc" },
    input.page,
  );
  return {
    assignments: res.rows.map(({ page_key: _pk, since, ...rest }) => ({ ...rest, since: new Date(since).toISOString() })),
    page: res.page,
  };
}

export interface VehicleLatestPosition {
  id: string;
  trip_id: string | null;
  lat: number;
  lng: number;
  speed_kmh: number | null;
  heading: number | null;
  recorded_at: string;
  expires_at: string;
}

export interface VehicleLatestLocationRow {
  vehicle_id: string;
  plate_number: string;
  /** The newest fix by `recorded_at`; `null` while the vehicle has never reported (only without `since`). */
  location: VehicleLatestPosition | null;
}

/**
 * The latest known position of every active vehicle in the school, in one read (FIG-1875: a poll instead of one request per vehicle).
 * Exactly what `GET /vehicles/{vehicleId}/locations` shows for the newest row of each vehicle, to the same holders
 * (`resource.transport.read`, so never a driver or a family), for the same vehicles `GET /vehicles` lists. Paged by plate.
 * `since` keeps the vehicles whose newest fix was recorded at or after it, so a poll gets back only the buses that have moved.
 * `recorded_at` is the time the device gave (the table has no server receive time), so a fix uploaded late with an old time
 * does not show as new and never replaces a newer one.
 */
export async function listLatestVehicleLocations(
  tx: Tx,
  input: { tenantId: string; since: string | null; page: PageInput },
): Promise<{ vehicles: VehicleLatestLocationRow[]; page: PageInfo }> {
  const params: unknown[] = [input.tenantId];
  let sinceSql = "";
  if (input.since) {
    params.push(input.since);
    sinceSql = ` AND l.recorded_at >= $2::timestamptz`;
  }
  const res = await pageQuery<{
    id: string;
    plate_number: string;
    location_id: string | null;
    trip_id: string | null;
    lat: number | null;
    lng: number | null;
    speed_kmh: number | null;
    heading: number | null;
    recorded_at: Date | null;
    expires_at: Date | null;
  }>(
    tx,
    `SELECT v.id, v.plate_number, l.id AS location_id, l.trip_id, l.lat, l.lng, l.speed_kmh, l.heading, l.recorded_at, l.expires_at
       FROM vehicles v
       LEFT JOIN LATERAL (
         SELECT vl.id, vl.trip_id, vl.lat, vl.lng, vl.speed_kmh, vl.heading, vl.recorded_at, vl.expires_at
           FROM vehicle_locations vl
          WHERE vl.tenant_id = v.tenant_id AND vl.vehicle_id = v.id
          ORDER BY vl.recorded_at DESC, vl.id DESC
          LIMIT 1
       ) l ON true
      WHERE v.tenant_id = $1 AND v.active = true${sinceSql}`,
    params,
    { name: "vehicle_latest_locations_plate_asc", expr: "q.plate_number", type: "text", dir: "asc" },
    input.page,
  );
  return {
    vehicles: res.rows.map((r) => ({
      vehicle_id: r.id,
      plate_number: r.plate_number,
      location:
        r.location_id && r.lat !== null && r.lng !== null && r.recorded_at && r.expires_at
          ? {
              id: r.location_id,
              trip_id: r.trip_id,
              lat: r.lat,
              lng: r.lng,
              speed_kmh: r.speed_kmh,
              heading: r.heading,
              recorded_at: new Date(r.recorded_at).toISOString(),
              expires_at: new Date(r.expires_at).toISOString(),
            }
          : null,
    })),
    page: res.page,
  };
}
