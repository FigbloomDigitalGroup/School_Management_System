import { randomBytes, createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "../src/db/pool.js";
import { noticeFirstName, noticeText, noticeWhat, pushKey } from "../src/modules/health/sickBayNotices.js";
import { mpesaProviderFromConfig } from "../src/modules/finance/mpesaProvider.js";
import { MockPushProvider } from "../src/modules/notifications/pushProvider.js";
import { workerHandlers } from "../src/worker/handlers.js";
import { runCycle } from "../src/worker/runtime.js";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";
import { createTestApp, type FixtureIds } from "./support.js";

/**
 * Guardian notices from the sick bay (W2.4, docs/SICK-BAY-NOTICES.md, migration 138), through the real figbloom_app login:
 *   1. a visit's outcome that is set or changes tells the learner's guardians (an in-app notice each, and one push), in the same
 *      transaction, for everyone who may change an outcome;
 *   2. the guardian's reads: their own notices about their own child, the unread count, and marking them read;
 *   3. the server's audit of health profile and dose record reads.
 * Negative first inside each part (who is refused, who is never told, what never crosses a school or a family), then the data.
 *
 * Fixture clock: school A runs on the default Africa/Nairobi (UTC+3), school B on UTC. Fixed instants below are UTC.
 */

type Ctx = Awaited<ReturnType<typeof createTestApp>>;
type Json = Record<string, any>;

const PASSWORD = "correct-horse-battery";
const spec = loadSpec();
const VISITS = "/health/sick-bay/visits";
const SB = "/v1/tenants/{tenantId}/health/sick-bay";
const T_IN = "2026-03-09T06:30:00Z"; // 09:30 in school A, 06:30 in school B

describe("sick bay notices to guardians (W2.4)", () => {
  let ctx: Ctx;
  let ids: FixtureIds;
  const tok: Record<string, string> = {};
  const U: Record<string, string> = {}; // user ids
  const L: Record<string, string> = {}; // learners
  const q = (sql: string, params: unknown[] = []) => ctx.pool.query(sql, params);
  const rows = async (sql: string, params: unknown[] = []): Promise<Json[]> => (await q(sql, params)).rows;
  const A = () => ids.tenantA;
  const B = () => ids.tenantB;

  const call = (
    method: "GET" | "POST" | "PATCH" | "PUT",
    who: string | null,
    path: string,
    payload?: unknown,
    tenant: string = ids.tenantA,
    headers: Record<string, string> = {},
  ) =>
    ctx.app.inject({
      method,
      url: `/v1/tenants/${tenant}${path}`,
      headers: { ...(who ? { authorization: `Bearer ${tok[who]}` } : {}), "x-tenant-id": tenant, ...headers },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  const get = (who: string | null, path: string, tenant?: string) => call("GET", who, path, undefined, tenant);
  const post = (who: string | null, path: string, payload?: unknown, tenant?: string, headers?: Record<string, string>) => call("POST", who, path, payload, tenant, headers);
  const patch = (who: string | null, path: string, payload: unknown, tenant?: string) => call("PATCH", who, path, payload, tenant);
  const put = (who: string | null, path: string, payload: unknown, tenant?: string) => call("PUT", who, path, payload, tenant);
  const conforms = (method: string, specPath: string, status: number, body: unknown) => {
    const schema = responseSchema(spec, method, specPath, status);
    expect(typeof schema, `${method} ${specPath} ${status}: ${String(schema)}`).toBe("object");
    const errs = validate(spec, schema as never, body);
    expect(errs, `${specPath} ${status}: ${errs.join("; ")}`).toEqual([]);
  };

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
  async function guardianRecord(tenant: string, name = "A Guardian"): Promise<string> {
    return (await rows(`INSERT INTO guardians (tenant_id, full_name, phone) VALUES ($1, $2, '0712345678') RETURNING id`, [tenant, name]))[0]!.id as string;
  }
  async function link(tenant: string, guardian: string, learnerId: string): Promise<string> {
    return (await rows(`INSERT INTO guardian_links (tenant_id, guardian_id, learner_id, relationship) VALUES ($1, $2, $3, 'mother') RETURNING id`, [tenant, guardian, learnerId]))[0]!.id as string;
  }
  /** A parent account linked to a guardian record (as the migrator: the accept flow itself is covered by guardian.invitations). */
  async function account(tenant: string, guardian: string, loginId: string, withToken = true): Promise<{ userId: string; token: string }> {
    const userId = await member(`Parent ${loginId}`, "parent", loginId, tenant);
    const learnerId = (await rows(`SELECT learner_id FROM guardian_links WHERE guardian_id = $1 AND archived_at IS NULL LIMIT 1`, [guardian]))[0]!.learner_id as string;
    const inv = (await rows(
      `INSERT INTO guardian_invitations (tenant_id, guardian_id, learner_id, contact_method, contact_value, token_hash, status, expires_at,
                                         accepted_at, accepted_by, contact_verification, closed_at)
       VALUES ($1, $2, $3, 'sms', '0712345678', $4, 'accepted', now() + interval '1 day', now(), $5, 'token_and_contact_echo', now()) RETURNING id`,
      [tenant, guardian, learnerId, createHash("sha256").update(randomBytes(16)).digest("hex"), userId],
    ))[0]!.id as string;
    await q(`INSERT INTO guardian_accounts (tenant_id, guardian_id, user_id, invitation_id) VALUES ($1, $2, $3, $4)`, [tenant, guardian, userId, inv]);
    return { userId, token: withToken ? await login(tenant, loginId) : "" };
  }
  /** A visit made by the migrator at a fixed time (open unless `out` is given), so the clock and the outcome can be anything. */
  async function visit(tenant: string, learnerId: string, opts: { timeIn?: string; out?: string; outcome?: string; referred?: string } = {}): Promise<string> {
    return (await rows(
      `INSERT INTO sick_bay_visits (tenant_id, learner_id, time_in, complaint, outcome, referred_to, time_out, logged_by)
       VALUES ($1, $2, $3::timestamptz, 'Headache', $4, $5, $6::timestamptz, $7) RETURNING id`,
      [tenant, learnerId, opts.timeIn ?? T_IN, opts.outcome ?? null, opts.referred ?? null, opts.out ?? null, ids.adminA],
    ))[0]!.id as string;
  }
  const setPolicy = (tenant: string, policy: "all" | "serious") =>
    q(
      `INSERT INTO medical_settings (tenant_id, notify_guardians) VALUES ($1, $2)
       ON CONFLICT (tenant_id) DO UPDATE SET notify_guardians = EXCLUDED.notify_guardians`,
      [tenant, policy],
    );
  const noticesOf = (visitId: string): Promise<Json[]> => rows(`SELECT * FROM medical_notices WHERE visit_id = $1 ORDER BY created_at, outcome, guardian_user_id`, [visitId]);
  const toldOf = async (visitId: string, outcome?: string): Promise<string[]> =>
    (await noticesOf(visitId)).filter((n) => outcome === undefined || n.outcome === outcome).map((n) => n.guardian_user_id as string).sort();
  const outboxOf = (visitId: string): Promise<Json[]> =>
    rows(`SELECT * FROM notification_outbox WHERE idempotency_key LIKE $1 ORDER BY created_at, idempotency_key`, [`sick_bay_visit:${visitId}:%`]);
  const eventsOf = (type: string, visitId?: string, tenant: string = A()): Promise<Json[]> =>
    rows(
      `SELECT detail, tenant_id, actor_user_id FROM security_audit_events WHERE event_type = $1 AND tenant_id = $2 ${visitId ? `AND detail->>'visitId' = $3` : ""} ORDER BY occurred_at, id`,
      visitId ? [type, tenant, visitId] : [type, tenant],
    );
  const visitRow = async (visitId: string): Promise<Json> => (await rows(`SELECT * FROM sick_bay_visits WHERE id = $1`, [visitId]))[0]!;
  const sorted = (...users: string[]) => [...users].sort();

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

  // The families. Amina's guardians: P1 (also Brian's), P2, one with no account. Cynthia's guardian is a stranger to Amina. Dan's
  // guardians are every way a guardian can NOT be told, and one who can.
  const F: Record<string, { userId: string; token: string }> = {};

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    await q(`UPDATE tenants SET timezone = 'UTC' WHERE id = $1`, [B()]); // school A keeps the default, Africa/Nairobi

    const nurse = await member("Nora Nurse", "teacher", "TC-0002", A());
    await q(`INSERT INTO staff_area_grants (tenant_id, user_id, area) VALUES ($1, $2, 'medical')`, [A(), nurse]);
    U.nurse = nurse;
    const staffNurse = await member("Sam Staffnurse", "staff", "SF-0001", A());
    await q(`INSERT INTO staff_area_grants (tenant_id, user_id, area) VALUES ($1, $2, 'medical')`, [A(), staffNurse]);
    U.staffNurse = staffNurse;
    await member("Student One", "student", "ST-0001", A());
    await member("Driver One", "driver", "DR-0001", A());
    U.adminB = await member("Admin B", "school_admin", "AD-0002", B());
    const delegate = await newUser("med-delegate@example.com", "Olu Delegate");
    await q(`INSERT INTO organization_memberships (user_id, organization_id, role) VALUES ($1, $2, 'org_admin')`, [delegate, ids.orgA]);
    await q(`INSERT INTO org_admin_school_delegations (organization_id, tenant_id, delegate_user_id, permission_code, granted_by) VALUES ($1, $2, $3, 'area.medical', $4)`, [ids.orgA, A(), delegate, ids.orgAdmin]);
    U.delegate = delegate;
    U.admin = ids.adminA;
    U.super = ids.superAdmin;
    tok.admin = await emailLogin("admin-a@example.com");
    tok.super = await emailLogin("super@example.com");
    tok.orgAdmin = await emailLogin("orgadmin@example.com");
    tok.delegate = await emailLogin("med-delegate@example.com");
    tok.nurse = await login(A(), "TC-0002");
    tok.staffNurse = await login(A(), "SF-0001");
    tok.teacher = await login(A(), "TC-0001");
    tok.student = await login(A(), "ST-0001");
    tok.driver = await login(A(), "DR-0001");
    tok.adminB = await login(B(), "AD-0002");
    tok.parentNoLink = await login(A(), "PT-0001"); // the fixture's parent member with no guardian link at all

    L.amina = await learner(A(), "W24-1", "Amina Sickbay");
    L.brian = await learner(A(), "W24-2", "Brian Sickbay");
    L.cynthia = await learner(A(), "W24-3", "Cynthia Sickbay");
    L.dan = await learner(A(), "W24-4", "Dan Sickbay");
    L.nobody = await learner(A(), "W24-5", "Nobody Guardian"); // no guardian at all
    L.mono = await learner(A(), "W24-6", "Mononym");
    L.bea = await learner(B(), "W24-B1", "Bea OtherSchool");

    // Amina: P1 (also Brian's mother) and P2 have accounts; a third guardian has none.
    const gP1 = await guardianRecord(A(), "Parent One");
    await link(A(), gP1, L.amina!);
    await link(A(), gP1, L.brian!);
    F.p1 = await account(A(), gP1, "PT-0901");
    const gP2 = await guardianRecord(A(), "Parent Two");
    await link(A(), gP2, L.amina!);
    F.p2 = await account(A(), gP2, "PT-0902");
    const gNoAccount = await guardianRecord(A(), "Parent With No Account");
    await link(A(), gNoAccount, L.amina!);
    // A stranger's child, and a school B family.
    const gX = await guardianRecord(A(), "Parent Xavier");
    await link(A(), gX, L.cynthia!);
    F.px = await account(A(), gX, "PT-0903");
    const gBee = await guardianRecord(B(), "Parent Bee");
    await link(B(), gBee, L.bea!);
    F.pbee = await account(B(), gBee, "PT-0904");
    // Mono: one guardian with an account (for the first name and the single-word name).
    const gMono = await guardianRecord(A(), "Parent Mono");
    await link(A(), gMono, L.mono!);
    F.pmono = await account(A(), gMono, "PT-0905");

    for (const k of ["p1", "p2", "px", "pbee", "pmono"]) tok[k] = F[k]!.token;

    // Dan: one guardian who can be told, and six who cannot, each for a different reason.
    const gLive = await guardianRecord(A(), "Dan Live");
    await link(A(), gLive, L.dan!);
    F.dLive = await account(A(), gLive, "PT-0911", false);
    const gRevoked = await guardianRecord(A(), "Dan Revoked");
    await link(A(), gRevoked, L.dan!);
    F.dRevoked = await account(A(), gRevoked, "PT-0912", false);
    await q(`UPDATE guardian_accounts SET revoked_at = now(), revoke_reason = 'test' WHERE guardian_id = $1`, [gRevoked]);
    const gNoAcc = await guardianRecord(A(), "Dan NoAccount");
    await link(A(), gNoAcc, L.dan!);
    const gArchivedLink = await guardianRecord(A(), "Dan ArchivedLink");
    const archivedLink = await link(A(), gArchivedLink, L.dan!);
    F.dArchivedLink = await account(A(), gArchivedLink, "PT-0913", false);
    await q(`UPDATE guardian_links SET archived_at = now() WHERE id = $1`, [archivedLink]);
    const gInactive = await guardianRecord(A(), "Dan Inactive");
    await link(A(), gInactive, L.dan!);
    F.dInactive = await account(A(), gInactive, "PT-0914", false);
    // an archived guardian record whose link was left live (the API archives the links with the guardian; a database that is out of step must still not tell them)
    await q(`UPDATE guardians SET active = false, archived_at = now() WHERE id = $1`, [gInactive]);
    const gDisabled = await guardianRecord(A(), "Dan Disabled");
    await link(A(), gDisabled, L.dan!);
    F.dDisabled = await account(A(), gDisabled, "PT-0915", false);
    await q(`UPDATE users SET status = 'disabled' WHERE id = $1`, [F.dDisabled!.userId]);
    // A guardian of ANOTHER learner of the same school and of another school: never told about Dan.
  }, 300_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  // ================================================================================================= 1. who is told
  describe("who changes an outcome, and who is told", () => {
    // [principal, may change a visit (resource.medical.write)]
    const MATRIX: Array<[string, boolean]> = [
      ["admin", true],
      ["super", true], // a platform super administrator: no school membership
      ["nurse", true], // a teacher holding the Medical area
      ["staffNurse", true], // a staff member holding the Medical area
      ["delegate", true], // an organisation administrator with area.medical delegated: no school membership
      ["teacher", false],
      ["parentNoLink", false],
      ["student", false],
      ["driver", false],
      ["orgAdmin", false],
    ];

    it("the outcome change succeeds, and tells the guardians, for EVERY role that can hold resource.medical.write; a refused caller changes and tells nothing", async () => {
      await setPolicy(A(), "serious");
      for (const [who, ok] of MATRIX) {
        const v = await visit(A(), L.amina!);
        const res = await patch(who, `${VISITS}/${v}`, { outcome: "home" });
        expect(res.statusCode, `${who} ${res.body}`).toBe(ok ? 200 : 403);
        expect((await visitRow(v)).outcome, `${who} outcome`).toBe(ok ? "home" : null);
        expect(await toldOf(v), `${who} told`).toEqual(ok ? sorted(F.p1!.userId, F.p2!.userId) : []);
        expect((await outboxOf(v)).length, `${who} push`).toBe(ok ? 1 : 0);
      }
      const v = await visit(A(), L.amina!);
      expect((await patch(null, `${VISITS}/${v}`, { outcome: "home" })).statusCode).toBe(401);
      expect(await toldOf(v)).toEqual([]);
    });

    it("why the database function exists: the INSERT policy of 066 would refuse a super administrator and a delegate, and a refused statement aborts the transaction", async () => {
      const v = await visit(A(), L.amina!);
      const direct = (who: string) =>
        asApp(A(), U[who]!, (c) =>
          code(c, `INSERT INTO medical_notices (tenant_id, visit_id, guardian_user_id, learner_id, outcome, summary) VALUES ($1, $2, $3, $4, 'home', 'x')`, [A(), v, F.p1!.userId, L.amina]),
        );
      expect(await direct("admin")).toBeUndefined(); // a school administrator, a teacher and a staff member of the school may
      expect(await direct("nurse")).toBeUndefined();
      expect(await direct("staffNurse")).toBeUndefined();
      expect(await direct("super")).toBe("42501"); // no membership of the school
      expect(await direct("delegate")).toBe("42501");
      expect(await toldOf(v)).toEqual([]); // each ran in a rolled-back transaction
    });

    it("only the guardians who are live now are told: no account, a revoked account, an archived link, an inactive guardian record, a disabled user, and another family or school are not", async () => {
      await setPolicy(A(), "all");
      const v = await visit(A(), L.dan!);
      const res = await patch("nurse", `${VISITS}/${v}`, { outcome: "rest" });
      expect(res.statusCode, res.body).toBe(200);
      expect(await toldOf(v)).toEqual([F.dLive!.userId]);
      const ob = await outboxOf(v);
      expect(ob.length).toBe(1);
      expect(ob[0]!.recipient_user_ids).toEqual([F.dLive!.userId]);
      // another learner's guardian, school B's guardian and the stranger's family never hear of Dan
      for (const stranger of [F.px!, F.pbee!, F.p1!, F.p2!]) expect(await toldOf(v)).not.toContain(stranger.userId);
    });

    it("a learner with no guardian who has an account is told to nobody: no notice, no push, no audit event, and the change stands", async () => {
      await setPolicy(A(), "all");
      const v = await visit(A(), L.nobody!);
      const res = await patch("nurse", `${VISITS}/${v}`, { outcome: "home" });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().visit.outcome).toBe("home");
      expect(await noticesOf(v)).toEqual([]);
      expect(await outboxOf(v)).toEqual([]);
      expect(await eventsOf("health.sick_bay.notices_emitted", v)).toEqual([]);
    });

    it("a guardian revoked or disabled AFTER an earlier notice is not told about the next outcome", async () => {
      await setPolicy(A(), "all");
      const g = await guardianRecord(A(), "Late Revoked");
      await link(A(), g, L.cynthia!);
      const late = await account(A(), g, "PT-0920", false);
      const v = await visit(A(), L.cynthia!);
      expect((await patch("nurse", `${VISITS}/${v}`, { outcome: "rest" })).statusCode).toBe(200);
      expect(await toldOf(v, "rest")).toEqual(sorted(F.px!.userId, late.userId));
      await q(`UPDATE guardian_accounts SET revoked_at = now(), revoke_reason = 'left' WHERE guardian_id = $1`, [g]);
      expect((await patch("nurse", `${VISITS}/${v}`, { outcome: "home" })).statusCode).toBe(200);
      expect(await toldOf(v, "home")).toEqual([F.px!.userId]);
    });

    it("another school is never told: school B's own outcome tells only school B's guardian, with school B's time zone, under school B's setting", async () => {
      await setPolicy(B(), "all");
      await setPolicy(A(), "serious");
      const vb = await visit(B(), L.bea!);
      const res = await patch("adminB", `${VISITS}/${vb}`, { outcome: "class" }, B());
      expect(res.statusCode, res.body).toBe(200);
      const told = await noticesOf(vb);
      expect(told.map((n) => n.guardian_user_id)).toEqual([F.pbee!.userId]);
      expect(told[0]!.tenant_id).toBe(B());
      expect(told[0]!.summary).toBe("Bea was seen by the school nurse at 06:30 and went back to class. Open Health for the details."); // UTC
      // school A's setting is 'serious': the same outcome there tells nobody
      const va = await visit(A(), L.amina!);
      expect((await patch("nurse", `${VISITS}/${va}`, { outcome: "class" })).statusCode).toBe(200);
      expect(await noticesOf(va)).toEqual([]);
      // school B's administrator cannot change or tell about a school A visit, and school A's cannot reach school B's
      for (const [who, tenant, target] of [["adminB", A(), va], ["admin", B(), vb]] as const) {
        const r = await patch(who, `${VISITS}/${target}`, { outcome: "home" }, tenant);
        expect([401, 403, 404], `${who} ${r.statusCode}`).toContain(r.statusCode);
      }
      expect(await noticesOf(va)).toEqual([]);
      expect((await noticesOf(vb)).length).toBe(1);
    });

    it("a request that is refused, or fails, leaves no notice and no push (the notice is in the transaction of the change)", async () => {
      await setPolicy(A(), "all");
      const v = await visit(A(), L.amina!);
      // 400: a hospital outcome needs somewhere to refer to
      expect((await patch("nurse", `${VISITS}/${v}`, { outcome: "hospital" })).statusCode).toBe(400);
      // 409: a stale row_version
      expect((await patch("nurse", `${VISITS}/${v}`, { outcome: "home", row_version: 99 })).statusCode).toBe(409);
      // 400: an outcome that is not one
      expect((await patch("nurse", `${VISITS}/${v}`, { outcome: "dancing" })).statusCode).toBe(400);
      expect(await noticesOf(v)).toEqual([]);
      expect(await outboxOf(v)).toEqual([]);
      expect((await visitRow(v)).outcome).toBeNull();
    });
  });

  // ================================================================================================= 2. policy x outcome
  describe("the school's setting decides which outcomes tell guardians", () => {
    const OUTCOMES = ["class", "rest", "home", "hospital", "admitted"] as const;
    const SERIOUS = new Set(["home", "hospital", "admitted"]);

    for (const policy of ["serious", "all"] as const) {
      it(`'${policy}': ${policy === "serious" ? "home, hospital and admitted tell; class and rest do not" : "every outcome tells"}`, async () => {
        await setPolicy(A(), policy);
        for (const outcome of OUTCOMES) {
          const v = await visit(A(), L.amina!);
          const res = await patch("nurse", `${VISITS}/${v}`, { outcome, ...(outcome === "hospital" ? { referred_to: "Mater Hospital" } : {}) });
          expect(res.statusCode, `${policy} ${outcome} ${res.body}`).toBe(200);
          const tells = policy === "all" || SERIOUS.has(outcome);
          expect(await toldOf(v), `${policy} ${outcome}`).toEqual(tells ? sorted(F.p1!.userId, F.p2!.userId) : []);
          expect((await outboxOf(v)).length, `${policy} ${outcome} push`).toBe(tells ? 1 : 0);
          expect((await eventsOf("health.sick_bay.notices_emitted", v)).length, `${policy} ${outcome} event`).toBe(tells ? 1 : 0);
        }
      });
    }

    it("no medical_settings row at all means 'serious', and a changed setting applies to the next outcome only", async () => {
      await q(`DELETE FROM medical_settings WHERE tenant_id = $1`, [A()]);
      const v1 = await visit(A(), L.amina!);
      expect((await patch("nurse", `${VISITS}/${v1}`, { outcome: "rest" })).statusCode).toBe(200);
      expect(await noticesOf(v1)).toEqual([]);
      const put1 = await put("admin", "/health/medical-settings", { notify_guardians: "all" });
      expect(put1.statusCode, put1.body).toBe(200);
      expect((await patch("nurse", `${VISITS}/${v1}`, { outcome: "class" })).statusCode).toBe(200);
      expect(await toldOf(v1, "class")).toEqual(sorted(F.p1!.userId, F.p2!.userId));
      expect(await toldOf(v1, "rest")).toEqual([]); // what was not sent stays unsent
      expect((await put("admin", "/health/medical-settings", { notify_guardians: "serious" })).statusCode).toBe(200);
      expect((await toldOf(v1, "class")).length).toBe(2); // nothing taken back
    });

    it("creating a visit never tells anyone (it has no outcome)", async () => {
      await setPolicy(A(), "all");
      const res = await post("nurse", VISITS, { learner_id: L.amina, complaint: "Stomach ache" });
      expect(res.statusCode, res.body).toBe(201);
      expect(await noticesOf(res.json().visit.id)).toEqual([]);
      expect(await outboxOf(res.json().visit.id)).toEqual([]);
    });
  });

  // ================================================================================================= 3. set, changed, unchanged
  describe("an outcome that is set, changed, repeated or corrected", () => {
    it("tells once per outcome: set tells, the same again tells nobody, a change tells, a field that is not the outcome tells nobody", async () => {
      await setPolicy(A(), "all");
      const v = await visit(A(), L.amina!);
      const both = sorted(F.p1!.userId, F.p2!.userId);
      expect((await patch("nurse", `${VISITS}/${v}`, { outcome: "rest" })).statusCode).toBe(200);
      expect(await toldOf(v)).toEqual(both);
      // the same outcome again (a form that sends the whole visit back), and a request that does not mention the outcome
      expect((await patch("nurse", `${VISITS}/${v}`, { outcome: "rest" })).statusCode).toBe(200);
      expect((await patch("nurse", `${VISITS}/${v}`, { follow_up: "Drink water" })).statusCode).toBe(200);
      expect((await noticesOf(v)).length).toBe(2);
      expect((await outboxOf(v)).length).toBe(1);
      expect((await eventsOf("health.sick_bay.notices_emitted", v)).length).toBe(1);
      // a change
      expect((await patch("nurse", `${VISITS}/${v}`, { outcome: "home" })).statusCode).toBe(200);
      expect((await noticesOf(v)).length).toBe(4);
      expect(await toldOf(v, "home")).toEqual(both);
      expect((await outboxOf(v)).map((o) => o.idempotency_key).sort()).toEqual([pushKey(v, "home"), pushKey(v, "rest")].sort());
      expect((await eventsOf("health.sick_bay.notices_emitted", v)).length).toBe(2);
      expect((await patch("nurse", `${VISITS}/${v}`, { outcome: "home" })).statusCode).toBe(200);
      expect((await noticesOf(v)).length).toBe(4);
    });

    it("an outcome set back to one the guardian was already told does not tell again (one notice per guardian per outcome of a visit)", async () => {
      await setPolicy(A(), "all");
      const v = await visit(A(), L.brian!); // P1 is Brian's only guardian with an account
      expect((await patch("nurse", `${VISITS}/${v}`, { outcome: "rest" })).statusCode).toBe(200);
      expect((await patch("nurse", `${VISITS}/${v}`, { outcome: null })).statusCode).toBe(200); // cleared: no notice, no error
      expect((await noticesOf(v)).length).toBe(1);
      expect((await patch("nurse", `${VISITS}/${v}`, { outcome: "rest" })).statusCode).toBe(200); // back to rest: already told
      expect((await patch("nurse", `${VISITS}/${v}`, { outcome: "home" })).statusCode).toBe(200);
      expect((await patch("nurse", `${VISITS}/${v}`, { outcome: "rest" })).statusCode).toBe(200);
      expect((await noticesOf(v)).map((n) => n.outcome)).toEqual(["rest", "home"]);
      expect((await outboxOf(v)).length).toBe(2);
    });

    it("a correction that changes a discharged visit's outcome tells once more; a correction that leaves it alone tells nobody", async () => {
      await setPolicy(A(), "all");
      const v = await visit(A(), L.amina!);
      const both = sorted(F.p1!.userId, F.p2!.userId);
      expect((await patch("nurse", `${VISITS}/${v}`, { outcome: "home", time_out: "2026-03-09T07:00:00Z" })).statusCode).toBe(200);
      expect(await toldOf(v, "home")).toEqual(both);
      // discharged: the reason is required, and the 409 comes first
      expect((await patch("nurse", `${VISITS}/${v}`, { outcome: "hospital", referred_to: "Mater Hospital" })).statusCode).toBe(409);
      expect((await noticesOf(v)).length).toBe(2);
      // a correction of something else
      expect((await patch("nurse", `${VISITS}/${v}`, { follow_up: "Collected by mother", correction_reason: "Add the follow up" })).statusCode).toBe(200);
      expect((await patch("nurse", `${VISITS}/${v}`, { outcome: "home", correction_reason: "Send the same again" })).statusCode).toBe(200);
      expect((await noticesOf(v)).length).toBe(2);
      // a correction of the outcome
      const fixed = await patch("nurse", `${VISITS}/${v}`, { outcome: "hospital", referred_to: "Mater Hospital", correction_reason: "Referred on, not sent home" });
      expect(fixed.statusCode, fixed.body).toBe(200);
      expect(await toldOf(v, "hospital")).toEqual(both);
      expect((await noticesOf(v)).length).toBe(4);
      const events = await eventsOf("health.sick_bay.notices_emitted", v);
      expect(events.map((e) => e.detail.outcome)).toEqual(["home", "hospital"]);
    });

    it("an outcome change of a visit that never changes the outcome does not touch the notices, and a stale write leaves them alone", async () => {
      await setPolicy(A(), "all");
      const v = await visit(A(), L.amina!);
      const first = await patch("nurse", `${VISITS}/${v}`, { outcome: "rest" });
      expect(first.statusCode).toBe(200);
      const version = first.json().visit.row_version as number;
      expect((await patch("nurse", `${VISITS}/${v}`, { outcome: "home", row_version: version - 1 })).statusCode).toBe(409);
      expect((await noticesOf(v)).length).toBe(2);
      expect((await patch("nurse", `${VISITS}/${v}`, { outcome: "home", row_version: version })).statusCode).toBe(200);
      expect((await noticesOf(v)).length).toBe(4);
    });
  });

  // ================================================================================================= 4. the words
  describe("the words of the notice and of the push", () => {
    const TIME = "09:30"; // T_IN in school A
    const EXPECT: Record<string, { patch: Json; what: string }> = {
      class: { patch: { outcome: "class" }, what: "went back to class" },
      rest: { patch: { outcome: "rest" }, what: "is resting in the sick bay" },
      home: { patch: { outcome: "home" }, what: "is being sent home. Please arrange to collect them" },
      hospital: { patch: { outcome: "hospital", referred_to: "Aga Khan Hospital" }, what: "has been referred to Aga Khan Hospital" },
      admitted: { patch: { outcome: "admitted", referred_to: "Kenyatta National Hospital" }, what: "has been admitted at Kenyatta National Hospital" },
    };

    for (const [outcome, e] of Object.entries(EXPECT)) {
      it(`${outcome}: the title, the body, and the same words in the push (child's first name, school time zone, no complaint)`, async () => {
        await setPolicy(A(), "all");
        const v = await visit(A(), L.amina!);
        expect((await patch("nurse", `${VISITS}/${v}`, e.patch)).statusCode).toBe(200);
        const notices = await noticesOf(v);
        expect(notices.length).toBe(2);
        for (const n of notices) {
          expect(n.title).toBe("Amina visited the sick bay");
          expect(n.summary).toBe(`Amina was seen by the school nurse at ${TIME} and ${e.what}. Open Health for the details.`);
          expect(n.outcome).toBe(outcome);
          expect(n.read_at).toBeNull();
          expect(n.tenant_id).toBe(A());
          expect(n.learner_id).toBe(L.amina);
        }
        const ob = (await outboxOf(v))[0]!;
        expect(ob.title).toBe(notices[0]!.title);
        expect(ob.body).toBe(notices[0]!.summary);
        // no complaint, no surname, no clinical detail anywhere
        for (const text of [ob.title, ob.body]) {
          expect(text).not.toContain("Headache");
          expect(text).not.toContain("Sickbay");
        }
      });
    }

    it("an admitted visit with no place says only 'has been admitted'; a hospital referral is trimmed", async () => {
      await setPolicy(A(), "all");
      const v = await visit(A(), L.amina!);
      expect((await patch("nurse", `${VISITS}/${v}`, { outcome: "admitted" })).statusCode).toBe(200);
      expect((await noticesOf(v))[0]!.summary).toBe(`Amina was seen by the school nurse at ${TIME} and has been admitted. Open Health for the details.`);
      const v2 = await visit(A(), L.amina!);
      expect((await patch("nurse", `${VISITS}/${v2}`, { outcome: "hospital", referred_to: "  Mater Hospital  " })).statusCode).toBe(200);
      expect((await noticesOf(v2))[0]!.summary).toContain("has been referred to Mater Hospital.");
    });

    it("the time is the visit's time in as the school reads its clock, after a correction too", async () => {
      await setPolicy(A(), "all");
      const v = await visit(A(), L.amina!, { timeIn: "2026-03-09T20:59:00Z" }); // 23:59 in Nairobi
      expect((await patch("nurse", `${VISITS}/${v}`, { outcome: "rest" })).statusCode).toBe(200);
      expect((await noticesOf(v))[0]!.summary).toContain("at 23:59 ");
    });

    it("a one-word name is used as it is", async () => {
      await setPolicy(A(), "all");
      const v = await visit(A(), L.mono!);
      expect((await patch("nurse", `${VISITS}/${v}`, { outcome: "rest" })).statusCode).toBe(200);
      const [n] = await noticesOf(v);
      expect(n!.title).toBe("Mononym visited the sick bay");
      expect(n!.guardian_user_id).toBe(F.pmono!.userId);
    });

    it("the text helpers: first word of the name, else 'Your child'; every outcome's wording", () => {
      expect(noticeFirstName("Amina Wanjiru Ochieng")).toBe("Amina");
      expect(noticeFirstName("  Amina   Wanjiru ")).toBe("Amina");
      expect(noticeFirstName("Mononym")).toBe("Mononym");
      expect(noticeFirstName("")).toBe("Your child");
      expect(noticeFirstName("   ")).toBe("Your child");
      expect(noticeFirstName(null)).toBe("Your child");
      expect(noticeWhat("class", null)).toBe("went back to class");
      expect(noticeWhat("rest", "ignored")).toBe("is resting in the sick bay");
      expect(noticeWhat("home", null)).toBe("is being sent home. Please arrange to collect them");
      expect(noticeWhat("hospital", null)).toBe("has been referred to hospital");
      expect(noticeWhat("hospital", "  ")).toBe("has been referred to hospital");
      expect(noticeWhat("hospital", "Mater")).toBe("has been referred to Mater");
      expect(noticeWhat("admitted", null)).toBe("has been admitted");
      expect(noticeWhat("admitted", "Mater")).toBe("has been admitted at Mater");
      expect(noticeText({ fullName: "", outcome: "home", referredTo: null, time: "07:05" })).toEqual({
        title: "Your child visited the sick bay",
        body: "Your child was seen by the school nurse at 07:05 and is being sent home. Please arrange to collect them. Open Health for the details.",
      });
    });
  });

  // ================================================================================================= 5. the push
  describe("the push (the central notification engine)", () => {
    it("ONE push per visit and outcome: the push channel only, ids only in the metadata, the tokens of the guardians told, and never a second in-app row", async () => {
      await setPolicy(A(), "all");
      const v = await visit(A(), L.amina!);
      expect((await patch("nurse", `${VISITS}/${v}`, { outcome: "home" })).statusCode).toBe(200);
      const ob = await outboxOf(v);
      expect(ob.length).toBe(1);
      const o = ob[0]!;
      expect(o.idempotency_key).toBe(`sick_bay_visit:${v}:home`);
      expect(o.channels).toEqual(["push"]); // the in-app copy is the medical_notices row
      expect(o.category).toBe("medication");
      expect(o.tenant_id).toBe(A());
      expect([...o.recipient_user_ids].sort()).toEqual(sorted(F.p1!.userId, F.p2!.userId));
      expect(o.metadata).toEqual({ kind: "sick_bay_visit", visitId: v, learnerId: L.amina, outcome: "home" });
      expect(o.created_by).toBe(U.nurse);
      expect(o.status).toBe("queued");
      // the dispatch job is queued once, and the engine wrote no in-app notification of its own
      expect((await rows(`SELECT 1 FROM jobs WHERE job_type = 'notification.dispatch' AND payload->>'outboxId' = $1`, [o.id])).length).toBe(1);
      expect((await rows(`SELECT 1 FROM notifications WHERE outbox_id = $1`, [o.id])).length).toBe(0);
    });

    it("the same outcome again, a retry and a flip back send nothing more: the key is built from the visit and the outcome", async () => {
      await setPolicy(A(), "all");
      const v = await visit(A(), L.amina!);
      for (const outcome of ["home", "home", "hospital", "home", "hospital"]) {
        const res = await patch("nurse", `${VISITS}/${v}`, { outcome, ...(outcome === "hospital" ? { referred_to: "Mater Hospital" } : {}) });
        expect(res.statusCode, res.body).toBe(200);
      }
      expect((await outboxOf(v)).map((o) => o.idempotency_key).sort()).toEqual([pushKey(v, "home"), pushKey(v, "hospital")].sort());
      expect((await rows(`SELECT 1 FROM jobs WHERE job_type = 'notification.dispatch' AND payload->>'outboxId' = ANY($1::text[])`, [(await outboxOf(v)).map((o) => o.id)])).length).toBe(2);
    });

    it("the key is the visit and the outcome: a push already queued for it is not queued a second time, even when the notices are new", async () => {
      await setPolicy(A(), "all");
      const v = await visit(A(), L.amina!);
      await q(
        `INSERT INTO notification_outbox (tenant_id, event_type, category, idempotency_key, recipient_user_ids, title, body, channels)
         VALUES ($1, 'earlier', 'medication', $2, ARRAY[$3]::uuid[], 'earlier', 'earlier', ARRAY['push'])`,
        [A(), pushKey(v, "home"), F.p1!.userId],
      );
      expect((await patch("nurse", `${VISITS}/${v}`, { outcome: "home" })).statusCode).toBe(200);
      expect((await noticesOf(v)).length).toBe(2); // the in-app notices are written...
      const ob = await outboxOf(v);
      expect(ob.length).toBe(1); // ...and the engine took the key as already used
      expect(ob[0]!.event_type).toBe("earlier");
    });

    it("the push is only to the guardians newly told", async () => {
      await setPolicy(A(), "all");
      const v = await visit(A(), L.amina!);
      expect((await patch("nurse", `${VISITS}/${v}`, { outcome: "rest" })).statusCode).toBe(200);
      // P2 already has the 'home' notice from an earlier moment (inserted by the migrator); only P1 is newly told
      await q(`INSERT INTO medical_notices (tenant_id, visit_id, guardian_user_id, learner_id, outcome, title, summary) VALUES ($1, $2, $3, $4, 'home', 't', 's')`, [A(), v, F.p2!.userId, L.amina]);
      expect((await patch("nurse", `${VISITS}/${v}`, { outcome: "home" })).statusCode).toBe(200);
      const home = (await outboxOf(v)).find((o) => o.idempotency_key === pushKey(v, "home"))!;
      expect(home.recipient_user_ids).toEqual([F.p1!.userId]);
    });

    it("end to end: the worker sends one push to the guardian's device and writes no in-app notification", async () => {
      await setPolicy(A(), "all");
      const workerPassword = `wrk_${randomUUID().replace(/-/g, "")}`;
      await q(`ALTER ROLE figbloom_worker WITH LOGIN PASSWORD '${workerPassword}'`);
      const workerUrl = new URL(process.env.MIGRATION_DATABASE_URL!);
      workerUrl.username = "figbloom_worker";
      workerUrl.password = workerPassword;
      const workerPool = createPool({ connectionString: workerUrl.toString(), max: 2, applicationName: "figbloom-test-worker" });
      try {
        // the queue still holds the push of every earlier test: drain it first (no device is registered yet, so nothing is sent)
        const drain = async (provider: MockPushProvider) => {
          const handlers = workerHandlers(mpesaProviderFromConfig(ctx.app.appConfig), { pushProvider: provider });
          for (let i = 0; i < 500; i++) if ((await runCycle(workerPool, { workerName: "w24-worker", leaseSeconds: 60, handlers })) === "idle") return;
          throw new Error("the job queue did not drain");
        };
        await drain(new MockPushProvider());
        const dev = await ctx.app.inject({
          method: "POST",
          url: "/v1/me/device-tokens",
          headers: { authorization: `Bearer ${F.p1!.token}` },
          payload: { token: "fcm-device-token-w24-p1", platform: "android" },
        });
        expect(dev.statusCode, dev.body).toBe(201);
        const v = await visit(A(), L.brian!); // P1 is the only guardian with an account
        expect((await patch("nurse", `${VISITS}/${v}`, { outcome: "home" })).statusCode).toBe(200);
        const mock = new MockPushProvider();
        await drain(mock);
        const mine = mock.sent.filter((m) => m.token === "fcm-device-token-w24-p1");
        expect(mine.length).toBe(1);
        expect(mine[0]!.title).toBe("Brian visited the sick bay");
        expect(mine[0]!.body).toBe("Brian was seen by the school nurse at 09:30 and is being sent home. Please arrange to collect them. Open Health for the details.");
        const ob = (await outboxOf(v))[0]!;
        expect(ob.status).toBe("completed");
        expect((await rows(`SELECT 1 FROM notifications WHERE outbox_id = $1`, [ob.id])).length).toBe(0); // no second in-app copy
        const attempts = await rows(`SELECT DISTINCT channel FROM notification_delivery_attempts WHERE outbox_id = $1`, [ob.id]);
        expect(attempts.map((a) => a.channel)).toEqual(["push"]);
        // the notice itself is there for the family to read
        expect((await noticesOf(v)).length).toBe(1);
      } finally {
        await workerPool.end();
      }
    }, 120_000);
  });

  // ================================================================================================= 6. settings flag and audit event
  describe("the settings flag and the audit event", () => {
    it("guardian_notices_available is true on the read and the write, and in the audit event of the change", async () => {
      const read = await get("nurse", "/health/medical-settings");
      expect(read.statusCode, read.body).toBe(200);
      expect(read.json().settings.guardian_notices_available).toBe(true);
      conforms("GET", "/v1/tenants/{tenantId}/health/medical-settings", 200, read.json());
      const write = await put("admin", "/health/medical-settings", { notify_guardians: "all" });
      expect(write.statusCode, write.body).toBe(200);
      expect(write.json().settings).toEqual({ notify_guardians: "all", guardian_notices_available: true });
      conforms("PUT", "/v1/tenants/{tenantId}/health/medical-settings", 200, write.json());
      const ev = (await eventsOf("health.medical_settings.updated")).pop()!;
      expect(ev.detail).toEqual({ notify_guardians: "all", guardian_notices_available: true });
    });

    it("the PATCH answer still conforms to the OpenAPI schema when guardians were told", async () => {
      await setPolicy(A(), "all");
      const v = await visit(A(), L.amina!);
      const res = await patch("nurse", `${VISITS}/${v}`, { outcome: "home" });
      expect(res.statusCode, res.body).toBe(200);
      conforms("PATCH", `${SB}/visits/{visitId}`, 200, res.json());
    });

    it("notices_emitted: the visit, the outcome and how many guardians; never a name, a guardian id or the text; written only when someone was told", async () => {
      await setPolicy(A(), "all");
      const v = await visit(A(), L.amina!);
      expect((await patch("nurse", `${VISITS}/${v}`, { outcome: "home" })).statusCode).toBe(200);
      const [ev] = await eventsOf("health.sick_bay.notices_emitted", v);
      expect(ev!.detail).toEqual({ visitId: v, outcome: "home", guardians: 2 });
      expect(ev!.actor_user_id).toBe(U.nurse);
      const text = JSON.stringify(ev);
      for (const secret of ["Amina", "Sickbay", "sent home", "Open Health", F.p1!.userId, F.p2!.userId, "Parent One", "Headache"]) expect(text).not.toContain(secret);
      // nobody told: setting says no, same outcome again, no guardian with an account
      await setPolicy(A(), "serious");
      const quiet = await visit(A(), L.amina!);
      expect((await patch("nurse", `${VISITS}/${quiet}`, { outcome: "class" })).statusCode).toBe(200);
      expect((await patch("nurse", `${VISITS}/${v}`, { outcome: "home" })).statusCode).toBe(200);
      expect((await eventsOf("health.sick_bay.notices_emitted", quiet)).length).toBe(0);
      expect((await eventsOf("health.sick_bay.notices_emitted", v)).length).toBe(1);
    });

    it("the visit's own audit events are as they were: no name, no notice text", async () => {
      await setPolicy(A(), "all");
      const v = await visit(A(), L.amina!);
      expect((await patch("nurse", `${VISITS}/${v}`, { outcome: "home" })).statusCode).toBe(200);
      const [ev] = await eventsOf("health.sick_bay.visit_updated", v);
      expect(ev!.detail.changedFields).toEqual(["outcome"]);
      expect(JSON.stringify(ev)).not.toContain("Amina");
    });

    it("the school's audit log (platform super administrators only, migration 196) lists the emission as a health event, and never lists the two read events", async () => {
      const res = await get("super", "/audit-events?limit=200");
      expect(res.statusCode, res.body).toBe(200);
      const types = (res.json().events as Json[]).map((e) => e.event_type as string);
      expect(types).toContain("health.sick_bay.notices_emitted");
      expect((res.json().events as Json[]).find((e) => e.event_type === "health.sick_bay.notices_emitted")!.category).toBe("health");
      expect(types).not.toContain("health.learner_profile.viewed");
      expect(types).not.toContain("health.medication_record.viewed");
    });
  });

  // ================================================================================================= 7. the database function and the table
  describe("the database function medical_notices_emit and the table it writes", () => {
    it("refuses without a school and a signed-in person (42501); every other mismatch answers nothing and writes nothing", async () => {
      await setPolicy(A(), "all");
      const v = await visit(A(), L.amina!, { outcome: "home" }); // outcome set by the migrator, an earlier transaction
      const emit = (c: pg.PoolClient, visitId: string, outcome: string, title = "t", summary = "s") =>
        c.query(`SELECT public.medical_notices_emit($1::uuid, $2::text, $3::text, $4::text) AS u`, [visitId, outcome, title, summary]);

      // no person: refused (the one loud refusal)
      expect(await asApp(A(), null, (c) => code(c, `SELECT public.medical_notices_emit($1::uuid, 'home', 't', 's')`, [v]))).toBe("42501");

      await asApp(A(), U.nurse!, async (c) => {
        // a visit that was NOT changed in this transaction cannot be used to tell anyone about an old visit
        expect((await emit(c, v, "home")).rows).toEqual([]);
        // changed in this transaction, but the outcome named is not the visit's, or it is another school's visit, or it does not exist
        await c.query(`UPDATE sick_bay_visits SET outcome = 'rest' WHERE id = $1`, [v]);
        expect((await emit(c, v, "home")).rows).toEqual([]);
        expect((await emit(c, randomUUID(), "rest")).rows).toEqual([]);
        // the text is bounded
        expect(await code(c, `SELECT public.medical_notices_emit($1::uuid, 'rest', '', 's')`, [v])).toBe("22023");
        expect(await code(c, `SELECT public.medical_notices_emit($1::uuid, 'rest', 't', $2)`, [v, "x".repeat(2001)])).toBe("22023");
        expect(await code(c, `SELECT public.medical_notices_emit($1::uuid, 'rest', $2, 's')`, [v, "x".repeat(301)])).toBe("22023");
        // the right call: the learner's guardians who are live, once; a repeat adds none
        const first = await emit(c, v, "rest", "Title", "Summary");
        expect(first.rows.map((r: { u: string }) => r.u).sort()).toEqual(sorted(F.p1!.userId, F.p2!.userId));
        expect((await emit(c, v, "rest", "Title", "Summary")).rows).toEqual([]);
        expect((await c.query(`SELECT count(*)::int AS n FROM medical_notices WHERE visit_id = $1`, [v])).rows[0].n).toBe(0); // the staff cannot read notices back (below)
      });
      expect(await noticesOf(v)).toEqual([]); // that transaction was rolled back
      // another school's person cannot reach this school's visit
      await asApp(B(), U.adminB!, async (c) => {
        expect((await emit(c, v, "rest")).rows).toEqual([]);
      });
    });

    it("the school's setting is re-checked in the database: a function call for an outcome the setting does not cover writes nothing", async () => {
      await setPolicy(A(), "serious");
      const v = await visit(A(), L.amina!);
      await asApp(A(), U.nurse!, async (c) => {
        await c.query(`UPDATE sick_bay_visits SET outcome = 'class' WHERE id = $1`, [v]);
        expect((await c.query(`SELECT public.medical_notices_emit($1::uuid, 'class', 't', 's') AS u`, [v])).rows).toEqual([]);
      });
      await setPolicy(A(), "all");
      await asApp(A(), U.nurse!, async (c) => {
        await c.query(`UPDATE sick_bay_visits SET outcome = 'class' WHERE id = $1`, [v]);
        expect((await c.query(`SELECT public.medical_notices_emit($1::uuid, 'class', 't', 's') AS u`, [v])).rows.length).toBe(2);
      });
    });

    it("the unique index: one notice per guardian per outcome of a visit, even for the owner, and a second outcome is a second notice", async () => {
      const v = await visit(A(), L.amina!);
      const ins = (outcome: string) =>
        q(`INSERT INTO medical_notices (tenant_id, visit_id, guardian_user_id, learner_id, outcome, title, summary) VALUES ($1, $2, $3, $4, $5, 't', 's')`, [A(), v, F.p1!.userId, L.amina, outcome]);
      await ins("home");
      await expect(ins("home")).rejects.toMatchObject({ code: "23505" });
      await ins("hospital");
      expect((await noticesOf(v)).length).toBe(2);
    });

    it("the table: the application can read only its own notices, mark them read, and write nothing else", async () => {
      await setPolicy(A(), "all");
      const v = await visit(A(), L.amina!);
      expect((await patch("nurse", `${VISITS}/${v}`, { outcome: "rest" })).statusCode).toBe(200);
      const own = (await noticesOf(v)).find((n) => n.guardian_user_id === F.p1!.userId)!;
      const theirs = (await noticesOf(v)).find((n) => n.guardian_user_id === F.p2!.userId)!;
      await asApp(A(), F.p1!.userId, async (c) => {
        const seen = (await c.query(`SELECT id FROM medical_notices WHERE visit_id = $1`, [v])).rows.map((r: { id: string }) => r.id);
        expect(seen).toEqual([own.id]); // RLS: another parent's notice of the same visit is not there
        expect(await code(c, `UPDATE medical_notices SET summary = 'changed' WHERE id = $1`, [own.id])).toBe("42501"); // column grant: read_at only
        expect(await code(c, `UPDATE medical_notices SET title = 'changed' WHERE id = $1`, [own.id])).toBe("42501");
        expect(await code(c, `DELETE FROM medical_notices WHERE id = $1`, [own.id])).toBe("42501");
        expect(await code(c, `INSERT INTO medical_notices (tenant_id, visit_id, guardian_user_id, learner_id, outcome, summary) VALUES ($1, $2, $3, $4, 'home', 'x')`, [A(), v, F.p1!.userId, L.amina])).toBe("42501"); // not a staff member
        expect((await c.query(`UPDATE medical_notices SET read_at = now() WHERE id = $1`, [theirs.id])).rowCount).toBe(0); // another parent's: not visible, so not touched
        expect((await c.query(`UPDATE medical_notices SET read_at = now() WHERE id = $1`, [own.id])).rowCount).toBe(1);
      });
      // staff, however powerful, see no notices through the application login (the RESTRICTIVE read policy is the guardian's own)
      for (const who of ["nurse", "admin", "super"]) {
        await asApp(A(), U[who]!, async (c) => {
          expect((await c.query(`SELECT count(*)::int AS n FROM medical_notices WHERE visit_id = $1`, [v])).rows[0].n, who).toBe(0);
        });
      }
      await asApp(A(), null, async (c) => {
        expect((await c.query(`SELECT count(*)::int AS n FROM medical_notices`)).rows[0].n).toBe(0);
      });
    });
  });

  // ================================================================================================= 8. the guardian's reads
  describe("the guardian's reads", () => {
    const NOTICES = (learnerId: string, qs = "") => `/me/children/${learnerId}/health/notices${qs}`;
    const READ = (learnerId: string) => `/me/children/${learnerId}/health/notices/read`;
    const UNREAD = "/me/health/notices/unread-count";
    const SPEC = "/v1/tenants/{tenantId}/me/children/{learnerId}/health/notices";

    // Cara and Cole are the children of one family that nobody else in this file shares, so its counts are exact.
    let cara: string;
    let cole: string;
    let family: { userId: string; token: string };
    let linkCole: string;

    /** A visit of `learnerId` whose notice is written by the API; the notice is then made `minutesAgo` minutes old, so the order is known. */
    async function told(learnerId: string, outcome = "home", minutesAgo = 0): Promise<{ visit: string }> {
      await setPolicy(A(), "all");
      const v = await visit(A(), learnerId);
      const res = await patch("nurse", `${VISITS}/${v}`, { outcome, ...(outcome === "hospital" ? { referred_to: "Mater Hospital" } : {}) });
      expect(res.statusCode, res.body).toBe(200);
      await q(`UPDATE medical_notices SET created_at = now() - make_interval(mins => $2) WHERE visit_id = $1`, [v, minutesAgo]);
      return { visit: v };
    }
    const unreadOf = async (userId: string, learnerId?: string): Promise<number> =>
      (await rows(`SELECT count(*)::int AS n FROM medical_notices WHERE guardian_user_id = $1 AND read_at IS NULL AND ($2::uuid IS NULL OR learner_id = $2::uuid)`, [userId, learnerId ?? null]))[0]!.n as number;

    beforeAll(async () => {
      cara = await learner(A(), "W24-C1", "Cara Count");
      cole = await learner(A(), "W24-C2", "Cole Count");
      const g = await guardianRecord(A(), "Count Parent");
      await link(A(), g, cara);
      linkCole = await link(A(), g, cole);
      family = await account(A(), g, "PT-0930");
      tok.family = family.token;
    }, 120_000);

    it("who may read: the family permission only. Staff, a student, a driver, an organisation administrator and anonymous are refused on all three routes, whatever the body or query says", async () => {
      for (const who of ["admin", "teacher", "nurse", "student", "driver", "orgAdmin", "delegate"]) {
        for (const [path, method] of [[NOTICES(L.amina!, "?limit=nope&foo=1"), "GET"], [UNREAD, "GET"], [READ(L.amina!), "POST"]] as const) {
          const res = await call(method, who, path);
          expect(res.statusCode, `${who} ${method} ${path} ${res.body}`).toBe(403);
        }
      }
      // a platform super administrator holds every catalogued permission but has no parent membership, so the link rule gives them no
      // children: nothing to list or mark (404) and a count of 0
      expect((await get("super", NOTICES(L.amina!))).statusCode).toBe(404);
      expect((await post("super", READ(L.amina!))).statusCode).toBe(404);
      expect((await get("super", UNREAD)).json()).toEqual({ unread: 0 });
      for (const [path, method] of [[NOTICES(L.amina!), "GET"], [UNREAD, "GET"], [READ(L.amina!), "POST"]] as const) {
        expect((await call(method, null, path)).statusCode, `anonymous ${method} ${path}`).toBe(401);
      }
      // a refusal is audited like every permission refusal
      const denied = await rows(`SELECT detail->>'permission' AS p FROM security_audit_events WHERE event_type = 'rbac.permission.denied' AND actor_user_id = $1 ORDER BY occurred_at DESC LIMIT 1`, [U.nurse]);
      expect(denied[0]?.p).toBe("resource.family.read");
    });

    it("another family's child, another school's learner, a made-up id and a parent with no link at all are all 404, and nothing is marked", async () => {
      await told(L.amina!);
      // the stranger's family (Xavier: Cynthia is theirs, Amina is not), a parent with no link at all, and school B's parent in school B
      const cases: Array<[string, string, string]> = [
        ["px", A(), L.amina!],
        ["px", A(), L.bea!],
        ["px", A(), randomUUID()],
        ["parentNoLink", A(), L.amina!],
        ["pbee", B(), L.amina!], // school A's learner id, asked in school B
        ["pbee", B(), randomUUID()],
      ];
      for (const [who, tenant, learnerId] of cases) {
        const list = await get(who, NOTICES(learnerId), tenant);
        expect(list.statusCode, `${who} ${learnerId} list ${list.body}`).toBe(404);
        const mark = await post(who, READ(learnerId), undefined, tenant);
        expect(mark.statusCode, `${who} ${learnerId} read ${mark.body}`).toBe(404);
      }
      expect((await rows(`SELECT 1 FROM medical_notices WHERE read_at IS NOT NULL`)).length).toBe(0);
      // the refusal is audited like every per-child refusal
      expect((await eventsOf("family.child.denied")).length).toBeGreaterThan(0);
    });

    it("another school's parent is refused on school A's path (403), and a school A parent cannot use school B's path", async () => {
      for (const [path, method] of [[NOTICES(L.amina!), "GET"], [UNREAD, "GET"], [READ(L.amina!), "POST"]] as const) {
        expect((await call(method, "pbee", path, undefined, A())).statusCode, `${method} ${path}`).toBe(403);
        expect((await call(method, "p1", path, undefined, B())).statusCode, `${method} ${path} other school`).toBe(403);
      }
    });

    it("lists the caller's own notices about the child, newest first, and nothing of another parent's, another child's or another school's", async () => {
      const a = await told(L.amina!, "home", 30);
      const b = await told(L.amina!, "hospital", 10);
      const c = await told(L.brian!, "home", 5);
      const list = await get("p1", NOTICES(L.amina!));
      expect(list.statusCode, list.body).toBe(200);
      conforms("GET", SPEC, 200, list.json());
      const notices = list.json().notices as Json[];
      // newest first: created_at never increases down the list, and the 10-minute-old notice comes before the 30-minute-old one
      const times = notices.map((n) => Date.parse(n.created_at as string));
      expect(times).toEqual([...times].sort((x, y) => y - x));
      const ids = notices.map((n) => n.visit_id as string);
      expect(ids.indexOf(b.visit)).toBeGreaterThanOrEqual(0);
      expect(ids.indexOf(b.visit)).toBeLessThan(ids.indexOf(a.visit));
      expect(notices.every((n) => n.learner_id === L.amina)).toBe(true);
      expect(notices.map((n) => n.visit_id)).not.toContain(c.visit); // Brian's is not Amina's
      const hospital = notices.find((n) => n.visit_id === b.visit)!;
      expect(Object.keys(hospital).sort()).toEqual(["body", "created_at", "id", "learner_id", "outcome", "read_at", "title", "visit_id"]);
      expect(hospital).toMatchObject({ outcome: "hospital", title: "Amina visited the sick bay", read_at: null });
      expect(hospital.body).toContain("has been referred to");
      expect(JSON.stringify(list.json())).not.toContain("Headache"); // never the complaint
      expect(JSON.stringify(list.json())).not.toContain(F.p2!.userId); // never another guardian
      expect(list.json().page.limit).toBe(50);
      // exactly the caller's own rows about this child
      const mine = (await rows(`SELECT id FROM medical_notices WHERE guardian_user_id = $1 AND learner_id = $2`, [F.p1!.userId, L.amina])).map((r) => r.id as string).sort();
      expect(notices.map((n) => n.id as string).sort()).toEqual(mine);
      // the other parent of the same child has their own copy of each notice, not this one
      const p2 = await get("p2", NOTICES(L.amina!));
      expect((p2.json().notices as Json[]).map((n) => n.id as string).filter((id) => mine.includes(id))).toEqual([]);
      // a child with no notice reads as an empty list, not an error
      const none = await get("family", NOTICES(cara));
      expect(none.statusCode).toBe(200);
      expect(none.json().notices).toEqual([]);
    });

    it("paging: the repo's keyset paging with limit 1 to 200, a cursor bound to the child, the filter and the caller, and a strict query (after the gate)", async () => {
      for (let i = 0; i < 5; i++) await told(cara, "home", 100 - i); // cara's notices, 100, 99 ... 96 minutes old
      const everything = (await get("family", NOTICES(cara, "?limit=200"))).json();
      expect(everything.notices.length).toBe(5);
      const seen: string[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 10; page++) {
        const r: Awaited<ReturnType<typeof get>> = await get("family", NOTICES(cara, `?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`));
        expect(r.statusCode, r.body).toBe(200);
        conforms("GET", SPEC, 200, r.json());
        seen.push(...(r.json().notices as Json[]).map((n) => n.id as string));
        expect(r.json().page.limit).toBe(2);
        cursor = r.json().page.next_cursor as string | null;
        if (!cursor) break;
      }
      expect(seen).toEqual((everything.notices as Json[]).map((n) => n.id)); // every notice once, in the same order
      const cur = encodeURIComponent((await get("family", NOTICES(cara, "?limit=2"))).json().page.next_cursor as string);
      // a cursor is bound to the child, the filter and the caller
      expect((await get("family", NOTICES(cole, `?limit=2&cursor=${cur}`))).statusCode).toBe(400);
      expect((await get("family", NOTICES(cara, `?limit=2&unread=true&cursor=${cur}`))).statusCode).toBe(400);
      expect((await get("p1", NOTICES(cara, `?limit=2&cursor=${cur}`))).statusCode).toBe(404); // P1 is not cara's parent
      // the query is strict
      for (const bad of ["?limit=0", "?limit=201", "?limit=abc", "?sort=created_at", "?foo=1", "?unread=maybe", "?unread=", "?cursor=garbage"]) {
        expect((await get("family", NOTICES(cara, bad))).statusCode, bad).toBe(400);
      }
      // ...and a refused caller never learns it
      expect((await get("teacher", NOTICES(cara, "?limit=0"))).statusCode).toBe(403);
      expect((await get("px", NOTICES(cara, "?limit=0"))).statusCode).toBe(404);
    });

    it("unread: the unread filter, the count across the caller's CURRENT children, and marking read per child", async () => {
      // the family already has 5 notices about Cara from the paging test; add two about Cole
      await told(cole, "home", 3);
      await told(cole, "hospital", 2);
      const count = async () => (await get("family", UNREAD)).json().unread as number;
      expect(await count()).toBe(7);
      const counted = await get("family", UNREAD);
      conforms("GET", "/v1/tenants/{tenantId}/me/health/notices/unread-count", 200, counted.json());
      expect(counted.json()).toEqual({ unread: 7 });
      expect((await get("family", NOTICES(cole, "?unread=true"))).json().notices.length).toBe(2);
      expect((await get("family", NOTICES(cole, "?unread=false"))).json().notices.length).toBe(2);

      // mark Cole's read: only Cole's, and only this caller's
      const marked = await post("family", READ(cole));
      expect(marked.statusCode, marked.body).toBe(200);
      conforms("POST", `${SPEC}/read`, 200, marked.json());
      expect(marked.json()).toEqual({ marked: 2 });
      expect(await count()).toBe(5);
      expect((await get("family", NOTICES(cole, "?unread=true"))).json().notices).toEqual([]);
      expect((await get("family", NOTICES(cara, "?unread=true"))).json().notices.length).toBe(5);
      const all = (await get("family", NOTICES(cole))).json().notices as Json[];
      expect(all.length).toBe(2);
      for (const n of all) expect(typeof n.read_at).toBe("string"); // read_at is stamped, and the notice is still listed
      // again: idempotent, nothing more to mark
      expect((await post("family", READ(cole))).json()).toEqual({ marked: 0 });
      expect(await count()).toBe(5);
      // marking one parent's notices touches nobody else's
      const p1Before = await unreadOf(F.p1!.userId);
      const p2Mark = await post("p2", READ(L.amina!));
      expect(p2Mark.statusCode, p2Mark.body).toBe(200);
      expect(p2Mark.json().marked).toBeGreaterThan(0);
      expect(await unreadOf(F.p1!.userId)).toBe(p1Before);
      expect(await unreadOf(F.p2!.userId, L.amina!)).toBe(0);
      // a new notice after reading is unread again
      await told(cole, "admitted", 0);
      expect(await count()).toBe(6);
    });

    it("a link that stops being live stops listing and counting: an archived relationship drops that child, a revoked account drops them all", async () => {
      const before = (await get("family", UNREAD)).json().unread as number;
      const coleUnread = await unreadOf(family.userId, cole);
      expect(coleUnread).toBeGreaterThan(0);
      await q(`UPDATE guardian_links SET archived_at = now() WHERE id = $1`, [linkCole]);
      expect((await get("family", NOTICES(cole))).statusCode).toBe(404);
      expect((await get("family", NOTICES(cara))).statusCode).toBe(200);
      expect((await get("family", UNREAD)).json().unread).toBe(before - coleUnread); // Cole no longer counts
      expect((await post("family", READ(cole))).statusCode).toBe(404);
      expect(await unreadOf(family.userId, cole)).toBe(coleUnread); // and nothing was marked
      await q(`UPDATE guardian_links SET archived_at = NULL WHERE id = $1`, [linkCole]); // put back
      expect((await get("family", UNREAD)).json().unread).toBe(before);
      await q(`UPDATE guardian_accounts SET revoked_at = now(), revoke_reason = 'test' WHERE user_id = $1`, [family.userId]);
      expect((await get("family", UNREAD)).json()).toEqual({ unread: 0 });
      expect((await get("family", NOTICES(cara))).statusCode).toBe(404);
    });

    it("Idempotency-Key on the read: a retry marks nothing again, the same key for another request is 422, a key never grants access", async () => {
      const g = await guardianRecord(A(), "Key Parent");
      const kid = await learner(A(), "W24-K1", "Kito Key");
      const kid2 = await learner(A(), "W24-K2", "Kiki Key");
      await link(A(), g, kid);
      await link(A(), g, kid2);
      const kp = await account(A(), g, "PT-0931");
      tok.keyParent = kp.token;
      await told(kid, "home", 5);
      const key = `w24-${randomUUID()}`;
      const go = (who: string, learnerId: string, k: string) => post(who, READ(learnerId), undefined, undefined, { "idempotency-key": k });
      const first = await go("keyParent", kid, key);
      expect(first.statusCode, first.body).toBe(200);
      expect(first.json()).toEqual({ marked: 1 });
      expect(first.headers["idempotent-replayed"]).toBeUndefined();
      await told(kid, "hospital", 0); // a notice that arrives after the first call
      const replay = await go("keyParent", kid, key);
      expect(replay.statusCode).toBe(200);
      expect(replay.headers["idempotent-replayed"]).toBe("true");
      expect(replay.json()).toEqual({ marked: 0 }); // a replay marks nothing, so the new notice stays unread
      expect(await unreadOf(kp.userId, kid)).toBe(1);
      expect((await go("keyParent", kid2, key)).statusCode).toBe(422); // the same key for another request
      expect((await go("keyParent", kid, "short")).statusCode).toBe(400); // a malformed key
      // a refused caller with a used key is still refused, and so is a stranger
      expect((await go("teacher", kid, key)).statusCode).toBe(403);
      expect((await go("px", kid, key)).statusCode).toBe(404);
      expect(await unreadOf(kp.userId, kid)).toBe(1);
    });

    it("the unread count of a parent with no children is 0 (not an error), and two parents of one child count separately", async () => {
      const none = await get("parentNoLink", UNREAD);
      expect(none.statusCode, none.body).toBe(200);
      expect(none.json()).toEqual({ unread: 0 });
      conforms("GET", "/v1/tenants/{tenantId}/me/health/notices/unread-count", 200, none.json());
      await told(L.amina!, "home", 0);
      // P1 has Amina and Brian, P2 has Amina only: each count is the caller's own rows about their current children
      expect((await get("p1", UNREAD)).json().unread).toBe(await unreadOf(F.p1!.userId));
      expect((await get("p2", UNREAD)).json().unread).toBe(await unreadOf(F.p2!.userId));
      expect((await get("p1", UNREAD)).json().unread).toBeGreaterThan(0);
    });
  });

  // ================================================================================================= 9. audit of health reads
  describe("the server audits who read a health profile and a dose record", () => {
    const PROFILE = (learnerId: string) => `/health/learners/${learnerId}/profile`;
    const MAR = (learnerId: string) => `/health/learners/${learnerId}/medications/mar`;
    const count = async (type: string, tenant: string = A()) => (await eventsOf(type, undefined, tenant)).length;

    async function approvedDoses(learnerId: string, n: number): Promise<void> {
      const auth = (await rows(
        `INSERT INTO medication_authorizations (tenant_id, learner_id, medication_name, dosage_instruction, frequency_instruction, start_date, end_date, status, guardian_consent_status)
         VALUES ($1, $2, 'Salbutamol', '1 puff', 'Daily', '2026-03-01', '2026-03-31', 'approved', 'granted') RETURNING id`,
        [A(), learnerId],
      ))[0]!.id as string;
      const sched = (await rows(
        `INSERT INTO medication_schedules (tenant_id, authorization_id, learner_id, schedule_times, active) VALUES ($1, $2, $3, ARRAY['08:00']::text[], true) RETURNING id`,
        [A(), auth, learnerId],
      ))[0]!.id as string;
      for (let i = 0; i < n; i++) {
        await q(
          `INSERT INTO medication_administration_records (tenant_id, schedule_id, authorization_id, learner_id, scheduled_for, administered_at, administered_by, outcome)
           VALUES ($1, $2, $3, $4, $5::timestamptz, $5::timestamptz, $6, 'administered')`,
          [A(), sched, auth, learnerId, `2026-03-${String(9 + i).padStart(2, "0")}T05:00:00Z`, ids.adminA],
        );
      }
    }

    it("a profile read is audited with the learner id only, whether or not a profile exists; the event is written by the server", async () => {
      expect((await put("admin", PROFILE(L.amina!), { blood_group: "O+", allergies: ["Peanuts"] })).statusCode).toBe(200);
      const before = await count("health.learner_profile.viewed");
      const hit = await get("admin", PROFILE(L.amina!));
      expect(hit.statusCode, hit.body).toBe(200);
      expect(hit.json().profile.blood_group).toBe("O+");
      const miss = await get("super", PROFILE(L.brian!)); // no profile yet: still an answered read
      expect(miss.statusCode).toBe(200);
      expect(miss.json().profile).toBeNull();
      const events = await eventsOf("health.learner_profile.viewed");
      expect(events.length).toBe(before + 2);
      expect(events.slice(-2).map((e) => e.detail)).toEqual([{ learnerId: L.amina }, { learnerId: L.brian }]);
      expect(events.slice(-2).map((e) => e.actor_user_id)).toEqual([U.admin, U.super]);
      // no name, no health detail
      const text = JSON.stringify(events.slice(-2));
      for (const secret of ["O+", "Peanuts", "Amina", "Brian", "Sickbay"]) expect(text).not.toContain(secret);
    });

    it("a refused profile read writes no event: no medication permission (a teacher, the nurse, a parent, a student, a driver, an organisation administrator), no session, the other school", async () => {
      const before = await count("health.learner_profile.viewed");
      for (const who of ["teacher", "nurse", "staffNurse", "parentNoLink", "student", "driver", "orgAdmin", "delegate"]) {
        expect((await get(who, PROFILE(L.amina!))).statusCode, who).toBe(403);
      }
      expect((await get(null, PROFILE(L.amina!))).statusCode).toBe(401);
      const wrong = await get("adminB", PROFILE(L.amina!), A());
      expect([401, 403, 404]).toContain(wrong.statusCode);
      expect((await get("admin", PROFILE("not-a-uuid"))).statusCode).toBe(400);
      expect(await count("health.learner_profile.viewed")).toBe(before);
    });

    it("a dose record read is audited with the learner and how many records came back, never a medicine", async () => {
      await approvedDoses(L.cynthia!, 3);
      const before = await count("health.medication_record.viewed");
      const empty = await get("admin", MAR(L.dan!));
      expect(empty.statusCode, empty.body).toBe(200);
      const three = await get("admin", MAR(L.cynthia!));
      expect(three.statusCode, three.body).toBe(200);
      expect(three.json().records.length).toBe(3);
      const events = await eventsOf("health.medication_record.viewed");
      expect(events.length).toBe(before + 2);
      expect(events.slice(-2).map((e) => e.detail)).toEqual([{ learnerId: L.dan, count: 0 }, { learnerId: L.cynthia, count: 3 }]);
      const text = JSON.stringify(events.slice(-2));
      for (const secret of ["Salbutamol", "puff", "Cynthia", "Dan", "Sickbay"]) expect(text).not.toContain(secret);
    });

    it("a refused dose record read writes no event", async () => {
      const before = await count("health.medication_record.viewed");
      for (const who of ["teacher", "nurse", "staffNurse", "parentNoLink", "student", "driver", "orgAdmin", "delegate"]) {
        expect((await get(who, MAR(L.cynthia!))).statusCode, who).toBe(403);
      }
      expect((await get(null, MAR(L.cynthia!))).statusCode).toBe(401);
      expect([401, 403, 404]).toContain((await get("adminB", MAR(L.cynthia!), A())).statusCode);
      expect(await count("health.medication_record.viewed")).toBe(before);
    });

    it("another school's administrator is audited in THEIR school, about their own learner, and school A's counts do not move", async () => {
      const beforeA = await count("health.learner_profile.viewed");
      const beforeB = await count("health.learner_profile.viewed", B());
      const res = await get("adminB", PROFILE(L.bea!), B());
      expect(res.statusCode, res.body).toBe(200);
      expect(await count("health.learner_profile.viewed", B())).toBe(beforeB + 1);
      expect(await count("health.learner_profile.viewed")).toBe(beforeA);
    });

    it("the two events are class health and HIDDEN from the school's own audit log: the school cannot see who read a health record", async () => {
      expect((await get("admin", PROFILE(L.amina!))).statusCode).toBe(200);
      expect((await get("admin", MAR(L.cynthia!))).statusCode).toBe(200);
      const log = await get("super", "/audit-events?limit=200");
      expect(log.statusCode, log.body).toBe(200);
      const types = new Set((log.json().events as Json[]).map((e) => e.event_type as string));
      expect(types.has("health.learner_profile.viewed")).toBe(false);
      expect(types.has("health.medication_record.viewed")).toBe(false);
      expect(types.has("health.profile.upserted")).toBe(true); // the write IS shown: only reads are hidden
      // ...but they exist, for Figbloom's own platform log
      expect(await count("health.learner_profile.viewed")).toBeGreaterThan(0);
      expect(await count("health.medication_record.viewed")).toBeGreaterThan(0);
    });
  });
});
