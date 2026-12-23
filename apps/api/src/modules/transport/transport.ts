import type { Tx } from "../../db/sql.js";
import { conflict, notFound, validationError } from "../../http/errors.js";
import type { PageInfo } from "../../http/pagination.js";
import { pageQuery, type PageInput } from "../academics/pagination.js";
import { recordSecurityEvent } from "../audit/audit.js";
import { assertBandAssignable } from "../finance/fareBands.js";

export interface Vehicle {
  id: string;
  tenant_id: string;
  plate_number: string;
  make_model: string | null;
  capacity: number | null;
  active: boolean;
  created_at: string;
}

export interface TransportRoute {
  id: string;
  tenant_id: string;
  name: string;
  description: string;
  active: boolean;
  created_at: string;
}

export interface RouteStop {
  id: string;
  tenant_id: string;
  route_id: string;
  name: string;
  sequence: number;
  lat: number | null;
  lng: number | null;
  /** The fare band of this stop (slice 2, transport prices); `null` until one is chosen. A rider at a stop with no band cannot be billed transport. */
  fare_band_id: string | null;
}

export interface LearnerTransport {
  id: string;
  tenant_id: string;
  learner_id: string;
  route_id: string;
  stop_id: string | null;
  /** Both ways (default) or one way: the price of the stop's fare band for this trip type is billed. */
  trip: "two_way" | "one_way";
}

const VEHICLE_COLS = `id, tenant_id, plate_number, make_model, capacity, active, created_at`;
const ROUTE_COLS = `id, tenant_id, name, description, active, created_at`;
const STOP_COLS = `id, tenant_id, route_id, name, sequence, lat, lng, fare_band_id`;
const LT_COLS = `id, tenant_id, learner_id, route_id, stop_id, trip`;

export async function createVehicle(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    plate_number: string;
    make_model?: string | null;
    capacity?: number | null;
  },
): Promise<Vehicle> {
  try {
    const res = await tx.query<Vehicle>(
      `INSERT INTO vehicles (tenant_id, plate_number, make_model, capacity, created_by)
       VALUES ($1,$2,$3,$4,$5) RETURNING ${VEHICLE_COLS}`,
      [input.tenantId, input.plate_number.trim(), input.make_model ?? null, input.capacity ?? null, input.actorUserId],
    );
    await recordSecurityEvent(tx, {
      eventType: "transport.vehicle.created",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { vehicleId: res.rows[0]!.id },
    });
    return res.rows[0]!;
  } catch (err) {
    const e = err as { code?: string };
    if (e.code === "23505") throw conflict("A vehicle with this plate already exists");
    throw err;
  }
}

export async function listVehicles(
  tx: Tx,
  tenantId: string,
  limit: number,
  rawCursor?: unknown,
): Promise<{ vehicles: Vehicle[]; page: PageInfo }> {
  const page: PageInput = { limit, rawCursor };
  const inner = `SELECT ${VEHICLE_COLS} FROM vehicles WHERE tenant_id = $1 AND active = true`;
  const res = await pageQuery<Vehicle>(
    tx,
    inner,
    [tenantId],
    { name: "vehicles_active_plate_asc", expr: "q.plate_number", type: "text", dir: "asc" },
    page,
  );
  const vehicles = res.rows.map(({ page_key: _pk, ...rest }) => rest);
  return { vehicles, page: res.page };
}

/**
 * Refuses a route name another route of the school already has (names are unique per school, ignoring case and outer spaces, archived
 * routes included: the unique index of migration 057 covers them). An archived route's name is said so, because that route is no longer
 * listed anywhere and "already exists" alone would puzzle the person. `exceptId`: the route being renamed, which may keep its own name.
 */
async function assertRouteNameFree(tx: Tx, tenantId: string, name: string, exceptId: string | null): Promise<void> {
  const res = await tx.query<{ active: boolean }>(
    `SELECT active FROM transport_routes
      WHERE tenant_id = $1 AND lower(btrim(name)) = lower(btrim($2)) AND ($3::uuid IS NULL OR id <> $3::uuid)
      LIMIT 1`,
    [tenantId, name, exceptId],
  );
  const taken = res.rows[0];
  if (!taken) return;
  throw conflict(taken.active ? "A route with this name already exists" : "An archived route already has this name: choose another name");
}

export async function createRoute(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; name: string; description?: string },
): Promise<TransportRoute> {
  await assertRouteNameFree(tx, input.tenantId, input.name.trim(), null);
  try {
    const res = await tx.query<TransportRoute>(
      `INSERT INTO transport_routes (tenant_id, name, description, created_by)
       VALUES ($1,$2,$3,$4) RETURNING ${ROUTE_COLS}`,
      [input.tenantId, input.name.trim(), input.description ?? "", input.actorUserId],
    );
    await recordSecurityEvent(tx, {
      eventType: "transport.route.created",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { routeId: res.rows[0]!.id },
    });
    return res.rows[0]!;
  } catch (err) {
    const e = err as { code?: string };
    if (e.code === "23505") throw conflict("A route with this name already exists");
    throw err;
  }
}

export async function listRoutes(
  tx: Tx,
  tenantId: string,
  limit: number,
  rawCursor?: unknown,
): Promise<{ routes: TransportRoute[]; page: PageInfo }> {
  const page: PageInput = { limit, rawCursor };
  const inner = `SELECT ${ROUTE_COLS} FROM transport_routes WHERE tenant_id = $1 AND active = true`;
  const res = await pageQuery<TransportRoute>(
    tx,
    inner,
    [tenantId],
    { name: "transport_routes_active_name_asc", expr: "q.name", type: "text", dir: "asc" },
    page,
  );
  const routes = res.rows.map(({ page_key: _pk, ...rest }) => rest);
  return { routes, page: res.page };
}

/**
 * Renames a route or changes its description (`PATCH .../transport-routes/{routeId}`). Only a route in use (not archived) can be
 * changed: an archived one, another school's or a missing one is "not found". A name is trimmed and may not be blank; a name another
 * route has, archived ones included, is a 409. A call that changes nothing answers the route as it is and audits nothing. The audit
 * event names the fields that changed, never their text.
 */
export async function updateRoute(
  tx: Tx,
  input: { tenantId: string; routeId: string; actorUserId: string; name?: string; description?: string },
): Promise<TransportRoute> {
  const found = await tx.query<TransportRoute>(
    `SELECT ${ROUTE_COLS} FROM transport_routes WHERE tenant_id = $1 AND id = $2 AND active = true FOR UPDATE`,
    [input.tenantId, input.routeId],
  );
  const before = found.rows[0];
  if (!before) throw notFound("Route not found");
  const name = input.name === undefined ? before.name : input.name.trim();
  if (!name) throw validationError("name must not be blank");
  const description = input.description ?? before.description;
  const fields = [...(name !== before.name ? ["name"] : []), ...(description !== before.description ? ["description"] : [])];
  if (fields.length === 0) return before;
  if (name !== before.name) await assertRouteNameFree(tx, input.tenantId, name, input.routeId);
  try {
    const res = await tx.query<TransportRoute>(
      `UPDATE transport_routes SET name = $3, description = $4 WHERE tenant_id = $1 AND id = $2 RETURNING ${ROUTE_COLS}`,
      [input.tenantId, input.routeId, name, description],
    );
    await recordSecurityEvent(tx, {
      eventType: "transport.route.updated",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { routeId: input.routeId, fields },
    });
    return res.rows[0]!;
  } catch (err) {
    const e = err as { code?: string };
    if (e.code === "23505") throw conflict("A route with this name already exists");
    throw err;
  }
}

/**
 * Archives a route (`POST .../transport-routes/{routeId}/archive`): nothing is deleted (`DELETE` stays revoked on routes), the route
 * leaves every list of routes in use, and the trips, invoices and audit events that name it are kept. There is no restore.
 *
 * Refused (409) while a learner of the school rides it (they are moved or taken off the bus first, so nobody is billed for a route nobody
 * can see) and while a trip on it is under way. In the same transaction:
 *  - a learner who has LEFT the school and was still on the route is taken off it (the row `DELETE /learner-transport/{learnerId}` would
 *    remove, audited the same way, `transport.learner.unassigned`), so no rider row points at an archived route;
 *  - a bus whose current assignment names the route keeps its driver and has no route;
 *  - the route's stops are switched off, so a fare band they were in is no longer counted as in use.
 * Archiving an archived route answers it as it is and audits nothing.
 */
export async function archiveRoute(
  tx: Tx,
  input: { tenantId: string; routeId: string; actorUserId: string },
): Promise<TransportRoute> {
  // Locked first: putting a learner on the route, adding a stop, assigning a bus or starting a trip on it waits for this transaction.
  const found = await tx.query<TransportRoute>(
    `SELECT ${ROUTE_COLS} FROM transport_routes WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
    [input.tenantId, input.routeId],
  );
  const route = found.rows[0];
  if (!route) throw notFound("Route not found");
  if (!route.active) return route;

  const riding = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n
       FROM learner_transport lt
       JOIN learners l ON l.id = lt.learner_id AND l.tenant_id = lt.tenant_id AND l.archived_at IS NULL
      WHERE lt.tenant_id = $1 AND lt.route_id = $2`,
    [input.tenantId, input.routeId],
  );
  const n = riding.rows[0]?.n ?? 0;
  if (n > 0) {
    throw conflict(`${n === 1 ? "1 learner still rides" : `${n} learners still ride`} this route: move them to another route or take them off the bus first`);
  }
  const onTrip = await tx.query(`SELECT 1 FROM trips WHERE tenant_id = $1 AND route_id = $2 AND status = 'active' LIMIT 1`, [
    input.tenantId,
    input.routeId,
  ]);
  if (onTrip.rows[0]) throw conflict("A bus is on a trip on this route right now: archive the route after the trip ends");

  const departed = await tx.query<{ learner_id: string; stop_id: string | null; trip: LearnerTransport["trip"] }>(
    `DELETE FROM learner_transport lt
      USING learners l
      WHERE lt.tenant_id = $1 AND lt.route_id = $2
        AND l.id = lt.learner_id AND l.tenant_id = lt.tenant_id AND l.archived_at IS NOT NULL
      RETURNING lt.learner_id, lt.stop_id, lt.trip`,
    [input.tenantId, input.routeId],
  );
  for (const r of departed.rows) {
    await recordSecurityEvent(tx, {
      eventType: "transport.learner.unassigned",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { learnerId: r.learner_id, routeId: input.routeId, stopId: r.stop_id, trip: r.trip },
    });
  }
  const buses = await tx.query<{ vehicle_id: string }>(
    `UPDATE vehicle_assignments SET route_id = NULL WHERE tenant_id = $1 AND route_id = $2 AND active = true RETURNING vehicle_id`,
    [input.tenantId, input.routeId],
  );
  const stops = await tx.query(`UPDATE route_stops SET active = false WHERE tenant_id = $1 AND route_id = $2 AND active = true RETURNING id`, [
    input.tenantId,
    input.routeId,
  ]);
  const res = await tx.query<TransportRoute>(
    `UPDATE transport_routes SET active = false WHERE tenant_id = $1 AND id = $2 RETURNING ${ROUTE_COLS}`,
    [input.tenantId, input.routeId],
  );
  await recordSecurityEvent(tx, {
    eventType: "transport.route.archived",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: {
      routeId: input.routeId,
      vehicleIds: buses.rows.map((b) => b.vehicle_id).sort(),
      stopCount: stops.rowCount ?? 0,
      departedRiderCount: departed.rowCount ?? 0,
    },
  });
  return res.rows[0]!;
}

export async function addRouteStop(
  tx: Tx,
  input: {
    tenantId: string;
    routeId: string;
    name: string;
    sequence: number;
    lat?: number | null;
    lng?: number | null;
    fare_band_id?: string | null;
    actorUserId: string;
  },
): Promise<RouteStop> {
  if ((input.lat === null || input.lat === undefined) !== (input.lng === null || input.lng === undefined)) {
    throw validationError("lat and lng must both be provided or both be null");
  }
  const route = await tx.query(`SELECT 1 FROM transport_routes WHERE tenant_id = $1 AND id = $2 AND active = true FOR SHARE`, [
    input.tenantId,
    input.routeId,
  ]);
  if (!route.rows[0]) throw notFound("Route not found");
  if (input.fare_band_id) await assertBandAssignable(tx, input.tenantId, input.fare_band_id);
  try {
    const res = await tx.query<RouteStop>(
      `INSERT INTO route_stops (tenant_id, route_id, name, sequence, lat, lng, fare_band_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING ${STOP_COLS}`,
      [input.tenantId, input.routeId, input.name.trim(), input.sequence, input.lat ?? null, input.lng ?? null, input.fare_band_id ?? null],
    );
    await recordSecurityEvent(tx, {
      eventType: "transport.stop.added",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { routeId: input.routeId, stopId: res.rows[0]!.id, ...(input.fare_band_id ? { fareBandId: input.fare_band_id } : {}) },
    });
    return res.rows[0]!;
  } catch (err) {
    const e = err as { code?: string };
    if (e.code === "23505") throw conflict("Stop sequence already used on this route");
    throw err;
  }
}

export async function assignDriver(
  tx: Tx,
  input: {
    tenantId: string;
    vehicleId: string;
    driverUserId: string;
    routeId?: string | null;
    actorUserId: string;
  },
): Promise<void> {
  const membership = await tx.query(
    `SELECT 1 FROM school_memberships WHERE tenant_id = $1 AND user_id = $2 AND archived_at IS NULL AND role = 'driver'`,
    [input.tenantId, input.driverUserId],
  );
  if (!membership.rows[0]) throw validationError("driver_user_id must be an active driver membership");
  // S13-08: Lock vehicle row FOR UPDATE so concurrent driver swaps serialize cleanly.
  const vehicle = await tx.query(`SELECT 1 FROM vehicles WHERE tenant_id = $1 AND id = $2 AND active = true FOR UPDATE`, [
    input.tenantId,
    input.vehicleId,
  ]);
  if (!vehicle.rows[0]) throw notFound("Vehicle not found");
  if (input.routeId) {
    const route = await tx.query(`SELECT 1 FROM transport_routes WHERE tenant_id = $1 AND id = $2 AND active = true FOR SHARE`, [
      input.tenantId,
      input.routeId,
    ]);
    if (!route.rows[0]) throw notFound("Route not found");
  }
  try {
    await tx.query(
      `UPDATE vehicle_assignments SET active = false WHERE tenant_id = $1 AND vehicle_id = $2 AND active = true`,
      [input.tenantId, input.vehicleId],
    );
    await tx.query(
      `INSERT INTO vehicle_assignments (tenant_id, vehicle_id, driver_user_id, route_id, active)
       VALUES ($1,$2,$3,$4,true)`,
      [input.tenantId, input.vehicleId, input.driverUserId, input.routeId ?? null],
    );
    await recordSecurityEvent(tx, {
      eventType: "transport.assignment.created",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { vehicleId: input.vehicleId, driverUserId: input.driverUserId },
    });
  } catch (err) {
    const e = err as { code?: string };
    if (e.code === "23505") throw conflict("Vehicle already has an active driver assignment");
    throw err;
  }
}

export async function assignLearnerTransport(
  tx: Tx,
  input: {
    tenantId: string;
    learnerId: string;
    routeId: string;
    stopId?: string | null;
    /** Left out: a new rider is two way and an existing rider keeps their trip. */
    trip?: "two_way" | "one_way";
    actorUserId: string;
  },
): Promise<LearnerTransport> {
  const learner = await tx.query(`SELECT 1 FROM learners WHERE tenant_id = $1 AND id = $2 AND archived_at IS NULL`, [
    input.tenantId,
    input.learnerId,
  ]);
  if (!learner.rows[0]) throw validationError("learner_id must be an active learner");
  const route = await tx.query(`SELECT 1 FROM transport_routes WHERE tenant_id = $1 AND id = $2 AND active = true FOR UPDATE`, [
    input.tenantId,
    input.routeId,
  ]);
  if (!route.rows[0]) throw notFound("Route not found");
  if (input.stopId) {
    const stop = await tx.query(
      `SELECT 1 FROM route_stops WHERE tenant_id = $1 AND id = $2 AND route_id = $3`,
      [input.tenantId, input.stopId, input.routeId],
    );
    if (!stop.rows[0]) throw validationError("stop_id must belong to the selected route");
  }

  // S13-09: Enforce vehicle capacity if an active vehicle with a capacity limit is assigned to this route.
  const capRes = await tx.query<{ capacity: number | null }>(
    `SELECT min(v.capacity)::int AS capacity
       FROM vehicle_assignments va
       JOIN vehicles v ON v.id = va.vehicle_id AND v.tenant_id = va.tenant_id
      WHERE va.tenant_id = $1 AND va.route_id = $2 AND va.active = true AND v.active = true AND v.capacity IS NOT NULL`,
    [input.tenantId, input.routeId],
  );
  const maxCapacity = capRes.rows[0]?.capacity ?? null;
  if (maxCapacity !== null) {
    const assignedCount = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM learner_transport
        WHERE tenant_id = $1 AND route_id = $2 AND learner_id <> $3`,
      [input.tenantId, input.routeId, input.learnerId],
    );
    if ((assignedCount.rows[0]?.n ?? 0) + 1 > maxCapacity) {
      throw conflict("Assigned vehicle capacity for this route has been reached");
    }
  }

  const res = await tx.query<LearnerTransport>(
    `INSERT INTO learner_transport (tenant_id, learner_id, route_id, stop_id, trip)
     VALUES ($1,$2,$3,$4,COALESCE($5::text, 'two_way'))
     ON CONFLICT (learner_id) DO UPDATE SET route_id = EXCLUDED.route_id, stop_id = EXCLUDED.stop_id, trip = COALESCE($5::text, learner_transport.trip)
     RETURNING ${LT_COLS}`,
    [input.tenantId, input.learnerId, input.routeId, input.stopId ?? null, input.trip ?? null],
  );
  await recordSecurityEvent(tx, {
    eventType: "transport.learner.assigned",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { learnerId: input.learnerId, routeId: input.routeId, trip: res.rows[0]!.trip },
  });
  return res.rows[0]!;
}

/**
 * The bus a learner rides today: the record `PUT /learner-transport` answers, or `null` when they do not ride. Any learner of the school,
 * including one who has left (archived), is answered; a learner who is not in this school is "not found", never `null`, so a wrong id
 * cannot pass for "no bus".
 */
export async function getLearnerTransport(
  tx: Tx,
  input: { tenantId: string; learnerId: string },
): Promise<LearnerTransport | null> {
  await assertLearnerInSchool(tx, input.tenantId, input.learnerId);
  const res = await tx.query<LearnerTransport>(
    `SELECT ${LT_COLS} FROM learner_transport WHERE tenant_id = $1 AND learner_id = $2`,
    [input.tenantId, input.learnerId],
  );
  return res.rows[0] ?? null;
}

/**
 * Takes a learner off the bus: the row that says which route, stop and trip they ride is deleted, so billing, the riders lists and the trip
 * boarding rules no longer see them (an invoice already written is not touched). Idempotent: a learner who is not on a bus is answered like
 * one who was, and nothing is audited because nothing changed. Any learner of the school, including one who has left, can be taken off;
 * a learner who is not in this school is "not found".
 */
export async function unassignLearnerTransport(
  tx: Tx,
  input: { tenantId: string; learnerId: string; actorUserId: string },
): Promise<void> {
  await assertLearnerInSchool(tx, input.tenantId, input.learnerId);
  const res = await tx.query<{ route_id: string; stop_id: string | null; trip: LearnerTransport["trip"] }>(
    `DELETE FROM learner_transport WHERE tenant_id = $1 AND learner_id = $2 RETURNING route_id, stop_id, trip`,
    [input.tenantId, input.learnerId],
  );
  const removed = res.rows[0];
  if (!removed) return;
  await recordSecurityEvent(tx, {
    eventType: "transport.learner.unassigned",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { learnerId: input.learnerId, routeId: removed.route_id, stopId: removed.stop_id, trip: removed.trip },
  });
}

async function assertLearnerInSchool(tx: Tx, tenantId: string, learnerId: string): Promise<void> {
  const learner = await tx.query(`SELECT 1 FROM learners WHERE tenant_id = $1 AND id = $2`, [tenantId, learnerId]);
  if (!learner.rows[0]) throw notFound("Learner not found");
}

export async function startTrip(
  tx: Tx,
  input: {
    tenantId: string;
    vehicleId: string;
    driverUserId: string;
    routeId?: string | null;
    direction?: "to_school" | "from_school";
    actorUserId: string;
  },
): Promise<{ id: string; status: string }> {
  const vehicle = await tx.query(`SELECT 1 FROM vehicles WHERE tenant_id = $1 AND id = $2 AND active = true`, [
    input.tenantId,
    input.vehicleId,
  ]);
  if (!vehicle.rows[0]) throw notFound("Vehicle not found");

  // S13-03 & S13-04: Validate driver has active driver membership in tenantId.
  const driverMembership = await tx.query(
    `SELECT 1 FROM school_memberships
      WHERE tenant_id = $1 AND user_id = $2 AND archived_at IS NULL AND role = 'driver'`,
    [input.tenantId, input.driverUserId],
  );
  if (!driverMembership.rows[0]) {
    throw validationError("driver_user_id must be an active driver in this school");
  }

  // S13-03: Validate driver has an active vehicle_assignment for this vehicle (and matching route if assigned).
  const assignment = await tx.query<{ route_id: string | null }>(
    `SELECT route_id FROM vehicle_assignments
      WHERE tenant_id = $1 AND vehicle_id = $2 AND driver_user_id = $3 AND active = true`,
    [input.tenantId, input.vehicleId, input.driverUserId],
  );
  if (!assignment.rows[0]) {
    throw validationError("driver_user_id is not actively assigned to this vehicle");
  }

  if (input.routeId) {
    const route = await tx.query(
      `SELECT 1 FROM transport_routes WHERE tenant_id = $1 AND id = $2 AND active = true FOR SHARE`,
      [input.tenantId, input.routeId],
    );
    if (!route.rows[0]) throw notFound("Route not found");
  }

  try {
    const res = await tx.query<{ id: string; status: string }>(
      `INSERT INTO trips (tenant_id, vehicle_id, route_id, driver_user_id, direction, status)
       VALUES ($1,$2,$3,$4,$5,'active') RETURNING id, status`,
      [
        input.tenantId,
        input.vehicleId,
        input.routeId ?? null,
        input.driverUserId,
        input.direction ?? "to_school",
      ],
    );
    await recordSecurityEvent(tx, {
      eventType: "transport.trip.started",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { tripId: res.rows[0]!.id, vehicleId: input.vehicleId, driverUserId: input.driverUserId },
    });
    return res.rows[0]!;
  } catch (err) {
    const e = err as { code?: string; constraint?: string };
    if (e.code === "23505") {
      if (e.constraint === "trips_one_active_per_driver") {
        throw conflict("Driver already has an active trip");
      }
      throw conflict("Vehicle already has an active trip");
    }
    if (e.code === "23503") throw validationError("Invalid trip reference");
    throw err;
  }
}

export async function completeTrip(
  tx: Tx,
  input: { tenantId: string; tripId: string; actorUserId: string },
): Promise<void> {
  const res = await tx.query(
    `UPDATE trips SET status = 'completed', ended_at = now()
      WHERE tenant_id = $1 AND id = $2 AND status = 'active'`,
    [input.tenantId, input.tripId],
  );
  if (res.rowCount === 0) throw notFound("Active trip not found");
  await recordSecurityEvent(tx, {
    eventType: "transport.trip.completed",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { tripId: input.tripId },
  });
}

export interface VehicleLocation {
  id: string;
  tenant_id: string;
  vehicle_id: string;
  trip_id: string | null;
  lat: number;
  lng: number;
  speed_kmh: number | null;
  heading: number | null;
  recorded_at: string;
  expires_at: string;
}

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export async function recordVehicleLocation(
  tx: Tx,
  input: {
    tenantId: string;
    vehicleId: string;
    tripId?: string | null;
    lat: number;
    lng: number;
    speedKmh?: number | null;
    heading?: number | null;
    recordedAt?: string | null;
    actorUserId: string;
  },
): Promise<VehicleLocation> {
  if (!Number.isFinite(input.lat) || input.lat < -90 || input.lat > 90) {
    throw validationError("lat must be between -90 and 90");
  }
  if (!Number.isFinite(input.lng) || input.lng < -180 || input.lng > 180) {
    throw validationError("lng must be between -180 and 180");
  }
  if (input.speedKmh !== undefined && input.speedKmh !== null && (input.speedKmh < 0 || input.speedKmh > 250)) {
    throw validationError("speed_kmh must be between 0 and 250");
  }
  if (input.heading !== undefined && input.heading !== null && (input.heading < 0 || input.heading > 360)) {
    throw validationError("heading must be between 0 and 360");
  }
  const vehicle = await tx.query(`SELECT 1 FROM vehicles WHERE tenant_id = $1 AND id = $2 AND active = true`, [
    input.tenantId,
    input.vehicleId,
  ]);
  if (!vehicle.rows[0]) throw notFound("Vehicle not found");

  if (input.tripId) {
    const trip = await tx.query(
      `SELECT 1 FROM trips WHERE tenant_id = $1 AND id = $2 AND vehicle_id = $3 AND status = 'active'`,
      [input.tenantId, input.tripId, input.vehicleId],
    );
    if (!trip.rows[0]) throw validationError("trip_id must be an active trip for this vehicle");
  }

  const recordedAt = input.recordedAt ? new Date(input.recordedAt) : new Date();
  if (Number.isNaN(recordedAt.getTime())) throw validationError("Invalid recorded_at timestamp");
  if (recordedAt.getTime() > Date.now() + 5 * 60_000) {
    throw validationError("recorded_at cannot be more than 5 minutes in the future");
  }

  const prev = await tx.query<{ lat: number; lng: number; recorded_at: Date }>(
    `SELECT lat, lng, recorded_at FROM vehicle_locations
      WHERE tenant_id = $1 AND vehicle_id = $2
      ORDER BY recorded_at DESC, id DESC LIMIT 1`,
    [input.tenantId, input.vehicleId],
  );
  if (prev.rows[0]) {
    const dtHours = Math.abs(recordedAt.getTime() - prev.rows[0].recorded_at.getTime()) / 3_600_000;
    const distKm = haversineKm(prev.rows[0].lat, prev.rows[0].lng, input.lat, input.lng);
    if (dtHours > 0 && distKm / dtHours > 220) {
      throw validationError("Implausible GPS coordinate jump (exceeds 220 km/h)");
    }
    if (dtHours === 0 && distKm > 1) {
      throw validationError("Implausible GPS coordinate jump at identical timestamp");
    }
  }

  const res = await tx.query<{
    id: string;
    tenant_id: string;
    vehicle_id: string;
    trip_id: string | null;
    lat: number;
    lng: number;
    speed_kmh: number | null;
    heading: number | null;
    recorded_at: Date;
    expires_at: Date;
  }>(
    `INSERT INTO vehicle_locations
       (tenant_id, vehicle_id, trip_id, recorded_by, lat, lng, speed_kmh, heading, recorded_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id, tenant_id, vehicle_id, trip_id, lat, lng, speed_kmh, heading, recorded_at, expires_at`,
    [
      input.tenantId,
      input.vehicleId,
      input.tripId ?? null,
      input.actorUserId,
      input.lat,
      input.lng,
      input.speedKmh ?? null,
      input.heading ?? null,
      recordedAt.toISOString(),
    ],
  );
  const row = res.rows[0]!;
  return {
    ...row,
    recorded_at: row.recorded_at.toISOString(),
    expires_at: row.expires_at.toISOString(),
  };
}

export async function listVehicleLocations(
  tx: Tx,
  tenantId: string,
  vehicleId: string,
  limit: number,
  rawCursor: string | null,
) {
  const vehicle = await tx.query(`SELECT 1 FROM vehicles WHERE tenant_id = $1 AND id = $2`, [tenantId, vehicleId]);
  if (!vehicle.rows[0]) throw notFound("Vehicle not found");
  const out = await pageQuery<{
    id: string;
    tenant_id: string;
    vehicle_id: string;
    trip_id: string | null;
    lat: number;
    lng: number;
    speed_kmh: number | null;
    heading: number | null;
    recorded_at: Date;
    expires_at: Date;
  }>(
    tx,
    `SELECT id, tenant_id, vehicle_id, trip_id, lat, lng, speed_kmh, heading, recorded_at, expires_at
       FROM vehicle_locations
      WHERE tenant_id = $1 AND vehicle_id = $2`,
    [tenantId, vehicleId],
    { name: "vehicle_locations", expr: "q.recorded_at", type: "timestamptz", dir: "desc" },
    { limit, rawCursor },
  );
  return {
    locations: out.rows.map((r) => ({
      ...r,
      recorded_at: r.recorded_at.toISOString(),
      expires_at: r.expires_at.toISOString(),
    })),
    page: out.page,
  };
}
