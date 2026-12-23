import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppPool } from "../../db/pool.js";
import { hasPermission, requirePermission } from "../../modules/rbac/authorize.js";
import {
  listLatestVehicleLocations,
  listRouteRiders,
  listRouteStops,
  listVehicleAssignments,
  parseFleetListQuery,
  parseLatestLocationsQuery,
} from "../../modules/transport/fleetReads.js";
import {
  addRouteStop,
  archiveRoute,
  assignDriver,
  assignLearnerTransport,

  createRoute,
  createVehicle,
  getLearnerTransport,
  listRoutes,
  listVehicleLocations,
  listVehicles,
  recordVehicleLocation,
  startTrip,
  unassignLearnerTransport,
  updateRoute,
} from "../../modules/transport/transport.js";
import { finishTrip, recordTripStarted } from "../../modules/transport/operations.js";
import { assertUuid, inTenant, pageFrom } from "../routeKit.js";
import { parseOrThrow } from "../validation.js";

const VehicleBody = z.strictObject({
  plate_number: z.string().min(1).max(40),
  make_model: z.string().max(120).nullable().optional(),
  capacity: z.number().int().positive().nullable().optional(),
});

const RouteBody = z.strictObject({
  name: z.string().min(1).max(120),
  description: z.string().max(1000).optional(),
});

/** A route's new name and/or description; at least one. */
const RoutePatchBody = z
  .strictObject({
    name: z.string().min(1).max(120).optional(),
    description: z.string().max(1000).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: "at least one field" });

/** Request bodies by OpenAPI operation key, compared with the spec by test/openapi.global.contract.test.ts (REQ-19). */
export const TRANSPORT_ROUTE_REQUEST_SCHEMAS = {
  "PATCH /v1/tenants/{tenantId}/transport-routes/{routeId}": RoutePatchBody,
} as const;

const StopBody = z.strictObject({
  name: z.string().min(1).max(120),
  sequence: z.number().int().min(1),
  lat: z.number().min(-90).max(90).nullable().optional(),
  lng: z.number().min(-180).max(180).nullable().optional(),
  fare_band_id: z.guid().nullable().optional(),
});

const AssignmentBody = z.strictObject({
  driver_user_id: z.guid(),
  route_id: z.guid().nullable().optional(),
});

const LearnerTransportBody = z.strictObject({
  learner_id: z.guid(),
  route_id: z.guid(),
  stop_id: z.guid().nullable().optional(),
  trip: z.enum(["two_way", "one_way"]).optional(),
});

const TripStartBody = z.strictObject({
  vehicle_id: z.guid(),
  driver_user_id: z.guid(),
  route_id: z.guid().nullable().optional(),
  direction: z.enum(["to_school", "from_school"]).optional(),
});

const LocationBody = z.strictObject({
  trip_id: z.guid().nullable().optional(),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  speed_kmh: z.number().min(0).max(250).nullable().optional(),
  heading: z.number().min(0).max(360).nullable().optional(),
  recorded_at: z.string().datetime().nullable().optional(),
});

const P = "/v1/tenants/:tenantId";

export async function registerTransportRoutes(app: FastifyInstance, pool: AppPool): Promise<void> {
  app.post(`${P}/vehicles`, async (request, reply) => {
    const params = request.params as { tenantId: string };
    const body = parseOrThrow(VehicleBody, request.body, "plate_number is required");
    const vehicle = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.transport.write", { ip, deferAudit: true });
      return createVehicle(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, ...body });
    });
    return reply.status(201).send({ vehicle });
  });

  app.get(`${P}/vehicles`, async (request) => {
    const params = request.params as { tenantId: string };
    const page = pageFrom(request);
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.transport.read", { ip, deferAudit: true });
      return listVehicles(tx, params.tenantId, page.limit, page.rawCursor);
    });
  });

  app.post(`${P}/transport-routes`, async (request, reply) => {
    const params = request.params as { tenantId: string };
    const body = parseOrThrow(RouteBody, request.body, "name is required");
    const route = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.transport.write", { ip, deferAudit: true });
      return createRoute(tx, { tenantId: params.tenantId, actorUserId: auth.user.id, ...body });
    });
    return reply.status(201).send({ route });
  });

  app.get(`${P}/transport-routes`, async (request) => {
    const params = request.params as { tenantId: string };
    const page = pageFrom(request);
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.transport.read", { ip, deferAudit: true });
      return listRoutes(tx, params.tenantId, page.limit, page.rawCursor);
    });
  });

  // Rename a route or change its description. The office only. The permission is checked before the path id and the body are read, so a
  // refused caller never learns a 400.
  app.patch(`${P}/transport-routes/:routeId`, async (request) => {
    const params = request.params as { tenantId: string; routeId: string };
    const route = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.transport.write", { ip, deferAudit: true });
      assertUuid(params.routeId, "routeId");
      const body = parseOrThrow(RoutePatchBody, request.body, "name or description is required");
      return updateRoute(tx, { tenantId: params.tenantId, routeId: params.routeId, actorUserId: auth.user.id, ...body });
    });
    return { route };
  });

  // Archive a route (there is no delete and no restore). Refused while a learner rides it or a trip on it is under way; its buses keep
  // their drivers with no route, its stops are switched off. Archiving an archived route answers it unchanged. The office only.
  app.post(`${P}/transport-routes/:routeId/archive`, async (request) => {
    const params = request.params as { tenantId: string; routeId: string };
    const route = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.transport.write", { ip, deferAudit: true });
      assertUuid(params.routeId, "routeId");
      return archiveRoute(tx, { tenantId: params.tenantId, routeId: params.routeId, actorUserId: auth.user.id });
    });
    return { route };
  });

  app.post(`${P}/transport-routes/:routeId/stops`, async (request, reply) => {
    const params = request.params as { tenantId: string; routeId: string };
    assertUuid(params.routeId, "routeId");
    const body = parseOrThrow(StopBody, request.body, "name and sequence are required");
    const stop = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.transport.write", { ip, deferAudit: true });
      return addRouteStop(tx, {
        tenantId: params.tenantId,
        routeId: params.routeId,
        actorUserId: auth.user.id,
        ...body,
      });
    });
    return reply.status(201).send({ stop });
  });

  // W2.5 (docs/FLEET-READS.md). A route's stops: the office (transport.read), or a driver for the route of their own vehicle or trip.
  // The permission is checked before the path id and the query are read, so a refused caller never learns a 400.
  app.get(`${P}/transport-routes/:routeId/stops`, async (request) => {
    const params = request.params as { tenantId: string; routeId: string };
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      const office = await hasPermission(tx, auth.authz, "resource.transport.read");
      if (!office) await requirePermission(tx, auth.authz, "resource.transport.drive", { ip, deferAudit: true });
      assertUuid(params.routeId, "routeId");
      const page = parseFleetListQuery(request.query);
      return listRouteStops(tx, {
        tenantId: params.tenantId,
        routeId: params.routeId,
        reader: office ? { mode: "office" } : { mode: "driver", userId: auth.user.id },
        page,
      });
    });
  });

  // The learners on a route (ids only; a name needs the People area). The office only.
  app.get(`${P}/transport-routes/:routeId/riders`, async (request) => {
    const params = request.params as { tenantId: string; routeId: string };
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.transport.read", { ip, deferAudit: true });
      assertUuid(params.routeId, "routeId");
      const page = parseFleetListQuery(request.query);
      return listRouteRiders(tx, { tenantId: params.tenantId, routeId: params.routeId, page });
    });
  });

  // Who drives which vehicle: the current assignment of each vehicle. The office only; a driver reads their own at /driver/assignments.
  app.get(`${P}/vehicle-assignments`, async (request) => {
    const params = request.params as { tenantId: string };
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.transport.read", { ip, deferAudit: true });
      const page = parseFleetListQuery(request.query);
      return listVehicleAssignments(tx, { tenantId: params.tenantId, page });
    });
  });

  // The latest known position of every active vehicle, in one read (FIG-1875). Same holders as GET /vehicles/{vehicleId}/locations.
  app.get(`${P}/vehicle-locations/latest`, async (request) => {
    const params = request.params as { tenantId: string };
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.transport.read", { ip, deferAudit: true });
      const { page, since } = parseLatestLocationsQuery(request.query);
      return listLatestVehicleLocations(tx, { tenantId: params.tenantId, since, page });
    });
  });

  app.post(`${P}/vehicles/:vehicleId/assignments`, async (request, reply) => {
    const params = request.params as { tenantId: string; vehicleId: string };
    assertUuid(params.vehicleId, "vehicleId");
    const body = parseOrThrow(AssignmentBody, request.body, "driver_user_id is required");
    await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.transport.write", { ip, deferAudit: true });
      await assignDriver(tx, {
        tenantId: params.tenantId,
        vehicleId: params.vehicleId,
        driverUserId: body.driver_user_id,
        routeId: body.route_id,
        actorUserId: auth.user.id,
      });
    });
    return reply.status(204).send();
  });

  app.put(`${P}/learner-transport`, async (request, reply) => {
    const params = request.params as { tenantId: string };
    const body = parseOrThrow(LearnerTransportBody, request.body, "learner_id and route_id are required");
    const assignment = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.transport.write", { ip, deferAudit: true });
      return assignLearnerTransport(tx, {
        tenantId: params.tenantId,
        learnerId: body.learner_id,
        routeId: body.route_id,
        stopId: body.stop_id,
        trip: body.trip,
        actorUserId: auth.user.id,
      });
    });
    return reply.status(200).send({ assignment });
  });

  // The bus one learner rides now (the record the PUT above answers), or null: what Manage learner needs to show the learner's bus and to
  // know whether there is anything to take off. The office only. The permission is checked before the path id is read, so a refused caller
  // never learns a 400.
  app.get(`${P}/learner-transport/:learnerId`, async (request) => {
    const params = request.params as { tenantId: string; learnerId: string };
    const assignment = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.transport.read", { ip, deferAudit: true });
      assertUuid(params.learnerId, "learnerId");
      return getLearnerTransport(tx, { tenantId: params.tenantId, learnerId: params.learnerId });
    });
    return { assignment };
  });

  // Takes a learner off the bus ("Doesn't take the bus" in Manage learner). 204 whether or not the learner was on one (idempotent; only a
  // real removal is audited), 404 for a learner who is not in this school.
  app.delete(`${P}/learner-transport/:learnerId`, async (request, reply) => {
    const params = request.params as { tenantId: string; learnerId: string };
    await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.transport.write", { ip, deferAudit: true });
      assertUuid(params.learnerId, "learnerId");
      await unassignLearnerTransport(tx, { tenantId: params.tenantId, learnerId: params.learnerId, actorUserId: auth.user.id });
    });
    return reply.status(204).send();
  });

  app.post(`${P}/trips`, async (request, reply) => {
    const params = request.params as { tenantId: string };
    const body = parseOrThrow(TripStartBody, request.body, "vehicle_id and driver_user_id are required");
    const trip = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.transport.write", { ip, deferAudit: true });
      const started = await startTrip(tx, {
        tenantId: params.tenantId,
        vehicleId: body.vehicle_id,
        driverUserId: body.driver_user_id,
        routeId: body.route_id,
        direction: body.direction,
        actorUserId: auth.user.id,
      });
      await recordTripStarted(tx, params.tenantId, started.id, auth.user.id);
      return started;
    });
    return reply.status(201).send({ trip });
  });

  app.post(`${P}/trips/:tripId/complete`, async (request, reply) => {
    const params = request.params as { tenantId: string; tripId: string };
    assertUuid(params.tripId, "tripId");
    await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.transport.write", { ip, deferAudit: true });
      await finishTrip(tx, { tenantId: params.tenantId, tripId: params.tripId, actor: { userId: auth.user.id, mode: "admin" } });
    });
    return reply.status(204).send();
  });

  app.post(`${P}/vehicles/:vehicleId/locations`, async (request, reply) => {
    const params = request.params as { tenantId: string; vehicleId: string };
    assertUuid(params.vehicleId, "vehicleId");
    const body = parseOrThrow(LocationBody, request.body, "lat and lng are required");
    const location = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.transport.write", { ip, deferAudit: true });
      return recordVehicleLocation(tx, {
        tenantId: params.tenantId,
        vehicleId: params.vehicleId,
        tripId: body.trip_id,
        lat: body.lat,
        lng: body.lng,
        speedKmh: body.speed_kmh,
        heading: body.heading,
        recordedAt: body.recorded_at,
        actorUserId: auth.user.id,
      });
    });
    return reply.status(201).send({ location });
  });

  app.get(`${P}/vehicles/:vehicleId/locations`, async (request) => {
    const params = request.params as { tenantId: string; vehicleId: string };
    assertUuid(params.vehicleId, "vehicleId");
    const page = pageFrom(request);
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "resource.transport.read", { ip, deferAudit: true });
      return listVehicleLocations(tx, params.tenantId, params.vehicleId, page.limit, page.rawCursor ? String(page.rawCursor) : null);
    });
  });
}
