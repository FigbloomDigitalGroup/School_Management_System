import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";
import { createTestApp, type FixtureIds } from "./support.js";

/**
 * Buses: the reads and the undo (W2.5, docs/FLEET-READS.md, migration 139), through the real figbloom_app login:
 *   1. a route's stops (the office, or a driver for the route of their own vehicle or trip),
 *   2. a route's riders (ids only, the office),
 *   3. who drives which vehicle (the office; a driver reads only their own at /driver/assignments),
 *   4. taking a child's "got off" or "not here" mark back while the trip is in progress.
 * Negative first inside each part (who is refused, what a bad request answers, what never crosses a school), then the data.
 */

type Ctx = Awaited<ReturnType<typeof createTestApp>>;
type Json = Record<string, any>;

const PASSWORD = "correct-horse-battery";
const spec = loadSpec();
const OP = "/v1/tenants/{tenantId}";

describe("buses: stops, riders, assignments and taking a mark back (W2.5)", () => {
  let ctx: Ctx;
  let ids: FixtureIds;
  const tok: Record<string, string> = {};
  const U: Record<string, string> = {}; // user ids
  const V: Record<string, string> = {}; // vehicles
  const R: Record<string, string> = {}; // routes
  const S: Record<string, string> = {}; // stops
  const L: Record<string, string> = {}; // learners
  const q = (sql: string, params: unknown[] = []) => ctx.pool.query(sql, params);
  const rows = async (sql: string, params: unknown[] = []): Promise<Json[]> => (await q(sql, params)).rows;
  const A = () => ids.tenantA;
  const B = () => ids.tenantB;

  const call = (method: "GET" | "POST" | "PUT", who: string | null, path: string, payload?: unknown, tenant: string = ids.tenantA) =>
    ctx.app.inject({
      method,
      url: `/v1/tenants/${tenant}${path}`,
      headers: { ...(who ? { authorization: `Bearer ${tok[who]}` } : {}), "x-tenant-id": tenant },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  const get = (who: string | null, path: string, tenant?: string) => call("GET", who, path, undefined, tenant);
  const post = (who: string | null, path: string, payload?: unknown, tenant?: string) => call("POST", who, path, payload, tenant);
  const conforms = (method: string, specPath: string, status: number, body: unknown) => {
    const schema = responseSchema(spec, method, specPath, status);
    expect(typeof schema, `${method} ${specPath} ${status}: ${String(schema)}`).toBe("object");
    const errs = validate(spec, schema as never, body);
    expect(errs, `${specPath} ${status}: ${errs.join("; ")}`).toEqual([]);
  };

  // ------------------------------------------------------------------------------------------------- the world
  async function member(name: string, role: string, loginId: string, tenant: string): Promise<string> {
    const userId = randomUUID();
    await q(`INSERT INTO users (id, email, password_hash, full_name, status) SELECT $1, NULL, password_hash, $2, 'active' FROM users WHERE id = $3`, [userId, name, ids.adminA]);
    await q(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, $3, $4)`, [userId, tenant, role, loginId]);
    return userId;
  }
  async function login(tenantId: string, loginId: string): Promise<string> {
    const res = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/login-id", payload: { tenantId, loginId, password: PASSWORD } });
    expect(res.statusCode, res.body).toBe(200);
    return res.json().token as string;
  }
  async function emailLogin(email: string): Promise<string> {
    const res = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/email", payload: { email, password: PASSWORD } });
    expect(res.statusCode, res.body).toBe(200);
    return res.json().token as string;
  }
  async function driver(key: string, loginId: string, tenant = A()): Promise<void> {
    U[key] = await member(`${key} Driver`, "driver", loginId, tenant);
    tok[key] = await login(tenant, loginId);
  }
  async function learner(tenant: string, admission: string, name: string): Promise<string> {
    return (await rows(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`, [tenant, admission, name]))[0]!.id as string;
  }
  async function make(path: string, payload: unknown, who = "admin", tenant = A()): Promise<Json> {
    const r = await post(who, path, payload, tenant);
    expect(r.statusCode, `${path} ${r.body}`).toBe(201);
    return r.json();
  }
  const vehicle = async (plate: string, tenant = A(), who = "admin") => (await make("/vehicles", { plate_number: plate, capacity: 40 }, who, tenant)).vehicle.id as string;
  const route = async (name: string, tenant = A(), who = "admin") => (await make("/transport-routes", { name }, who, tenant)).route.id as string;
  const stop = async (routeId: string, name: string, sequence: number, tenant = A(), who = "admin") =>
    (await make(`/transport-routes/${routeId}/stops`, { name, sequence, lat: -1.28 - sequence / 100, lng: 36.81 + sequence / 100 }, who, tenant)).stop.id as string;
  async function rider(learnerId: string, routeId: string, stopId: string | null, tenant = A(), who = "admin") {
    const r = await call("PUT", who, "/learner-transport", { learner_id: learnerId, route_id: routeId, ...(stopId ? { stop_id: stopId } : {}) }, tenant);
    expect(r.statusCode, r.body).toBe(200);
  }
  async function assign(vehicleId: string, driverUserId: string, routeId: string | null, tenant = A(), who = "admin") {
    const r = await post(who, `/vehicles/${vehicleId}/assignments`, { driver_user_id: driverUserId, ...(routeId ? { route_id: routeId } : {}) }, tenant);
    expect(r.statusCode, r.body).toBe(204);
  }
  async function linkGuardian(parentUser: string, learnerIds: string[]) {
    const g = (await rows(`INSERT INTO guardians (tenant_id, full_name, phone) VALUES ($1, 'Parent Fleet', '0700000000') RETURNING id`, [A()]))[0]!.id as string;
    for (const l of learnerIds) await q(`INSERT INTO guardian_links (tenant_id, guardian_id, learner_id, relationship) VALUES ($1, $2, $3, 'mother')`, [A(), g, l]);
    const inv = (await rows(
      `INSERT INTO guardian_invitations (tenant_id, guardian_id, learner_id, contact_method, contact_value, token_hash, status,
          contact_verification, created_at, expires_at, accepted_at, accepted_by)
       VALUES ($1,$2,$3,'email','p@example.com',$4,'accepted','token_and_contact_echo', now() - interval '1 hour', now() + interval '1 day', now(), $5) RETURNING id`,
      [A(), g, learnerIds[0], createHash("sha256").update(randomUUID()).digest("hex"), parentUser],
    ))[0]!.id as string;
    await q(`INSERT INTO guardian_accounts (tenant_id, guardian_id, user_id, invitation_id) VALUES ($1,$2,$3,$4)`, [A(), g, parentUser, inv]);
  }
  async function pageAll(who: string, path: string, key: string, limit: number, tenant?: string): Promise<{ items: Json[]; pages: number }> {
    const items: Json[] = [];
    let cursor: string | null = null;
    let pages = 0;
    for (;;) {
      const sep = path.includes("?") ? "&" : "?";
      const res = await get(who, `${path}${sep}limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`, tenant);
      expect(res.statusCode, res.body).toBe(200);
      pages++;
      items.push(...(res.json()[key] as Json[]));
      cursor = res.json().page.next_cursor as string | null;
      if (!cursor) return { items, pages };
      expect(pages).toBeLessThan(20);
    }
  }
  const errCode = (res: { json: () => Json }): string => res.json().error.code as string;

  /** Run fn on a figbloom_app connection with the given school and (optional) user, always rolled back. */
  async function asApp<T>(tenant: string, user: string | null, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await ctx.runtimePool.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenant]);
      if (user) await c.query(`SELECT set_config('app.user_id', $1, true)`, [user]);
      return await fn(c);
    } finally {
      await c.query("ROLLBACK").catch(() => undefined);
      c.release();
    }
  }
  /** Run one statement under a savepoint: the SQLSTATE it failed with, or undefined when it worked. */
  const code = async (c: pg.PoolClient, sql: string, params: unknown[] = []): Promise<string | undefined> => {
    await c.query("SAVEPOINT s");
    try {
      await c.query(sql, params);
      await c.query("RELEASE SAVEPOINT s");
      return undefined;
    } catch (err) {
      await c.query("ROLLBACK TO SAVEPOINT s");
      return (err as { code?: string }).code;
    }
  };

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    U.officer = await member("Olive Officer", "teacher", "TC-0002", A());
    await q(`INSERT INTO staff_area_grants (tenant_id, user_id, area) VALUES ($1, $2, 'transport')`, [A(), U.officer]);
    await member("Student One", "student", "ST-0001", A());
    U.adminB = await member("Admin B", "school_admin", "AD-0002", B());
    const delegate = randomUUID();
    await q(`INSERT INTO users (id, email, password_hash, full_name, status) SELECT $1, 'fleet-delegate@example.com', password_hash, 'Olu Delegate', 'active' FROM users WHERE id = $2`, [delegate, ids.adminA]);
    await q(`INSERT INTO organization_memberships (user_id, organization_id, role) VALUES ($1, $2, 'org_admin')`, [delegate, ids.orgA]);
    await q(
      `INSERT INTO org_admin_school_delegations (organization_id, tenant_id, delegate_user_id, permission_code, granted_by) VALUES ($1, $2, $3, 'area.transport', $4)`,
      [ids.orgA, A(), delegate, ids.orgAdmin],
    );
    tok.admin = await emailLogin("admin-a@example.com");
    tok.super = await emailLogin("super@example.com");
    tok.orgAdmin = await emailLogin("orgadmin@example.com");
    tok.delegate = await emailLogin("fleet-delegate@example.com");
    tok.officer = await login(A(), "TC-0002");
    tok.teacher = await login(A(), "TC-0001");
    tok.parent = await login(A(), "PT-0001");
    tok.student = await login(A(), "ST-0001");
    tok.adminB = await login(B(), "AD-0002");
    U.admin = ids.adminA;
    U.parent = ids.parentA;

    // drivers of school A: dNorth and dSouth (assigned, no trip), dNoRoute (a vehicle and no route), dGhost (a vehicle that goes
    // inactive), dFree (no vehicle), dMove (moves vehicle in the stops test), dU and dV (the undo world); and one of school B
    await driver("dNorth", "DR-0001");
    await driver("dSouth", "DR-0002");
    await driver("dU", "DR-0003");
    await driver("dV", "DR-0004");
    await driver("dFree", "DR-0005");
    await driver("dNoRoute", "DR-0006");
    await driver("dGhost", "DR-0007");
    await driver("dMove", "DR-0008");
    await driver("dB", "DR-0001", B());

    // ---- the fleet of school A
    V.north = await vehicle("KDA 100A");
    V.south = await vehicle("KDB 200B");
    V.noRoute = await vehicle("KDC 300C");
    V.ghost = await vehicle("KDD 400D");
    V.free = await vehicle("KDE 500E"); // never assigned
    V.u = await vehicle("KDU 600U");
    V.v = await vehicle("KDV 700V");
    V.move = await vehicle("KDM 800M");

    R.north = await route("North loop");
    R.south = await route("South loop");
    R.empty = await route("Empty route");
    R.long = await route("Long route");
    R.u = await route("Undo route");
    R.v = await route("Other undo route");
    R.move = await route("Move route");
    R.move2 = await route("Move route two");

    S.n1 = await stop(R.north, "North Gate", 1);
    S.n2 = await stop(R.north, "Market", 2);
    S.n3 = await stop(R.north, "Clinic", 3);
    S.s1 = await stop(R.south, "South Gate", 1);
    // the long route's stops are added out of order: the read must still put them in order of their sequence
    for (const seq of [3, 1, 5, 2, 4]) S[`l${seq}`] = await stop(R.long, `Long ${seq}`, seq);
    S.u1 = await stop(R.u, "Undo One", 1);
    S.u2 = await stop(R.u, "Undo Two", 2);
    S.v1 = await stop(R.v, "Other One", 1);
    S.m1 = await stop(R.move, "Move One", 1);
    S.m2 = await stop(R.move2, "Move Two", 1);

    for (const [k, name] of [["n1", "Nia North"], ["n2", "Noa North"], ["n3", "Nuru North"], ["n4", "Nala North"], ["s1", "Sana South"], ["a1", "Archie Archived"]] as const) {
      L[k] = await learner(A(), `W25-${k}`, name);
    }
    await rider(L.n2!, R.north!, S.n1!);
    await rider(L.n1!, R.north!, S.n2!);
    await rider(L.n3!, R.north!, S.n3!);
    await rider(L.n4!, R.north!, null);
    await rider(L.s1!, R.south!, S.s1!);
    await rider(L.a1!, R.north!, S.n1!);
    await q(`UPDATE learners SET active = false, archived_at = now() WHERE id = $1`, [L.a1]);

    await assign(V.north!, U.dNorth!, R.north!);
    await assign(V.south!, U.dSouth!, R.south!);
    await assign(V.noRoute!, U.dNoRoute!, null);
    await assign(V.ghost!, U.dGhost!, R.south!);
    await assign(V.u!, U.dU!, R.u!);
    await assign(V.v!, U.dV!, R.v!);
    await assign(V.move!, U.dMove!, R.move!);
    await q(`UPDATE vehicles SET active = false WHERE id = $1`, [V.ghost]); // a vehicle taken off the road: its assignment is not "current"

    // ---- the undo world: riders on the undo route; the parent's children are u1, u2 and u5
    for (const k of ["u1", "u2", "u3", "u4", "u5", "u6", "u7"]) L[k] = await learner(A(), `W25-${k}`, `Rider ${k.toUpperCase()}`);
    await rider(L.u1!, R.u!, S.u1!);
    await rider(L.u2!, R.u!, S.u2!);
    await rider(L.u3!, R.u!, S.u2!);
    await rider(L.u4!, R.u!, null);
    await rider(L.u5!, R.u!, S.u1!);
    await rider(L.u6!, R.u!, S.u2!);
    await rider(L.u7!, R.u!, S.u2!);
    L.w1 = await learner(A(), "W25-w1", "Rider W1");
    await rider(L.w1!, R.v!, S.v1!);
    await linkGuardian(ids.parentA, [L.u1!, L.u2!, L.u5!]);

    // ---- school B has a fleet of its own
    V.b = await vehicle("KDB 900B", B(), "adminB");
    R.b = await route("B route", B(), "adminB");
    S.b = await stop(R.b, "B Gate", 1, B(), "adminB");
    L.b = await learner(B(), "W25-B1", "Bea OtherSchool");
    await rider(L.b!, R.b!, S.b!, B(), "adminB");
    await assign(V.b!, U.dB!, R.b!, B(), "adminB");
  }, 300_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  // ================================================================================================= 1. a route's stops
  describe("a route's stops", () => {
    const STOPS = (r: string) => `/transport-routes/${r}/stops`;

    it("the office reads (administrator, the Transport area, a delegate, the super administrator); everyone else is refused; anonymous is 401", async () => {
      for (const who of ["admin", "super", "officer", "delegate"]) {
        const res = await get(who, STOPS(R.north!));
        expect(res.statusCode, `${who} ${res.body}`).toBe(200);
      }
      for (const who of ["teacher", "parent", "student", "orgAdmin"]) expect((await get(who, STOPS(R.north!))).statusCode, who).toBe(403);
      // a driver is let in by the gate and then told the route is not theirs (the next test): 404, not 403
      expect((await get("dFree", STOPS(R.north!))).statusCode, "a driver with no vehicle").toBe(404);
      // a driver of another school, naming this school
      const cross = await get("dB", STOPS(R.north!), A());
      expect([401, 403, 404]).toContain(cross.statusCode);
      expect(cross.body).not.toContain(A());
      expect((await get(null, STOPS(R.north!))).statusCode).toBe(401);
    });

    it("a driver reads the stops of the route of their own vehicle, and no other route (not another driver's, not another school's, not a missing one)", async () => {
      const own = await get("dNorth", STOPS(R.north!));
      expect(own.statusCode, own.body).toBe(200);
      expect(own.json().stops.map((s: Json) => s.name)).toEqual(["North Gate", "Market", "Clinic"]);
      expect((await get("dSouth", STOPS(R.south!))).statusCode).toBe(200);
      const missing = await get("dNorth", STOPS(randomUUID()));
      for (const [who, routeId] of [["dNorth", R.south!], ["dSouth", R.north!], ["dNorth", R.empty!], ["dNorth", R.b!], ["dNoRoute", R.north!], ["dFree", R.north!], ["dGhost", R.south!]] as const) {
        const res = await get(who, STOPS(routeId));
        expect(res.statusCode, `${who} ${routeId}`).toBe(404);
        expect(res.json().error.message, `${who} answers like a route that does not exist`).toBe(missing.json().error.message);
      }
    });

    it("a driver also reads the route of their own trip on the road, after the vehicle is given to someone else, and only while the trip lasts", async () => {
      const start = await post("dMove", "/driver/trips", { vehicle_id: V.move, direction: "to_school" });
      expect(start.statusCode, start.body).toBe(201);
      await assign(V.move!, U.dFree!, R.move2!); // the office moves the vehicle (and a new driver) to another route
      expect((await get("dMove", STOPS(R.move!))).statusCode, "own trip, no longer assigned").toBe(200);
      expect((await get("dMove", STOPS(R.move2!))).statusCode, "not their route").toBe(404);
      expect((await get("dFree", STOPS(R.move2!))).statusCode, "the new driver, by assignment").toBe(200);
      expect((await get("dFree", STOPS(R.move!))).statusCode, "the new driver has no trip on the old route").toBe(404);
      const end = await post("dMove", `/trips/${start.json().trip.id}/finish`, {});
      expect(end.statusCode, end.body).toBe(204);
      expect((await get("dMove", STOPS(R.move!))).statusCode, "the trip is over and the vehicle is not theirs").toBe(404);
    });

    it("stops come in order of their sequence whatever order they were added in, with their position, and conform to the API's description", async () => {
      const res = await get("admin", STOPS(R.long!));
      expect(res.statusCode, res.body).toBe(200);
      conforms("GET", `${OP}/transport-routes/{routeId}/stops`, 200, res.json());
      const stops = res.json().stops as Json[];
      expect(stops.map((s) => s.sequence)).toEqual([1, 2, 3, 4, 5]);
      expect(stops.map((s) => s.name)).toEqual(["Long 1", "Long 2", "Long 3", "Long 4", "Long 5"]);
      expect(stops[0]).toMatchObject({ id: S.l1, tenant_id: A(), route_id: R.long, sequence: 1, lat: -1.29, lng: 36.82 });
      expect(Object.keys(stops[0]!).sort()).toEqual(["fare_band_id", "id", "lat", "lng", "name", "route_id", "sequence", "tenant_id"]); // fare_band_id: transport prices (migration 184)
      expect(res.json().page).toEqual({ limit: 50, next_cursor: null });
    });

    it("a stop with no position answers null for both", async () => {
      const r = await route("No pins");
      await make(`/transport-routes/${r}/stops`, { name: "Unpinned", sequence: 1 });
      const stops = (await get("admin", STOPS(r))).json().stops as Json[];
      expect(stops).toHaveLength(1);
      expect(stops[0]).toMatchObject({ name: "Unpinned", lat: null, lng: null });
    });

    it("pages by sequence; the next page continues where the last stopped and the cursor belongs to its route", async () => {
      const { items, pages } = await pageAll("admin", STOPS(R.long!), "stops", 2);
      expect(pages).toBe(3);
      expect(items.map((s) => s.sequence)).toEqual([1, 2, 3, 4, 5]);
      const first = await get("admin", `${STOPS(R.long!)}?limit=2`);
      const cursor = first.json().page.next_cursor as string;
      expect(cursor).toBeTruthy();
      const other = await get("admin", `${STOPS(R.north!)}?limit=2&cursor=${cursor}`);
      expect(other.statusCode).toBe(400);
      expect(other.json().error.message).toBe("cursor does not match this query");
      expect((await get("admin", `${STOPS(R.long!)}?limit=2&cursor=${cursor}`)).statusCode).toBe(200);
    });

    it("a route with no stops, and a route that does not exist", async () => {
      const empty = await get("admin", STOPS(R.empty!));
      expect(empty.statusCode).toBe(200);
      expect(empty.json()).toEqual({ stops: [], page: { limit: 50, next_cursor: null } });
      expect((await get("admin", STOPS(randomUUID()))).statusCode).toBe(404);
    });

    it("the query is strict: any parameter that is not limit or cursor, a bad or repeated limit, a bad cursor are 400", async () => {
      for (const query of ["?foo=1", "?routeId=x", "?sort=name", "?limit=0", "?limit=201", "?limit=abc", "?limit=1&limit=2", "?cursor=not-a-cursor", "?limit="]) {
        const res = await get("admin", `${STOPS(R.north!)}${query}`);
        // "?limit=" is an empty value: the page default, as everywhere else
        expect(res.statusCode, `${query} ${res.body}`).toBe(query === "?limit=" ? 200 : 400);
      }
      expect((await get("admin", `${STOPS(R.north!)}?limit=200`)).statusCode).toBe(200);
      expect((await get("admin", `${STOPS(R.north!)}?limit=1`)).json().stops).toHaveLength(1);
    });

    it("the permission is checked before the path id and the query are read: a refused caller never learns a 400", async () => {
      for (const who of ["teacher", "parent", "student", "orgAdmin"]) {
        expect((await get(who, `${STOPS(R.north!)}?limit=nope&foo=1`)).statusCode, `${who} query`).toBe(403);
        expect((await get(who, "/transport-routes/not-a-uuid/stops")).statusCode, `${who} path`).toBe(403);
      }
      expect((await get("admin", "/transport-routes/not-a-uuid/stops")).statusCode).toBe(400);
    });

    it("another school's route is not found, the same as a missing one, from both sides; the other school's own read works", async () => {
      const missing = await get("admin", STOPS(randomUUID()));
      const foreign = await get("admin", STOPS(R.b!));
      expect(foreign.statusCode).toBe(404);
      expect(foreign.json().error.message).toBe(missing.json().error.message);
      expect((await get("adminB", STOPS(R.north!), B())).statusCode).toBe(404);
      const own = await get("adminB", STOPS(R.b!), B());
      expect(own.statusCode, own.body).toBe(200);
      expect(own.json().stops.map((s: Json) => s.name)).toEqual(["B Gate"]);
      // an administrator of school B naming school A is refused outright, and its answer never carries school A's id
      const cross = await get("adminB", STOPS(R.north!), A());
      expect([401, 403, 404]).toContain(cross.statusCode);
      expect(cross.body).not.toContain(A());
    });
  });

  // ================================================================================================= 2. a route's riders
  describe("a route's riders", () => {
    const RIDERS = (r: string) => `/transport-routes/${r}/riders`;

    it("the office reads; a driver, a teacher, a parent, a student and an administrator without the area are refused; anonymous is 401", async () => {
      for (const [who, ok] of [["admin", true], ["super", true], ["officer", true], ["delegate", true], ["dNorth", false], ["dFree", false], ["teacher", false], ["parent", false], ["student", false], ["orgAdmin", false]] as const) {
        const res = await get(who, RIDERS(R.north!));
        expect(res.statusCode, `${who} ${res.body}`).toBe(ok ? 200 : 403);
      }
      expect((await get(null, RIDERS(R.north!))).statusCode).toBe(401);
    });

    it("lists the learners by stop order with the learner and the stop by id and nothing else; a learner with no stop is last; a learner who left is not listed", async () => {
      const res = await get("admin", RIDERS(R.north!));
      expect(res.statusCode, res.body).toBe(200);
      conforms("GET", `${OP}/transport-routes/{routeId}/riders`, 200, res.json());
      const riders = res.json().riders as Json[];
      expect(riders.map((r) => r.learner_id)).toEqual([L.n2, L.n1, L.n3, L.n4]);
      expect(riders.map((r) => r.stop_id)).toEqual([S.n1, S.n2, S.n3, null]);
      for (const r of riders) {
        expect(Object.keys(r).sort(), "ids only: no name, no contact, no health").toEqual(["id", "learner_id", "route_id", "stop_id", "tenant_id", "trip"]); // trip: two way or one way (migration 184)
        expect(r.route_id).toBe(R.north);
        expect(r.tenant_id).toBe(A());
      }
      expect(res.body).not.toContain("Nia");
      expect(res.body).not.toContain("Archie");
      expect(riders.map((r) => r.learner_id)).not.toContain(L.a1);
    });

    it("pages in the same order, across the learner with no stop, and the cursor belongs to its route", async () => {
      const { items, pages } = await pageAll("admin", RIDERS(R.north!), "riders", 2);
      expect(pages).toBe(2);
      expect(items.map((r) => r.learner_id)).toEqual([L.n2, L.n1, L.n3, L.n4]);
      const cursor = (await get("admin", `${RIDERS(R.north!)}?limit=2`)).json().page.next_cursor as string;
      expect((await get("admin", `${RIDERS(R.south!)}?limit=2&cursor=${cursor}`)).statusCode).toBe(400);
    });

    it("a learner moved to another route is on that route and not the old one; the route with no riders is an empty list", async () => {
      const moved = await learner(A(), "W25-mv", "Moved Rider");
      await rider(moved, R.south!, S.s1!);
      expect((await get("admin", RIDERS(R.south!))).json().riders.map((r: Json) => r.learner_id)).toContain(moved);
      await rider(moved, R.north!, null); // learner_transport keeps one row per learner: the move
      expect((await get("admin", RIDERS(R.south!))).json().riders.map((r: Json) => r.learner_id)).not.toContain(moved);
      expect((await get("admin", RIDERS(R.north!))).json().riders.map((r: Json) => r.learner_id)).toContain(moved);
      await q(`DELETE FROM learner_transport WHERE learner_id = $1`, [moved]); // as the owner: tidy up so the lists above stay as they were
      const empty = await get("admin", RIDERS(R.empty!));
      expect(empty.json()).toEqual({ riders: [], page: { limit: 50, next_cursor: null } });
    });

    it("the query is strict, checked after the permission; a path id that is not a UUID is 400 for the office and 403 for the rest", async () => {
      for (const query of ["?learnerId=x", "?foo=1", "?sort=x", "?limit=0", "?limit=201", "?cursor=nope", "?limit=1&limit=2"]) {
        expect((await get("admin", `${RIDERS(R.north!)}${query}`)).statusCode, query).toBe(400);
        expect((await get("teacher", `${RIDERS(R.north!)}${query}`)).statusCode, `teacher ${query}`).toBe(403);
      }
      expect((await get("admin", "/transport-routes/not-a-uuid/riders")).statusCode).toBe(400);
      expect((await get("teacher", "/transport-routes/not-a-uuid/riders")).statusCode).toBe(403);
    });

    it("another school's route is not found; another school's learners never appear", async () => {
      const missing = await get("admin", RIDERS(randomUUID()));
      expect(missing.statusCode).toBe(404);
      const foreign = await get("admin", RIDERS(R.b!));
      expect(foreign.statusCode).toBe(404);
      expect(foreign.json().error.message).toBe(missing.json().error.message);
      expect((await get("adminB", RIDERS(R.north!), B())).statusCode).toBe(404);
      const own = await get("adminB", RIDERS(R.b!), B());
      expect(own.json().riders.map((r: Json) => r.learner_id)).toEqual([L.b]);
      const cross = await get("adminB", RIDERS(R.north!), A());
      expect([401, 403, 404]).toContain(cross.statusCode);
      expect(cross.body).not.toContain(A());
    });
  });

  // ================================================================================================= 3. who drives which vehicle
  describe("who drives which vehicle", () => {
    it("the office reads; every driver (their own assignment has its own route), a teacher, a parent, a student and an administrator without the area are refused; anonymous is 401", async () => {
      for (const [who, ok] of [["admin", true], ["super", true], ["officer", true], ["delegate", true], ["dNorth", false], ["dSouth", false], ["dFree", false], ["teacher", false], ["parent", false], ["student", false], ["orgAdmin", false]] as const) {
        const res = await get(who, "/vehicle-assignments");
        expect(res.statusCode, `${who} ${res.body}`).toBe(ok ? 200 : 403);
      }
      expect((await get(null, "/vehicle-assignments")).statusCode).toBe(401);
    });

    it("lists the current assignment of each active vehicle, by plate, with the driver, the route and since when; no vehicle is listed twice", async () => {
      const res = await get("admin", "/vehicle-assignments");
      expect(res.statusCode, res.body).toBe(200);
      conforms("GET", `${OP}/vehicle-assignments`, 200, res.json());
      const list = res.json().assignments as Json[];
      const plates = list.map((a) => a.plate_number);
      expect(plates).toEqual([...plates].sort());
      expect(new Set(list.map((a) => a.vehicle_id)).size).toBe(list.length);
      const north = list.find((a) => a.vehicle_id === V.north)!;
      expect(north).toMatchObject({ plate_number: "KDA 100A", driver_user_id: U.dNorth, driver_name: "dNorth Driver", route_id: R.north, route_name: "North loop" });
      expect(Object.keys(north).sort()).toEqual(["driver_name", "driver_user_id", "id", "plate_number", "route_id", "route_name", "since", "vehicle_id"]);
      const since = await rows(`SELECT created_at FROM vehicle_assignments WHERE id = $1`, [north.id]);
      expect(new Date(north.since).getTime()).toBe(new Date(since[0]!.created_at).getTime());
      expect(list.find((a) => a.vehicle_id === V.south)).toMatchObject({ driver_user_id: U.dSouth, route_name: "South loop" });
      // a driver with a vehicle and no route: the route is null, not missing
      expect(list.find((a) => a.vehicle_id === V.noRoute)).toMatchObject({ driver_user_id: U.dNoRoute, route_id: null, route_name: null });
      // a vehicle nobody drives is not listed, and neither is one that is off the road
      expect(list.map((a) => a.vehicle_id)).not.toContain(V.free);
      expect(list.map((a) => a.vehicle_id)).not.toContain(V.ghost);
    });

    it("giving a vehicle to another driver replaces its assignment: the old one is not listed; only the vehicle's current assignment is", async () => {
      const v = await vehicle("KDX 111X");
      await assign(v, U.dSouth!, R.south!);
      const first = (await get("admin", "/vehicle-assignments")).json().assignments.find((a: Json) => a.vehicle_id === v) as Json;
      expect(first).toMatchObject({ driver_user_id: U.dSouth, route_id: R.south });
      await assign(v, U.dNoRoute!, R.north!);
      const list = (await get("admin", "/vehicle-assignments")).json().assignments as Json[];
      const mine = list.filter((a) => a.vehicle_id === v);
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ driver_user_id: U.dNoRoute, route_id: R.north });
      expect(mine[0]!.id).not.toBe(first.id);
      expect(await rows(`SELECT 1 FROM vehicle_assignments WHERE vehicle_id = $1`, [v])).toHaveLength(2); // the old one is history in the table
    });

    it("pages by plate, and the cursor belongs to this list", async () => {
      const all = (await get("admin", "/vehicle-assignments")).json().assignments as Json[];
      expect(all.length).toBeGreaterThanOrEqual(5);
      const { items, pages } = await pageAll("admin", "/vehicle-assignments", "assignments", 2);
      expect(items.map((a) => a.id)).toEqual(all.map((a) => a.id));
      expect(pages).toBe(Math.ceil(all.length / 2));
      const cursor = (await get("admin", "/vehicle-assignments?limit=1")).json().page.next_cursor as string;
      expect((await get("admin", `${"/transport-routes/" + R.long + "/stops"}?cursor=${cursor}`)).statusCode).toBe(400);
    });

    it("the query is strict, checked after the permission", async () => {
      for (const query of ["?vehicleId=x", "?foo=1", "?sort=x", "?limit=0", "?limit=201", "?cursor=nope", "?limit=1&limit=2"]) {
        expect((await get("admin", `/vehicle-assignments${query}`)).statusCode, query).toBe(400);
        expect((await get("teacher", `/vehicle-assignments${query}`)).statusCode, `teacher ${query}`).toBe(403);
        expect((await get("dNorth", `/vehicle-assignments${query}`)).statusCode, `driver ${query}`).toBe(403);
      }
    });

    it("another school's assignments never appear, and the other school reads only its own", async () => {
      const list = (await get("admin", "/vehicle-assignments")).json().assignments as Json[];
      expect(list.map((a) => a.vehicle_id)).not.toContain(V.b);
      expect(list.map((a) => a.driver_user_id)).not.toContain(U.dB);
      const own = (await get("adminB", "/vehicle-assignments", B())).json().assignments as Json[];
      expect(own).toHaveLength(1);
      expect(own[0]).toMatchObject({ vehicle_id: V.b, driver_user_id: U.dB, route_id: R.b, route_name: "B route" });
      const cross = await get("adminB", "/vehicle-assignments", A());
      expect([401, 403, 404]).toContain(cross.statusCode);
      expect(cross.body).not.toContain(A());
    });

    it("a driver still reads only their own assignments, at the driver's own route", async () => {
      const res = await get("dNorth", "/driver/assignments");
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().assignments.map((a: Json) => a.vehicle_id)).toEqual([V.north]);
      expect(res.body).not.toContain("KDB 200B");
      // dFree was given the "move" vehicle in the stops test: theirs is that one, and not the north vehicle
      expect((await get("dFree", "/driver/assignments")).json().assignments.map((a: Json) => a.vehicle_id)).toEqual([V.move]);
    });
  });

  // ================================================================================================= 4. taking a mark back
  describe("taking a child's mark back", () => {
    let trip: string; // the undo route's morning trip, on the road for most of this block
    let tripV: string; // another driver's trip, with an event of its own
    let eventOfOtherTrip: string;
    let eventOfB: string;
    let tripB: string;
    const E: Record<string, string> = {}; // event ids by name
    const notices = async (learnerId: string, tripId = trip): Promise<string[]> =>
      (await rows(`SELECT kind FROM transport_notifications WHERE trip_id = $1 AND learner_id = $2 ORDER BY created_at, id`, [tripId, learnerId])).map((r) => r.kind as string);
    const counts = async () => ({
      notifications: Number((await rows(`SELECT count(*) AS n FROM transport_notifications WHERE tenant_id = $1`, [A()]))[0]!.n),
      outbox: Number((await rows(`SELECT count(*) AS n FROM notification_outbox WHERE tenant_id = $1`, [A()]))[0]!.n),
    });
    const event = (who: string, tripId: string, event_type: string, learnerId: string, stopId: string | null = null) =>
      post(who, `/trips/${tripId}/events`, { event_type, learner_id: learnerId, ...(stopId ? { stop_id: stopId } : {}) });
    async function mark(who: string, tripId: string, event_type: string, learnerId: string): Promise<Json> {
      const r = await event(who, tripId, event_type, learnerId);
      expect([200, 201], `${event_type} ${r.body}`).toContain(r.statusCode);
      return r.json();
    }
    /** The learner boarded and got off; answers the id of the "got off" event. */
    async function boardedAndAlighted(learnerId: string, who = "dU", tripId = trip): Promise<string> {
      await mark(who, tripId, "learner_boarded", learnerId);
      return (await mark(who, tripId, "learner_alighted", learnerId)).event.id as string;
    }
    const undo = (who: string | null, tripId: string, eventId: string, payload?: unknown, tenant?: string) => post(who, `/trips/${tripId}/events/${eventId}/undo`, payload, tenant);
    const detail = async (who: string, tripId = trip): Promise<Json> => {
      const r = await get(who, `/trips/${tripId}`);
      expect(r.statusCode, r.body).toBe(200);
      return r.json();
    };
    const statusOf = async (learnerId: string, tripId = trip): Promise<string> =>
      ((await detail("admin", tripId)).manifest as Json[]).find((m) => m.learner_id === learnerId)!.status as string;
    const correctionsOf = (eventId: string) => rows(`SELECT * FROM trip_event_corrections WHERE event_id = $1`, [eventId]);
    const eventRow = async (eventId: string): Promise<Json> => (await rows(`SELECT * FROM trip_events WHERE id = $1`, [eventId]))[0]!;
    const correctedEvents = (type = "transport.trip.event_corrected") =>
      rows(`SELECT detail, actor_user_id FROM security_audit_events WHERE event_type = $1 AND tenant_id = $2 ORDER BY occurred_at, id`, [type, A()]);

    beforeAll(async () => {
      const start = await post("dU", "/driver/trips", { vehicle_id: V.u, direction: "to_school" });
      expect(start.statusCode, start.body).toBe(201);
      trip = start.json().trip.id;
      // another driver's trip (a different route), with a drop-off of its own
      const startV = await post("dV", "/driver/trips", { vehicle_id: V.v, direction: "to_school" });
      expect(startV.statusCode, startV.body).toBe(201);
      tripV = startV.json().trip.id;
      eventOfOtherTrip = await boardedAndAlighted(L.w1!, "dV", tripV);
      // school B's trip, with a drop-off of its own
      const startB = await post("dB", "/driver/trips", { vehicle_id: V.b, direction: "to_school" }, B());
      expect(startB.statusCode, startB.body).toBe(201);
      tripB = startB.json().trip.id;
      for (const type of ["learner_boarded", "learner_alighted"]) {
        const r = await post("dB", `/trips/${tripB}/events`, { event_type: type, learner_id: L.b }, B());
        expect(r.statusCode, r.body).toBe(201);
        if (type === "learner_alighted") eventOfB = r.json().event.id;
      }
    }, 120_000);

    // ---- who may, and what a refusal leaves behind
    it("a refused caller is refused before the ids and the body are read (403), and a refusal leaves no correction", async () => {
      E.perm = await boardedAndAlighted(L.u3!);
      for (const who of ["teacher", "parent", "student", "orgAdmin"]) {
        expect((await undo(who, trip, E.perm!)).statusCode, who).toBe(403);
        expect((await undo(who, "not-a-uuid", "also-not", { nonsense: true })).statusCode, `${who} bad ids and body`).toBe(403);
      }
      expect((await undo(null, trip, E.perm!)).statusCode).toBe(401);
      // an administrator of another school, naming this school or its own
      const cross = await undo("adminB", trip, E.perm!, undefined, A());
      expect([401, 403, 404]).toContain(cross.statusCode);
      expect(cross.body).not.toContain(A());
      expect((await undo("adminB", trip, E.perm!, undefined, B())).statusCode).toBe(404); // school B has no such trip
      expect(await correctionsOf(E.perm!)).toEqual([]);
    });

    it("another driver's trip is not found for a driver (their own trip is the only one they can take a mark back on)", async () => {
      for (const who of ["dV", "dFree", "dNorth"]) {
        const res = await undo(who, trip, E.perm!);
        expect(res.statusCode, `${who} ${res.body}`).toBe(404);
      }
      // dU cannot take back dV's mark either
      expect((await undo("dU", tripV, eventOfOtherTrip)).statusCode).toBe(404);
      expect(await correctionsOf(E.perm!)).toEqual([]);
      expect(await correctionsOf(eventOfOtherTrip)).toEqual([]);
    });

    it("an event of another trip or another school, and an event that does not exist, are all 404 with the same answer", async () => {
      const missing = await undo("admin", trip, randomUUID());
      expect(missing.statusCode).toBe(404);
      const otherTrip = await undo("admin", trip, eventOfOtherTrip); // the event is real, but it is not on this trip
      expect(otherTrip.statusCode).toBe(404);
      expect(otherTrip.json().error.message).toBe(missing.json().error.message);
      const otherSchool = await undo("admin", trip, eventOfB);
      expect(otherSchool.statusCode).toBe(404);
      expect(otherSchool.json().error.message).toBe(missing.json().error.message);
      // a trip of another school is not found, for the office and for a driver
      expect((await undo("admin", tripB, eventOfB)).statusCode).toBe(404);
      expect((await undo("dU", tripB, eventOfB)).statusCode).toBe(404);
      // and the other school's own office can still take its own mark back (that is checked in the next test of the other school below)
      expect(await correctionsOf(eventOfOtherTrip)).toEqual([]);
      expect(await correctionsOf(eventOfB)).toEqual([]);
    });

    it("ids that are not UUIDs and a body that is not empty are 400 for a permitted caller", async () => {
      expect((await undo("admin", "not-a-uuid", E.perm!)).statusCode).toBe(400);
      expect((await undo("admin", trip, "not-a-uuid")).statusCode).toBe(400);
      expect((await undo("admin", trip, E.perm!, { reason: "oops" })).statusCode).toBe(400);
      expect((await undo("dU", trip, E.perm!, { nonsense: true })).statusCode).toBe(400);
      expect(await correctionsOf(E.perm!)).toEqual([]);
    });

    it("only a child's drop-off or not-here mark can be taken back: a boarding, a trip start and a stop arrival are 409, and nothing is written", async () => {
      const boarded = await mark("dU", trip, "learner_boarded", L.u4!);
      // a stop arrival (a delay would tell every family on the route, and this test is not about that)
      const arrived = await post("dU", `/trips/${trip}/events`, { event_type: "stop_arrived", stop_id: S.u1 });
      expect(arrived.statusCode, arrived.body).toBe(201);
      const started = (await rows(`SELECT id FROM trip_events WHERE trip_id = $1 AND event_type = 'trip_started'`, [trip]))[0]!.id as string;
      for (const [name, id] of [["boarded", boarded.event.id], ["stop_arrived", arrived.json().event.id], ["trip_started", started]] as const) {
        for (const who of ["admin", "dU"]) {
          const res = await undo(who, trip, id as string);
          expect(res.statusCode, `${who} ${name} ${res.body}`).toBe(409);
          expect(errCode(res)).toBe("conflict");
        }
        expect(await correctionsOf(id as string), name).toEqual([]);
      }
    });

    // ---- the driver's own take-back, and what it does
    it("the driver takes a drop-off back: 201, a correction beside the event, the event itself untouched and still in the table", async () => {
      E.u1Alighted = await boardedAndAlighted(L.u1!);
      const before = await eventRow(E.u1Alighted!);
      const res = await undo("dU", trip, E.u1Alighted!);
      expect(res.statusCode, res.body).toBe(201);
      conforms("POST", `${OP}/trips/{tripId}/events/{eventId}/undo`, 201, res.json());
      const c = res.json().correction as Json;
      expect(res.json().replayed).toBe(false);
      expect(c).toMatchObject({ trip_id: trip, event_id: E.u1Alighted, learner_id: L.u1, event_type: "learner_alighted", corrected_by: U.dU, corrected_by_mode: "driver" });
      // history kept: one correction row, the original event exactly as it was, nothing deleted
      const stored = await correctionsOf(E.u1Alighted!);
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({ id: c.id, tenant_id: A(), corrected_by: U.dU, corrected_by_mode: "driver" });
      expect(await eventRow(E.u1Alighted!)).toEqual(before);
      expect(before.event_type).toBe("learner_alighted");
      expect(before.mark_round).toBe(0);
    });

    it("the child is on the bus again everywhere: the trip's manifest, its events, its corrections, and the family's own view", async () => {
      expect(await statusOf(L.u1!)).toBe("boarded");
      for (const who of ["admin", "dU"]) {
        const d = await detail(who);
        const events = d.events as Json[];
        expect(events.map((e) => e.id), `${who}: the mark taken back is not an event in force`).not.toContain(E.u1Alighted);
        expect(events.filter((e) => e.learner_id === L.u1).map((e) => e.event_type), who).toEqual(["learner_boarded"]);
        const corrections = (d.corrections as Json[]).filter((c) => c.event_id === E.u1Alighted);
        expect(corrections, who).toHaveLength(1);
        expect(corrections[0]).toMatchObject({ learner_id: L.u1, event_type: "learner_alighted", corrected_by_mode: "driver" });
        expect(typeof corrections[0]!.original_occurred_at).toBe("string");
      }
      const family = await get("parent", "/me/transport");
      const child = (family.json().children as Json[]).find((c) => c.learner_id === L.u1)!;
      expect(child.active_trip.learner_status).toBe("boarded");
      expect(child.location, "a child back on the bus is on the live map again (only a child dropped off or not here is hidden)").not.toBeNull();
    });

    it("it tells no family anything: no notice is added and none is taken away", async () => {
      expect(await notices(L.u1!)).toEqual(["trip_started", "learner_boarded", "learner_dropped_off"]); // what the family heard, as before
      const before = await counts();
      const e = await boardedAndAlighted(L.u7!, "dU"); // an unlinked learner: no notices at all, for the control
      expect(e).toBeTruthy();
      expect(await counts()).toEqual(before);
      const res = await undo("dU", trip, E.u1Alighted!); // a second take-back of the same mark: a replay
      expect(res.statusCode).toBe(200);
      expect(await counts()).toEqual(before);
      expect(await notices(L.u1!)).toEqual(["trip_started", "learner_boarded", "learner_dropped_off"]);
    });

    it("taking the same mark back a second time answers the first correction (200, replayed): one row, one audit event", async () => {
      const first = (await correctionsOf(E.u1Alighted!))[0]!;
      const res = await undo("dU", trip, E.u1Alighted!);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().replayed).toBe(true);
      expect(res.json().correction.id).toBe(first.id);
      conforms("POST", `${OP}/trips/{tripId}/events/{eventId}/undo`, 200, res.json());
      expect(await correctionsOf(E.u1Alighted!)).toHaveLength(1);
      const audit = (await correctedEvents()).filter((e) => e.detail.eventId === E.u1Alighted);
      expect(audit).toHaveLength(1);
      // the office replays it too: still the first correction
      const office = await undo("admin", trip, E.u1Alighted!);
      expect(office.statusCode).toBe(200);
      expect(office.json().correction.id).toBe(first.id);
      expect(office.json().correction.corrected_by_mode).toBe("driver");
    });

    it("the child can be marked again: a new drop-off (201), the old one stays in the table, the manifest says dropped off, and the family hears nothing more", async () => {
      const before = await counts();
      const again = await event("dU", trip, "learner_alighted", L.u1!);
      expect(again.statusCode, again.body).toBe(201);
      E.u1Alighted2 = again.json().event.id;
      expect(E.u1Alighted2).not.toBe(E.u1Alighted);
      expect((await eventRow(E.u1Alighted2!)).mark_round).toBe(1);
      expect(await statusOf(L.u1!)).toBe("dropped_off");
      expect(await rows(`SELECT id FROM trip_events WHERE trip_id = $1 AND learner_id = $2 AND event_type = 'learner_alighted' ORDER BY occurred_at, id`, [trip, L.u1])).toHaveLength(2);
      // no second notice for a kind of mark the family heard already
      expect(await counts()).toEqual(before);
      expect(await notices(L.u1!)).toEqual(["trip_started", "learner_boarded", "learner_dropped_off"]);
      // a duplicate tap of the new mark is a replay of the new mark, not of the one that was taken back
      const dup = await event("dU", trip, "learner_alighted", L.u1!);
      expect(dup.statusCode).toBe(200);
      expect(dup.json().replayed).toBe(true);
      expect(dup.json().event.id).toBe(E.u1Alighted2);
      expect((await detail("admin")).events.filter((e: Json) => e.learner_id === L.u1 && e.event_type === "learner_alighted").map((e: Json) => e.id)).toEqual([E.u1Alighted2]);
    });

    it("the office can take the new mark back as well (a second undo, a second correction, recorded as the office); and the child can be marked a third time", async () => {
      const res = await undo("admin", trip, E.u1Alighted2!);
      expect(res.statusCode, res.body).toBe(201);
      expect(res.json().correction).toMatchObject({ event_id: E.u1Alighted2, corrected_by: ids.adminA, corrected_by_mode: "office" });
      expect(res.json().correction.id).not.toBe((await correctionsOf(E.u1Alighted!))[0]!.id);
      expect(await statusOf(L.u1!)).toBe("boarded");
      const third = await event("dU", trip, "learner_alighted", L.u1!);
      expect(third.statusCode, third.body).toBe(201);
      expect((await eventRow(third.json().event.id)).mark_round).toBe(2);
      expect(await statusOf(L.u1!)).toBe("dropped_off");
      expect(await notices(L.u1!)).toEqual(["trip_started", "learner_boarded", "learner_dropped_off"]);
    });

    // ---- the not-here mark
    it("a child marked not here cannot be boarded until the mark is taken back; then they can be, and the family hears that they were picked up", async () => {
      const miss = await mark("dU", trip, "learner_not_boarded", L.u2!);
      E.u2NotHere = miss.event.id;
      expect(await statusOf(L.u2!)).toBe("not_boarded");
      expect(await notices(L.u2!)).toEqual(["trip_started", "learner_not_boarded"]);
      const refused = await event("dU", trip, "learner_boarded", L.u2!);
      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.json().error.message).toBe("The learner was already recorded as not boarded");

      const res = await undo("dU", trip, E.u2NotHere!);
      expect(res.statusCode, res.body).toBe(201);
      expect(res.json().correction).toMatchObject({ event_type: "learner_not_boarded", learner_id: L.u2 });
      expect(await statusOf(L.u2!)).toBe("waiting");
      expect(await notices(L.u2!)).toEqual(["trip_started", "learner_not_boarded"]); // nothing retracted, nothing added
      const board = await event("dU", trip, "learner_boarded", L.u2!);
      expect(board.statusCode, board.body).toBe(201);
      expect(await statusOf(L.u2!)).toBe("boarded");
      // a first boarding is a new kind of news for this child: it is told
      expect(await notices(L.u2!)).toEqual(["trip_started", "learner_not_boarded", "learner_boarded"]);
      // and now that the child is on the bus, they cannot be marked not here again
      expect((await event("dU", trip, "learner_not_boarded", L.u2!)).statusCode).toBe(409);
    });

    it("not here, taken back, not here again: a new mark (201) that tells nobody a second time", async () => {
      const first = await mark("dU", trip, "learner_not_boarded", L.u5!);
      expect(await notices(L.u5!)).toEqual(["trip_started", "learner_not_boarded"]);
      expect((await undo("dU", trip, first.event.id)).statusCode).toBe(201);
      expect(await statusOf(L.u5!)).toBe("waiting");
      const again = await event("dU", trip, "learner_not_boarded", L.u5!);
      expect(again.statusCode, again.body).toBe(201);
      expect(again.json().event.id).not.toBe(first.event.id);
      expect((await eventRow(again.json().event.id)).mark_round).toBe(1);
      expect(await statusOf(L.u5!)).toBe("not_boarded");
      expect(await notices(L.u5!)).toEqual(["trip_started", "learner_not_boarded"]);
    });

    it("the office, the Transport area and a delegate can take a mark back on a driver's trip; a super administrator reaches the same answer", async () => {
      const byOffice = await undo("admin", trip, E.perm!); // u3's drop-off
      expect(byOffice.statusCode, byOffice.body).toBe(201);
      expect(byOffice.json().correction.corrected_by_mode).toBe("office");
      expect(await statusOf(L.u3!)).toBe("boarded");
      const e6 = await boardedAndAlighted(L.u6!);
      const byOfficer = await undo("officer", trip, e6);
      expect(byOfficer.statusCode, byOfficer.body).toBe(201);
      expect(byOfficer.json().correction).toMatchObject({ corrected_by: U.officer, corrected_by_mode: "office" });
      const e7 = (await rows(`SELECT id FROM trip_events WHERE trip_id = $1 AND learner_id = $2 AND event_type = 'learner_alighted'`, [trip, L.u7]))[0]!.id as string;
      const byDelegate = await undo("delegate", trip, e7);
      expect(byDelegate.statusCode, byDelegate.body).toBe(201);
      expect(byDelegate.json().correction.corrected_by_mode).toBe("office");
      const bySuper = await undo("super", trip, E.perm!); // already taken back by the office: the replay
      expect(bySuper.statusCode).toBe(200);
      expect(bySuper.json().correction.id).toBe(byOffice.json().correction.id);
    });

    // ---- the audit trail
    it("every take-back is an audit event with ids, the kind and who did it, and no name", async () => {
      const events = await correctedEvents();
      expect(events.length).toBeGreaterThanOrEqual(7);
      const first = events.find((e) => e.detail.eventId === E.u1Alighted)!;
      expect(Object.keys(first.detail).sort()).toEqual(["correctionId", "eventId", "eventType", "learnerId", "mode", "tripId"]);
      expect(first.detail).toMatchObject({ tripId: trip, eventType: "learner_alighted", learnerId: L.u1, mode: "driver" });
      expect(first.actor_user_id).toBe(U.dU);
      expect(events.find((e) => e.detail.eventId === E.perm)!.detail.mode).toBe("office");
      expect(events.find((e) => e.detail.eventId === E.perm)!.actor_user_id).toBe(ids.adminA);
      const text = JSON.stringify(events);
      for (const name of ["Rider", "Driver", "Admin A", "Parent"]) expect(text, `no ${name} in the audit events`).not.toContain(name);
      // one event per correction, never more
      expect(new Set(events.map((e) => e.detail.correctionId)).size).toBe(events.length);
      expect(Number((await rows(`SELECT count(*) AS n FROM trip_event_corrections WHERE trip_id = $1`, [trip]))[0]!.n)).toBe(events.filter((e) => e.detail.tripId === trip).length);
    });

    // ---- the table itself
    it("in the database: corrections are append-only, the ledger still is, and a correction can only be of a drop-off or not-here event of this trip while it is active", async () => {
      const boardedId = (await mark("dU", trip, "learner_boarded", L.u4!)).event.id as string; // u4 boarded earlier: a replay of the boarding event
      const inForce = (await rows(
        `SELECT e.id FROM trip_events e WHERE e.trip_id = $1 AND e.learner_id = $2 AND e.event_type = 'learner_alighted'
            AND NOT EXISTS (SELECT 1 FROM trip_event_corrections c WHERE c.event_id = e.id)`,
        [trip, L.u1],
      ))[0]!.id as string;
      await asApp(A(), U.dU!, async (c) => {
        const mk = (eventId: string, tripId: string, learnerId: string, type: string) =>
          code(
            c,
            `INSERT INTO trip_event_corrections (tenant_id, trip_id, event_id, learner_id, event_type, corrected_by, corrected_by_mode) VALUES ($1,$2,$3,$4,$5,$6,'driver')`,
            [A(), tripId, eventId, learnerId, type, U.dU],
          );
        expect(await code(c, `UPDATE trip_event_corrections SET corrected_by_mode = 'office'`), "no UPDATE").toBe("42501");
        expect(await code(c, `UPDATE trip_event_corrections SET created_at = now()`), "no column UPDATE").toBe("42501");
        expect(await code(c, `DELETE FROM trip_event_corrections`), "no DELETE").toBe("42501");
        expect(await code(c, `UPDATE trip_events SET note = 'x'`), "the ledger is still append-only").toBe("42501");
        expect(await code(c, `DELETE FROM trip_events`), "the ledger is still append-only (delete)").toBe("42501");
        // a boarding cannot be taken back; neither can an event of another trip; the kind and the child must be the event's own
        expect(await mk(boardedId, trip, L.u4!, "learner_alighted"), "a boarding").toBe("23514");
        expect(await mk(inForce, tripV, L.u1!, "learner_alighted"), "another trip").toBe("23514");
        expect(await mk(inForce, trip, L.u2!, "learner_alighted"), "another child").toBe("23514");
        expect(await mk(inForce, trip, L.u1!, "learner_not_boarded"), "another kind").toBe("23514");
        expect(await mk(randomUUID(), trip, L.u1!, "learner_alighted"), "no such event").toBe("23503");
        // a correction of an event that already has one is refused by the unique key
        expect(await mk(E.u1Alighted!, trip, L.u1!, "learner_alighted"), "twice").toBe("23505");
        // the kind is limited by the table itself as well
        expect(await mk(boardedId, trip, L.u4!, "learner_boarded"), "check on the kind").toBe("23514");
        // a correction written for the event in force is accepted (and rolled back with the rest)
        expect(await mk(inForce, trip, L.u1!, "learner_alighted"), "the event in force").toBeUndefined();
      });
    });

    it("in the database: the turn of a mark is set by the database, not by the caller, and another school sees none of this", async () => {
      await asApp(A(), U.dU!, async (c) => {
        const r = await c.query(
          `INSERT INTO trip_events (tenant_id, trip_id, event_type, mark_round) VALUES ($1,$2,'delayed',9) RETURNING mark_round`,
          [A(), trip],
        );
        expect(r.rows[0]!.mark_round).toBe(0);
        // u3's drop-off was taken back once (by the office, above): the next drop-off is the second turn, whatever the caller says
        const l = await c.query(
          `INSERT INTO trip_events (tenant_id, trip_id, event_type, learner_id, mark_round) VALUES ($1,$2,'learner_alighted',$3,9) RETURNING mark_round`,
          [A(), trip, L.u3],
        );
        expect(l.rows[0]!.mark_round).toBe(1);
      });
      await asApp(B(), U.adminB!, async (c) => {
        expect((await c.query(`SELECT count(*)::int AS n FROM trip_event_corrections`)).rows[0]!.n, "row security").toBe(0);
        const mk = await code(
          c,
          `INSERT INTO trip_event_corrections (tenant_id, trip_id, event_id, learner_id, event_type, corrected_by, corrected_by_mode) VALUES ($1,$2,$3,$4,'learner_alighted',$5,'office')`,
          [B(), trip, E.u1Alighted2, L.u1, U.adminB],
        );
        expect(mk, "school B cannot take back school A's mark").toBeDefined();
      });
      await asApp(A(), U.dU!, async (c) => {
        expect((await c.query(`SELECT count(*)::int AS n FROM trip_event_corrections`)).rows[0]!.n).toBeGreaterThanOrEqual(5);
      });
    });

    it("the unique index lets a mark be made again only after it was taken back (one mark per child, kind and turn)", async () => {
      const idx = (await rows(`SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'trip_events_learner_once'`))[0]!.indexdef as string;
      expect(idx).toContain("UNIQUE");
      expect(idx).toContain("mark_round");
      // two drop-offs in force for the same child cannot exist: the guard's own turn number and the index agree
      const dups = await rows(
        `SELECT trip_id, learner_id, event_type, count(*)::int AS n FROM trip_events e
          WHERE learner_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM trip_event_corrections c WHERE c.event_id = e.id)
          GROUP BY 1, 2, 3 HAVING count(*) > 1`,
      );
      expect(dups).toEqual([]);
    });

    // ---- the trip ends
    it("the trip ends: nobody can take a mark back any more, the office included, and the take-backs stay in the trip's history", async () => {
      const end = await post("dU", `/trips/${trip}/finish`, {});
      expect(end.statusCode, end.body).toBe(204);
      for (const who of ["dU", "admin", "officer"]) {
        const res = await undo(who, trip, E.u1Alighted2!); // already taken back: even a replay needs the trip in progress
        expect(res.statusCode, `${who} ${res.body}`).toBe(409);
        expect(res.json().error.message).toBe("The trip is not active");
      }
      const live = (await rows(
        `SELECT e.id FROM trip_events e WHERE e.trip_id = $1 AND e.learner_id = $2 AND e.event_type = 'learner_alighted'
            AND NOT EXISTS (SELECT 1 FROM trip_event_corrections c WHERE c.event_id = e.id)`,
        [trip, L.u1],
      ))[0]!.id as string;
      expect((await undo("admin", trip, live)).statusCode).toBe(409);
      expect(await correctionsOf(live)).toEqual([]);
      const d = await detail("admin");
      expect((d.corrections as Json[]).map((c) => c.event_id)).toContain(E.u1Alighted);
      // as the database sees it
      await asApp(A(), U.dU!, async (c) => {
        expect(
          await code(c, `INSERT INTO trip_event_corrections (tenant_id, trip_id, event_id, learner_id, event_type, corrected_by, corrected_by_mode) VALUES ($1,$2,$3,$4,'learner_alighted',$5,'office')`, [A(), trip, live, L.u1, U.dU]),
        ).toBe("23514");
      });
    });

    it("an afternoon trip: a drop-off taken back puts the child on the bus again, so the trip cannot end without the driver saying so", async () => {
      const start = await post("dU", "/driver/trips", { vehicle_id: V.u, direction: "from_school" });
      expect(start.statusCode, start.body).toBe(201);
      const pm = start.json().trip.id as string;
      await boardedAndAlighted(L.u1!, "dU", pm);
      const ok = await post("dU", `/trips/${pm}/finish`, {});
      expect(ok.statusCode, "everyone boarded is off: it would end").toBe(204);

      const second = await post("dU", "/driver/trips", { vehicle_id: V.u, direction: "from_school" });
      expect(second.statusCode, second.body).toBe(201);
      const pm2 = second.json().trip.id as string;
      const off2 = await boardedAndAlighted(L.u1!, "dU", pm2);
      expect((await undo("dU", pm2, off2)).statusCode).toBe(201);
      const refused = await post("dU", `/trips/${pm2}/finish`, {});
      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.json().error.message).toMatch(/^1 boarded learner\(s\) have no drop-off event/);
      const re = await event("dU", pm2, "learner_alighted", L.u1!);
      expect(re.statusCode, re.body).toBe(201);
      expect((await post("dU", `/trips/${pm2}/finish`, {})).statusCode, "dropped off again: it ends").toBe(204);
    });

    it("the other school takes back its own marks, and only its own", async () => {
      const res = await undo("adminB", tripB, eventOfB, undefined, B());
      expect(res.statusCode, res.body).toBe(201);
      expect(res.json().correction).toMatchObject({ trip_id: tripB, event_id: eventOfB, corrected_by: U.adminB, corrected_by_mode: "office" });
      const own = await rows(`SELECT tenant_id FROM trip_event_corrections WHERE event_id = $1`, [eventOfB]);
      expect(own.map((r) => r.tenant_id)).toEqual([B()]);
      // school A's list of corrections never shows it
      expect((await rows(`SELECT 1 FROM trip_event_corrections WHERE tenant_id = $1 AND event_id = $2`, [A(), eventOfB]))).toEqual([]);
    });
  });
});
