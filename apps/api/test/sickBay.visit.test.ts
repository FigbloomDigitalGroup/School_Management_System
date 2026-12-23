import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";
import { createTestApp, type FixtureIds } from "./support.js";

/**
 * The sick bay visit (W2.3, docs/SICK-BAY-VISIT.md, migration 137), through the real figbloom_app login:
 *   1. time_in on create and patch, with a correction reason and its history,
 *   2. medicine given at a visit, plain and taken off a Medical stock line (a real `used` movement),
 *   3. the nurse's stock picker,
 *   4. marking the register from a visit.
 * Negative first inside each part (who is refused, what a bad request answers, what never crosses a school), then the data.
 *
 * Fixture clock: school A runs on the default Africa/Nairobi (UTC+3, no daylight saving), school B on UTC. Fixed instants below are UTC.
 */

type Ctx = Awaited<ReturnType<typeof createTestApp>>;
type Json = Record<string, any>;

const PASSWORD = "correct-horse-battery";
const spec = loadSpec();
const VISITS = "/health/sick-bay/visits";
const iso = (msFromNow: number) => new Date(Date.now() + msFromNow).toISOString();
const MIN = 60_000;
const DAY = 86_400_000;
const nairobiDay = (d: Date = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Nairobi" }).format(d);
const plusDays = (day: string, n: number) => new Date(Date.parse(`${day}T12:00:00Z`) + n * DAY).toISOString().slice(0, 10);

describe("sick bay visit: time in, medicine given, stock picker, register mark (W2.3)", () => {
  let ctx: Ctx;
  let ids: FixtureIds;
  const tok: Record<string, string> = {};
  const U: Record<string, string> = {}; // user ids
  const L: Record<string, string> = {}; // learners
  const q = (sql: string, params: unknown[] = []) => ctx.pool.query(sql, params);
  const rows = async (sql: string, params: unknown[] = []): Promise<Json[]> => (await q(sql, params)).rows;
  const A = () => ids.tenantA;
  const B = () => ids.tenantB;

  const call = (method: "GET" | "POST" | "PATCH", who: string | null, path: string, payload?: unknown, tenant: string = ids.tenantA, headers: Record<string, string> = {}) =>
    ctx.app.inject({
      method,
      url: `/v1/tenants/${tenant}${path}`,
      headers: { ...(who ? { authorization: `Bearer ${tok[who]}` } : {}), "x-tenant-id": tenant, ...headers },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  const get = (who: string | null, path: string, tenant?: string) => call("GET", who, path, undefined, tenant);
  const post = (who: string | null, path: string, payload: unknown, tenant?: string, headers?: Record<string, string>) => call("POST", who, path, payload, tenant, headers);
  const patch = (who: string | null, path: string, payload: unknown, tenant?: string) => call("PATCH", who, path, payload, tenant);
  const conforms = (method: string, specPath: string, status: number, body: unknown) => {
    const schema = responseSchema(spec, method, specPath, status);
    expect(typeof schema, `${method} ${specPath} ${status}: ${String(schema)}`).toBe("object");
    const errs = validate(spec, schema as never, body);
    expect(errs, `${specPath} ${status}: ${errs.join("; ")}`).toEqual([]);
  };
  const SB = "/v1/tenants/{tenantId}/health/sick-bay";

  // ------------------------------------------------------------------------------------------------- the world
  async function newUser(email: string | null, name: string): Promise<string> {
    const id = randomUUID();
    await q(`INSERT INTO users (id, email, password_hash, full_name, status) SELECT $1, $2, password_hash, $3, 'active' FROM users WHERE id = $4`, [id, email, name, ids.adminA]);
    return id;
  }
  async function member(name: string, role: string, loginId: string, tenant: string): Promise<string> {
    const userId = await newUser(null, name);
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
  async function learner(tenant: string, admission: string, name: string): Promise<string> {
    return (await rows(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`, [tenant, admission, name]))[0]!.id as string;
  }
  /** A visit made by the migrator (so its times and outcome can be anything), discharged when `out` is given. */
  async function visit(tenant: string, learnerId: string, timeIn: string, opts: { out?: string; outcome?: string; referred?: string } = {}): Promise<string> {
    return (await rows(
      `INSERT INTO sick_bay_visits (tenant_id, learner_id, time_in, complaint, outcome, referred_to, time_out, logged_by)
       VALUES ($1, $2, $3::timestamptz, 'Headache', $4, $5, $6::timestamptz, $7) RETURNING id`,
      [tenant, learnerId, timeIn, opts.outcome ?? null, opts.referred ?? null, opts.out ?? null, ids.adminA],
    ))[0]!.id as string;
  }
  /** An open visit made through the API by the nurse (time in = now unless given). */
  async function openVisit(learnerId = L.amina!, timeIn?: string, who = "nurse"): Promise<string> {
    const r = await post(who, VISITS, { learner_id: learnerId, complaint: "Stomach ache", ...(timeIn ? { time_in: timeIn } : {}) });
    expect(r.statusCode, r.body).toBe(201);
    return r.json().visit.id as string;
  }
  async function item(tenant: string, name: string, opts: { category?: string; tracking?: string; quantity?: number; unit?: string | null; retired?: boolean } = {}): Promise<string> {
    return (await rows(
      `INSERT INTO inventory_items (tenant_id, name, category, tracking, quantity, unit, retired_at) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [tenant, name, opts.category ?? "medical", opts.tracking ?? "stock", opts.tracking === "asset" ? 1 : (opts.quantity ?? 20), opts.unit === undefined ? "tablets" : opts.unit, opts.retired ? new Date().toISOString() : null],
    ))[0]!.id as string;
  }
  const quantityOf = async (itemId: string): Promise<number> => (await rows(`SELECT quantity FROM inventory_items WHERE id = $1`, [itemId]))[0]!.quantity as number;
  const movementsOf = (itemId: string) => rows(`SELECT * FROM inventory_movements WHERE item_id = $1 ORDER BY created_at, id`, [itemId]);
  const medsOf = (visitId: string) => rows(`SELECT * FROM visit_medications WHERE visit_id = $1 ORDER BY given_at, id`, [visitId]);
  const correctionsOf = (visitId: string) =>
    rows(`SELECT reason, corrected_by, row_version, previous_time_in, new_time_in FROM sick_bay_visit_corrections WHERE visit_id = $1 ORDER BY row_version, corrected_at`, [visitId]);
  const visitRow = async (visitId: string): Promise<Json> => (await rows(`SELECT * FROM sick_bay_visits WHERE id = $1`, [visitId]))[0]!;
  const eventsOf = (type: string, visitId?: string): Promise<Json[]> =>
    rows(
      `SELECT detail, tenant_id, actor_user_id FROM security_audit_events WHERE event_type = $1 AND tenant_id = $2 ${visitId ? `AND detail->>'visitId' = $3` : ""} ORDER BY occurred_at, id`,
      visitId ? [type, A(), visitId] : [type, A()],
    );
  const idem = () => ({ "idempotency-key": `w23-${randomUUID()}` });

  /** The statements the application's pool ran while `fn` ran, counted when their text contains `needle`. */
  async function countStatements(needle: string, fn: () => Promise<unknown>): Promise<number> {
    let n = 0;
    const pool = ctx.runtimePool as unknown as { connect: () => Promise<pg.PoolClient> };
    const originalConnect = pool.connect.bind(ctx.runtimePool);
    const wrapped: Array<{ client: pg.PoolClient; query: pg.PoolClient["query"] }> = [];
    pool.connect = async () => {
      const client = await originalConnect();
      if (wrapped.some((w) => w.client === client)) return client; // a pooled client handed out twice is wrapped once, or it counts twice
      const query = client.query;
      wrapped.push({ client, query });
      (client as unknown as { query: unknown }).query = (...args: unknown[]) => {
        const first = args[0];
        const text = typeof first === "string" ? first : (first as { text?: string } | undefined)?.text ?? "";
        if (text.includes(needle)) n++;
        return (query as (...a: unknown[]) => unknown).apply(client, args);
      };
      return client;
    };
    try {
      await fn();
    } finally {
      pool.connect = originalConnect;
      for (const w of wrapped) (w.client as unknown as { query: unknown }).query = w.query;
    }
    return n;
  }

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

  // The register fixtures: a 2026 year with two terms, a 2027 year, classes, and learners in them.
  let year26: string;
  let year27: string;
  let term1: string;
  let class26: string;
  let class26b: string;
  let class27: string;

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    const nurse = await member("Nora Nurse", "teacher", "TC-0002", A());
    await q(`INSERT INTO staff_area_grants (tenant_id, user_id, area) VALUES ($1, $2, 'medical')`, [A(), nurse]);
    U.nurse = nurse;
    await member("Student One", "student", "ST-0001", A());
    await member("Driver One", "driver", "DR-0001", A());
    await member("Admin B", "school_admin", "AD-0002", B());
    const delegate = await newUser("med-delegate@example.com", "Olu Delegate");
    await q(`INSERT INTO organization_memberships (user_id, organization_id, role) VALUES ($1, $2, 'org_admin')`, [delegate, ids.orgA]);
    await q(`INSERT INTO org_admin_school_delegations (organization_id, tenant_id, delegate_user_id, permission_code, granted_by) VALUES ($1, $2, $3, 'area.medical', $4)`, [ids.orgA, A(), delegate, ids.orgAdmin]);
    U.delegate = delegate;
    U.admin = ids.adminA;
    tok.admin = await emailLogin("admin-a@example.com");
    tok.super = await emailLogin("super@example.com");
    tok.orgAdmin = await emailLogin("orgadmin@example.com");
    tok.delegate = await emailLogin("med-delegate@example.com");
    tok.nurse = await login(A(), "TC-0002");
    tok.teacher = await login(A(), "TC-0001");
    tok.parent = await login(A(), "PT-0001");
    tok.student = await login(A(), "ST-0001");
    tok.driver = await login(A(), "DR-0001");
    tok.adminB = await login(B(), "AD-0002");

    L.amina = await learner(A(), "W23-1", "Amina Sickbay");
    L.brian = await learner(A(), "W23-2", "Brian Sickbay");
    L.cynthia = await learner(A(), "W23-3", "Cynthia Sickbay");
    L.noclass = await learner(A(), "W23-4", "Noclass Sickbay");
    L.mover = await learner(A(), "W23-5", "Mover Sickbay");
    L.late = await learner(A(), "W23-6", "Latecomer Sickbay");
    L.bea = await learner(B(), "W23-B1", "Bea OtherSchool");

    year26 = (await rows(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on, is_current) VALUES ($1, '2026', '2026-01-01', '2026-12-31', true) RETURNING id`, [A()]))[0]!.id as string;
    year27 = (await rows(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on, is_current) VALUES ($1, '2027', '2027-01-01', '2027-12-31', false) RETURNING id`, [A()]))[0]!.id as string;
    term1 = (await rows(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on, is_current) VALUES ($1, $2, 1, 'Term 1', '2026-01-05', '2026-04-10', false) RETURNING id`, [A(), year26]))[0]!.id as string;
    await q(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on, is_current) VALUES ($1, $2, 2, 'Term 2', '2026-05-04', '2026-08-07', false)`, [A(), year26]);
    class26 = (await rows(`INSERT INTO classes (tenant_id, academic_year_id, name, form_level, education_level) VALUES ($1, $2, 'Grade 4 (2026)', 4, 'primary') RETURNING id`, [A(), year26]))[0]!.id as string;
    class26b = (await rows(`INSERT INTO classes (tenant_id, academic_year_id, name, form_level, education_level) VALUES ($1, $2, 'Grade 3 (2026)', 3, 'primary') RETURNING id`, [A(), year26]))[0]!.id as string;
    class27 = (await rows(`INSERT INTO classes (tenant_id, academic_year_id, name, form_level, education_level) VALUES ($1, $2, 'Grade 5 (2027)', 5, 'primary') RETURNING id`, [A(), year27]))[0]!.id as string;
    for (const l of [L.amina, L.brian, L.cynthia]) await q(`INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id) VALUES ($1, $2, $3, $4)`, [A(), l, class26, year26]);
    // Mover: was in Grade 3 in 2026 (archived when promoted) and is in Grade 5 in 2027. Late: only in 2027.
    await q(`INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id, active, archived_at) VALUES ($1, $2, $3, $4, false, now())`, [A(), L.mover, class26b, year26]);
    await q(`INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id) VALUES ($1, $2, $3, $4)`, [A(), L.mover, class27, year27]);
    await q(`INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id) VALUES ($1, $2, $3, $4)`, [A(), L.late, class27, year27]);
  }, 240_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  // ================================================================================================= 1. who may
  describe("who may use the new routes", () => {
    // [principal, may give medicine and mark the register (resource.medical.write), may read the stock picker (resource.medical.read)]
    const MATRIX: Array<[string, boolean]> = [
      ["admin", true],
      ["super", true],
      ["nurse", true],
      ["delegate", true], // an organisation administrator with area.medical delegated
      ["teacher", false],
      ["parent", false],
      ["student", false],
      ["driver", false],
      ["orgAdmin", false],
    ];

    it("medicine given: 201 for the Medical area, administrators and a delegate; 403 for everyone else; 401 anonymous; a refusal adds nothing", async () => {
      const v = await openVisit();
      for (const [who, ok] of MATRIX) {
        const before = (await medsOf(v)).length;
        const res = await post(who, `${VISITS}/${v}/medications`, { drug: "Paracetamol", dose: `500 mg (${who})` });
        expect(res.statusCode, `${who} ${res.body}`).toBe(ok ? 201 : 403);
        expect((await medsOf(v)).length, who).toBe(before + (ok ? 1 : 0));
      }
      expect((await post(null, `${VISITS}/${v}/medications`, { drug: "x", dose: "y" })).statusCode).toBe(401);
    });

    it("the register mark: 200 for the same people; 403 for everyone else (a teacher too); 401 anonymous; a refusal stamps nothing", async () => {
      for (const [who, ok] of MATRIX) {
        const v = await visit(A(), L.cynthia!, "2026-03-09T06:00:00Z", { out: "2026-03-09T06:30:00Z", outcome: "home" });
        const res = await post(who, `${VISITS}/${v}/attendance`, { mark: "excused" });
        expect(res.statusCode, `${who} ${res.body}`).toBe(ok ? 200 : 403);
        expect((await visitRow(v)).attendance_mark, who).toBe(ok ? "excused" : null);
      }
      const v = await visit(A(), L.cynthia!, "2026-03-09T06:00:00Z", { out: "2026-03-09T06:30:00Z", outcome: "home" });
      expect((await post(null, `${VISITS}/${v}/attendance`, { mark: "excused" })).statusCode).toBe(401);
    });

    it("the nurse gets no wider register or stock power from these routes", async () => {
      const reg = await post("nurse", "/attendance-registers", { learner_id: L.amina, class_id: class26, term_id: term1, taken_on: "2026-03-09", mark: "absent" });
      expect(reg.statusCode, reg.body).toBe(403);
      expect((await get("nurse", "/inventory/items")).statusCode).toBe(403);
      expect((await get("nurse", "/inventory/movements")).statusCode).toBe(403);
    });

    it("the stock picker: 200 for the Medical area, administrators and a delegate; 403 for everyone else; 401 anonymous", async () => {
      for (const [who, ok] of MATRIX) expect((await get(who, "/health/medical-stock")).statusCode, who).toBe(ok ? 200 : 403);
      expect((await get(null, "/health/medical-stock")).statusCode).toBe(401);
    });

    it("a refused caller always learns 403, never a 400 that shows how the body or query is read", async () => {
      const v = await openVisit();
      for (const who of ["teacher", "parent", "student", "driver", "orgAdmin"]) {
        expect((await post(who, `${VISITS}/${v}/medications`, { nonsense: true })).statusCode, `${who} medications`).toBe(403);
        expect((await post(who, `${VISITS}/${v}/attendance`, { mark: "present", extra: 1 })).statusCode, `${who} attendance`).toBe(403);
        expect((await get(who, "/health/medical-stock?limit=nope&foo=1")).statusCode, `${who} stock`).toBe(403);
      }
    });

    it("another school's administrator cannot reach this school's visits, and this school's cannot reach theirs", async () => {
      const v = await openVisit();
      for (const path of [`${VISITS}/${v}/medications`, `${VISITS}/${v}/attendance`]) {
        const res = await post("adminB", path, { drug: "x", dose: "y", mark: "excused" }, A());
        expect([401, 403, 404], `${path} ${res.statusCode}`).toContain(res.statusCode);
        expect(res.body).not.toContain(A());
      }
      expect([401, 403, 404]).toContain((await get("adminB", "/health/medical-stock", A())).statusCode);
      expect([401, 403, 404]).toContain((await get("admin", "/health/medical-stock", B())).statusCode);
      expect(await medsOf(v)).toEqual([]);
    });
  });

  // ================================================================================================= 2. time_in
  describe("time_in on create and patch", () => {
    it("a visit can be logged with the time the learner came in, with or without an offset form, and the event says whether it was sent", async () => {
      const at = new Date(Date.now() - 2 * 3_600_000);
      const withZ = await post("nurse", VISITS, { learner_id: L.amina, complaint: "Fell", time_in: at.toISOString() });
      expect(withZ.statusCode, withZ.body).toBe(201);
      expect(new Date(withZ.json().visit.time_in).getTime()).toBe(at.getTime());
      conforms("POST", `${SB}/visits`, 201, withZ.json());

      const offset = new Date(Date.now() - 3 * 3_600_000);
      const local = new Date(offset.getTime() + 3 * 3_600_000).toISOString().replace("Z", "+03:00");
      const withOffset = await post("nurse", VISITS, { learner_id: L.amina, complaint: "Fell again", time_in: local });
      expect(withOffset.statusCode, withOffset.body).toBe(201);
      expect(new Date(withOffset.json().visit.time_in).getTime()).toBe(offset.getTime());

      const plain = await post("nurse", VISITS, { learner_id: L.amina, complaint: "Headache" });
      expect(plain.statusCode, plain.body).toBe(201);
      expect(Math.abs(new Date(plain.json().visit.time_in).getTime() - Date.now())).toBeLessThan(30_000); // the default is still now

      expect((await eventsOf("health.sick_bay.visit_created", withZ.json().visit.id))[0]!.detail.timeInSupplied).toBe(true);
      expect((await eventsOf("health.sick_bay.visit_created", plain.json().visit.id))[0]!.detail.timeInSupplied).toBe(false);
    });

    it("bounds: at most 5 minutes ahead and 366 days back; anything that is not a time with an offset is a 400", async () => {
      const make = (time_in: unknown) => post("nurse", VISITS, { learner_id: L.brian, complaint: "Bounds", time_in });
      expect((await make(iso(4 * MIN))).statusCode, "4 minutes ahead").toBe(201);
      expect((await make(iso(6 * MIN))).statusCode, "6 minutes ahead").toBe(400);
      expect((await make(iso(DAY))).statusCode, "a day ahead").toBe(400);
      expect((await make(iso(-365 * DAY))).statusCode, "365 days back").toBe(201);
      expect((await make(iso(-367 * DAY))).statusCode, "367 days back").toBe(400);
      expect((await make("yesterday")).statusCode).toBe(400);
      expect((await make("2026-03-09T10:00:00")).statusCode, "no offset").toBe(400);
      expect((await make("2026-03-09")).statusCode, "a date only").toBe(400);
      expect((await make(1_700_000_000)).statusCode, "a number").toBe(400);
      expect((await make(null)).statusCode, "null").toBe(400);
      const bad = await make(iso(6 * MIN));
      expect(bad.json().error.code).toBe("validation_error");
    });

    it("an open visit's time_in changes only with a reason in the same request; the history keeps what it was, what it is, why and by whom", async () => {
      const v = await openVisit(L.amina, iso(-2 * 3_600_000));
      const before = await visitRow(v);
      const newTime = new Date(Date.now() - 3 * 3_600_000).toISOString();

      const noReason = await patch("nurse", `${VISITS}/${v}`, { time_in: newTime });
      expect(noReason.statusCode, noReason.body).toBe(400);
      expect(noReason.json().error.code).toBe("validation_error");
      const nullReason = await patch("nurse", `${VISITS}/${v}`, { time_in: newTime, correction_reason: null });
      expect(nullReason.statusCode).toBe(400);
      const shortReason = await patch("nurse", `${VISITS}/${v}`, { time_in: newTime, correction_reason: "ab" });
      expect(shortReason.statusCode).toBe(400);
      expect(new Date((await visitRow(v)).time_in).getTime()).toBe(new Date(before.time_in).getTime()); // nothing moved
      expect(await correctionsOf(v)).toEqual([]);

      const ok = await patch("nurse", `${VISITS}/${v}`, { time_in: newTime, correction_reason: "Came in at the 10 o'clock break" });
      expect(ok.statusCode, ok.body).toBe(200);
      expect(new Date(ok.json().visit.time_in).getTime()).toBe(new Date(newTime).getTime());
      expect(ok.json().visit.row_version).toBe(before.row_version + 1);
      conforms("PATCH", `${SB}/visits/{visitId}`, 200, ok.json());

      const history = await correctionsOf(v);
      expect(history.length).toBe(1);
      expect(history[0]).toMatchObject({ reason: "Came in at the 10 o'clock break", corrected_by: U.nurse, row_version: before.row_version + 1 });
      expect(new Date(history[0]!.previous_time_in).getTime()).toBe(new Date(before.time_in).getTime());
      expect(new Date(history[0]!.new_time_in).getTime()).toBe(new Date(newTime).getTime());
      expect((await visitRow(v)).correction_reason).toBeNull(); // consumed: it lives in the history only
    });

    it("the reason does not go stale: the next edit of an open visit needs no reason, writes no history, and cannot reuse the old one", async () => {
      const v = await openVisit(L.amina, iso(-2 * 3_600_000));
      await patch("nurse", `${VISITS}/${v}`, { time_in: iso(-3 * 3_600_000), correction_reason: "First correction" });
      const plain = await patch("nurse", `${VISITS}/${v}`, { treatment: "Rest" });
      expect(plain.statusCode, plain.body).toBe(200);
      expect((await correctionsOf(v)).length).toBe(1);
      // a second change of time_in is a new act and needs a reason of its own
      const again = await patch("nurse", `${VISITS}/${v}`, { time_in: iso(-4 * 3_600_000) });
      expect(again.statusCode).toBe(400);
      const withReason = await patch("nurse", `${VISITS}/${v}`, { time_in: iso(-4 * 3_600_000), correction_reason: "Second correction" });
      expect(withReason.statusCode, withReason.body).toBe(200);
      expect((await correctionsOf(v)).map((h) => h.reason)).toEqual(["First correction", "Second correction"]);
    });

    it("a change together with other fields is one statement and one history row", async () => {
      const v = await openVisit(L.brian, iso(-2 * 3_600_000));
      const r = await patch("nurse", `${VISITS}/${v}`, { time_in: iso(-90 * MIN), correction_reason: "Clock was wrong", treatment: "Ice pack", follow_up: "Check tomorrow" });
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json().visit).toMatchObject({ treatment: "Ice pack", follow_up: "Check tomorrow" });
      expect((await correctionsOf(v)).length).toBe(1);
    });

    it("a time equal to the current one is no change: no reason needed, no history, not in changedFields (also to the millisecond the API shows)", async () => {
      const v = await visit(A(), L.amina!, "2026-03-09T06:00:00.123456Z"); // microseconds in the database, milliseconds in the API
      const read = (await get("nurse", `${VISITS}/${v}`)).json().visit;
      expect(read.time_in).toBe("2026-03-09T06:00:00.123Z");
      const same = await patch("nurse", `${VISITS}/${v}`, { time_in: read.time_in, treatment: "Water" });
      expect(same.statusCode, same.body).toBe(200);
      expect(await correctionsOf(v)).toEqual([]);
      const exact = await visitRow(v);
      expect(exact.time_in.toISOString()).toBe("2026-03-09T06:00:00.123Z"); // the Date is millisecond-truncated by pg, the value was not touched:
      expect((await rows(`SELECT to_char(time_in AT TIME ZONE 'UTC', 'US') AS us FROM sick_bay_visits WHERE id = $1`, [v]))[0]!.us).toBe("123456");
      const events = await eventsOf("health.sick_bay.visit_updated", v);
      expect(events.at(-1)!.detail.changedFields).toEqual(["treatment"]);
      // a time one millisecond different is a change
      const moved = await patch("nurse", `${VISITS}/${v}`, { time_in: "2026-03-09T06:00:00.124Z" });
      expect(moved.statusCode).toBe(400);
    });

    it("bounds on a correction, and time_in cannot be after time_out", async () => {
      const v = await openVisit(L.amina, iso(-3 * 3_600_000));
      const reason = { correction_reason: "Wrong time" };
      expect((await patch("nurse", `${VISITS}/${v}`, { time_in: iso(6 * MIN), ...reason })).statusCode, "ahead").toBe(400);
      expect((await patch("nurse", `${VISITS}/${v}`, { time_in: iso(-367 * DAY), ...reason })).statusCode, "too old").toBe(400);
      expect((await patch("nurse", `${VISITS}/${v}`, { time_in: "not a time", ...reason })).statusCode).toBe(400);
      // discharging at the same time: the new time in must not be after the new time out
      expect((await patch("nurse", `${VISITS}/${v}`, { time_in: iso(-1 * MIN), time_out: iso(-30 * MIN), outcome: "class", ...reason })).statusCode).toBe(400);
      expect(await correctionsOf(v)).toEqual([]);
      const ok = await patch("nurse", `${VISITS}/${v}`, { time_in: iso(-90 * MIN), time_out: iso(-30 * MIN), outcome: "class", ...reason });
      expect(ok.statusCode, ok.body).toBe(200);
      // now discharged: a correction may not move time_in after time_out either
      const late = await patch("nurse", `${VISITS}/${v}`, { time_in: iso(-1 * MIN), correction_reason: "Wrong again" });
      expect(late.statusCode, late.body).toBe(400);
    });

    it("a discharged visit: the 409 finality rule still comes first; with a reason the time is corrected and recorded once", async () => {
      const inAt = new Date(Date.now() - 3 * 3_600_000).toISOString();
      const earlier = new Date(Date.now() - 4 * 3_600_000).toISOString();
      const v = await visit(A(), L.amina!, inAt, { out: new Date(Date.now() - 2 * 3_600_000).toISOString(), outcome: "class" });
      const noReason = await patch("nurse", `${VISITS}/${v}`, { time_in: earlier });
      expect(noReason.statusCode, noReason.body).toBe(409);
      // even a time that would be a 400 on an open visit is a 409 here: finality is checked first
      const future = await patch("nurse", `${VISITS}/${v}`, { time_in: iso(DAY) });
      expect(future.statusCode).toBe(409);
      expect((await visitRow(v)).row_version).toBe(1);

      const ok = await patch("nurse", `${VISITS}/${v}`, { time_in: earlier, correction_reason: "Entered an hour late" });
      expect(ok.statusCode, ok.body).toBe(200);
      expect(ok.json().visit.time_in).toBe(earlier);
      const history = await correctionsOf(v);
      expect(history.length, "one statement, one row").toBe(1);
      expect(history[0]).toMatchObject({ reason: "Entered an hour late", corrected_by: U.nurse });
      expect(history[0]!.previous_time_in.toISOString()).toBe(inAt);
      expect(history[0]!.new_time_in.toISOString()).toBe(earlier);
      const events = await eventsOf("health.sick_bay.visit_corrected", v);
      expect(events.at(-1)!.detail.changedFields).toContain("time_in");

      // the reason is spent: the next statement needs its own, and a correction that does not touch time_in records no times
      expect((await patch("nurse", `${VISITS}/${v}`, { treatment: "no reason" })).statusCode).toBe(409);
      const plain = await patch("nurse", `${VISITS}/${v}`, { treatment: "Water", correction_reason: "Added what was given" });
      expect(plain.statusCode, plain.body).toBe(200);
      const all = await correctionsOf(v);
      expect(all.length).toBe(2);
      expect(all[1]).toMatchObject({ reason: "Added what was given", previous_time_in: null, new_time_in: null });
      // a visit still cannot be reopened
      expect((await patch("nurse", `${VISITS}/${v}`, { time_out: null, correction_reason: "reopen" })).statusCode).toBe(409);
    });

    it("the audit event says time_in changed and never carries a name; the creating event carries no time", async () => {
      const v = await openVisit(L.amina, iso(-2 * 3_600_000));
      await patch("nurse", `${VISITS}/${v}`, { time_in: iso(-3 * 3_600_000), correction_reason: "Corrected" });
      const events = await eventsOf("health.sick_bay.visit_updated", v);
      expect(events.at(-1)!.detail.changedFields).toEqual(["time_in"]);
      for (const e of [...events, ...(await eventsOf("health.sick_bay.visit_created", v))]) {
        const text = JSON.stringify(e.detail);
        for (const name of ["Amina", "Sickbay", "Nora"]) expect(text).not.toContain(name);
      }
    });

    it("the database itself: time_in changes only with a reason and a signed-in user; identity stays immutable; the history cannot be written by the app", async () => {
      const v = await visit(A(), L.amina!, "2026-03-09T06:00:00Z");
      await asApp(A(), U.nurse!, async (c) => {
        expect(await code(c, `UPDATE sick_bay_visits SET time_in = '2026-03-09T05:00:00Z' WHERE id = $1`, [v])).toBe("23514");
        expect(await code(c, `UPDATE sick_bay_visits SET time_in = '2026-03-09T05:00:00Z', correction_reason = 'ab' WHERE id = $1`, [v])).toBe("23514");
        expect(await code(c, `UPDATE sick_bay_visits SET time_in = '2026-03-09T05:00:00Z', correction_reason = '   ' WHERE id = $1`, [v])).toBe("23514");
        expect(await code(c, `UPDATE sick_bay_visits SET time_in = '2026-03-09T05:00:00Z', correction_reason = 'a good reason' WHERE id = $1`, [v])).toBeUndefined();
        const h = await c.query(`SELECT count(*)::int AS n, max(reason) AS reason FROM sick_bay_visit_corrections WHERE visit_id = $1`, [v]);
        expect(h.rows[0]).toEqual({ n: 1, reason: "a good reason" });
        expect(await code(c, `INSERT INTO sick_bay_visit_corrections (tenant_id, visit_id, row_version, reason) VALUES ($1, $2, 9, 'forged')`, [A(), v])).toBe("42501");
        expect(await code(c, `UPDATE sick_bay_visit_corrections SET reason = 'edited' WHERE visit_id = $1`, [v])).toBe("42501");
        expect(await code(c, `DELETE FROM sick_bay_visit_corrections WHERE visit_id = $1`, [v])).toBe("42501");
        expect(await code(c, `UPDATE sick_bay_visits SET learner_id = $2 WHERE id = $1`, [v, L.brian])).toBe("42501"); // no column grant
        expect(await code(c, `UPDATE sick_bay_visits SET logged_by = NULL WHERE id = $1`, [v])).toBe("42501");
      });
      await asApp(A(), null, async (c) => {
        expect(await code(c, `UPDATE sick_bay_visits SET time_in = '2026-03-09T05:00:00Z', correction_reason = 'no user context' WHERE id = $1`, [v])).toBe("42501");
      });
      expect(await correctionsOf(v)).toEqual([]); // everything above was rolled back
      // the owner is held to the same guard
      const c = await ctx.pool.connect();
      try {
        await c.query("BEGIN");
        expect(await code(c, `UPDATE sick_bay_visits SET learner_id = $2 WHERE id = $1`, [v, L.brian])).toBe("23514");
        expect(await code(c, `UPDATE sick_bay_visits SET time_in = '2026-03-09T05:00:00Z', correction_reason = 'owner, no user' WHERE id = $1`, [v])).toBe("42501");
        // the two time columns come as a pair
        expect(await code(c, `INSERT INTO sick_bay_visit_corrections (tenant_id, visit_id, row_version, reason, previous_time_in) VALUES ($1, $2, 8, 'half a pair', now())`, [A(), v])).toBe("23514");
      } finally {
        await c.query("ROLLBACK");
        c.release();
      }
    });

    it("a time that moves a visit across the school's midnight is still recorded exactly", async () => {
      const v = await openVisit(L.amina, iso(-5 * 3_600_000));
      const newTime = `${plusDays(nairobiDay(), -2)}T20:59:59.999Z`; // 23:59:59.999 in Nairobi, two days ago
      const r = await patch("nurse", `${VISITS}/${v}`, { time_in: newTime, correction_reason: "Midnight" });
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json().visit.time_in).toBe(newTime);
    });
  });

  // ================================================================================================= 3. medicine given
  describe("medicine given at a visit (no stock)", () => {
    it("is recorded with who and when, is trimmed, shows in every response that carries the visit, and is never exposed beyond its fields", async () => {
      const timeIn = iso(-30 * MIN);
      const v = await openVisit(L.amina, timeIn);
      const created = await get("nurse", `${VISITS}/${v}`);
      expect(created.json().visit.medications).toEqual([]);

      const r = await post("nurse", `${VISITS}/${v}/medications`, { drug: "  Paracetamol  ", dose: " 500 mg  " });
      expect(r.statusCode, r.body).toBe(201);
      const med = r.json().medication;
      expect(Object.keys(med).sort()).toEqual(["dose", "drug", "given_at", "given_by", "id", "inventory_item_id", "stock_quantity", "visit_id"]);
      expect(med).toMatchObject({ visit_id: v, drug: "Paracetamol", dose: "500 mg", given_by: U.nurse, inventory_item_id: null, stock_quantity: null });
      expect(Math.abs(new Date(med.given_at).getTime() - Date.now())).toBeLessThan(30_000);
      conforms("POST", `${SB}/visits/{visitId}/medications`, 201, r.json());
      const stored = (await medsOf(v))[0]!;
      expect(stored.movement_id).toBeNull();
      expect(stored.drug).toBe("Paracetamol");

      // the single read, the board and the school list all carry it
      const single = (await get("nurse", `${VISITS}/${v}`)).json();
      expect(single.visit.medications).toEqual([med]);
      conforms("GET", `${SB}/visits/{visitId}`, 200, single);
      const board = (await get("nurse", "/health/sick-bay/board?limit=200")).json();
      conforms("GET", `${SB}/board`, 200, board);
      expect(board.visits.find((x: Json) => x.id === v).medications).toEqual([med]);
      // from the day the visit came in to today: from midnight to 00:30 in Nairobi, "30 minutes ago" is yesterday
      const listed = (await get("nurse", `${VISITS}?from=${nairobiDay(new Date(timeIn))}&to=${nairobiDay()}&limit=200`)).json();
      conforms("GET", `${SB}/visits`, 200, listed);
      expect(listed.visits.find((x: Json) => x.id === v).medications).toEqual([med]);
      // the patch response carries it too
      const patched = await patch("nurse", `${VISITS}/${v}`, { treatment: "Paracetamol given" });
      expect(patched.json().visit.medications).toEqual([med]);
      conforms("PATCH", `${SB}/visits/{visitId}`, 200, patched.json());
    });

    it("every visit the API returns carries medications, oldest first (then by id), and the list asks the database once however many visits there are", async () => {
      const v1 = await openVisit(L.amina, iso(-3 * 3_600_000));
      const t = (minAgo: number) => iso(-minAgo * MIN);
      const second = await post("nurse", `${VISITS}/${v1}/medications`, { drug: "Second", dose: "1", given_at: t(60) });
      const first = await post("nurse", `${VISITS}/${v1}/medications`, { drug: "First", dose: "1", given_at: t(120) });
      const sameTime = t(30);
      const c1 = await post("nurse", `${VISITS}/${v1}/medications`, { drug: "Tie A", dose: "1", given_at: sameTime });
      const c2 = await post("nurse", `${VISITS}/${v1}/medications`, { drug: "Tie B", dose: "1", given_at: sameTime });
      for (const r of [second, first, c1, c2]) expect(r.statusCode, r.body).toBe(201);
      const tie = [c1.json().medication.id, c2.json().medication.id].sort();
      const got = (await get("nurse", `${VISITS}/${v1}`)).json().visit.medications.map((m: Json) => m.id);
      expect(got).toEqual([first.json().medication.id, second.json().medication.id, ...tie]);

      const small = await countStatements("FROM visit_medications", () => get("nurse", "/health/sick-bay/board?limit=200"));
      for (let i = 0; i < 6; i++) {
        const v = await openVisit(L.brian);
        await post("nurse", `${VISITS}/${v}/medications`, { drug: `D${i}`, dose: "1" });
      }
      const large = await countStatements("FROM visit_medications", () => get("nurse", "/health/sick-bay/board?limit=200"));
      expect(small).toBe(1);
      expect(large, "one grouped statement for the whole page").toBe(1);
      expect((await get("nurse", "/health/sick-bay/board?limit=200")).json().visits.length).toBeGreaterThanOrEqual(7);
    });

    it("rejects what cannot be a medicine: a bad body is 400, and nothing is written", async () => {
      const v = await openVisit();
      const bad: Array<[string, unknown]> = [
        ["no body fields", {}],
        ["no dose", { drug: "A" }],
        ["no drug", { dose: "1" }],
        ["a blank drug", { drug: "   ", dose: "1" }],
        ["a blank dose", { drug: "A", dose: "   " }],
        ["an empty drug", { drug: "", dose: "1" }],
        ["a drug of 121 characters", { drug: "x".repeat(121), dose: "1" }],
        ["a dose of 121 characters", { drug: "A", dose: "x".repeat(121) }],
        ["a number for a drug", { drug: 5, dose: "1" }],
        ["an unknown field", { drug: "A", dose: "1", movement_id: randomUUID() }],
        ["a given_by from the client", { drug: "A", dose: "1", given_by: U.admin }],
        ["a stock item with no quantity", { drug: "A", dose: "1", inventory_item_id: randomUUID() }],
        ["a quantity with no stock item", { drug: "A", dose: "1", stock_quantity: 2 }],
        ["a quantity of 0", { drug: "A", dose: "1", inventory_item_id: randomUUID(), stock_quantity: 0 }],
        ["a quantity of 1001", { drug: "A", dose: "1", inventory_item_id: randomUUID(), stock_quantity: 1001 }],
        ["a fractional quantity", { drug: "A", dose: "1", inventory_item_id: randomUUID(), stock_quantity: 1.5 }],
        ["an item id that is not a UUID", { drug: "A", dose: "1", inventory_item_id: "paracetamol", stock_quantity: 1 }],
        ["a given_at with no offset", { drug: "A", dose: "1", given_at: "2026-03-09T10:00:00" }],
        ["a given_at that is not a time", { drug: "A", dose: "1", given_at: "now" }],
      ];
      for (const [label, body] of bad) {
        const r = await post("nurse", `${VISITS}/${v}/medications`, body);
        expect(r.statusCode, `${label}: ${r.body}`).toBe(400);
        expect(r.json().error.code, label).toBe("validation_error");
      }
      expect(await medsOf(v)).toEqual([]);
      expect((await post("nurse", `${VISITS}/not-a-uuid/medications`, { drug: "A", dose: "1" })).statusCode).toBe(400);
    });

    it("given_at: now by default, up to 5 minutes ahead, never before the visit began (a time read back from the visit is accepted)", async () => {
      const v = await openVisit(L.amina, iso(-60 * MIN));
      const make = (given_at: string) => post("nurse", `${VISITS}/${v}/medications`, { drug: "A", dose: "1", given_at });
      expect((await make(iso(6 * MIN))).statusCode, "6 minutes ahead").toBe(400);
      expect((await make(iso(DAY))).statusCode, "a day ahead").toBe(400);
      expect((await make(iso(4 * MIN))).statusCode, "4 minutes ahead").toBe(201);
      expect((await make(iso(-61 * MIN))).statusCode, "before the visit began").toBe(400);
      expect((await make(iso(-30 * DAY))).statusCode, "long before").toBe(400);
      const timeIn = (await get("nurse", `${VISITS}/${v}`)).json().visit.time_in as string;
      expect((await make(timeIn)).statusCode, "exactly when the visit began").toBe(201);
      expect((await make(iso(-45 * MIN))).statusCode, "after it began").toBe(201);
      expect((await medsOf(v)).length).toBe(3);

      // a visit that came in a few minutes ahead of this clock still accepts a medicine "now": it is stamped no earlier than the visit
      const ahead = await openVisit(L.amina, iso(3 * MIN));
      const r = await post("nurse", `${VISITS}/${ahead}/medications`, { drug: "A", dose: "1" });
      expect(r.statusCode, r.body).toBe(201);
      expect(new Date(r.json().medication.given_at).getTime()).toBeGreaterThanOrEqual(new Date((await visitRow(ahead)).time_in).getTime());
    });

    it("only an open visit takes medicine: a discharged one is final (409), with or without stock", async () => {
      const done = await visit(A(), L.amina!, "2026-03-09T06:00:00Z", { out: "2026-03-09T07:00:00Z", outcome: "class" });
      const stock = await item(A(), "ZZ Discharge test", { quantity: 10 });
      const plain = await post("nurse", `${VISITS}/${done}/medications`, { drug: "A", dose: "1" });
      expect(plain.statusCode, plain.body).toBe(409);
      expect(plain.json().error.code).toBe("conflict");
      expect(plain.json().error.message).toContain("A discharged sick bay visit is final");
      const withStock = await post("nurse", `${VISITS}/${done}/medications`, { drug: "A", dose: "1", inventory_item_id: stock, stock_quantity: 2 });
      expect(withStock.statusCode).toBe(409);
      expect(await medsOf(done)).toEqual([]);
      expect(await quantityOf(stock)).toBe(10);
      expect(await movementsOf(stock)).toEqual([]);
      // a visit discharged through the API is final too
      const v = await openVisit();
      await patch("nurse", `${VISITS}/${v}`, { outcome: "class", time_out: new Date(Date.now() + 1000).toISOString() });
      expect((await post("nurse", `${VISITS}/${v}/medications`, { drug: "A", dose: "1" })).statusCode).toBe(409);
    });

    it("an unknown visit and another school's visit are both 404, and say nothing about which", async () => {
      const mine = await openVisit();
      const theirs = await visit(B(), L.bea!, "2026-03-10T21:00:00Z");
      const unknown = await post("admin", `${VISITS}/${randomUUID()}/medications`, { drug: "A", dose: "1" });
      const other = await post("admin", `${VISITS}/${theirs}/medications`, { drug: "A", dose: "1" });
      expect(unknown.statusCode, unknown.body).toBe(404);
      expect(other.statusCode, other.body).toBe(404);
      expect(other.json().error.message).toBe(unknown.json().error.message);
      const fromB = await post("adminB", `${VISITS}/${mine}/medications`, { drug: "A", dose: "1" }, B());
      expect(fromB.statusCode, fromB.body).toBe(404);
      expect(await medsOf(theirs)).toEqual([]);
      expect(await medsOf(mine)).toEqual([]);
    });

    it("never crosses a school in the reads: school B's lists do not carry school A's medicine", async () => {
      const mine = await openVisit();
      await post("nurse", `${VISITS}/${mine}/medications`, { drug: "OnlyInA", dose: "1" });
      const day = nairobiDay();
      const b = await get("adminB", `${VISITS}?from=${day}&to=${day}&limit=200`, B());
      expect(b.statusCode, b.body).toBe(200);
      expect(b.body).not.toContain("OnlyInA");
    });

    it("the audit event has ids and counts and never the drug, the dose or a name", async () => {
      const v = await openVisit(L.amina);
      const r = await post("nurse", `${VISITS}/${v}/medications`, { drug: "Secretdrug", dose: "Secretdose 12 mg" });
      const events = await eventsOf("health.sick_bay.medication_given", v);
      expect(events.length).toBe(1);
      expect(events[0]!.actor_user_id).toBe(U.nurse);
      expect(events[0]!.detail).toEqual({ visitId: v, medicationId: r.json().medication.id, learnerId: L.amina, stockUsed: false, stockQuantity: null });
      expect(JSON.stringify(events[0]!.detail)).not.toMatch(/Secret|Amina|Sickbay|Nora/);
    });

    it("a refused request writes no audit event", async () => {
      const v = await openVisit();
      const before = (await eventsOf("health.sick_bay.medication_given")).length;
      await post("nurse", `${VISITS}/${v}/medications`, { drug: "", dose: "1" });
      await post("teacher", `${VISITS}/${v}/medications`, { drug: "A", dose: "1" });
      expect((await eventsOf("health.sick_bay.medication_given")).length).toBe(before);
    });
  });

  describe("medicine given from a Medical stock line", () => {
    it("takes the units off the line through a real used movement, and the stock reports count it once", async () => {
      const stock = await item(A(), "ZZ Amoxicillin 250mg", { quantity: 20, unit: "tablets" });
      const v = await openVisit(L.amina, iso(-30 * MIN));
      const before = await movementsOf(stock);
      expect(before).toEqual([]);
      const r = await post("nurse", `${VISITS}/${v}/medications`, { drug: "Amoxicillin", dose: "250 mg", inventory_item_id: stock, stock_quantity: 3 });
      expect(r.statusCode, r.body).toBe(201);
      const med = r.json().medication;
      expect(med).toMatchObject({ inventory_item_id: stock, stock_quantity: 3 });
      expect(Object.keys(med)).not.toContain("movement_id");
      conforms("POST", `${SB}/visits/{visitId}/medications`, 201, r.json());

      expect(await quantityOf(stock)).toBe(17); // lowered by exactly stock_quantity
      const moves = await movementsOf(stock);
      expect(moves.length).toBe(1);
      expect(moves[0]).toMatchObject({ kind: "used", quantity: 3, purpose: "Sick bay", note: "Medicine given at a sick bay visit", recorded_by: U.nurse, meals_served: null, supplier: null });
      expect((await rows(`SELECT occurred_on::text AS d FROM inventory_movements WHERE item_id = $1`, [stock]))[0]!.d).toBe(nairobiDay()); // the school's day of "now"
      expect(`${moves[0]!.purpose} ${moves[0]!.note} ${moves[0]!.reference}`).not.toMatch(/Amina|Sickbay|Amoxicillin|250/); // no learner, drug or dose in the movement
      const stored = (await medsOf(v))[0]!;
      expect(stored.movement_id).toBe(moves[0]!.id);

      // the stock ledger, usage and stock levels show it, once
      const today = nairobiDay();
      const ledger = (await get("admin", `/inventory/reports/ledger?from=${today}&to=${today}`)).json();
      const mine = ledger.entries.filter((e: Json) => e.item_id === stock);
      expect(mine.length).toBe(1);
      expect(mine[0]).toMatchObject({ kind: "used", quantity: 3, purpose: "Sick bay", source: "movement" });
      const usage = (await get("admin", `/inventory/reports/usage?from=${today}&to=${today}&bucket=day`)).json();
      const used = usage.usage.filter((u: Json) => u.item_id === stock);
      expect(used.reduce((n: number, u: Json) => n + Number(u.used), 0)).toBe(3);
      const levels = (await get("admin", "/inventory/stock-levels")).json();
      expect(levels.levels.find((l: Json) => l.item_id === stock)).toMatchObject({ quantity: 17, used_28d: 3 });
      const list = (await get("admin", `/inventory/movements?item_id=${stock}`)).json();
      expect(list.movements.length).toBe(1);

      // two more doses add up; the stock and the report follow
      await post("nurse", `${VISITS}/${v}/medications`, { drug: "Amoxicillin", dose: "250 mg", inventory_item_id: stock, stock_quantity: 2 });
      expect(await quantityOf(stock)).toBe(15);
      const usage2 = (await get("admin", `/inventory/reports/usage?from=${today}&to=${today}&bucket=day`)).json();
      expect(usage2.usage.filter((u: Json) => u.item_id === stock).reduce((n: number, u: Json) => n + Number(u.used), 0)).toBe(5);
      // the movement is also in the audit trail, and the medicine's own event says stock was used
      const ev = await eventsOf("health.sick_bay.medication_given", v);
      expect(ev.map((e) => e.detail.stockUsed)).toEqual([true, true]);
      expect(ev.map((e) => e.detail.stockQuantity)).toEqual([3, 2]);
      expect((await rows(`SELECT 1 FROM security_audit_events WHERE event_type = 'inventory.movement.recorded' AND detail->>'itemId' = $1`, [stock])).length).toBe(2);
    });

    it("books the movement on the school day of given_at (Nairobi), and refuses nothing for a time just after midnight", async () => {
      const stock = await item(A(), "ZZ Day test", { quantity: 10 });
      const base = plusDays(nairobiDay(), -5);
      const v = await openVisit(L.amina, `${base}T10:00:00Z`);
      const r = await post("nurse", `${VISITS}/${v}/medications`, { drug: "A", dose: "1", inventory_item_id: stock, stock_quantity: 1, given_at: `${base}T21:30:00Z` }); // 00:30 the next day in Nairobi
      expect(r.statusCode, r.body).toBe(201);
      expect((await rows(`SELECT occurred_on::text AS d FROM inventory_movements WHERE item_id = $1`, [stock]))[0]!.d).toBe(plusDays(base, 1));
    });

    it("insufficient stock is 409 with no medicine row, no movement and the count unchanged; the last units can be taken", async () => {
      const stock = await item(A(), "ZZ Scarce", { quantity: 4, unit: "ampoules" });
      const v = await openVisit(L.amina);
      const refused = await post("nurse", `${VISITS}/${v}/medications`, { drug: "A", dose: "1", inventory_item_id: stock, stock_quantity: 5 });
      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.json().error.message).toContain("Only 4 ampoules of ZZ Scarce in stock");
      expect(await medsOf(v)).toEqual([]);
      expect(await movementsOf(stock)).toEqual([]);
      expect(await quantityOf(stock)).toBe(4);
      expect((await eventsOf("health.sick_bay.medication_given", v)).length).toBe(0);
      const all = await post("nurse", `${VISITS}/${v}/medications`, { drug: "A", dose: "1", inventory_item_id: stock, stock_quantity: 4 });
      expect(all.statusCode, all.body).toBe(201);
      expect(await quantityOf(stock)).toBe(0);
      const none = await post("nurse", `${VISITS}/${v}/medications`, { drug: "A", dose: "1", inventory_item_id: stock, stock_quantity: 1 });
      expect(none.statusCode).toBe(409);
      expect((await medsOf(v)).length).toBe(1);
    });

    it("two nurses taking the last units at once: exactly one succeeds, the count never goes below zero", async () => {
      const stock = await item(A(), "ZZ Race", { quantity: 4 });
      const v1 = await openVisit(L.amina);
      const v2 = await openVisit(L.brian);
      const results = await Promise.all([
        post("nurse", `${VISITS}/${v1}/medications`, { drug: "A", dose: "1", inventory_item_id: stock, stock_quantity: 3 }),
        post("admin", `${VISITS}/${v2}/medications`, { drug: "A", dose: "1", inventory_item_id: stock, stock_quantity: 3 }),
      ]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
      expect(await quantityOf(stock)).toBe(1);
      expect((await movementsOf(stock)).length).toBe(1);
      expect((await medsOf(v1)).length + (await medsOf(v2)).length).toBe(1);
    });

    it("the item must be a Medical stock line of this school: another category is 400; a single tracked item is 400; a written-off line is 409; unknown and another school's are 404", async () => {
      const v = await openVisit(L.amina);
      const kitchen = await item(A(), "ZZ Rice", { category: "kitchen", quantity: 50 });
      const asset = await item(A(), "ZZ Thermometer", { category: "medical", tracking: "asset" });
      const retired = await item(A(), "ZZ Old tablets", { quantity: 10, retired: true });
      const theirs = await item(B(), "ZZ B tablets", { quantity: 10 });
      const body = (itemId: string) => ({ drug: "A", dose: "1", inventory_item_id: itemId, stock_quantity: 1 });

      const wrongCategory = await post("nurse", `${VISITS}/${v}/medications`, body(kitchen));
      expect(wrongCategory.statusCode, wrongCategory.body).toBe(400);
      expect(wrongCategory.json().error.message).toBe("Pick a Medical stock line from this school's inventory");
      const single = await post("nurse", `${VISITS}/${v}/medications`, body(asset));
      expect(single.statusCode, single.body).toBe(400);
      const written = await post("nurse", `${VISITS}/${v}/medications`, body(retired));
      expect(written.statusCode, written.body).toBe(409);
      expect(written.json().error.message).toContain("has been written off");
      const other = await post("nurse", `${VISITS}/${v}/medications`, body(theirs));
      const unknown = await post("nurse", `${VISITS}/${v}/medications`, body(randomUUID()));
      expect(other.statusCode, other.body).toBe(404);
      expect(unknown.statusCode, unknown.body).toBe(404);
      expect(other.json().error.message).toBe(unknown.json().error.message);

      expect(await medsOf(v)).toEqual([]);
      for (const i of [kitchen, asset, retired, theirs]) expect(await movementsOf(i)).toEqual([]);
      expect(await quantityOf(kitchen)).toBe(50);
      expect(await quantityOf(theirs)).toBe(10);
    });

    it("the stock it names must still not be owed to people (the register's out-with-people rule) and a refusal rolls everything back", async () => {
      const stock = await item(A(), "ZZ Spacer", { quantity: 5 });
      // two units are out with a learner: only 3 are free to use
      await q(`INSERT INTO inventory_issues (tenant_id, item_id, learner_id, quantity, status) VALUES ($1, $2, $3, 2, 'out')`, [A(), stock, L.brian]);
      const v = await openVisit(L.amina);
      const refused = await post("nurse", `${VISITS}/${v}/medications`, { drug: "A", dose: "1", inventory_item_id: stock, stock_quantity: 4 });
      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.json().error.message).toContain("out with people");
      expect(await medsOf(v)).toEqual([]);
      expect(await quantityOf(stock)).toBe(5);
      const ok = await post("nurse", `${VISITS}/${v}/medications`, { drug: "A", dose: "1", inventory_item_id: stock, stock_quantity: 3 });
      expect(ok.statusCode, ok.body).toBe(201);
    });

    it("another school's stock line is never touched, whatever the nurse of school A sends", async () => {
      const theirs = await item(B(), "ZZ B Medical", { quantity: 7 });
      const v = await openVisit(L.amina);
      await post("nurse", `${VISITS}/${v}/medications`, { drug: "A", dose: "1", inventory_item_id: theirs, stock_quantity: 1 });
      expect(await quantityOf(theirs)).toBe(7);
      expect(await movementsOf(theirs)).toEqual([]);
    });
  });

  describe("Idempotency-Key on medicine given", () => {
    it("a retry with the same key answers the original medicine and does not take stock twice", async () => {
      const stock = await item(A(), "ZZ Idem", { quantity: 10 });
      const v = await openVisit(L.amina);
      const headers = idem();
      const body = { drug: "A", dose: "1", inventory_item_id: stock, stock_quantity: 2 };
      const first = await post("nurse", `${VISITS}/${v}/medications`, body, A(), headers);
      expect(first.statusCode, first.body).toBe(201);
      const second = await post("nurse", `${VISITS}/${v}/medications`, body, A(), headers);
      expect(second.statusCode, second.body).toBe(201);
      expect(second.headers["idempotent-replayed"]).toBe("true");
      expect(first.headers["idempotent-replayed"]).toBeUndefined();
      expect(second.json().medication).toEqual(first.json().medication);
      expect(await quantityOf(stock)).toBe(8);
      expect((await movementsOf(stock)).length).toBe(1);
      expect((await medsOf(v)).length).toBe(1);
      expect((await eventsOf("health.sick_bay.medication_given", v)).length).toBe(1);
    });

    it("the same key with a different body is 422, and takes nothing", async () => {
      const stock = await item(A(), "ZZ Idem2", { quantity: 10 });
      const v = await openVisit(L.amina);
      const headers = idem();
      await post("nurse", `${VISITS}/${v}/medications`, { drug: "A", dose: "1", inventory_item_id: stock, stock_quantity: 2 }, A(), headers);
      const changed = await post("nurse", `${VISITS}/${v}/medications`, { drug: "A", dose: "1", inventory_item_id: stock, stock_quantity: 5 }, A(), headers);
      expect(changed.statusCode, changed.body).toBe(422);
      expect(changed.json().error.code).toBe("idempotency_key_reused");
      expect(await quantityOf(stock)).toBe(8);
      // a malformed key is a 400
      const bad = await post("nurse", `${VISITS}/${v}/medications`, { drug: "A", dose: "1" }, A(), { "idempotency-key": "short" });
      expect(bad.statusCode).toBe(400);
    });

    it("two requests with the same key at once make one medicine and take stock once", async () => {
      const stock = await item(A(), "ZZ Idem3", { quantity: 10 });
      const v = await openVisit(L.amina);
      const headers = idem();
      const body = { drug: "A", dose: "1", inventory_item_id: stock, stock_quantity: 3 };
      const both = await Promise.all([post("nurse", `${VISITS}/${v}/medications`, body, A(), headers), post("nurse", `${VISITS}/${v}/medications`, body, A(), headers)]);
      expect(both.map((r) => r.statusCode)).toEqual([201, 201]);
      expect(both[0]!.json().medication.id).toBe(both[1]!.json().medication.id);
      expect(await quantityOf(stock)).toBe(7);
      expect((await medsOf(v)).length).toBe(1);
    });

    it("a key never grants access: a refused caller with a used key is still refused", async () => {
      const v = await openVisit(L.amina);
      const headers = idem();
      expect((await post("nurse", `${VISITS}/${v}/medications`, { drug: "A", dose: "1" }, A(), headers)).statusCode).toBe(201);
      expect((await post("teacher", `${VISITS}/${v}/medications`, { drug: "A", dose: "1" }, A(), headers)).statusCode).toBe(403);
    });

    it("a request that fails after the key was claimed leaves the key reusable: no medicine, no movement", async () => {
      const stock = await item(A(), "ZZ Idem4", { quantity: 1 });
      const v = await openVisit(L.amina);
      const headers = idem();
      const body = { drug: "A", dose: "1", inventory_item_id: stock, stock_quantity: 2 };
      expect((await post("nurse", `${VISITS}/${v}/medications`, body, A(), headers)).statusCode).toBe(409);
      await q(`UPDATE inventory_items SET quantity = 5 WHERE id = $1`, [stock]);
      const retry = await post("nurse", `${VISITS}/${v}/medications`, body, A(), headers);
      expect(retry.statusCode, retry.body).toBe(201);
      expect(await quantityOf(stock)).toBe(3);
    });
  });

  describe("the database keeps medicine given as a record of care", () => {
    it("the application can add and read it, and can neither change nor remove it", async () => {
      const v = await openVisit(L.amina);
      const m = await post("nurse", `${VISITS}/${v}/medications`, { drug: "A", dose: "1" });
      const id = m.json().medication.id as string;
      await asApp(A(), U.nurse!, async (c) => {
        expect(await code(c, `UPDATE visit_medications SET dose = '999 mg' WHERE id = $1`, [id])).toBe("42501");
        expect(await code(c, `UPDATE visit_medications SET stock_quantity = NULL WHERE id = $1`, [id])).toBe("42501");
        expect(await code(c, `DELETE FROM visit_medications WHERE id = $1`, [id])).toBe("42501");
        expect(await code(c, `TRUNCATE visit_medications`)).toBe("42501");
        expect((await c.query(`SELECT count(*)::int AS n FROM visit_medications WHERE id = $1`, [id])).rows[0].n).toBe(1);
      });
      expect((await medsOf(v))[0]!.dose).toBe("1");
    });

    it("keeps a row inside one school and checks its own rules", async () => {
      const v = await openVisit(L.amina);
      const theirVisit = await visit(B(), L.bea!, "2026-03-10T21:00:00Z");
      const mine = await item(A(), "ZZ DB med", { quantity: 5 });
      const theirItem = await item(B(), "ZZ DB B med", { quantity: 5 });
      await asApp(A(), U.nurse!, async (c) => {
        const insert = (cols: string, vals: unknown[]) => code(c, `INSERT INTO visit_medications (tenant_id, visit_id, drug, dose${cols}) VALUES ($1, $2, $3, $4${vals.length ? ", " + vals.map((_, i) => `$${i + 5}`).join(", ") : ""})`, [A(), v, "A", "1", ...vals]);
        expect(await insert("", [])).toBeUndefined();
        // the school's own policy: a row for another school is refused
        expect(await code(c, `INSERT INTO visit_medications (tenant_id, visit_id, drug, dose) VALUES ($1, $2, 'A', '1')`, [B(), theirVisit])).toBe("42501");
        // the composite keys: a visit or an item of another school cannot be named
        expect(await code(c, `INSERT INTO visit_medications (tenant_id, visit_id, drug, dose) VALUES ($1, $2, 'A', '1')`, [A(), theirVisit])).toBe("23503");
        expect(await insert(", inventory_item_id, stock_quantity", [theirItem, 1])).toBe("23503");
        expect(await insert(", inventory_item_id, stock_quantity", [mine, 1])).toBeUndefined();
        // the checks: both stock columns or neither, 1 to 1000, a drug and a dose
        expect(await insert(", inventory_item_id", [mine])).toBe("23514");
        expect(await insert(", stock_quantity", [3])).toBe("23514");
        expect(await insert(", inventory_item_id, stock_quantity", [mine, 0])).toBe("23514");
        expect(await insert(", inventory_item_id, stock_quantity", [mine, 1001])).toBe("23514");
        expect(await code(c, `INSERT INTO visit_medications (tenant_id, visit_id, drug, dose) VALUES ($1, $2, '   ', '1')`, [A(), v])).toBe("23514");
        expect(await code(c, `INSERT INTO visit_medications (tenant_id, visit_id, drug, dose) VALUES ($1, $2, 'A', '${"x".repeat(121)}')`, [A(), v])).toBe("23514");
        // school B's rows are invisible to a school A session
        expect((await c.query(`SELECT count(*)::int AS n FROM visit_medications WHERE tenant_id = $1`, [B()])).rows[0].n).toBe(0);
      });
    });
  });

  // ================================================================================================= 4. the stock picker
  describe("GET /health/medical-stock", () => {
    const ZP = "ZP ";
    const picker: Record<string, string> = {};

    beforeAll(async () => {
      picker.bandages = await item(A(), `${ZP}Bandages`, { quantity: 40, unit: "rolls" });
      picker.paracetamol = await item(A(), `${ZP}Paracetamol`, { quantity: 100, unit: "tablets" });
      picker.amox = await item(A(), `${ZP}Amoxicillin`, { quantity: 0, unit: null }); // empty stock is still a line
      picker.dupA = await item(A(), `${ZP}Zinc`, { quantity: 3 });
      picker.dupB = await item(A(), `${ZP}Zinc`, { quantity: 4 });
      picker.retired = await item(A(), `${ZP}Retired`, { retired: true });
      picker.asset = await item(A(), `${ZP}Scales`, { tracking: "asset" });
      picker.kitchen = await item(A(), `${ZP}Rice`, { category: "kitchen" });
      picker.theirs = await item(B(), `${ZP}B Plasters`, { quantity: 9, unit: "boxes" });
    });

    const mineOnly = (items: Json[]) => items.filter((i) => String(i.name).startsWith(ZP));

    it("lists exactly the live Medical stock lines of the school, by name then id, with what is left and the unit", async () => {
      const res = await get("nurse", "/health/medical-stock");
      expect(res.statusCode, res.body).toBe(200);
      conforms("GET", "/v1/tenants/{tenantId}/health/medical-stock", 200, res.json());
      expect(res.json().page).toEqual({ limit: 200, next_cursor: null });
      const mine = mineOnly(res.json().items);
      expect(mine.map((i) => i.name)).toEqual([`${ZP}Amoxicillin`, `${ZP}Bandages`, `${ZP}Paracetamol`, `${ZP}Zinc`, `${ZP}Zinc`]);
      expect(mine.slice(3).map((i) => i.id)).toEqual([picker.dupA!, picker.dupB!].sort()); // equal names: by id
      expect(mine.find((i) => i.id === picker.bandages)).toEqual({ id: picker.bandages, name: `${ZP}Bandages`, quantity: 40, unit: "rolls" });
      expect(mine.find((i) => i.id === picker.amox)).toEqual({ id: picker.amox, name: `${ZP}Amoxicillin`, quantity: 0, unit: null });
      const idsListed = res.json().items.map((i: Json) => i.id);
      for (const hidden of [picker.retired, picker.asset, picker.kitchen, picker.theirs]) expect(idsListed).not.toContain(hidden);
      for (const i of res.json().items) expect(Object.keys(i).sort()).toEqual(["id", "name", "quantity", "unit"]); // no price, location or notes
    });

    it("follows the register: a medicine given lowers the count shown, and writing a line off removes it", async () => {
      const v = await openVisit(L.amina);
      await post("nurse", `${VISITS}/${v}/medications`, { drug: "A", dose: "1", inventory_item_id: picker.bandages, stock_quantity: 5 });
      const after = mineOnly((await get("nurse", "/health/medical-stock")).json().items);
      expect(after.find((i) => i.id === picker.bandages)!.quantity).toBe(35);
      await q(`UPDATE inventory_items SET retired_at = now() WHERE id = $1`, [picker.dupB]);
      expect(mineOnly((await get("nurse", "/health/medical-stock")).json().items).map((i) => i.id)).not.toContain(picker.dupB);
      await q(`UPDATE inventory_items SET retired_at = NULL WHERE id = $1`, [picker.dupB]);
    });

    it("never shows another school's lines, and school B sees only its own", async () => {
      const b = await get("adminB", "/health/medical-stock", B());
      expect(b.statusCode, b.body).toBe(200);
      expect(mineOnly(b.json().items).map((i) => i.id)).toEqual([picker.theirs]);
      const idsInB = b.json().items.map((i: Json) => i.id);
      for (const a of [picker.bandages, picker.paracetamol, picker.amox, picker.dupA, picker.dupB]) expect(idsInB).not.toContain(a);
      for (const i of b.json().items) expect(String(i.name)).not.toMatch(/^ZZ (Amoxicillin|Day|Scarce|Race|Idem|Spacer)/); // none of school A's lines made elsewhere in this file
    });

    it("pages with a cursor: limit, order and the last page, and the cursor belongs to the school and the query", async () => {
      const first = (await get("nurse", "/health/medical-stock?limit=2")).json();
      expect(first.items.length).toBe(2);
      expect(first.page.limit).toBe(2);
      expect(typeof first.page.next_cursor).toBe("string");
      const seen: string[] = first.items.map((i: Json) => i.id);
      let cursor = first.page.next_cursor as string | null;
      let pages = 1;
      while (cursor) {
        const next = await get("nurse", `/health/medical-stock?limit=2&cursor=${encodeURIComponent(cursor)}`);
        expect(next.statusCode, next.body).toBe(200);
        conforms("GET", "/v1/tenants/{tenantId}/health/medical-stock", 200, next.json());
        seen.push(...next.json().items.map((i: Json) => i.id));
        cursor = next.json().page.next_cursor;
        if (++pages > 20) throw new Error("the cursor never ends");
      }
      const whole = (await get("nurse", "/health/medical-stock")).json().items.map((i: Json) => i.id);
      expect(seen).toEqual(whole); // the pages are the one list: no duplicates, no gaps, the same order
      expect(new Set(seen).size).toBe(seen.length);
      expect(pages).toBeGreaterThanOrEqual(3);

      // a cursor from school A, replayed in school B, and a tampered one, are 400
      const replay = await get("adminB", `/health/medical-stock?cursor=${encodeURIComponent(first.page.next_cursor)}`, B());
      expect(replay.statusCode, replay.body).toBe(400);
      expect((await get("nurse", "/health/medical-stock?cursor=not-a-cursor")).statusCode).toBe(400);
      expect((await get("nurse", `/health/medical-stock?cursor=${encodeURIComponent(first.page.next_cursor.slice(0, -4) + "AAAA")}`)).statusCode).toBe(400);
    });

    it("the query is strict: a limit outside 1 to 200, an empty or repeated one, sort and any unknown parameter are 400 (after the permission)", async () => {
      for (const bad of ["limit=0", "limit=201", "limit=-1", "limit=abc", "limit=1.5", "limit=1&limit=2", "sort=name", "name=Bandages", "learnerId=" + randomUUID(), "category=medical"]) {
        const r = await get("nurse", `/health/medical-stock?${bad}`);
        expect(r.statusCode, `${bad}: ${r.body}`).toBe(400);
        expect(r.json().error.code, bad).toBe("validation_error");
      }
      expect((await get("nurse", "/health/medical-stock?limit=200")).statusCode).toBe(200);
      expect((await get("nurse", "/health/medical-stock?limit=1")).statusCode).toBe(200);
      expect((await get("nurse", "/health/medical-stock?limit=")).json().page.limit).toBe(200); // an empty limit is the default
    });

    it("writes no audit event: it is a list of stock lines, with no health data and no person", async () => {
      const before = (await rows(`SELECT count(*)::int AS n FROM security_audit_events WHERE tenant_id = $1 AND event_type LIKE 'health.%'`, [A()]))[0]!.n;
      await get("nurse", "/health/medical-stock");
      await get("admin", "/health/medical-stock?limit=5");
      expect((await rows(`SELECT count(*)::int AS n FROM security_audit_events WHERE tenant_id = $1 AND event_type LIKE 'health.%'`, [A()]))[0]!.n).toBe(before);
    });
  });

  // ================================================================================================= 5. the register mark
  describe("POST /health/sick-bay/visits/{visitId}/attendance", () => {
    const att = (who: string | null, v: string, body: unknown = { mark: "excused" }, headers?: Record<string, string>) => post(who, `${VISITS}/${v}/attendance`, body, A(), headers);
    const setAfternoon = (enabled: boolean) =>
      q(`INSERT INTO attendance_settings (tenant_id, afternoon_enabled) VALUES ($1, $2) ON CONFLICT (tenant_id) DO UPDATE SET afternoon_enabled = EXCLUDED.afternoon_enabled`, [A(), enabled]);
    const morningOf = (learnerId: string, day: string) => rows(`SELECT * FROM attendance WHERE learner_id = $1 AND taken_on = $2`, [learnerId, day]);
    const afternoonOf = (learnerId: string, day: string) => rows(`SELECT * FROM attendance_afternoon WHERE learner_id = $1 AND taken_on = $2`, [learnerId, day]);

    it("bad requests: a mark other than excused or absent, a missing mark, extra fields and a bad id are 400; nothing is written", async () => {
      const v = await visit(A(), L.amina!, "2026-03-02T06:00:00Z", { out: "2026-03-02T06:30:00Z", outcome: "home" });
      for (const body of [{}, { mark: "present" }, { mark: "late" }, { mark: "EXCUSED" }, { mark: null }, { mark: "excused", note: "x" }, { mark: ["excused"] }]) {
        const r = await att("nurse", v, body);
        expect(r.statusCode, `${JSON.stringify(body)}: ${r.body}`).toBe(400);
        expect(r.json().error.code).toBe("validation_error");
      }
      expect((await att("nurse", "not-a-uuid")).statusCode).toBe(400);
      expect((await visitRow(v)).attendance_mark).toBeNull();
      expect(await morningOf(L.amina!, "2026-03-02")).toEqual([]);
    });

    it("an unknown visit and another school's visit are 404", async () => {
      const theirs = await visit(B(), L.bea!, "2026-03-10T21:00:00Z", { out: "2026-03-10T21:30:00Z", outcome: "home" });
      expect((await att("admin", randomUUID())).statusCode).toBe(404);
      expect((await att("admin", theirs)).statusCode).toBe(404);
      expect((await post("adminB", `${VISITS}/${theirs}/attendance`, { mark: "excused" }, B())).statusCode, "no term or class in school B: 409").toBe(409);
    });

    it("only a visit that sent the learner home, to hospital or to bed can be marked: class, rest and no outcome are 409", async () => {
      for (const [outcome, out] of [["class", true], ["rest", true], [null, false]] as const) {
        const v = await visit(A(), L.amina!, "2026-03-03T06:00:00Z", { ...(out ? { out: "2026-03-03T06:30:00Z" } : {}), ...(outcome ? { outcome } : {}) });
        const r = await att("nurse", v);
        expect(r.statusCode, `${outcome}: ${r.body}`).toBe(409);
        expect(r.json().error.code).toBe("conflict");
        expect((await visitRow(v)).attendance_mark).toBeNull();
      }
      expect(await morningOf(L.amina!, "2026-03-03")).toEqual([]);
    });

    it("the learner must be in a class and a term must cover the day (409 each), and nothing is written", async () => {
      const noClass = await visit(A(), L.noclass!, "2026-03-04T06:00:00Z", { out: "2026-03-04T06:30:00Z", outcome: "home" });
      const r1 = await att("nurse", noClass);
      expect(r1.statusCode, r1.body).toBe(409);
      expect(r1.json().error.message).toContain("not in a class");
      const noTerm = await visit(A(), L.amina!, "2026-04-20T06:00:00Z", { out: "2026-04-20T06:30:00Z", outcome: "home" }); // between Term 1 and Term 2
      const r2 = await att("nurse", noTerm);
      expect(r2.statusCode, r2.body).toBe(409);
      expect(r2.json().error.message).toContain("No term at this school covers 2026-04-20");
      expect((await visitRow(noClass)).attendance_mark).toBeNull();
      expect((await visitRow(noTerm)).attendance_mark).toBeNull();
      expect(await morningOf(L.amina!, "2026-04-20")).toEqual([]);
      expect(await morningOf(L.noclass!, "2026-03-04")).toEqual([]);
    });

    it("a day that only an ARCHIVED term covers answers exactly like a day no term covers (409, nothing written)", async () => {
      await setAfternoon(false);
      const term = await rows(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, 3, 'Term 3', '2026-09-01', '2026-12-18') RETURNING id`, [A(), year26]);
      try {
        await q(`UPDATE academic_terms SET archived_at = now() WHERE id = $1`, [term[0]!.id]);
        const v = await visit(A(), L.amina!, "2026-09-10T06:00:00Z", { out: "2026-09-10T06:30:00Z", outcome: "home" });
        const r = await att("nurse", v);
        expect(r.statusCode, r.body).toBe(409);
        expect(r.json().error.message).toContain("No term at this school covers 2026-09-10");
        expect((await visitRow(v)).attendance_mark).toBeNull();
        expect(await morningOf(L.amina!, "2026-09-10")).toEqual([]);
      } finally {
        await q(`DELETE FROM academic_terms WHERE id = $1`, [term[0]!.id]);
      }
    });

    it("marks the morning register with the note for the outcome, under the learner's class and the term, stamps the visit, and answers what was written", async () => {
      await setAfternoon(false);
      const cases: Array<[string, string, string, string?]> = [
        ["home", "Sick bay: sent home", "2026-03-05T06:00:00Z"],
        ["hospital", "Sick bay: referred to hospital", "2026-03-06T06:00:00Z", "Aga Khan"],
        ["admitted", "Sick bay: admitted", "2026-03-09T06:00:00Z"],
      ];
      for (const [outcome, note, at, referred] of cases) {
        const v = await visit(A(), L.amina!, at, { out: at.replace("06:00:00", "06:30:00"), outcome, referred });
        const r = await att("nurse", v, { mark: outcome === "home" ? "excused" : "absent" });
        expect(r.statusCode, r.body).toBe(200);
        const day = at.slice(0, 10);
        expect(r.json().register).toEqual({ taken_on: day, sessions: ["morning"], mark: outcome === "home" ? "excused" : "absent" });
        conforms("POST", `${SB}/visits/{visitId}/attendance`, 200, r.json());
        const reg = await morningOf(L.amina!, day);
        expect(reg.length).toBe(1);
        expect(reg[0]).toMatchObject({ mark: outcome === "home" ? "excused" : "absent", note, class_id: class26, term_id: term1, taken_by: U.nurse });
        expect(await afternoonOf(L.amina!, day)).toEqual([]); // the school takes no afternoon register
        const visitAfter = r.json().visit;
        expect(visitAfter.attendance_mark).toBe(outcome === "home" ? "excused" : "absent");
        expect(typeof visitAfter.attendance_marked_at).toBe("string");
        expect(Array.isArray(visitAfter.medications)).toBe(true);
        const stored = await visitRow(v);
        expect(stored.attendance_mark).toBe(visitAfter.attendance_mark);
        expect(stored.attendance_marked_at).not.toBeNull();
      }
    });

    it("the day is the school's calendar day of the discharge (else of the arrival), in the school's time zone", async () => {
      await setAfternoon(false);
      // in at 23:30 Nairobi on the 11th, out at 00:30 on the 12th: the discharge decides
      const v = await visit(A(), L.brian!, "2026-03-11T20:30:00Z", { out: "2026-03-11T21:30:00Z", outcome: "home" });
      const r = await att("nurse", v);
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json().register.taken_on).toBe("2026-03-12");
      expect((await morningOf(L.brian!, "2026-03-12")).length).toBe(1);
      expect(await morningOf(L.brian!, "2026-03-11")).toEqual([]);
      // an open visit that already has its outcome is placed by its arrival
      const open = await visit(A(), L.cynthia!, "2026-03-11T20:59:59Z", { outcome: "home" }); // 23:59:59 on the 11th
      const o = await att("nurse", open);
      expect(o.statusCode, o.body).toBe(200);
      expect(o.json().register.taken_on).toBe("2026-03-11");
    });

    it("marking again replaces the mark in the register; one entry per learner per day; the visit follows", async () => {
      await setAfternoon(false);
      const v = await visit(A(), L.cynthia!, "2026-03-13T06:00:00Z", { out: "2026-03-13T06:30:00Z", outcome: "home" });
      expect((await att("nurse", v, { mark: "excused" })).statusCode).toBe(200);
      const again = await att("admin", v, { mark: "absent" });
      expect(again.statusCode, again.body).toBe(200);
      const reg = await morningOf(L.cynthia!, "2026-03-13");
      expect(reg.length).toBe(1);
      expect(reg[0]).toMatchObject({ mark: "absent", note: "Sick bay: sent home" });
      expect((await visitRow(v)).attendance_mark).toBe("absent");
      expect(again.json().visit.attendance_mark).toBe("absent");
      // it replaces what a teacher had taken, too
      await q(`INSERT INTO attendance (tenant_id, learner_id, class_id, term_id, taken_by, taken_on, mark, marked_at) VALUES ($1, $2, $3, $4, $5, '2026-03-16', 'present', now() - interval '1 hour')`, [A(), L.cynthia, class26, term1, ids.teacherA]);
      const v2 = await visit(A(), L.cynthia!, "2026-03-16T06:00:00Z", { out: "2026-03-16T06:30:00Z", outcome: "hospital", referred: "Mater" });
      expect((await att("nurse", v2, { mark: "excused" })).statusCode).toBe(200);
      expect((await morningOf(L.cynthia!, "2026-03-16"))[0]).toMatchObject({ mark: "excused", note: "Sick bay: referred to hospital" });
    });

    it("a school with an afternoon register: before 12:00 writes both registers; from 12:00 writes the afternoon only and leaves the morning as taken", async () => {
      await setAfternoon(true);
      try {
        // 11:59 in Nairobi (08:59Z): the morning, carried into the afternoon
        const am = await visit(A(), L.amina!, "2026-03-17T08:00:00Z", { out: "2026-03-17T08:59:00Z", outcome: "home" });
        const r1 = await att("nurse", am);
        expect(r1.statusCode, r1.body).toBe(200);
        expect(r1.json().register).toEqual({ taken_on: "2026-03-17", sessions: ["morning", "afternoon"], mark: "excused" });
        expect((await morningOf(L.amina!, "2026-03-17"))[0]).toMatchObject({ mark: "excused", note: "Sick bay: sent home" });
        expect((await afternoonOf(L.amina!, "2026-03-17"))[0]).toMatchObject({ mark: "excused", note: "Sick bay: sent home", class_id: class26, term_id: term1, taken_by: U.nurse });

        // 12:00 in Nairobi (09:00Z): the afternoon only; the morning register the teacher took is untouched
        await q(`INSERT INTO attendance (tenant_id, learner_id, class_id, term_id, taken_by, taken_on, mark, marked_at) VALUES ($1, $2, $3, $4, $5, '2026-03-18', 'present', now() - interval '1 hour')`, [A(), L.brian, class26, term1, ids.teacherA]);
        const pm = await visit(A(), L.brian!, "2026-03-18T08:30:00Z", { out: "2026-03-18T09:00:00Z", outcome: "home" });
        const r2 = await att("nurse", pm, { mark: "absent" });
        expect(r2.statusCode, r2.body).toBe(200);
        expect(r2.json().register).toEqual({ taken_on: "2026-03-18", sessions: ["afternoon"], mark: "absent" });
        expect((await morningOf(L.brian!, "2026-03-18"))[0]).toMatchObject({ mark: "present", taken_by: ids.teacherA });
        expect((await afternoonOf(L.brian!, "2026-03-18"))[0]).toMatchObject({ mark: "absent", note: "Sick bay: sent home" });
        conforms("POST", `${SB}/visits/{visitId}/attendance`, 200, r2.json());

        // a late afternoon discharge: afternoon only; marking again replaces it
        const late = await visit(A(), L.cynthia!, "2026-03-19T10:00:00Z", { out: "2026-03-19T12:30:00Z", outcome: "admitted" }); // 15:30
        expect((await att("nurse", late, { mark: "excused" })).json().register.sessions).toEqual(["afternoon"]);
        expect((await att("nurse", late, { mark: "absent" })).statusCode).toBe(200);
        const after = await afternoonOf(L.cynthia!, "2026-03-19");
        expect(after.length).toBe(1);
        expect(after[0]).toMatchObject({ mark: "absent", note: "Sick bay: admitted" });
        expect(await morningOf(L.cynthia!, "2026-03-19")).toEqual([]);
      } finally {
        await setAfternoon(false);
      }
    });

    it("a school with no afternoon register writes the morning only, even for an afternoon discharge", async () => {
      await setAfternoon(false);
      const pm = await visit(A(), L.amina!, "2026-03-20T10:00:00Z", { out: "2026-03-20T12:00:00Z", outcome: "home" }); // 15:00
      const r = await att("nurse", pm);
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json().register.sessions).toEqual(["morning"]);
      expect(await afternoonOf(L.amina!, "2026-03-20")).toEqual([]);
    });

    it("files the entry under the class the learner was in for that term's year, not under their class today", async () => {
      await setAfternoon(false);
      // Mover was in Grade 3 in 2026 (archived at promotion) and is in Grade 5 in 2027: a March 2026 visit belongs to Grade 3
      const v = await visit(A(), L.mover!, "2026-03-23T06:00:00Z", { out: "2026-03-23T06:30:00Z", outcome: "home" });
      const r = await att("nurse", v);
      expect(r.statusCode, r.body).toBe(200);
      expect((await morningOf(L.mover!, "2026-03-23"))[0]).toMatchObject({ class_id: class26b, term_id: term1 });
      // Late has only a 2027 class: a 2026 term does not know them, and nothing is written
      const lv = await visit(A(), L.late!, "2026-03-24T06:00:00Z", { out: "2026-03-24T06:30:00Z", outcome: "home" });
      const lr = await att("nurse", lv);
      expect(lr.statusCode, lr.body).toBe(409);
      expect(lr.json().error.message).toContain("was not in a class in the term that covers 2026-03-24");
      expect(await morningOf(L.late!, "2026-03-24")).toEqual([]);
      expect((await visitRow(lv)).attendance_mark).toBeNull();
    });

    it("a register entry after today is refused with a plain 400 and rolls everything back", async () => {
      await setAfternoon(false);
      const term = await rows(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, 3, 'Term 3', '2026-09-01', '2026-12-18') RETURNING id`, [A(), year26]);
      try {
        // a visit dated tomorrow in the school's zone (a time in the next school day, within the 5 minute slack of the clock is not possible; the migrator can)
        const tomorrow = plusDays(nairobiDay(), 1);
        const v = await visit(A(), L.amina!, `${tomorrow}T06:00:00Z`, { outcome: "home" });
        const r = await att("nurse", v);
        expect([400, 409], r.body).toContain(r.statusCode);
        expect((await visitRow(v)).attendance_mark).toBeNull();
        expect(await morningOf(L.amina!, tomorrow)).toEqual([]);
      } finally {
        await q(`DELETE FROM academic_terms WHERE id = $1`, [term[0]!.id]);
      }
    });

    it("on a discharged visit the stamp leaves one line in the correction history; on an open one it leaves none; the guard is unchanged", async () => {
      await setAfternoon(false);
      const done = await visit(A(), L.amina!, "2026-03-25T06:00:00Z", { out: "2026-03-25T06:30:00Z", outcome: "home" });
      const before = await visitRow(done);
      const r = await att("nurse", done);
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json().visit.row_version).toBe(before.row_version + 1);
      const history = await correctionsOf(done);
      expect(history.length).toBe(1);
      expect(history[0]).toMatchObject({ reason: "Marked in the register from the sick bay", corrected_by: U.nurse, previous_time_in: null, new_time_in: null });
      expect((await visitRow(done)).correction_reason).toBeNull();
      // marking again is another statement, another line
      await att("nurse", done, { mark: "absent" });
      expect((await correctionsOf(done)).length).toBe(2);
      // and a visit still cannot be edited without a reason afterwards
      expect((await patch("nurse", `${VISITS}/${done}`, { treatment: "no reason" })).statusCode).toBe(409);

      const open = await visit(A(), L.brian!, "2026-03-26T06:00:00Z", { outcome: "home" });
      expect((await att("nurse", open)).statusCode).toBe(200);
      expect(await correctionsOf(open)).toEqual([]);
    });

    it("audit: one event with the visit, the mark, the registers written and the day, no names; the register's own event names the nurse", async () => {
      await setAfternoon(true);
      try {
        const v = await visit(A(), L.amina!, "2026-03-27T06:00:00Z", { out: "2026-03-27T06:30:00Z", outcome: "home" });
        await att("nurse", v);
        const ev = await eventsOf("health.sick_bay.attendance_marked", v);
        expect(ev.length).toBe(1);
        expect(ev[0]!.actor_user_id).toBe(U.nurse);
        expect(ev[0]!.detail).toEqual({ visitId: v, learnerId: L.amina, mark: "excused", sessions: ["morning", "afternoon"], takenOn: "2026-03-27" });
        expect(JSON.stringify(ev[0]!.detail)).not.toMatch(/Amina|Sickbay|Nora|Sick bay/);
        const reg = await rows(`SELECT detail, actor_user_id FROM security_audit_events WHERE event_type = 'attendance.register.upserted' AND tenant_id = $1 AND detail->>'takenOn' = '2026-03-27' AND detail->>'learnerId' = $2`, [A(), L.amina]);
        expect(reg.map((e) => e.detail.session).sort()).toEqual(["afternoon", "morning"]);
        expect(reg.every((e) => e.actor_user_id === U.nurse)).toBe(true);
        // a refused request writes none
        const before = (await eventsOf("health.sick_bay.attendance_marked")).length;
        await att("teacher", v);
        await att("nurse", v, { mark: "present" });
        expect((await eventsOf("health.sick_bay.attendance_marked")).length).toBe(before);
      } finally {
        await setAfternoon(false);
      }
    });

    it("Idempotency-Key: a retry answers the current state and writes no second register change or event", async () => {
      await setAfternoon(false);
      const v = await visit(A(), L.brian!, "2026-03-30T06:00:00Z", { out: "2026-03-30T06:30:00Z", outcome: "home" });
      const headers = idem();
      const first = await att("nurse", v, { mark: "excused" }, headers);
      expect(first.statusCode, first.body).toBe(200);
      const second = await att("nurse", v, { mark: "excused" }, headers);
      expect(second.statusCode, second.body).toBe(200);
      expect(second.headers["idempotent-replayed"]).toBe("true");
      expect(second.json().register).toEqual(first.json().register);
      expect(second.json().visit.attendance_mark).toBe("excused");
      expect((await eventsOf("health.sick_bay.attendance_marked", v)).length).toBe(1);
      expect((await correctionsOf(v)).length).toBe(1); // the stamp happened once
      const changed = await att("nurse", v, { mark: "absent" }, headers);
      expect(changed.statusCode).toBe(422);
      expect((await morningOf(L.brian!, "2026-03-30"))[0]!.mark).toBe("excused");
    });

    it("the mark is in the register the school reads, and the visit read says it was done", async () => {
      await setAfternoon(false);
      const v = await visit(A(), L.cynthia!, "2026-03-31T06:00:00Z", { out: "2026-03-31T06:30:00Z", outcome: "home" });
      await att("nurse", v, { mark: "absent" });
      const list = await get("admin", `/attendance-registers?takenOn=2026-03-31&classId=${class26}&limit=200`);
      expect(list.statusCode, list.body).toBe(200);
      const entry = list.json().registers.find((e: Json) => e.learner_id === L.cynthia);
      expect(entry).toMatchObject({ mark: "absent", session: "morning", note: "Sick bay: sent home", taken_by: U.nurse });
      const read = (await get("nurse", `${VISITS}/${v}`)).json().visit;
      expect(read.attendance_mark).toBe("absent");
      expect(typeof read.attendance_marked_at).toBe("string");
    });
  });
});
