import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/modules/identity/password.js";
import { createTestApp, type FixtureIds } from "./support.js";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";

/**
 * Renaming and archiving a bus route: `PATCH /v1/tenants/{t}/transport-routes/{routeId}` and `POST .../transport-routes/{routeId}/archive`.
 * There was no way to change or remove a route. These tests pin what the two calls do (the route changes or leaves every list, its buses
 * lose it, its stops stop counting for a fare band, a learner who has left is taken off it), what they refuse (a route someone still
 * rides, a bus on a trip on it, a name in use, another school's route), what can no longer happen to an archived route, who may call
 * them, and the shape the OpenAPI document promises. Nothing is deleted.
 */

type Json = Record<string, any>;
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
const PASSWORD = "correct-horse-battery";
const spec = loadSpec();
const PATCH_PATH = "/v1/tenants/{tenantId}/transport-routes/{routeId}";
const ARCHIVE_PATH = "/v1/tenants/{tenantId}/transport-routes/{routeId}/archive";

describe("renaming and archiving a bus route", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: FixtureIds;
  let admin: string;
  let teacher: string;
  let adminB: string;
  let driver: string;
  let driverUserId: string;
  let seq = 0;
  const A = () => ids.tenantA;
  const owner = async <T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = []) => (await ctx.pool.query<T>(sql, params)).rows;
  const send = (method: Method, url: string, payload?: unknown, token: string | null = admin, tenant = A()) =>
    ctx.app.inject({
      method,
      url,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "x-tenant-id": tenant },
      ...(payload === undefined ? {} : { payload: payload as Json }),
    });
  const tapi = (method: Method, path: string, payload?: unknown, token: string | null = admin, tenant = A()) => send(method, `/v1/tenants/${tenant}${path}`, payload, token, tenant);
  const fapi = (method: Method, path: string, payload?: unknown, token = admin, tenant = A()) => send(method, `/v1/tenants/${tenant}/finance${path}`, payload, token, tenant);
  const ok = async (res: Promise<{ statusCode: number; body: string; json: () => any }>, status = 200) => {
    const r = await res;
    expect(r.statusCode, r.body).toBe(status);
    return r.json() as Json;
  };

  const patch = (routeId: string, body: unknown, token: string | null = admin, tenant = A()) => tapi("PATCH", `/transport-routes/${routeId}`, body, token, tenant);
  const archive = (routeId: string, token: string | null = admin, tenant = A()) => tapi("POST", `/transport-routes/${routeId}/archive`, undefined, token, tenant);
  const listed = async (token = admin, tenant = A()) => (await ok(tapi("GET", "/transport-routes?limit=200", undefined, token, tenant))).routes.map((r: Json) => r.id as string);
  const row = async (routeId: string) => (await owner<Json>(`SELECT name, description, active FROM transport_routes WHERE id = $1`, [routeId]))[0]!;
  const events = (kind: string, routeId: string) =>
    owner<Json>(`SELECT actor_user_id, detail FROM security_audit_events WHERE event_type = $1 AND detail->>'routeId' = $2 ORDER BY occurred_at, id`, [kind, routeId]);
  const conforms = (method: string, path: string, status: number, body: unknown) => {
    const schema = responseSchema(spec, method, path, status);
    expect(typeof schema, `${method} ${status}`).toBe("object");
    expect(validate(spec, schema, body), `${method} ${status}`).toEqual([]);
  };

  async function learner(tag: string, o: { tenant?: string } = {}) {
    seq++;
    return (
      await owner<{ id: string }>(
        `INSERT INTO learners (tenant_id, admission_no, full_name, gender, boarding, new_admission) VALUES ($1, $2, $3, 'female', false, false) RETURNING id`,
        [o.tenant ?? A(), `RA${seq}${randomUUID().slice(0, 4)}-${tag}`, `Learner ${tag}`],
      )
    )[0]!.id;
  }
  const leave = (learnerId: string) => owner(`UPDATE learners SET active = false, archived_at = now() WHERE id = $1`, [learnerId]);
  /** A route with named stops (a stop may take a fare band). */
  async function route(stops: Array<{ name: string; band?: string }> = [{ name: "Stop 1" }], o: { tenant?: string; token?: string; name?: string } = {}) {
    seq++;
    const tenant = o.tenant ?? A();
    const token = o.token ?? admin;
    const r = (await ok(tapi("POST", "/transport-routes", { name: o.name ?? `RA route ${seq}${randomUUID().slice(0, 4)}`, description: "Via the bypass" }, token, tenant), 201)).route;
    const out = await ok(tapi("PUT", `/transport-routes/${r.id}/stops`, { stops: stops.map((x, i) => ({ name: x.name, lat: -1.2 - i / 100, lng: 36.8 + i / 100, ...(x.band ? { fare_band_id: x.band } : {}) })) }, token, tenant));
    return { id: r.id as string, name: r.name as string, stops: out.stops.map((x: Json) => x.id as string) as string[] };
  }
  const ride = (learnerId: string, routeId: string, stopId: string | null, token = admin, tenant = A()) =>
    tapi("PUT", "/learner-transport", { learner_id: learnerId, route_id: routeId, stop_id: stopId }, token, tenant);
  async function vehicle(capacity?: number) {
    const plate = `RA${randomUUID().slice(0, 6).toUpperCase()}`;
    return (await ok(tapi("POST", "/vehicles", { plate_number: plate, ...(capacity ? { capacity } : {}) }), 201)).vehicle.id as string;
  }
  const assign = (vehicleId: string, routeId: string | null) => tapi("POST", `/vehicles/${vehicleId}/assignments`, { driver_user_id: driverUserId, route_id: routeId });
  const assignmentOf = async (vehicleId: string) =>
    (await owner<Json>(`SELECT driver_user_id, route_id FROM vehicle_assignments WHERE vehicle_id = $1 AND active`, [vehicleId]))[0] ?? null;

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    const login = async (body: Json) => {
      const res = await ctx.app.inject({ method: "POST", url: body.email ? "/v1/auth/login/email" : "/v1/auth/login/login-id", payload: body });
      expect(res.statusCode, res.body).toBe(200);
      return res.json().token as string;
    };
    admin = await login({ email: "admin-a@example.com", password: PASSWORD });
    teacher = await login({ tenantId: A(), loginId: "TC-0001", password: PASSWORD });
    const hash = await hashPassword(PASSWORD);
    const member = async (email: string, tenant: string, role: string, loginId: string) => {
      const uid = (await owner<{ id: string }>(`INSERT INTO users (email, password_hash, full_name, status) VALUES ($1, $2, $3, 'active') RETURNING id`, [email, hash, `RA ${role}`]))[0]!.id;
      await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, $3, $4)`, [uid, tenant, role, loginId]);
      return { uid, token: await login({ email, password: PASSWORD }) };
    };
    const tag = randomUUID().slice(0, 6);
    adminB = (await member(`ra-admin-b-${tag}@example.com`, ids.tenantB, "school_admin", "AD-7901")).token;
    const d = await member(`ra-driver-a-${tag}@example.com`, A(), "driver", "DR-7901");
    driver = d.token;
    driverUserId = d.uid;
  }, 180_000);
  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  describe("PATCH: rename a route or change its description", () => {
    it("changes the name and the description, answers the route in the documented shape, and audits which fields changed", async () => {
      const r = await route();
      const res = await patch(r.id, { name: `  ${r.name} (new)  `, description: "Via Thika Road" });
      expect(res.statusCode, res.body).toBe(200);
      conforms("PATCH", PATCH_PATH, 200, res.json());
      expect(res.json().route).toMatchObject({ id: r.id, tenant_id: A(), name: `${r.name} (new)`, description: "Via Thika Road", active: true });
      expect(await row(r.id)).toEqual({ name: `${r.name} (new)`, description: "Via Thika Road", active: true });
      expect((await ok(tapi("GET", "/transport-routes?limit=200"))).routes.find((x: Json) => x.id === r.id).name).toBe(`${r.name} (new)`);

      const ev = await events("transport.route.updated", r.id);
      expect(ev).toHaveLength(1);
      expect(ev[0]!.actor_user_id).toBe(ids.adminA);
      // ids and field names only, never the text
      expect(ev[0]!.detail).toEqual({ routeId: r.id, fields: ["name", "description"] });

      // one field at a time; an empty description clears it
      expect((await ok(patch(r.id, { description: "" }))).route.description).toBe("");
      expect((await events("transport.route.updated", r.id)).at(-1)!.detail).toEqual({ routeId: r.id, fields: ["description"] });
    });

    it("keeps riders, stops and buses on the route", async () => {
      const r = await route([{ name: "Gate" }, { name: "Junction" }]);
      const kid = await learner("rider");
      await ok(ride(kid, r.id, r.stops[1]!));
      const v = await vehicle();
      expect((await assign(v, r.id)).statusCode).toBe(204);
      await ok(patch(r.id, { name: `${r.name} renamed` }));
      expect((await ok(tapi("GET", `/transport-routes/${r.id}/riders`))).riders.map((x: Json) => x.learner_id)).toEqual([kid]);
      expect((await ok(tapi("GET", `/transport-routes/${r.id}/stops`))).stops.map((x: Json) => x.id)).toEqual(r.stops);
      expect(await assignmentOf(v)).toMatchObject({ route_id: r.id });
    });

    it("answers a change that changes nothing with the route as it is, and audits nothing", async () => {
      const r = await route();
      const same = await ok(patch(r.id, { name: ` ${r.name} `, description: "Via the bypass" }));
      expect(same.route).toMatchObject({ id: r.id, name: r.name, description: "Via the bypass" });
      expect(await events("transport.route.updated", r.id)).toEqual([]);
    });

    it("lets a route change only the case of its own name", async () => {
      const r = await route();
      expect((await ok(patch(r.id, { name: r.name.toUpperCase() }))).route.name).toBe(r.name.toUpperCase());
    });

    it("refuses a name another route has (409), saying so when that route is archived; adding a route with it is refused the same way", async () => {
      const taken = await route();
      const gone = await route([{ name: "Stop" }]);
      await ok(archive(gone.id));
      const r = await route();

      const clash = await patch(r.id, { name: ` ${taken.name.toLowerCase()} ` });
      expect(clash.statusCode, clash.body).toBe(409);
      expect(clash.json().error.message).toBe("A route with this name already exists");

      const archivedClash = await patch(r.id, { name: gone.name });
      expect(archivedClash.statusCode, archivedClash.body).toBe(409);
      expect(archivedClash.json().error.message).toBe("An archived route already has this name: choose another name");

      const add = await tapi("POST", "/transport-routes", { name: gone.name });
      expect(add.statusCode, add.body).toBe(409);
      expect(add.json().error.message).toBe("An archived route already has this name: choose another name");
      expect((await tapi("POST", "/transport-routes", { name: taken.name })).json().error.message).toBe("A route with this name already exists");

      expect((await row(r.id)).name).toBe(r.name);
      expect(await events("transport.route.updated", r.id)).toEqual([]);
    });

    it("refuses a blank name, an empty body, an unknown field and a too long name (400), and changes nothing", async () => {
      const r = await route();
      for (const body of [{ name: "   " }, {}, { name: "x", active: false }, { name: "x".repeat(121) }, { description: "x".repeat(1001) }]) {
        const res = await patch(r.id, body);
        expect(res.statusCode, JSON.stringify(body)).toBe(400);
      }
      expect(await row(r.id)).toMatchObject({ name: r.name, active: true });
    });

    it("answers an archived route, an unknown route and another school's route as not found, and a malformed id as 400", async () => {
      const gone = await route();
      await ok(archive(gone.id));
      expect((await patch(gone.id, { name: "Back again" })).statusCode).toBe(404);
      expect((await row(gone.id)).name).toBe(gone.name);
      expect((await patch(randomUUID(), { name: "Nowhere" })).statusCode).toBe(404);
      const b = await route([{ name: "B stop" }], { tenant: ids.tenantB, token: adminB });
      expect((await patch(b.id, { name: "Hijacked" })).statusCode).toBe(404);
      expect((await row(b.id)).name).toBe(b.name);
      expect((await patch("not-a-uuid", { name: "x" })).statusCode).toBe(400);
      // school B's administrator naming school A is refused outright
      expect((await patch(b.id, { name: "x" }, adminB, A())).statusCode).toBe(403);
    });
  });

  describe("POST archive: archive a route", () => {
    it("takes the route out of the list, keeps the row, answers it in the documented shape and audits once", async () => {
      const r = await route([{ name: "Gate" }, { name: "Junction" }]);
      const res = await archive(r.id);
      expect(res.statusCode, res.body).toBe(200);
      conforms("POST", ARCHIVE_PATH, 200, res.json());
      expect(res.json().route).toMatchObject({ id: r.id, name: r.name, active: false });
      expect(await row(r.id)).toMatchObject({ name: r.name, active: false });
      expect(await listed()).not.toContain(r.id);

      const ev = await events("transport.route.archived", r.id);
      expect(ev).toHaveLength(1);
      expect(ev[0]!.actor_user_id).toBe(ids.adminA);
      expect(ev[0]!.detail).toEqual({ routeId: r.id, vehicleIds: [], stopCount: 2, departedRiderCount: 0 });

      // idempotent: a second call answers the archived route and audits nothing more
      const again = await archive(r.id);
      expect(again.statusCode, again.body).toBe(200);
      expect(again.json().route.active).toBe(false);
      expect(await events("transport.route.archived", r.id)).toHaveLength(1);
    });

    it("is refused while a learner of the school rides the route (409, with how many), and nothing changes", async () => {
      const r = await route([{ name: "Gate" }]);
      const one = await learner("one");
      const two = await learner("two");
      await ok(ride(one, r.id, r.stops[0]!));
      await ok(ride(two, r.id, null));
      const v = await vehicle();
      expect((await assign(v, r.id)).statusCode).toBe(204);

      const res = await archive(r.id);
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().error.message).toBe("2 learners still ride this route: move them to another route or take them off the bus first");
      expect(await row(r.id)).toMatchObject({ active: true });
      expect(await assignmentOf(v)).toMatchObject({ route_id: r.id });
      expect((await owner(`SELECT 1 FROM route_stops WHERE route_id = $1 AND active`, [r.id])).length).toBe(1);
      expect(await events("transport.route.archived", r.id)).toEqual([]);

      // one off the bus: still refused, in the singular
      expect((await tapi("DELETE", `/learner-transport/${one}`)).statusCode).toBe(204);
      expect((await archive(r.id)).json().error.message).toBe("1 learner still rides this route: move them to another route or take them off the bus first");
      // the other moved to another route: now it can go
      const other = await route([{ name: "Other gate" }]);
      await ok(ride(two, other.id, other.stops[0]!));
      expect((await archive(r.id)).statusCode).toBe(200);
      expect((await ok(tapi("GET", `/learner-transport/${two}`))).assignment).toMatchObject({ route_id: other.id });
    });

    it("is refused while a bus is on a trip on the route, and allowed once the trip has ended", async () => {
      const r = await route();
      const v = await vehicle();
      expect((await assign(v, r.id)).statusCode).toBe(204);
      const trip = (await ok(tapi("POST", "/trips", { vehicle_id: v, driver_user_id: driverUserId, route_id: r.id }), 201)).trip.id as string;

      const res = await archive(r.id);
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().error.message).toBe("A bus is on a trip on this route right now: archive the route after the trip ends");
      expect(await row(r.id)).toMatchObject({ active: true });

      expect((await tapi("POST", `/trips/${trip}/complete`)).statusCode).toBe(204);
      expect((await archive(r.id)).statusCode).toBe(200);
      // the finished trip still names the route
      expect((await owner<Json>(`SELECT route_id FROM trips WHERE id = $1`, [trip]))[0]!.route_id).toBe(r.id);
    });

    it("takes off a learner who has left the school, audited as a removal from the bus, and leaves other routes' riders alone", async () => {
      const r = await route([{ name: "Gate" }, { name: "Junction" }]);
      const other = await route([{ name: "Other" }]);
      const left = await learner("left");
      const stays = await learner("stays");
      await ok(ride(left, r.id, r.stops[1]!));
      await ok(ride(stays, other.id, other.stops[0]!));
      await leave(left);

      expect((await archive(r.id)).statusCode).toBe(200);
      expect(await owner(`SELECT 1 FROM learner_transport WHERE learner_id = $1`, [left])).toEqual([]);
      expect(await owner(`SELECT route_id FROM learner_transport WHERE learner_id = $1`, [stays])).toEqual([{ route_id: other.id }]);
      expect(
        await owner<Json>(`SELECT detail FROM security_audit_events WHERE event_type = 'transport.learner.unassigned' AND detail->>'learnerId' = $1`, [left]),
      ).toEqual([{ detail: { learnerId: left, routeId: r.id, stopId: r.stops[1], trip: "two_way" } }]);
      expect((await events("transport.route.archived", r.id))[0]!.detail).toMatchObject({ departedRiderCount: 1 });
    });

    it("leaves a bus on the route with its driver and no route, and a bus on another route as it was", async () => {
      const r = await route();
      const other = await route();
      const v1 = await vehicle();
      const v2 = await vehicle();
      const v3 = await vehicle();
      expect((await assign(v1, r.id)).statusCode).toBe(204);
      expect((await assign(v2, r.id)).statusCode).toBe(204);
      expect((await assign(v3, other.id)).statusCode).toBe(204);

      expect((await archive(r.id)).statusCode).toBe(200);
      expect(await assignmentOf(v1)).toEqual({ driver_user_id: driverUserId, route_id: null });
      expect(await assignmentOf(v2)).toEqual({ driver_user_id: driverUserId, route_id: null });
      expect(await assignmentOf(v3)).toEqual({ driver_user_id: driverUserId, route_id: other.id });
      const assignments = (await ok(tapi("GET", "/vehicle-assignments?limit=200"))).assignments as Json[];
      expect(assignments.find((a) => a.vehicle_id === v1)).toMatchObject({ route_id: null, route_name: null });
      expect((await events("transport.route.archived", r.id))[0]!.detail.vehicleIds).toEqual([v1, v2].sort());
      // what the confirmation says: the driver cannot start a trip until the bus has another route
      const start = await tapi("POST", "/driver/trips", { vehicle_id: v1, direction: "to_school" }, driver);
      expect(start.statusCode, start.body).toBe(400);
      expect(start.json().error.message).toMatch(/assign a route before starting a trip/);
      expect((await assign(v1, other.id)).statusCode).toBe(204);
      const trip = (await ok(tapi("POST", "/driver/trips", { vehicle_id: v1, direction: "to_school" }, driver), 201)).trip;
      expect(trip.route_id).toBe(other.id);
      expect((await tapi("POST", `/trips/${trip.id}/complete`)).statusCode).toBe(204);
    });

    it("switches the route's stops off, so a fare band they were in can be switched off; the office can still read them", async () => {
      const band = (await ok(fapi("POST", "/transport/fare-bands", { name: `RA zone ${randomUUID().slice(0, 6)}`, areas: "", two_way_minor: 350_000 }), 201)).fare_band.id as string;
      const r = await route([{ name: "Zone stop", band }, { name: "Zone stop 2", band }]);
      expect((await fapi("PATCH", `/transport/fare-bands/${band}`, { active: false })).statusCode).toBe(409);

      expect((await archive(r.id)).statusCode).toBe(200);
      expect((await owner(`SELECT 1 FROM route_stops WHERE route_id = $1 AND active`, [r.id])).length).toBe(0);
      expect((await ok(fapi("PATCH", `/transport/fare-bands/${band}`, { active: false }))).fare_band).toMatchObject({ active: false, stop_count: 0 });
      // history: a finished trip's replay still reads the stops of an archived route
      expect((await ok(tapi("GET", `/transport-routes/${r.id}/stops`))).stops.map((s: Json) => s.id)).toEqual(r.stops);
    });

    it("an archived route takes no rider, stop, bus, trip or change", async () => {
      const r = await route();
      await ok(archive(r.id));
      const kid = await learner("late");
      const v = await vehicle();
      expect((await ride(kid, r.id, null)).statusCode).toBe(404);
      expect((await tapi("POST", `/transport-routes/${r.id}/stops`, { name: "New", sequence: 9 })).statusCode).toBe(404);
      expect((await tapi("PUT", `/transport-routes/${r.id}/stops`, { stops: [{ name: "Again", lat: -1.2, lng: 36.8 }] })).statusCode).toBe(404);
      expect((await owner(`SELECT 1 FROM route_stops WHERE route_id = $1 AND active`, [r.id])).length).toBe(0);
      expect((await assign(v, r.id)).statusCode).toBe(404);
      expect((await assign(v, null)).statusCode).toBe(204);
      expect((await tapi("POST", "/trips", { vehicle_id: v, driver_user_id: driverUserId, route_id: r.id })).statusCode).toBe(404);
      expect((await patch(r.id, { description: "x" })).statusCode).toBe(404);
    });

    it("answers an unknown route and another school's route as not found and a malformed id as 400, and never touches school B", async () => {
      const b = await route([{ name: "B stop" }], { tenant: ids.tenantB, token: adminB });
      expect((await archive(randomUUID())).statusCode).toBe(404);
      expect((await archive(b.id)).statusCode).toBe(404);
      expect((await archive("not-a-uuid")).statusCode).toBe(400);
      expect((await archive(b.id, adminB, A())).statusCode).toBe(403);
      expect(await row(b.id)).toMatchObject({ active: true });
      // school B's own administrator archives their own route
      expect((await archive(b.id, adminB, ids.tenantB)).statusCode).toBe(200);
      expect(await listed(adminB, ids.tenantB)).not.toContain(b.id);
    });
  });

  it("both are for the transport office only: a teacher, a driver and a caller with no sign-in are refused, whatever the id, and nothing changes", async () => {
    const r = await route();
    for (const token of [teacher, driver]) {
      for (const id of [r.id, randomUUID(), "not-a-uuid"]) {
        const p = await patch(id, { name: "Refused" }, token);
        expect(p.statusCode, `PATCH ${id}: ${p.body}`).toBe(403);
        const a = await archive(id, token);
        expect(a.statusCode, `archive ${id}: ${a.body}`).toBe(403);
      }
      // a body the API would refuse is still a 403: the permission is checked first
      expect((await patch(r.id, {}, token)).statusCode).toBe(403);
    }
    expect((await patch(r.id, { name: "Refused" }, null)).statusCode).toBe(401);
    expect((await archive(r.id, null)).statusCode).toBe(401);
    expect(await row(r.id)).toMatchObject({ name: r.name, active: true });
    expect(await events("transport.route.updated", r.id)).toEqual([]);
    expect(await events("transport.route.archived", r.id)).toEqual([]);
  });

  it("the application role may change a route's name, description and active flag, and still cannot delete one", async () => {
    const q = async (sql: string) => (await owner<Json>(sql))[0]!;
    expect(
      await q(`SELECT has_table_privilege('figbloom_app', 'transport_routes', 'DELETE') AS del,
                      has_table_privilege('figbloom_app', 'transport_routes', 'TRUNCATE') AS trunc,
                      has_column_privilege('figbloom_app', 'transport_routes', 'name', 'UPDATE') AS name_col,
                      has_column_privilege('figbloom_app', 'transport_routes', 'description', 'UPDATE') AS desc_col,
                      has_column_privilege('figbloom_app', 'transport_routes', 'active', 'UPDATE') AS active_col,
                      has_column_privilege('figbloom_app', 'transport_routes', 'tenant_id', 'UPDATE') AS tenant_col`),
    ).toEqual({ del: false, trunc: false, name_col: true, desc_col: true, active_col: true, tenant_col: false });
  });
});
