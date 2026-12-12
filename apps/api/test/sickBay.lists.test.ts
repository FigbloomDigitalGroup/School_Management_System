import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_LIST_DAYS } from "../src/modules/health/listQuery.js";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";
import { createTestApp, type FixtureIds } from "./support.js";

/**
 * The sick bay visit list and the three school-wide medication lists (docs/SICK-BAY-LISTS.md): GET only, tenant scoped, paged.
 * Negative first: who is refused, what a bad query answers, what never crosses a school. Then the data: the school's own calendar,
 * discharged visits, corrections, paging and order. The dose record and the visit are the same records the single reads return.
 *
 * Fixture clock: school A runs on the default Africa/Nairobi (UTC+3), school B on UTC. All instants below are UTC.
 */

type Ctx = Awaited<ReturnType<typeof createTestApp>>;
type Row = Record<string, unknown>;

const PASSWORD = "correct-horse-battery";
const spec = loadSpec();

describe("sick bay visit list and school-wide medication lists", () => {
  let ctx: Ctx;
  let ids: FixtureIds;
  const tok: Record<string, string> = {};
  const L: Record<string, string> = {}; // learners
  const V: Record<string, string> = {}; // visits
  const AU: Record<string, string> = {}; // authorizations
  const SC: Record<string, string> = {}; // schedules
  const MR: Record<string, string> = {}; // dose records
  const q = (sql: string, params: unknown[] = []) => ctx.pool.query(sql, params);

  const get = (who: string | null, path: string, tenant?: string) => {
    const t = tenant ?? ids.tenantA;
    return ctx.app.inject({
      method: "GET",
      url: `/v1/tenants/${t}${path}`,
      headers: { ...(who ? { authorization: `Bearer ${tok[who]}` } : {}), "x-tenant-id": t },
    });
  };
  const rows = async (who: string, path: string, key: string, tenant?: string): Promise<Row[]> => {
    const res = await get(who, path, tenant);
    expect(res.statusCode, `${who} ${path} ${res.body}`).toBe(200);
    return res.json()[key] as Row[];
  };
  const idsOf = (list: Row[]) => list.map((r) => String(r.id));
  const conforms = (method: string, path: string, body: unknown) => {
    const schema = responseSchema(spec, method, path, 200);
    expect(typeof schema, String(schema)).toBe("object");
    const errs = validate(spec, schema as never, body);
    expect(errs, errs.join("; ")).toEqual([]);
  };

  /** Every page of a list, following the cursor; each page is also checked against the OpenAPI schema. */
  async function allPages(who: string, path: string, key: string, limit: number, tenant?: string, schemaPath?: string) {
    const out: Row[] = [];
    const corrections: Row[] = [];
    const pages: Row[][] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 50; i++) {
      const sep = path.includes("?") ? "&" : "?";
      const res = await get(who, `${path}${sep}limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, tenant);
      expect(res.statusCode, res.body).toBe(200);
      const body = res.json();
      if (schemaPath) conforms("GET", schemaPath, body);
      expect(body.page.limit).toBe(limit);
      expect(body[key].length).toBeLessThanOrEqual(limit);
      pages.push(body[key]);
      out.push(...body[key]);
      if (body.corrections) corrections.push(...body.corrections);
      cursor = body.page.next_cursor as string | null;
      if (!cursor) break;
    }
    return { rows: out, corrections, pages };
  }

  async function newUser(email: string | null, name: string): Promise<string> {
    const id = randomUUID();
    await q(`INSERT INTO users (id, email, password_hash, full_name, status) SELECT $1, $2, password_hash, $3, 'active' FROM users WHERE id = $4`, [
      id,
      email,
      name,
      ids.adminA,
    ]);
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
    const r = await q(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`, [tenant, admission, name]);
    return r.rows[0].id as string;
  }
  async function visit(tenant: string, learnerId: string, timeIn: string, opts: { out?: string; outcome?: string; referred?: string; complaint?: string } = {}): Promise<string> {
    const r = await q(
      `INSERT INTO sick_bay_visits (tenant_id, learner_id, time_in, complaint, outcome, referred_to, time_out)
       VALUES ($1, $2, $3::timestamptz, $4, $5, $6, $7::timestamptz) RETURNING id`,
      [tenant, learnerId, timeIn, opts.complaint ?? "Headache", opts.outcome ?? null, opts.referred ?? null, opts.out ?? null],
    );
    return r.rows[0].id as string;
  }
  async function authorization(
    tenant: string,
    learnerId: string,
    drug: string,
    status: string,
    consent: string,
    minutesAgo: number,
  ): Promise<string> {
    const r = await q(
      `INSERT INTO medication_authorizations (tenant_id, learner_id, medication_name, dosage_instruction, frequency_instruction, start_date, end_date,
                                              status, guardian_consent_status, created_at)
       VALUES ($1, $2, $3, '1 tablet', 'Daily', '2026-03-01', '2026-03-31', $4, $5, now() - make_interval(mins => $6)) RETURNING id`,
      [tenant, learnerId, drug, status, consent, minutesAgo],
    );
    return r.rows[0].id as string;
  }
  async function schedule(tenant: string, authId: string, learnerId: string, times: string[], active: boolean, minutesAgo: number): Promise<string> {
    const r = await q(
      `INSERT INTO medication_schedules (tenant_id, authorization_id, learner_id, schedule_times, active, cancelled_at, cancelled_reason, created_at)
       VALUES ($1, $2, $3, $4::text[], $5, $6::timestamptz, $7, now() - make_interval(mins => $8)) RETURNING id`,
      [tenant, authId, learnerId, times, active, active ? null : new Date().toISOString(), active ? null : "Stopped by the office", minutesAgo],
    );
    return r.rows[0].id as string;
  }
  async function dose(tenant: string, sched: string, authId: string, learnerId: string, at: string, outcome: string): Promise<string> {
    const given = outcome === "administered" || outcome === "delayed";
    const r = await q(
      `INSERT INTO medication_administration_records (tenant_id, schedule_id, authorization_id, learner_id, scheduled_for, administered_at,
                                                      administered_by, outcome, exception_reason)
       VALUES ($1, $2, $3, $4, $5::timestamptz, $6::timestamptz, $7, $8, $9) RETURNING id`,
      [tenant, sched, authId, learnerId, at, given ? at : null, ids.adminA, outcome, outcome === "administered" ? null : `Because: ${outcome}`],
    );
    return r.rows[0].id as string;
  }
  async function correction(tenant: string, marId: string, outcome: string, reason: string, secondsAgo: number): Promise<void> {
    await q(
      `INSERT INTO medication_administration_corrections (tenant_id, mar_id, corrected_outcome, correction_reason, corrected_by, created_at)
       VALUES ($1, $2, $3, $4, $5, now() - make_interval(secs => $6))`,
      [tenant, marId, outcome, reason, ids.adminA, secondsAgo],
    );
  }
  const auditEvents = async (type: string): Promise<Row[]> =>
    (await q(`SELECT detail, tenant_id, actor_user_id FROM security_audit_events WHERE event_type = $1 ORDER BY occurred_at, id`, [type])).rows;

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    const A = ids.tenantA;
    const B = ids.tenantB;
    await q(`UPDATE tenants SET timezone = 'UTC' WHERE id = $1`, [B]); // school A keeps the default, Africa/Nairobi

    // People: a nurse (Medical area), a plain teacher, a student, a driver, school B's administrator, and two organisation administrators.
    const nurse = await member("Nora Nurse", "teacher", "TC-0002", A);
    await q(`INSERT INTO staff_area_grants (tenant_id, user_id, area) VALUES ($1, $2, 'medical')`, [A, nurse]);
    await member("Student One", "student", "ST-0001", A);
    await member("Driver One", "driver", "DR-0001", A);
    await member("Admin B", "school_admin", "AD-0002", B);
    const delegate = await newUser("med-delegate@example.com", "Olu Delegate");
    await q(`INSERT INTO organization_memberships (user_id, organization_id, role) VALUES ($1, $2, 'org_admin')`, [delegate, ids.orgA]);
    await q(
      `INSERT INTO org_admin_school_delegations (organization_id, tenant_id, delegate_user_id, permission_code, granted_by) VALUES ($1, $2, $3, 'area.medical', $4)`,
      [ids.orgA, A, delegate, ids.orgAdmin],
    );
    tok.admin = await emailLogin("admin-a@example.com");
    tok.super = await emailLogin("super@example.com");
    tok.orgAdmin = await emailLogin("orgadmin@example.com");
    tok.delegate = await emailLogin("med-delegate@example.com");
    tok.nurse = await login(A, "TC-0002");
    tok.teacher = await login(A, "TC-0001");
    tok.parent = await login(A, "PT-0001");
    tok.student = await login(A, "ST-0001");
    tok.driver = await login(A, "DR-0001");
    tok.adminB = await login(B, "AD-0002");

    // Learners.
    L.amina = await learner(A, "SBL-1", "Amina Sickbay");
    L.brian = await learner(A, "SBL-2", "Brian Sickbay");
    L.cynthia = await learner(A, "SBL-3", "Cynthia Sickbay");
    L.bea = await learner(B, "SBL-B1", "Bea OtherSchool");

    // Visits, school A (Nairobi = UTC+3). Local time in the comment.
    V.before = await visit(A, L.amina, "2026-03-08T20:59:59Z", { out: "2026-03-08T21:30:00Z", outcome: "class" }); // 8 Mar 23:59:59: before the range
    V.v1 = await visit(A, L.amina, "2026-03-09T06:00:00Z", { out: "2026-03-09T06:30:00Z", outcome: "class", complaint: "Stomach ache" }); // 9 Mar 09:00, discharged
    V.v2 = await visit(A, L.brian, "2026-03-10T05:00:00Z", { out: "2026-03-10T07:00:00Z", outcome: "home" }); // 10 Mar 08:00, discharged
    V.v3 = await visit(A, L.amina, "2026-03-10T20:59:59Z"); // 10 Mar 23:59:59, open
    V.v4 = await visit(A, L.cynthia, "2026-03-10T21:00:00Z"); // 11 Mar 00:00:00, open (the first second of the 11th)
    V.v5 = await visit(A, L.brian, "2026-03-11T07:00:00Z", { out: "2026-03-11T10:00:00Z", outcome: "hospital", referred: "Aga Khan" }); // 11 Mar, discharged
    V.v6 = await visit(A, L.amina, "2026-03-12T07:00:00Z"); // 12 Mar, open
    V.v7 = await visit(A, L.cynthia, "2026-03-13T07:00:00Z", { out: "2026-03-13T08:00:00Z", outcome: "class" }); // three visits at one instant
    V.v8 = await visit(A, L.cynthia, "2026-03-13T07:00:00Z", { out: "2026-03-13T08:30:00Z", outcome: "rest" });
    V.v9 = await visit(A, L.cynthia, "2026-03-13T07:00:00Z");
    V.v10 = await visit(A, L.brian, "2026-03-14T07:00:00Z", { out: "2026-03-14T09:00:00Z", outcome: "class" }); // 14 Mar, discharged
    V.after = await visit(A, L.amina, "2026-03-15T21:00:00Z"); // 16 Mar 00:00: after a range that ends on the 15th
    V.vB = await visit(B, L.bea, "2026-03-10T21:00:00Z", { out: "2026-03-10T21:30:00Z", outcome: "class" }); // school B runs on UTC: this is 10 Mar

    // Medication authorizations, school A, newest first when read.
    AU.a1 = await authorization(A, L.amina, "Salbutamol", "approved", "granted", 10);
    AU.a2 = await authorization(A, L.brian, "Amoxicillin", "pending_consent", "pending", 20);
    AU.a3 = await authorization(A, L.brian, "Ibuprofen", "pending_consent", "granted", 30);
    AU.a4 = await authorization(A, L.cynthia, "Insulin", "rejected", "declined", 40);
    AU.a5 = await authorization(A, L.cynthia, "Cetirizine", "revoked", "revoked", 50);
    AU.a6 = await authorization(A, L.brian, "Paracetamol", "approved", "granted", 60);
    AU.aB = await authorization(B, L.bea, "BeaMedicine", "approved", "granted", 5);

    SC.s1 = await schedule(A, AU.a1, L.amina, ["00:00", "08:00", "13:00", "23:59"], true, 10);
    SC.s2 = await schedule(A, AU.a1, L.amina, ["20:00"], false, 20);
    SC.s3 = await schedule(A, AU.a6, L.brian, ["09:00"], true, 30);
    SC.sB = await schedule(B, AU.aB, L.bea, ["08:00"], true, 5);

    // Dose records (the database accepts only the schedule's own times, school time zone).
    MR.m1 = await dose(A, SC.s1, AU.a1, L.amina, "2026-03-09T05:00:00Z", "administered"); // 9 Mar 08:00
    MR.m2 = await dose(A, SC.s1, AU.a1, L.amina, "2026-03-10T05:00:00Z", "missed"); // 10 Mar 08:00
    MR.m3 = await dose(A, SC.s1, AU.a1, L.amina, "2026-03-10T20:59:00Z", "refused"); // 10 Mar 23:59
    MR.m4 = await dose(A, SC.s1, AU.a1, L.amina, "2026-03-10T21:00:00Z", "administered"); // 11 Mar 00:00
    MR.m5 = await dose(A, SC.s3, AU.a6, L.brian, "2026-03-11T06:00:00Z", "administered"); // 11 Mar 09:00
    MR.m6 = await dose(A, SC.s3, AU.a6, L.brian, "2026-03-12T06:00:00Z", "held"); // 12 Mar 09:00
    MR.m7 = await dose(A, SC.s1, AU.a1, L.amina, "2026-03-12T10:00:00Z", "delayed"); // 12 Mar 13:00
    MR.mB = await dose(B, SC.sB, AU.aB, L.bea, "2026-03-10T08:00:00Z", "administered");
    await correction(A, MR.m2, "delayed", "Entered late", 120);
    await correction(A, MR.m2, "administered", "Checked with the nurse", 60);
    await correction(A, MR.m5, "refused", "Learner refused", 30);
  }, 180_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  const range = (from: string, to: string, extra = "") => `from=${from}&to=${to}${extra}`;
  const VISITS = "/health/sick-bay/visits";
  const AUTHS = "/health/medications/authorizations";
  const SCHEDS = "/health/medications/schedules";
  const DOSES = "/health/medications/administrations";
  const FULL = range("2026-03-09", "2026-03-15");

  describe("who may read them (the same people as the single reads)", () => {
    // [principal, may read visits (the board's gate), may read the medication lists (the per-learner dose record's gate)]
    const MATRIX: Array<[string, boolean, boolean]> = [
      ["admin", true, true],
      ["super", true, true],
      ["nurse", true, false], // the Medical area holds resource.medical.*, not resource.medication.read
      ["delegate", true, false], // an organisation administrator with area.medical delegated: the same as the nurse
      ["teacher", false, false],
      ["parent", false, false],
      ["student", false, false],
      ["driver", false, false],
      ["orgAdmin", false, false], // no delegation, no school power
    ];

    it("the answer is 200 or 403 for each person, exactly as the board and the per-learner dose record answer them", async () => {
      for (const [who, visitsOk, medicationOk] of MATRIX) {
        const board = await get(who, "/health/sick-bay/board");
        const mar = await get(who, `/health/learners/${L.amina}/medications/mar`);
        expect(board.statusCode, `${who} board`).toBe(visitsOk ? 200 : 403);
        expect(mar.statusCode, `${who} per-learner dose record`).toBe(medicationOk ? 200 : 403);
        expect((await get(who, `${VISITS}?${FULL}`)).statusCode, `${who} visits`).toBe(board.statusCode);
        for (const path of [`${AUTHS}`, `${SCHEDS}`, `${DOSES}?${FULL}`]) {
          expect((await get(who, path)).statusCode, `${who} ${path}`).toBe(mar.statusCode);
        }
      }
    });

    it("anonymous callers get 401 on all four", async () => {
      for (const path of [`${VISITS}?${FULL}`, AUTHS, SCHEDS, `${DOSES}?${FULL}`]) expect((await get(null, path)).statusCode, path).toBe(401);
    });

    it("a refused caller always gets 403, never a 400 that reveals how the query is read", async () => {
      for (const who of ["teacher", "parent", "student", "driver", "nurse"]) {
        expect((await get(who, `${DOSES}?from=nonsense&sort=name&unknown=1`)).statusCode, `${who} doses`).toBe(403);
        expect((await get(who, `${AUTHS}?status=nonsense`)).statusCode, `${who} authorizations`).toBe(403);
      }
      for (const who of ["teacher", "parent", "student", "driver"]) {
        expect((await get(who, `${VISITS}?from=nonsense`)).statusCode, `${who} visits`).toBe(403);
      }
    });

    it("an administrator of school B cannot name school A; a school A person cannot name school B", async () => {
      for (const path of [`${VISITS}?${FULL}`, AUTHS, SCHEDS, `${DOSES}?${FULL}`]) {
        const res = await get("adminB", path, ids.tenantA);
        expect([401, 403, 404], `${path} ${res.statusCode}`).toContain(res.statusCode);
        expect(res.body).not.toContain(ids.tenantA);
        const other = await get("admin", path, ids.tenantB);
        expect([401, 403, 404], `${path} ${other.statusCode}`).toContain(other.statusCode);
      }
    });

    it("a refusal writes no list-viewed audit event", async () => {
      const before = (await auditEvents("health.medication.list_viewed")).length;
      await get("nurse", AUTHS);
      await get("teacher", `${VISITS}?${FULL}`);
      expect((await auditEvents("health.medication.list_viewed")).length).toBe(before);
    });
  });

  describe("a bad query is a 400, with the standard envelope", () => {
    const BAD_RANGE: Array<[string, string]> = [
      ["no from", "to=2026-03-15"],
      ["no to", "from=2026-03-09"],
      ["neither", ""],
      ["from after to", range("2026-03-15", "2026-03-09")],
      ["not a date", range("yesterday", "2026-03-15")],
      ["a date without zero padding", range("2026-3-9", "2026-03-15")],
      ["an impossible date", range("2026-02-31", "2026-03-15")],
      ["a leap day that is not", range("2026-02-29", "2026-03-15")],
      ["a date-time", range("2026-03-09T00:00:00Z", "2026-03-15")],
      ["before 1900", range("1899-12-31", "1900-01-02")],
      ["after 2999 (date + 1 would overflow)", range("2999-12-01", "9999-12-31")],
      ["an empty from", `from=&to=2026-03-15`],
      ["from twice", `from=2026-03-09&from=2026-03-10&to=2026-03-15`],
      ["a range of 367 days", range("2026-01-01", "2027-01-02")],
      ["a range of 5000 days", range("2020-01-01", "2033-09-09")],
    ];
    const BAD_COMMON: Array<[string, string]> = [
      ["a parameter nobody defined", `${FULL}&learner_id=${randomUUID()}`],
      ["a misspelt filter", `${FULL}&learnerid=${randomUUID()}`],
      ["learnerId that is not a UUID", `${FULL}&learnerId=amina`],
      ["an empty learnerId", `${FULL}&learnerId=`],
      ["learnerId twice", `${FULL}&learnerId=${randomUUID()}&learnerId=${randomUUID()}`],
      ["limit 0", `${FULL}&limit=0`],
      ["limit 201", `${FULL}&limit=201`],
      ["limit abc", `${FULL}&limit=abc`],
      ["a sort", `${FULL}&sort=time_in`],
      ["a cursor that is not one", `${FULL}&cursor=not-a-cursor`],
    ];

    it("visits: every bad range, filter and page parameter", async () => {
      const cases: Array<[string, string]> = [
        ...BAD_RANGE,
        ...BAD_COMMON,
        ["a status nobody knows", `${FULL}&status=discharged`],
        ["status twice", `${FULL}&status=open&status=closed`],
      ];
      for (const [name, qs] of cases) {
        const res = await get("admin", `${VISITS}?${qs}`);
        expect(res.statusCode, `${name}: ${res.body}`).toBe(400);
        expect(res.json().error.code, name).toBe("validation_error");
      }
    });

    it("dose records: the same", async () => {
      const cases: Array<[string, string]> = [...BAD_RANGE, ...BAD_COMMON, ["status (not a parameter here)", `${FULL}&status=open`]];
      for (const [name, qs] of cases) {
        const res = await get("admin", `${DOSES}?${qs}`);
        expect(res.statusCode, `${name}: ${res.body}`).toBe(400);
        expect(res.json().error.code, name).toBe("validation_error");
      }
    });

    it("authorizations and schedules: unknown parameters, values and paging", async () => {
      const bad: Array<[string, string]> = [
        [AUTHS, "status=waiting"],
        [AUTHS, "status=pending_consent&status=approved"],
        [AUTHS, "consent=maybe"],
        [AUTHS, "consent="],
        [AUTHS, "learnerId=amina"],
        [AUTHS, "learner_id=" + randomUUID()],
        [AUTHS, "from=2026-03-01"],
        [AUTHS, "limit=0"],
        [AUTHS, "sort=created_at"],
        [SCHEDS, "active=yes"],
        [SCHEDS, "active=1"],
        [SCHEDS, "active="],
        [SCHEDS, "learnerId=amina"],
        [SCHEDS, "status=approved"],
        [SCHEDS, "limit=201"],
        [SCHEDS, "cursor=%00"],
      ];
      for (const [path, qs] of bad) {
        const res = await get("admin", `${path}?${qs}`);
        expect(res.statusCode, `${path}?${qs}: ${res.body}`).toBe(400);
        expect(res.json().error.code).toBe("validation_error");
      }
    });

    it("names the parameter it refused and echoes nothing else", async () => {
      const res = await get("admin", `${VISITS}?${FULL}&learner_id=${L.amina}`);
      expect(res.json().error.message).toContain("learner_id");
      expect(res.body).not.toContain(L.amina);
    });

    it("a range of exactly 366 days (both ends counted) is accepted, one day more is not", async () => {
      expect(MAX_LIST_DAYS).toBe(366);
      expect((await get("admin", `${VISITS}?${range("2025-03-10", "2026-03-10")}`)).statusCode).toBe(200); // 2025-03-10 .. 2026-03-10 is 366 days
      expect((await get("admin", `${VISITS}?${range("2025-03-09", "2026-03-10")}`)).statusCode).toBe(400);
      expect((await get("admin", `${DOSES}?${range("2025-03-10", "2026-03-10")}`)).statusCode).toBe(200);
      expect((await get("admin", `${DOSES}?${range("2025-03-09", "2026-03-10")}`)).statusCode).toBe(400);
      expect((await get("admin", `${VISITS}?${range("2026-03-10", "2026-03-10")}`)).statusCode).toBe(200); // one day
    });

    it("a bad query writes no list-viewed audit event", async () => {
      const before = (await auditEvents("health.sick_bay.visit_list_viewed")).length;
      expect((await get("admin", `${VISITS}?from=x&to=y`)).statusCode).toBe(400);
      expect((await auditEvents("health.sick_bay.visit_list_viewed")).length).toBe(before);
    });
  });

  describe("GET /health/sick-bay/visits", () => {
    it("answers the visits that came in on school days from..to, discharged ones included, newest first", async () => {
      const visits = await rows("nurse", `${VISITS}?${FULL}`, "visits");
      expect(idsOf(visits).sort()).toEqual([V.v1, V.v2, V.v3, V.v4, V.v5, V.v6, V.v7, V.v8, V.v9, V.v10].sort());
      const timeIns = visits.map((v) => Date.parse(String(v.time_in)));
      expect(timeIns).toEqual([...timeIns].sort((a, b) => b - a)); // newest first
      conforms("GET", "/v1/tenants/{tenantId}/health/sick-bay/visits", { visits, page: { limit: 50, next_cursor: null } });
    });

    it("uses the school's own calendar: 23:59:59 on the 10th is the 10th and 00:00:00 is the 11th (school A, UTC+3)", async () => {
      expect(idsOf(await rows("admin", `${VISITS}?${range("2026-03-10", "2026-03-10")}`, "visits")).sort()).toEqual([V.v2, V.v3].sort());
      expect(idsOf(await rows("admin", `${VISITS}?${range("2026-03-11", "2026-03-11")}`, "visits")).sort()).toEqual([V.v4, V.v5].sort());
      // the instant before the first day and the instant after the last are out
      expect(idsOf(await rows("admin", `${VISITS}?${range("2026-03-09", "2026-03-09")}`, "visits"))).toEqual([V.v1]);
      expect(idsOf(await rows("admin", `${VISITS}?${range("2026-03-08", "2026-03-08")}`, "visits"))).toEqual([V.before]);
      expect(idsOf(await rows("admin", `${VISITS}?${range("2026-03-16", "2026-03-16")}`, "visits"))).toEqual([V.after]);
    });

    it("school B runs on UTC, so the same instant is the 10th there and the 11th in school A", async () => {
      expect(idsOf(await rows("adminB", `${VISITS}?${range("2026-03-10", "2026-03-10")}`, "visits", ids.tenantB))).toEqual([V.vB]);
      expect(await rows("adminB", `${VISITS}?${range("2026-03-11", "2026-03-11")}`, "visits", ids.tenantB)).toEqual([]);
      expect(idsOf(await rows("admin", `${VISITS}?${range("2026-03-11", "2026-03-11")}`, "visits"))).toContain(V.v4);
    });

    it("status: all (the default), open, closed", async () => {
      const closed = [V.v1, V.v2, V.v5, V.v7, V.v8, V.v10].sort();
      const open = [V.v3, V.v4, V.v6, V.v9].sort();
      expect(idsOf(await rows("admin", `${VISITS}?${FULL}&status=closed`, "visits")).sort()).toEqual(closed);
      expect(idsOf(await rows("admin", `${VISITS}?${FULL}&status=open`, "visits")).sort()).toEqual(open);
      expect(idsOf(await rows("admin", `${VISITS}?${FULL}&status=all`, "visits")).sort()).toEqual([...closed, ...open].sort());
      expect(idsOf(await rows("admin", `${VISITS}?${FULL}`, "visits")).sort()).toEqual([...closed, ...open].sort());
    });

    it("learnerId: one learner's visits; another school's learner gives an empty list, not an error", async () => {
      expect(idsOf(await rows("admin", `${VISITS}?${FULL}&learnerId=${L.cynthia}`, "visits")).sort()).toEqual([V.v4, V.v7, V.v8, V.v9].sort());
      expect(idsOf(await rows("admin", `${VISITS}?${FULL}&learnerId=${L.brian}&status=closed`, "visits")).sort()).toEqual([V.v2, V.v5, V.v10].sort());
      expect(await rows("admin", `${VISITS}?${range("2026-03-01", "2026-03-31")}&learnerId=${L.bea}`, "visits")).toEqual([]);
      expect(await rows("admin", `${VISITS}?${FULL}&learnerId=${randomUUID()}`, "visits")).toEqual([]);
    });

    it("a discharged visit is in the list, and is not on the board", async () => {
      const board = idsOf(await rows("admin", "/health/sick-bay/board?limit=200", "visits"));
      for (const id of [V.v1, V.v2, V.v5, V.v7, V.v8, V.v10]) expect(board, id).not.toContain(id);
      for (const id of [V.v3, V.v4, V.v6, V.v9]) expect(board, id).toContain(id);
      const listed = idsOf(await rows("admin", `${VISITS}?${FULL}`, "visits"));
      for (const id of [V.v1, V.v2, V.v5, V.v7, V.v8, V.v10]) expect(listed, id).toContain(id);
    });

    it("a visit made and discharged through the API shows today, closed, and is not on the board", async () => {
      const created = await ctx.app.inject({
        method: "POST",
        url: `/v1/tenants/${ids.tenantA}/health/sick-bay/visits`,
        headers: { authorization: `Bearer ${tok.nurse}`, "x-tenant-id": ids.tenantA },
        payload: { learner_id: L.amina, complaint: "Fell in the playground" },
      });
      expect(created.statusCode, created.body).toBe(201);
      const visitId = created.json().visit.id as string;
      const discharged = await ctx.app.inject({
        method: "PATCH",
        url: `/v1/tenants/${ids.tenantA}/health/sick-bay/visits/${visitId}`,
        headers: { authorization: `Bearer ${tok.nurse}`, "x-tenant-id": ids.tenantA },
        payload: { outcome: "class", time_out: new Date(Date.now() + 1000).toISOString() },
      });
      expect(discharged.statusCode, discharged.body).toBe(200);
      const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Nairobi" }).format(new Date());
      const closed = await rows("nurse", `${VISITS}?${range(today, today)}&status=closed`, "visits");
      expect(idsOf(closed)).toContain(visitId);
      expect(idsOf(await rows("nurse", `${VISITS}?${range(today, today)}&status=open`, "visits"))).not.toContain(visitId);
      expect(idsOf(await rows("nurse", "/health/sick-bay/board?limit=200", "visits"))).not.toContain(visitId);
    });

    it("each visit is exactly the record the single read returns, with no name", async () => {
      const listed = await rows("admin", `${VISITS}?${FULL}&limit=200`, "visits");
      expect(listed.length).toBe(10);
      for (const v of listed) {
        const single = await get("admin", `/health/sick-bay/visits/${v.id}`);
        expect(single.statusCode).toBe(200);
        expect(v).toEqual(single.json().visit);
        expect(Array.isArray(v.medications), "W2.3: every visit carries its medications").toBe(true);
        expect(Object.keys(v)).not.toContain("full_name");
        expect(Object.keys(v)).not.toContain("learner_name");
      }
      const board = await rows("admin", "/health/sick-bay/board?limit=200", "visits");
      for (const b of board.filter((x) => idsOf(listed).includes(String(x.id)))) expect(listed.find((v) => v.id === b.id)).toEqual(b);
    });

    it("pages: two or more pages, a cursor, no duplicates, no gaps, a stable order (also with several visits at one instant)", async () => {
      const wide = await allPages("admin", `${VISITS}?${FULL}`, "visits", 3, undefined, "/v1/tenants/{tenantId}/health/sick-bay/visits");
      expect(wide.pages.length).toBe(4); // 10 visits, 3 a page
      expect(new Set(idsOf(wide.rows)).size).toBe(10);
      const whole = await rows("admin", `${VISITS}?${FULL}&limit=200`, "visits");
      expect(idsOf(wide.rows)).toEqual(idsOf(whole)); // the pages are the one list, in the one order

      // three visits at one instant, one a page: ordered by id (newest first), none repeated, none skipped
      const ties = await allPages("admin", `${VISITS}?${range("2026-03-13", "2026-03-13")}`, "visits", 1);
      expect(ties.pages.length).toBe(3);
      expect(idsOf(ties.rows)).toEqual([V.v7, V.v8, V.v9].sort().reverse());

      const first = await get("admin", `${VISITS}?${FULL}&limit=1`);
      expect(first.json().page.next_cursor).toEqual(expect.any(String));
      const last = await get("admin", `${VISITS}?${FULL}&limit=200`);
      expect(last.json().page.next_cursor).toBeNull();
    });

    it("a cursor is bound to the school, the range and every filter", async () => {
      const first = await get("admin", `${VISITS}?${FULL}&limit=2`);
      const cursor = encodeURIComponent(first.json().page.next_cursor as string);
      expect((await get("admin", `${VISITS}?${FULL}&limit=2&cursor=${cursor}`)).statusCode).toBe(200);
      for (const other of [
        `${VISITS}?${range("2026-03-09", "2026-03-14")}&limit=2&cursor=${cursor}`,
        `${VISITS}?${FULL}&status=open&limit=2&cursor=${cursor}`,
        `${VISITS}?${FULL}&learnerId=${L.amina}&limit=2&cursor=${cursor}`,
      ]) {
        expect((await get("admin", other)).statusCode, other).toBe(400);
      }
      // the same cursor in school B: it names another school's range and filters, and B's own rows are never reached by it
      const inB = await get("adminB", `${VISITS}?${FULL}&limit=2&cursor=${cursor}`, ids.tenantB);
      expect(inB.statusCode).toBe(400);
      // a cursor from the board is not a visit-list cursor
      const board = await get("admin", "/health/sick-bay/board?limit=1");
      const boardCursor = board.json().page.next_cursor as string | null;
      if (boardCursor) expect((await get("admin", `${VISITS}?${FULL}&limit=1&cursor=${encodeURIComponent(boardCursor)}`)).statusCode).toBe(400);
    });

    it("tenant isolation: school A never sees school B's visit, and school B never sees A's", async () => {
      const a = await rows("admin", `${VISITS}?${range("2026-03-01", "2026-03-31")}&limit=200`, "visits");
      expect(idsOf(a)).not.toContain(V.vB);
      expect(a.every((v) => v.tenant_id === ids.tenantA)).toBe(true);
      const b = await rows("adminB", `${VISITS}?${range("2026-03-01", "2026-03-31")}&limit=200`, "visits", ids.tenantB);
      expect(idsOf(b)).toEqual([V.vB]);
    });

    it("is audited like the board: who, the range and how many, never a name or a complaint", async () => {
      const before = (await auditEvents("health.sick_bay.visit_list_viewed")).length;
      const res = await get("nurse", `${VISITS}?${FULL}&status=open&learnerId=${L.amina}`);
      expect(res.statusCode).toBe(200);
      const events = await auditEvents("health.sick_bay.visit_list_viewed");
      expect(events.length).toBe(before + 1);
      const last = events[events.length - 1]!;
      expect(last.tenant_id).toBe(ids.tenantA);
      expect(last.detail).toEqual({ count: res.json().visits.length, from: "2026-03-09", to: "2026-03-15", status: "open", oneLearner: true });
      expect(JSON.stringify(last.detail)).not.toMatch(/Amina|Stomach|Headache/);
    });
  });

  describe("GET /health/medications/authorizations", () => {
    it("lists the school's authorizations, newest first, as the single writes answer them", async () => {
      const list = await rows("admin", AUTHS, "authorizations");
      expect(idsOf(list)).toEqual([AU.a1, AU.a2, AU.a3, AU.a4, AU.a5, AU.a6]); // created 10, 20 ... 60 minutes ago
      conforms("GET", "/v1/tenants/{tenantId}/health/medications/authorizations", { authorizations: list, page: { limit: 50, next_cursor: null } });
      expect(list.every((a) => a.tenant_id === ids.tenantA)).toBe(true);
      expect(list.map((a) => Object.keys(a).sort().join(","))).toEqual(Array(6).fill(Object.keys(list[0]!).sort().join(",")));
    });

    it("an item has exactly the fields a newly made authorization has (POST answers, the list repeats)", async () => {
      const made = await ctx.app.inject({
        method: "POST",
        url: `/v1/tenants/${ids.tenantA}/health/medications/authorizations`,
        headers: { authorization: `Bearer ${tok.admin}`, "x-tenant-id": ids.tenantA },
        payload: {
          learner_id: L.amina,
          medication_name: "Vitamin D",
          dosage_instruction: "1 drop",
          frequency_instruction: "Daily",
          start_date: "2026-03-01",
          end_date: "2026-03-31",
        },
      });
      expect(made.statusCode, made.body).toBe(201);
      const posted = made.json().authorization as Row;
      const listed = (await rows("admin", `${AUTHS}?status=pending_consent&consent=pending&learnerId=${L.amina}`, "authorizations"))[0]!;
      expect(listed).toEqual(posted);
      expect(Object.keys(listed)).not.toContain("full_name");
      await q(`DELETE FROM medication_authorizations WHERE id = $1`, [posted.id]); // the runtime role has no DELETE; the owner puts the fixture back
    });

    it("filters: status, consent, learnerId, and the pair that means 'waiting for the office'", async () => {
      expect(idsOf(await rows("admin", `${AUTHS}?status=pending_consent&learnerId=${L.brian}`, "authorizations")).sort()).toEqual([AU.a2, AU.a3].sort());
      expect(idsOf(await rows("admin", `${AUTHS}?status=pending_consent&consent=granted&learnerId=${L.brian}`, "authorizations"))).toEqual([AU.a3]);
      expect(idsOf(await rows("admin", `${AUTHS}?status=pending_consent&consent=pending&learnerId=${L.brian}`, "authorizations"))).toEqual([AU.a2]);
      expect(idsOf(await rows("admin", `${AUTHS}?status=approved`, "authorizations"))).toEqual([AU.a1, AU.a6]);
      expect(idsOf(await rows("admin", `${AUTHS}?status=rejected`, "authorizations"))).toEqual([AU.a4]);
      expect(idsOf(await rows("admin", `${AUTHS}?status=revoked`, "authorizations"))).toEqual([AU.a5]);
      expect(idsOf(await rows("admin", `${AUTHS}?consent=declined`, "authorizations"))).toEqual([AU.a4]);
      expect(idsOf(await rows("admin", `${AUTHS}?learnerId=${L.cynthia}`, "authorizations"))).toEqual([AU.a4, AU.a5]);
      expect(await rows("admin", `${AUTHS}?status=draft`, "authorizations")).toEqual([]); // a valid status nothing is in
      expect(await rows("admin", `${AUTHS}?status=expired`, "authorizations")).toEqual([]);
      expect(await rows("admin", `${AUTHS}?learnerId=${L.bea}`, "authorizations")).toEqual([]);
    });

    it("pages: a cursor, no duplicates, the one order; a cursor is bound to its filters", async () => {
      const paged = await allPages("admin", AUTHS, "authorizations", 2, undefined, "/v1/tenants/{tenantId}/health/medications/authorizations");
      expect(paged.pages.length).toBeGreaterThanOrEqual(3);
      const whole = await rows("admin", `${AUTHS}?limit=200`, "authorizations");
      expect(idsOf(paged.rows)).toEqual(idsOf(whole));
      expect(new Set(idsOf(paged.rows)).size).toBe(whole.length);
      const cursor = encodeURIComponent((await get("admin", `${AUTHS}?limit=2`)).json().page.next_cursor as string);
      expect((await get("admin", `${AUTHS}?limit=2&cursor=${cursor}`)).statusCode).toBe(200);
      expect((await get("admin", `${AUTHS}?limit=2&status=approved&cursor=${cursor}`)).statusCode).toBe(400);
      expect((await get("admin", `${AUTHS}?limit=2&learnerId=${L.brian}&cursor=${cursor}`)).statusCode).toBe(400);
    });

    it("tenant isolation", async () => {
      expect(idsOf(await rows("admin", `${AUTHS}?limit=200`, "authorizations"))).not.toContain(AU.aB);
      expect(idsOf(await rows("adminB", `${AUTHS}?limit=200`, "authorizations", ids.tenantB))).toEqual([AU.aB]);
    });

    it("is audited with a count and no medicine", async () => {
      const before = (await auditEvents("health.medication.list_viewed")).length;
      const res = await get("admin", `${AUTHS}?status=approved`);
      const events = await auditEvents("health.medication.list_viewed");
      expect(events.length).toBe(before + 1);
      expect(events[events.length - 1]!.detail).toEqual({ list: "authorizations", count: res.json().authorizations.length });
      expect(JSON.stringify(events[events.length - 1]!.detail)).not.toMatch(/Salbutamol|Paracetamol/);
    });
  });

  describe("GET /health/medications/schedules", () => {
    it("lists the school's schedules, newest first, as POST answers them; the medicine is on the authorization, not here", async () => {
      const list = await rows("admin", SCHEDS, "schedules");
      expect(idsOf(list)).toEqual([SC.s1, SC.s2, SC.s3]);
      conforms("GET", "/v1/tenants/{tenantId}/health/medications/schedules", { schedules: list, page: { limit: 50, next_cursor: null } });
      expect(list[0]).toMatchObject({ authorization_id: AU.a1, learner_id: L.amina, schedule_times: ["00:00", "08:00", "13:00", "23:59"], window_minutes: 30, active: true, cancelled_at: null });
      expect(list[1]).toMatchObject({ active: false, cancelled_reason: "Stopped by the office" });
      for (const s of list) expect(Object.keys(s)).not.toEqual(expect.arrayContaining(["medication_name"]));
      expect(JSON.stringify(list)).not.toMatch(/Salbutamol|Paracetamol/);
    });

    it("an item has exactly the fields a newly made schedule has", async () => {
      const made = await ctx.app.inject({
        method: "POST",
        url: `/v1/tenants/${ids.tenantA}/health/medications/schedules`,
        headers: { authorization: `Bearer ${tok.admin}`, "x-tenant-id": ids.tenantA },
        payload: { authorization_id: AU.a6, schedule_times: ["15:00"], window_minutes: 45 },
      });
      expect(made.statusCode, made.body).toBe(201);
      const posted = made.json().schedule as Row;
      const listed = (await rows("admin", `${SCHEDS}?limit=200`, "schedules")).find((s) => s.id === posted.id);
      expect(listed).toEqual(posted);
      SC.s4 = String(posted.id);
    });

    it("filters: learnerId, active=true, active=false", async () => {
      expect(idsOf(await rows("admin", `${SCHEDS}?learnerId=${L.amina}`, "schedules")).sort()).toEqual([SC.s1, SC.s2].sort());
      expect(idsOf(await rows("admin", `${SCHEDS}?active=true`, "schedules")).sort()).toEqual([SC.s1, SC.s3, SC.s4].sort());
      expect(idsOf(await rows("admin", `${SCHEDS}?active=false`, "schedules"))).toEqual([SC.s2]);
      expect(idsOf(await rows("admin", `${SCHEDS}?learnerId=${L.amina}&active=true`, "schedules"))).toEqual([SC.s1]);
      expect(await rows("admin", `${SCHEDS}?learnerId=${L.bea}`, "schedules")).toEqual([]);
    });

    it("pages with a cursor, once through, in one order; a cursor is bound to its filters", async () => {
      const paged = await allPages("admin", SCHEDS, "schedules", 1, undefined, "/v1/tenants/{tenantId}/health/medications/schedules");
      expect(paged.pages.length).toBe(4);
      expect(idsOf(paged.rows)).toEqual(idsOf(await rows("admin", `${SCHEDS}?limit=200`, "schedules")));
      const cursor = encodeURIComponent((await get("admin", `${SCHEDS}?limit=1`)).json().page.next_cursor as string);
      expect((await get("admin", `${SCHEDS}?limit=1&active=true&cursor=${cursor}`)).statusCode).toBe(400);
    });

    it("tenant isolation", async () => {
      expect(idsOf(await rows("admin", `${SCHEDS}?limit=200`, "schedules"))).not.toContain(SC.sB);
      expect(idsOf(await rows("adminB", `${SCHEDS}?limit=200`, "schedules", ids.tenantB))).toEqual([SC.sB]);
    });
  });

  describe("GET /health/medications/administrations", () => {
    it("lists the dose records of the school days from..to, newest dose first, each as the per-learner record", async () => {
      const list = await rows("admin", `${DOSES}?${FULL}`, "records");
      expect(idsOf(list)).toEqual([MR.m7, MR.m6, MR.m5, MR.m4, MR.m3, MR.m2, MR.m1]);
      const res = await get("admin", `${DOSES}?${FULL}`);
      conforms("GET", "/v1/tenants/{tenantId}/health/medications/administrations", res.json());
      expect(res.json().page).toEqual({ limit: 50, next_cursor: null });
    });

    it("uses the school's own calendar: 23:59 on the 10th is the 10th, 00:00 is the 11th", async () => {
      expect(idsOf(await rows("admin", `${DOSES}?${range("2026-03-10", "2026-03-10")}`, "records"))).toEqual([MR.m3, MR.m2]);
      expect(idsOf(await rows("admin", `${DOSES}?${range("2026-03-11", "2026-03-11")}`, "records"))).toEqual([MR.m5, MR.m4]);
      expect(idsOf(await rows("admin", `${DOSES}?${range("2026-03-09", "2026-03-09")}`, "records"))).toEqual([MR.m1]);
      expect(await rows("admin", `${DOSES}?${range("2026-03-13", "2026-03-31")}`, "records")).toEqual([]);
      expect(idsOf(await rows("adminB", `${DOSES}?${range("2026-03-10", "2026-03-10")}`, "records", ids.tenantB))).toEqual([MR.mB]);
      expect(await rows("adminB", `${DOSES}?${range("2026-03-11", "2026-03-11")}`, "records", ids.tenantB)).toEqual([]);
    });

    it("shows corrections as the per-learner dose record does: only this page's records, oldest first, each with its mar_id", async () => {
      const body = (await get("admin", `${DOSES}?${FULL}`)).json();
      const corrections = body.corrections as Row[];
      expect(corrections.map((c) => c.mar_id).sort()).toEqual([MR.m2, MR.m2, MR.m5].sort());
      expect(corrections.filter((c) => c.mar_id === MR.m2).map((c) => c.corrected_outcome)).toEqual(["delayed", "administered"]); // oldest first
      expect(corrections.find((c) => c.mar_id === MR.m5)).toMatchObject({ corrected_outcome: "refused", correction_reason: "Learner refused" });
      // a correction never changes the record it corrects
      expect((body.records as Row[]).find((r) => r.id === MR.m2)).toMatchObject({ outcome: "missed" });
      // a page that holds none of the corrected records carries none of the corrections
      const second = await get("admin", `${DOSES}?${FULL}&limit=1`);
      expect(second.json().records.map((r: Row) => r.id)).toEqual([MR.m7]);
      expect(second.json().corrections).toEqual([]);
      const third = await get("admin", `${DOSES}?${range("2026-03-10", "2026-03-10")}&limit=2`);
      expect((third.json().corrections as Row[]).map((c) => c.mar_id)).toEqual([MR.m2, MR.m2]);
    });

    it("the records and corrections of one learner are exactly what GET .../learners/{id}/medications/mar returns", async () => {
      for (const who of ["amina", "brian"]) {
        const single = (await get("admin", `/health/learners/${L[who]}/medications/mar`)).json();
        const viaList = (await get("admin", `${DOSES}?${range("2026-03-01", "2026-03-31")}&learnerId=${L[who]}&limit=200`)).json();
        expect(viaList.records).toEqual(single.records);
        expect(viaList.corrections).toEqual(single.corrections);
      }
      // the whole school in one call is the union of the learners', in the same record shape
      const everyone = await rows("admin", `${DOSES}?${range("2026-03-01", "2026-03-31")}&limit=200`, "records");
      const single = [
        ...(await get("admin", `/health/learners/${L.amina}/medications/mar`)).json().records,
        ...(await get("admin", `/health/learners/${L.brian}/medications/mar`)).json().records,
      ] as Row[];
      expect(idsOf(everyone).sort()).toEqual(idsOf(single).sort());
      for (const r of everyone) expect(single.find((s) => s.id === r.id)).toEqual(r);
    });

    it("learnerId filters; another school's learner gives an empty list", async () => {
      expect(idsOf(await rows("admin", `${DOSES}?${FULL}&learnerId=${L.brian}`, "records"))).toEqual([MR.m6, MR.m5]);
      expect(await rows("admin", `${DOSES}?${FULL}&learnerId=${L.cynthia}`, "records")).toEqual([]);
      expect(await rows("admin", `${DOSES}?${FULL}&learnerId=${L.bea}`, "records")).toEqual([]);
    });

    it("pages: a cursor, no duplicates, the one order; each page carries the corrections of its own records", async () => {
      const paged = await allPages("admin", `${DOSES}?${FULL}`, "records", 2, undefined, "/v1/tenants/{tenantId}/health/medications/administrations");
      expect(paged.pages.length).toBe(4); // 7 records, 2 a page
      expect(idsOf(paged.rows)).toEqual([MR.m7, MR.m6, MR.m5, MR.m4, MR.m3, MR.m2, MR.m1]);
      expect(new Set(idsOf(paged.rows)).size).toBe(7);
      expect(paged.corrections.length).toBe(3); // each correction once
      const cursor = encodeURIComponent((await get("admin", `${DOSES}?${FULL}&limit=2`)).json().page.next_cursor as string);
      expect((await get("admin", `${DOSES}?${FULL}&limit=2&cursor=${cursor}`)).statusCode).toBe(200);
      for (const other of [
        `${DOSES}?${range("2026-03-09", "2026-03-14")}&limit=2&cursor=${cursor}`,
        `${DOSES}?${FULL}&learnerId=${L.amina}&limit=2&cursor=${cursor}`,
      ]) {
        expect((await get("admin", other)).statusCode, other).toBe(400);
      }
    });

    it("tenant isolation: school A never sees school B's dose record, nor a correction of it", async () => {
      await correction(ids.tenantB, String(MR.mB), "refused", "B only", 5);
      const a = (await get("admin", `${DOSES}?${range("2026-03-01", "2026-03-31")}&limit=200`)).json();
      expect(idsOf(a.records)).not.toContain(MR.mB);
      expect((a.corrections as Row[]).some((c) => c.mar_id === MR.mB)).toBe(false);
      const b = (await get("adminB", `${DOSES}?${range("2026-03-01", "2026-03-31")}&limit=200`, ids.tenantB)).json();
      expect(idsOf(b.records)).toEqual([MR.mB]);
      expect((b.corrections as Row[]).map((c) => c.mar_id)).toEqual([MR.mB]);
    });

    it("is audited with a count and no names", async () => {
      const before = (await auditEvents("health.medication.list_viewed")).length;
      const res = await get("admin", `${DOSES}?${FULL}`);
      const events = await auditEvents("health.medication.list_viewed");
      expect(events.length).toBe(before + 1);
      expect(events[events.length - 1]!.detail).toEqual({ list: "administrations", count: res.json().records.length });
    });
  });

  describe("the existing reads are untouched", () => {
    it("the board is still the open visits, oldest first; the single visit and the per-learner dose record still answer", async () => {
      const board = await rows("admin", "/health/sick-bay/board?limit=200", "visits");
      expect(board.every((v) => v.time_out === null)).toBe(true);
      const times = board.map((v) => Date.parse(String(v.time_in)));
      expect(times).toEqual([...times].sort((a, b) => a - b));
      expect((await get("admin", `/health/sick-bay/visits/${V.v1}`)).json().visit.id).toBe(V.v1);
      const mar = (await get("admin", `/health/learners/${L.amina}/medications/mar`)).json();
      expect(Object.keys(mar).sort()).toEqual(["corrections", "records"]);
      expect(mar.records.length).toBe(5); // m1, m2, m3, m4, m7
    });
  });
});
