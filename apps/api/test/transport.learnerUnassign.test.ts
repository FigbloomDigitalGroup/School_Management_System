import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/modules/identity/password.js";
import { createTestApp, type FixtureIds } from "./support.js";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";

/**
 * Taking a learner off the bus (migration 193): `GET` and `DELETE /v1/tenants/{t}/learner-transport/{learnerId}`.
 * "Doesn't take the bus" in Manage learner used to do nothing because the API could only put a learner on a route. These tests pin what the
 * two calls do (the row is gone and every reader stops seeing the learner), what they never do (touch another learner, another school, an
 * invoice already written), who may call them, and the shape the OpenAPI document promises.
 */

type Json = Record<string, any>;
type Method = "GET" | "POST" | "PUT" | "DELETE";
const PASSWORD = "correct-horse-battery";
const ksh = (n: number) => n * 100;
const spec = loadSpec();
const GET_PATH = "/v1/tenants/{tenantId}/learner-transport/{learnerId}";

describe("taking a learner off the bus", () => {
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
  /** /v1/tenants/{t} + path */
  const tapi = (method: Method, path: string, payload?: unknown, token: string | null = admin, tenant = A()) => send(method, `/v1/tenants/${tenant}${path}`, payload, token, tenant);
  /** finance routes: /v1/tenants/{t}/finance + path */
  const fapi = (method: Method, path: string, payload?: unknown, token = admin, tenant = A()) => send(method, `/v1/tenants/${tenant}/finance${path}`, payload, token, tenant);
  const ok = async (res: Promise<{ statusCode: number; body: string; json: () => any }>, status = 200) => {
    const r = await res;
    expect(r.statusCode, r.body).toBe(status);
    return r.json() as Json;
  };

  const bus = (learnerId: string, token: string | null = admin, tenant = A()) => tapi("GET", `/learner-transport/${learnerId}`, undefined, token, tenant);
  const unassign = (learnerId: string, token: string | null = admin, tenant = A()) => tapi("DELETE", `/learner-transport/${learnerId}`, undefined, token, tenant);
  const ride = (learnerId: string, routeId: string, stopId: string | null, trip?: "two_way" | "one_way", token = admin, tenant = A()) =>
    tapi("PUT", "/learner-transport", { learner_id: learnerId, route_id: routeId, stop_id: stopId, ...(trip ? { trip } : {}) }, token, tenant);
  const rows = (learnerId: string) => owner<Json>(`SELECT route_id, stop_id, trip FROM learner_transport WHERE learner_id = $1`, [learnerId]);
  const events = (learnerId: string) =>
    owner<Json>(
      `SELECT detail FROM security_audit_events WHERE event_type = 'transport.learner.unassigned' AND detail->>'learnerId' = $1 ORDER BY occurred_at, id`,
      [learnerId],
    );
  const conforms = (method: string, status: number, body: unknown) => {
    const schema = responseSchema(spec, method, GET_PATH, status);
    expect(typeof schema, `${method} ${status}`).toBe("object");
    expect(validate(spec, schema, body), `${method} ${status}`).toEqual([]);
  };

  async function learner(tag: string, o: { tenant?: string; archived?: boolean } = {}) {
    seq++;
    const id = (
      await owner<{ id: string }>(
        `INSERT INTO learners (tenant_id, admission_no, full_name, gender, boarding, new_admission) VALUES ($1, $2, $3, 'female', false, false) RETURNING id`,
        [o.tenant ?? A(), `LU${seq}${randomUUID().slice(0, 4)}-${tag}`, `Learner ${tag}`],
      )
    )[0]!.id;
    if (o.archived) await owner(`UPDATE learners SET active = false, archived_at = now() WHERE id = $1`, [id]);
    return id;
  }
  /** A route with named stops (a stop may take a fare band). Returns the stop ids in order. */
  async function route(stops: Array<{ name: string; band?: string }>, tenant = A(), token = admin) {
    seq++;
    const r = (await ok(tapi("POST", "/transport-routes", { name: `LU route ${seq}${randomUUID().slice(0, 4)}` }, token, tenant), 201)).route.id as string;
    const out = await ok(tapi("PUT", `/transport-routes/${r}/stops`, { stops: stops.map((x) => ({ name: x.name, ...(x.band ? { fare_band_id: x.band } : {}) })) }, token, tenant));
    return { id: r, stops: out.stops.map((x: Json) => x.id as string) };
  }
  /** A fresh academic year with two terms, so billing never meets another test's data. */
  async function school() {
    seq++;
    const tag = `${seq}${randomUUID().slice(0, 4)}`;
    const year = (await owner<{ id: string }>(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, $2, '2020-01-01', '2035-12-31') RETURNING id`, [A(), `LU${tag}`]))[0]!.id;
    const terms: string[] = [];
    for (let i = 1; i <= 2; i++) {
      terms.push((await owner<{ id: string }>(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, $3, $4, '2020-01-01', '2035-12-31') RETURNING id`, [A(), year, i, `LU${tag} T${i}`]))[0]!.id);
    }
    return { tag, terms: terms as [string, string] };
  }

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
      const uid = (await owner<{ id: string }>(`INSERT INTO users (email, password_hash, full_name, status) VALUES ($1, $2, $3, 'active') RETURNING id`, [email, hash, `LU ${role}`]))[0]!.id;
      await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, $3, $4)`, [uid, tenant, role, loginId]);
      return { uid, token: await login({ email, password: PASSWORD }) };
    };
    const tag = randomUUID().slice(0, 6);
    adminB = (await member(`lu-admin-b-${tag}@example.com`, ids.tenantB, "school_admin", "AD-7801")).token;
    const d = await member(`lu-driver-a-${tag}@example.com`, A(), "driver", "DR-7801");
    driver = d.token;
    driverUserId = d.uid;
  }, 180_000);
  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  it("GET answers the bus a learner rides, or null, in the shape the OpenAPI documents", async () => {
    const r = await route([{ name: "Stop 1" }, { name: "Stop 2" }]);
    const walker = await learner("walker");
    const rider = await learner("rider");

    const none = await bus(walker);
    expect(none.statusCode, none.body).toBe(200);
    expect(none.json()).toEqual({ assignment: null });
    conforms("GET", 200, none.json());

    const put = (await ok(ride(rider, r.id, r.stops[1], "one_way"))).assignment;
    const got = await bus(rider);
    expect(got.statusCode, got.body).toBe(200);
    expect(got.json()).toEqual({ assignment: put });
    expect(got.json().assignment).toMatchObject({ learner_id: rider, route_id: r.id, stop_id: r.stops[1], trip: "one_way", tenant_id: A() });
    conforms("GET", 200, got.json());

    // a rider with no stop yet is a rider too
    const noStop = await learner("nostop");
    await ok(ride(noStop, r.id, null));
    expect((await bus(noStop)).json().assignment).toMatchObject({ route_id: r.id, stop_id: null, trip: "two_way" });

    // a learner who has left (archived) is still answered, with or without a bus
    const left = await learner("left");
    await ok(ride(left, r.id, r.stops[0]));
    await owner(`UPDATE learners SET active = false, archived_at = now() WHERE id = $1`, [left]);
    expect((await bus(left)).json().assignment).toMatchObject({ learner_id: left, route_id: r.id });
    expect((await bus(await learner("left-nobus", { archived: true }))).json()).toEqual({ assignment: null });
  });

  it("DELETE takes a rider off the bus: the row goes, every reader stops seeing them, one audit event says what they had", async () => {
    const r = await route([{ name: "Stop 1" }, { name: "Stop 2" }]);
    const a = await learner("a");
    const b = await learner("b");
    await ok(ride(a, r.id, r.stops[1], "one_way"));
    await ok(ride(b, r.id, r.stops[0]));

    const res = await unassign(a);
    expect(res.statusCode, res.body).toBe(204);
    expect(res.body).toBe("");

    expect(await rows(a)).toEqual([]);
    expect(await rows(b)).toHaveLength(1);
    expect((await bus(a)).json()).toEqual({ assignment: null });
    expect((await bus(b)).json().assignment).toMatchObject({ learner_id: b, route_id: r.id, stop_id: r.stops[0] });
    expect((await ok(tapi("GET", `/transport-routes/${r.id}/riders`))).riders.map((x: Json) => x.learner_id)).toEqual([b]);
    expect((await ok(tapi("GET", `/transport-routes/${r.id}/riders-detail`))).riders.map((x: Json) => x.learner_id)).toEqual([b]);

    // audited once, with the route, stop and trip the learner had (ids only, never a name); nothing for the learner who stayed
    expect(await events(a)).toMatchObject([{ detail: { learnerId: a, routeId: r.id, stopId: r.stops[1], trip: "one_way" } }]);
    expect(Object.keys((await events(a))[0]!.detail).sort()).toEqual(["learnerId", "routeId", "stopId", "trip"]);
    expect(await events(b)).toEqual([]);
    expect(
      (await owner<Json>(`SELECT actor_user_id FROM security_audit_events WHERE event_type = 'transport.learner.unassigned' AND detail->>'learnerId' = $1`, [a]))[0]!.actor_user_id,
    ).toBe(ids.adminA);
  });

  it("is idempotent: a learner who is not on a bus, or a second call, answers 204, changes nothing and audits nothing", async () => {
    const r = await route([{ name: "Stop 1" }]);
    const walker = await learner("walker");
    const rider = await learner("rider");
    await ok(ride(rider, r.id, r.stops[0]));

    expect((await unassign(walker)).statusCode).toBe(204);
    expect(await events(walker)).toEqual([]);

    expect((await unassign(rider)).statusCode).toBe(204);
    expect((await unassign(rider)).statusCode).toBe(204);
    expect(await rows(rider)).toEqual([]);
    expect(await events(rider)).toHaveLength(1);
  });

  it("takes off a learner who has left the school as well, and a rider can be put back (their trip starts again at two way)", async () => {
    const r = await route([{ name: "Stop 1" }, { name: "Stop 2" }]);
    const left = await learner("left");
    await ok(ride(left, r.id, r.stops[0], "one_way"));
    await owner(`UPDATE learners SET active = false, archived_at = now() WHERE id = $1`, [left]);
    expect((await unassign(left)).statusCode).toBe(204);
    expect(await rows(left)).toEqual([]);
    expect(await events(left)).toHaveLength(1);

    const again = await learner("again");
    await ok(ride(again, r.id, r.stops[0], "one_way"));
    expect((await unassign(again)).statusCode).toBe(204);
    const back = await ok(ride(again, r.id, r.stops[1]));
    expect(back.assignment).toMatchObject({ learner_id: again, route_id: r.id, stop_id: r.stops[1], trip: "two_way" });
    expect((await bus(again)).json().assignment.stop_id).toBe(r.stops[1]);
  });

  it("frees the seat: a route whose vehicle is full takes another rider once one is taken off", async () => {
    const r = await route([{ name: "Stop 1" }]);
    const plate = `LU${randomUUID().slice(0, 6).toUpperCase()}`;
    const vehicle = (await ok(tapi("POST", "/vehicles", { plate_number: plate, capacity: 1 }), 201)).vehicle.id as string;
    expect((await tapi("POST", `/vehicles/${vehicle}/assignments`, { driver_user_id: driverUserId, route_id: r.id })).statusCode).toBe(204);
    const first = await learner("first");
    const second = await learner("second");
    await ok(ride(first, r.id, r.stops[0]));
    expect((await ride(second, r.id, r.stops[0])).statusCode).toBe(409);
    expect((await unassign(first)).statusCode).toBe(204);
    expect((await ride(second, r.id, r.stops[0])).statusCode).toBe(200);
  });

  it("stops transport billing from the next run and leaves an invoice already written alone", async () => {
    // only this test's learners may be active: billing covers the whole school
    await owner(`UPDATE learners SET active = false, archived_at = now() WHERE tenant_id = $1 AND active`, [A()]);
    const s = await school();
    const band = (await ok(fapi("POST", "/transport/fare-bands", { name: `Zone ${s.tag}`, areas: "", two_way_minor: ksh(3_500) }, admin), 201)).fare_band.id as string;
    const r = await route([{ name: "Zone stop", band }]);
    const one = await learner("one");
    const two = await learner("two");
    await learner("walker");
    await ok(ride(one, r.id, r.stops[0]));
    await ok(ride(two, r.id, r.stops[0]));
    await ok(fapi("POST", "/fees", { name: `Transport ${s.tag}`, applies_to: "all", source: "transport", amounts: s.terms.map((t) => ({ term_id: t, amount_minor: 0 })) }), 201);
    const preview = async (term: string) => (await ok(fapi("GET", `/terms/${term}/billing-preview`))).billing_preview as Json;
    const total = async (term: string, learnerId: string) =>
      (await owner<{ total: number }>(`SELECT total_minor::int AS total FROM finance_invoices WHERE term_id = $1 AND learner_id = $2 AND voided_at IS NULL`, [term, learnerId]))[0]?.total ?? null;

    expect(await preview(s.terms[0])).toMatchObject({ would_create: 2, nothing_to_bill: 1, problems: [], total_minor: ksh(7_000) });
    await ok(fapi("POST", "/billing-runs", { term_id: s.terms[0], due_on: "2035-12-31" }), 201);
    expect(await total(s.terms[0], one)).toBe(ksh(3_500));

    expect((await unassign(one)).statusCode).toBe(204);

    // Term 1's invoice is as it was written; Term 2 bills only the learner still on the bus
    expect(await total(s.terms[0], one)).toBe(ksh(3_500));
    expect(await preview(s.terms[1])).toMatchObject({ would_create: 1, nothing_to_bill: 2, problems: [], total_minor: ksh(3_500) });

    // back on the bus: billed again
    await ok(ride(one, r.id, r.stops[0]));
    expect(await preview(s.terms[1])).toMatchObject({ would_create: 2, total_minor: ksh(7_000) });
  });

  it("answers an unknown learner, another school's learner and a malformed id as errors, and never touches another school's rider", async () => {
    const bRoute = await route([{ name: "B stop" }], ids.tenantB, adminB);
    const bLearner = await learner("b-rider", { tenant: ids.tenantB });
    await ok(ride(bLearner, bRoute.id, bRoute.stops[0], undefined, adminB, ids.tenantB));

    for (const call of [bus, unassign]) {
      const unknown = await call(randomUUID());
      expect(unknown.statusCode, unknown.body).toBe(404);
      expect(unknown.json().error.code).toBe("not_found");
      // school B's learner named by school A's administrator: the same answer as no learner at all
      expect((await call(bLearner)).statusCode).toBe(404);
      const malformed = await call("not-a-uuid");
      expect(malformed.statusCode, malformed.body).toBe(400);
      // school B's administrator naming school A is refused outright
      const aLearner = await learner("a-walker");
      expect((await call(aLearner, adminB, A())).statusCode).toBe(403);
    }
    // and the rider of school B is still on the bus
    expect(await rows(bLearner)).toHaveLength(1);
    expect(await events(bLearner)).toEqual([]);
    expect((await bus(bLearner, adminB, ids.tenantB)).json().assignment).toMatchObject({ learner_id: bLearner, tenant_id: ids.tenantB });
    // school B's own administrator takes their own rider off
    expect((await unassign(bLearner, adminB, ids.tenantB)).statusCode).toBe(204);
    expect(await rows(bLearner)).toEqual([]);
  });

  it("is for the transport office only: a teacher, a driver and a caller with no sign-in are refused, whatever the id, and the rider stays", async () => {
    const r = await route([{ name: "Stop 1" }]);
    const rider = await learner("rider");
    await ok(ride(rider, r.id, r.stops[0]));
    for (const token of [teacher, driver]) {
      for (const id of [rider, randomUUID(), "not-a-uuid"]) {
        const g = await bus(id, token);
        expect(g.statusCode, `GET ${id}: ${g.body}`).toBe(403);
        const d = await unassign(id, token);
        expect(d.statusCode, `DELETE ${id}: ${d.body}`).toBe(403);
      }
    }
    expect((await bus(rider, null)).statusCode).toBe(401);
    expect((await unassign(rider, null)).statusCode).toBe(401);
    expect(await rows(rider)).toHaveLength(1);
    expect(await events(rider)).toEqual([]);
  });

  it("the application role can delete only its own school's rows, and nothing else on the table", async () => {
    const q = async (sql: string) => (await owner<Json>(sql))[0]!;
    expect(
      await q(`SELECT has_table_privilege('figbloom_app', 'learner_transport', 'DELETE') AS del,
                      has_table_privilege('figbloom_app', 'learner_transport', 'UPDATE') AS upd,
                      has_table_privilege('figbloom_app', 'learner_transport', 'TRUNCATE') AS trunc,
                      has_column_privilege('figbloom_app', 'learner_transport', 'learner_id', 'UPDATE') AS learner_col,
                      has_column_privilege('figbloom_app', 'learner_transport', 'tenant_id', 'UPDATE') AS tenant_col,
                      has_column_privilege('figbloom_app', 'learner_transport', 'trip', 'UPDATE') AS trip_col`),
    ).toEqual({ del: true, upd: false, trunc: false, learner_col: false, tenant_col: false, trip_col: true });
  });
});
