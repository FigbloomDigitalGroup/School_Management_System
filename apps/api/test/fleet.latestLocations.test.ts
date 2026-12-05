import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";
import { createTestApp, type FixtureIds } from "./support.js";

/**
 * Buses for polling (FIG-1875, B7): ONE read of the latest known position of every active vehicle,
 * `GET /v1/tenants/{tenantId}/vehicle-locations/latest`, through the real figbloom_app login.
 * Negative first (who is refused, what a bad request answers, what never crosses a school), then the data, then `since` and paging.
 * It shows exactly what `GET /vehicles/{vehicleId}/locations` shows, to exactly the same holders, so this file also checks the two agree.
 */

type Ctx = Awaited<ReturnType<typeof createTestApp>>;
type Json = Record<string, any>;

const PASSWORD = "correct-horse-battery";
const spec = loadSpec();
const LATEST = "/vehicle-locations/latest";

describe("the latest position of every bus, in one read (FIG-1875)", () => {
  let ctx: Ctx;
  let ids: FixtureIds;
  const tok: Record<string, string> = {};
  const V: Record<string, string> = {};
  const q = (sql: string, params: unknown[] = []) => ctx.pool.query(sql, params);
  const A = () => ids.tenantA;
  const B = () => ids.tenantB;

  const call = (method: "GET" | "POST", who: string | null, path: string, payload?: unknown, tenant: string = ids.tenantA) =>
    ctx.app.inject({
      method,
      url: `/v1/tenants/${tenant}${path}`,
      headers: { ...(who ? { authorization: `Bearer ${tok[who]}` } : {}), "x-tenant-id": tenant },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  const get = (who: string | null, path: string, tenant?: string) => call("GET", who, path, undefined, tenant);
  const enc = (iso: string) => encodeURIComponent(iso);
  const errCode = (res: { json: () => Json }): string => res.json().error.code as string;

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
  async function vehicle(plate: string, tenant = A(), who = "admin"): Promise<string> {
    const r = await call("POST", who, "/vehicles", { plate_number: plate, capacity: 30 }, tenant);
    expect(r.statusCode, r.body).toBe(201);
    return r.json().vehicle.id as string;
  }
  /** A GPS fix written straight to the table, so its recorded_at is exact and may be older than one stored before it. */
  async function fix(tenant: string, vehicleId: string, recordedAt: string, lat: number, lng: number, extra: { speed?: number; heading?: number } = {}): Promise<string> {
    return (
      await q(
        `INSERT INTO vehicle_locations (tenant_id, vehicle_id, lat, lng, speed_kmh, heading, recorded_at) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [tenant, vehicleId, lat, lng, extra.speed ?? null, extra.heading ?? null, recordedAt],
      )
    ).rows[0]!.id as string;
  }
  const conforms = (status: number, body: unknown) => {
    const schema = responseSchema(spec, "get", "/v1/tenants/{tenantId}/vehicle-locations/latest", status);
    expect(typeof schema).toBe("object");
    const errs = validate(spec, schema as never, body);
    expect(errs, errs.join("; ")).toEqual([]);
  };
  const plates = (res: { json: () => Json }) => (res.json().vehicles as Json[]).map((v) => v.plate_number as string);

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    const officer = await member("Olive Officer", "teacher", "TC-0002", A());
    await q(`INSERT INTO staff_area_grants (tenant_id, user_id, area) VALUES ($1, $2, 'transport')`, [A(), officer]);
    await member("Driver One", "driver", "DR-0001", A());
    await member("Student One", "student", "ST-0001", A());
    await member("Admin B", "school_admin", "AD-0002", B());
    tok.admin = await emailLogin("admin-a@example.com");
    tok.super = await emailLogin("super@example.com");
    tok.officer = await login(A(), "TC-0002");
    tok.teacher = await login(A(), "TC-0001");
    tok.parent = await login(A(), "PT-0001");
    tok.student = await login(A(), "ST-0001");
    tok.driver = await login(A(), "DR-0001");
    tok.adminB = await login(B(), "AD-0002");

    V.a = await vehicle("KLA 100A");
    V.b = await vehicle("KLB 200B");
    V.c = await vehicle("KLC 300C");
    V.never = await vehicle("KLD 400D"); // never reported
    V.gone = await vehicle("KLE 500E"); // reported, then taken out of service
    V.b1 = await vehicle("KLB 900B", B(), "adminB");

    // A: three fixes, the newest by recorded_at stored FIRST (a late upload of an older fix must not replace it)
    await fix(A(), V.a!, "2026-06-01T10:00:00Z", -1.2, 36.8, { speed: 40, heading: 90 });
    await fix(A(), V.a!, "2026-06-01T09:00:00Z", -1.1, 36.7);
    await fix(A(), V.a!, "2026-06-01T08:00:00Z", -1.0, 36.6);
    await fix(A(), V.b!, "2026-06-02T07:30:00Z", -1.3, 36.9);
    await fix(A(), V.c!, "2026-06-03T12:00:00Z", -1.4, 37.0, { speed: 0 });
    await fix(A(), V.gone!, "2026-06-04T12:00:00Z", -1.5, 37.1);
    await q(`UPDATE vehicles SET active = false WHERE id = $1`, [V.gone]);
    await fix(B(), V.b1!, "2026-06-05T12:00:00Z", -1.6, 37.2);
  }, 120_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  // ---------------------------------------------------------------------------------------------- negative first
  it("refuses everyone who may not read the fleet, exactly as the per-vehicle read does", async () => {
    expect((await get(null, LATEST)).statusCode).toBe(401);
    for (const who of ["teacher", "parent", "student", "driver"]) {
      const res = await get(who, LATEST);
      expect(res.statusCode, `${who}: ${res.body}`).toBe(403);
      // the same answer as the neighbour they are also refused
      expect((await get(who, `/vehicles/${V.a}/locations`)).statusCode, who).toBe(403);
    }
    // the check comes before the query is read: a refused caller never learns a parameter is wrong
    for (const qs of ["?since=nonsense", "?colour=red", "?sort=plate"]) {
      expect((await get("teacher", `${LATEST}${qs}`)).statusCode, qs).toBe(403);
    }
    // another school's administrator, asking for school A, is refused (not a member there)
    expect((await get("adminB", LATEST, A())).statusCode).toBe(403);
  });

  it("is strict about its query once the caller is allowed", async () => {
    for (const qs of ["?colour=red", "?sort=plate", "?since=yesterday", "?since=2026-06-01", "?since=2026-06-01T10:00:00", "?limit=0", "?limit=201"]) {
      const res = await get("admin", `${LATEST}${qs}`);
      expect(res.statusCode, `${qs}: ${res.body}`).toBe(400);
      expect(errCode(res)).toBe("validation_error");
    }
  });

  // ---------------------------------------------------------------------------------------------- the data
  it("gives the newest fix of each active vehicle, by plate; a vehicle that never reported has no location; an inactive one is left out", async () => {
    const res = await get("admin", LATEST);
    expect(res.statusCode, res.body).toBe(200);
    conforms(200, res.json());
    expect(plates(res)).toEqual(["KLA 100A", "KLB 200B", "KLC 300C", "KLD 400D"]);
    const [a, b, c, never] = res.json().vehicles as [Json, Json, Json, Json];
    expect(a.vehicle_id).toBe(V.a);
    // the newest by recorded_at, although it was stored before the two older ones
    expect(a.location).toMatchObject({ lat: -1.2, lng: 36.8, speed_kmh: 40, heading: 90, recorded_at: "2026-06-01T10:00:00.000Z", trip_id: null });
    expect(b.location).toMatchObject({ lat: -1.3, lng: 36.9, speed_kmh: null, heading: null, recorded_at: "2026-06-02T07:30:00.000Z" });
    expect(c.location).toMatchObject({ lat: -1.4, lng: 37.0, speed_kmh: 0 });
    expect(never.location).toBeNull();
    expect(res.json().page.next_cursor).toBeNull();
    // nothing of school B, and school B sees nothing of school A
    expect(plates(res)).not.toContain("KLB 900B");
    const other = await get("adminB", LATEST, B());
    expect(other.statusCode).toBe(200);
    expect(plates(other)).toEqual(["KLB 900B"]);
  });

  it("agrees with GET /vehicles/{vehicleId}/locations and with GET /vehicles, and the same holders may read it", async () => {
    const latest = (await get("admin", LATEST)).json().vehicles as Json[];
    const active = (await get("admin", "/vehicles?limit=200")).json().vehicles as Json[];
    expect(latest.map((v) => v.vehicle_id).sort()).toEqual(active.map((v) => v.id).sort());
    for (const v of latest.filter((x) => x.location)) {
      const one = await get("admin", `/vehicles/${v.vehicle_id}/locations?limit=1`);
      expect(one.statusCode, one.body).toBe(200);
      expect(one.json().locations[0]).toMatchObject({ id: v.location.id, lat: v.location.lat, lng: v.location.lng, recorded_at: v.location.recorded_at, expires_at: v.location.expires_at });
    }
    // the Transport area, and a platform super administrator acting in the school, read the same rows
    for (const who of ["officer", "super"]) {
      const res = await get(who, LATEST);
      expect(res.statusCode, `${who}: ${res.body}`).toBe(200);
      expect(res.json().vehicles).toEqual(latest);
    }
  });

  it("a fix that arrives late with an old time does not become the latest, and a newer one does", async () => {
    await fix(A(), V.b!, "2026-06-02T06:00:00Z", -9, -9);
    expect(((await get("admin", LATEST)).json().vehicles as Json[]).find((v) => v.vehicle_id === V.b)!.location.lat).toBe(-1.3);
    await fix(A(), V.b!, "2026-06-02T09:00:00Z", -1.35, 36.95);
    expect(((await get("admin", LATEST)).json().vehicles as Json[]).find((v) => v.vehicle_id === V.b)!.location).toMatchObject({ lat: -1.35, recorded_at: "2026-06-02T09:00:00.000Z" });
  });

  it("a fix posted through the API is what the next read shows", async () => {
    const posted = await call("POST", "admin", `/vehicles/${V.never}/locations`, { lat: -1.9, lng: 36.5, speed_kmh: 12 });
    expect(posted.statusCode, posted.body).toBe(201);
    const res = await get("admin", LATEST);
    const row = (res.json().vehicles as Json[]).find((v) => v.vehicle_id === V.never)!;
    expect(row.location).toMatchObject({ id: posted.json().location.id, lat: -1.9, lng: 36.5, speed_kmh: 12 });
    conforms(200, res.json());
  });

  // ---------------------------------------------------------------------------------------------- since and paging
  it("`since` keeps the vehicles whose newest fix was recorded at or after it; a vehicle with no fix is left out", async () => {
    const at = async (iso: string) => plates(await get("admin", `${LATEST}?since=${enc(iso)}`));
    expect(await at("2026-06-02T09:00:00Z")).toEqual(["KLB 200B", "KLC 300C", "KLD 400D"]); // inclusive; KLD got a fix just now
    expect(await at("2026-06-02T09:00:00.001Z")).toEqual(["KLC 300C", "KLD 400D"]);
    expect(await at("2026-06-02T12:00:00+03:00")).toEqual(["KLB 200B", "KLC 300C", "KLD 400D"]); // the same instant as 09:00Z
    expect(await at("2026-06-01T10:00:00Z")).toEqual(["KLA 100A", "KLB 200B", "KLC 300C", "KLD 400D"]);
    expect(await at("2099-01-01T00:00:00Z")).toEqual([]);
    // a vehicle's older fixes never make it "recent": KLA's 10:00 fix is its newest, so a time after it leaves KLA out
    expect(await at("2026-06-01T10:00:00.001Z")).not.toContain("KLA 100A");
  });

  it("pages by plate, and a cursor is bound to the `since` it was made under", async () => {
    const first = await get("admin", `${LATEST}?limit=2`);
    expect(plates(first)).toEqual(["KLA 100A", "KLB 200B"]);
    const cursor = first.json().page.next_cursor as string;
    expect(cursor).toBeTruthy();
    const second = await get("admin", `${LATEST}?limit=2&cursor=${cursor}`);
    expect(plates(second)).toEqual(["KLC 300C", "KLD 400D"]);
    expect(second.json().page.next_cursor).toBeNull();
    const since = enc("2026-06-01T00:00:00Z");
    const f2 = await get("admin", `${LATEST}?limit=2&since=${since}`);
    const c2 = f2.json().page.next_cursor as string;
    expect((await get("admin", `${LATEST}?limit=2&since=${since}&cursor=${c2}`)).statusCode).toBe(200);
    for (const qs of [`?limit=2&cursor=${c2}`, `?limit=2&since=${enc("2026-06-02T00:00:00Z")}&cursor=${c2}`, `?limit=2&since=${since}&cursor=${cursor}`]) {
      const bad = await get("admin", `${LATEST}${qs}`);
      expect(bad.statusCode, qs).toBe(400);
      expect(errCode(bad)).toBe("validation_error");
    }
  });
});
