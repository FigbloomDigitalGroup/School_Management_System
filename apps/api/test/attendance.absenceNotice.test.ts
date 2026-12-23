import { randomBytes, createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool, type AppPool } from "../src/db/pool.js";
import { ABSENCE_NOTICE_DELAY_MINUTES, absenceNoticeDate, absenceNoticeText } from "../src/modules/academics/absenceNotice.js";
import { mpesaProviderFromConfig } from "../src/modules/finance/mpesaProvider.js";
import { MockPushProvider } from "../src/modules/notifications/pushProvider.js";
import { workerHandlers } from "../src/worker/handlers.js";
import { runCycle } from "../src/worker/runtime.js";
import { createTestApp, type FixtureIds } from "./support.js";

/**
 * The in-app notice to parents when the morning register marks their child absent (docs/SMS.md, migration 201): never a text.
 *   1. the register write (single and bulk) queues one job per learner per day, only for an applied morning `absent` on the school's today;
 *   2. the worker tells the guardians' live accounts only if the learner is STILL absent today, through the notification engine
 *      (in-app always, push by each parent's own preference), once, and never across schools.
 * Negative cases first inside each part.
 */

type Ctx = Awaited<ReturnType<typeof createTestApp>>;
type Json = Record<string, any>;

const PASSWORD = "correct-horse-battery";
const JOB = "attendance.absence_notice";

describe("absence notice to parents (migration 201)", () => {
  let ctx: Ctx;
  let ids: FixtureIds;
  let admin: string;
  let workerPool: AppPool;
  let classId: string;
  let termId: string;
  let today: string;
  let yesterday: string;
  const L: Record<string, string> = {};
  const F: Record<string, { userId: string; token: string }> = {};
  const push = new MockPushProvider();

  const A = () => ids.tenantA;
  const B = () => ids.tenantB;
  const q = (sql: string, params: unknown[] = []) => ctx.pool.query(sql, params);
  const rows = async (sql: string, params: unknown[] = []): Promise<Json[]> => (await q(sql, params)).rows;
  const bearer = (token: string, tenant: string) => ({ authorization: `Bearer ${token}`, "x-tenant-id": tenant });

  async function login(tenantId: string, loginId: string): Promise<string> {
    const res = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/login-id", payload: { tenantId, loginId, password: PASSWORD } });
    expect(res.statusCode, res.body).toBe(200);
    return res.json().token as string;
  }
  async function api(method: "GET" | "POST" | "PUT", url: string, token: string, payload?: unknown, tenant: string = A()) {
    return ctx.app.inject({ method, url, headers: bearer(token, tenant), ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
  }
  async function newUser(name: string): Promise<string> {
    const id = randomUUID();
    await q(`INSERT INTO users (id, email, password_hash, full_name, status) SELECT $1, NULL, password_hash, $2, 'active' FROM users WHERE id = $3`, [id, name, ids.adminA]);
    return id;
  }
  async function learner(tenant: string, admission: string, name: string): Promise<string> {
    return (await rows(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`, [tenant, admission, name]))[0]!.id as string;
  }
  async function guardianRecord(tenant: string, name: string): Promise<string> {
    return (await rows(`INSERT INTO guardians (tenant_id, full_name, phone) VALUES ($1, $2, '0712345678') RETURNING id`, [tenant, name]))[0]!.id as string;
  }
  async function link(tenant: string, guardian: string, learnerId: string): Promise<void> {
    await q(`INSERT INTO guardian_links (tenant_id, guardian_id, learner_id, relationship) VALUES ($1, $2, $3, 'mother')`, [tenant, guardian, learnerId]);
  }
  /** A parent account linked to a guardian record (as the migrator does: the accept flow itself is covered by guardian.invitations). */
  async function account(tenant: string, guardian: string, learnerId: string, loginId: string): Promise<{ userId: string; token: string }> {
    const userId = await newUser(`Parent ${loginId}`);
    await q(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'parent', $3)`, [userId, tenant, loginId]);
    const inv = (await rows(
      `INSERT INTO guardian_invitations (tenant_id, guardian_id, learner_id, contact_method, contact_value, token_hash, status, expires_at,
                                         accepted_at, accepted_by, contact_verification, closed_at)
       VALUES ($1, $2, $3, 'sms', '0712345678', $4, 'accepted', now() + interval '1 day', now(), $5, 'token_and_contact_echo', now()) RETURNING id`,
      [tenant, guardian, learnerId, createHash("sha256").update(randomBytes(16)).digest("hex"), userId],
    ))[0]!.id as string;
    await q(`INSERT INTO guardian_accounts (tenant_id, guardian_id, user_id, invitation_id) VALUES ($1, $2, $3, $4)`, [tenant, guardian, userId, inv]);
    return { userId, token: await login(tenant, loginId) };
  }
  /** A guardian of `learnerId` with a live parent account. */
  async function parentOf(learnerId: string, loginId: string, name = `Guardian ${loginId}`) {
    const g = await guardianRecord(A(), name);
    await link(A(), g, learnerId);
    return account(A(), g, learnerId, loginId);
  }

  const jobsOf = (learnerId: string, tenant: string = A()): Promise<Json[]> =>
    rows(`SELECT * FROM jobs WHERE tenant_id = $1 AND job_type = $2 AND payload->>'learnerId' = $3 ORDER BY enqueued_at`, [tenant, JOB, learnerId]);
  const noticesOf = (learnerId: string): Promise<Json[]> =>
    rows(`SELECT * FROM notifications WHERE metadata->>'learner_id' = $1 AND event_type = 'attendance.absence_notice' ORDER BY recipient_user_id`, [learnerId]);
  const outboxOf = (learnerId: string): Promise<Json[]> => rows(`SELECT * FROM notification_outbox WHERE idempotency_key LIKE $1`, [`absence:${learnerId}:%`]);

  async function register(learnerId: string, mark: string, extra: Json = {}) {
    return api("POST", `/v1/tenants/${A()}/attendance-registers`, admin, { learner_id: learnerId, class_id: classId, term_id: termId, taken_on: today, mark, ...extra });
  }

  /** Make every queued absence job due now, then run the worker until the queue is empty. */
  async function runDueJobs(provider: MockPushProvider = push): Promise<void> {
    await q(`UPDATE jobs SET run_after = now() - interval '1 second' WHERE job_type = $1 AND status = 'queued'`, [JOB]);
    const handlers = workerHandlers(mpesaProviderFromConfig(ctx.app.appConfig), { pushProvider: provider });
    for (let i = 0; i < 500; i++) if ((await runCycle(workerPool, { workerName: "absence-worker", leaseSeconds: 60, handlers })) === "idle") return;
    throw new Error("the job queue did not drain");
  }
  const jobStatus = async (jobId: string): Promise<string> => (await rows(`SELECT status FROM jobs WHERE id = $1`, [jobId]))[0]!.status as string;

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    const workerPassword = `wrk_${randomUUID().replace(/-/g, "")}`;
    await q(`ALTER ROLE figbloom_worker WITH LOGIN PASSWORD '${workerPassword}'`);
    const workerUrl = new URL(process.env.MIGRATION_DATABASE_URL!);
    workerUrl.username = "figbloom_worker";
    workerUrl.password = workerPassword;
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2, applicationName: "figbloom-test-worker" });

    const loginAdmin = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/email", payload: { email: "admin-a@example.com", password: PASSWORD } });
    expect(loginAdmin.statusCode).toBe(200);
    admin = loginAdmin.json().token as string;

    const day = await rows(
      `SELECT (now() AT TIME ZONE COALESCE(t.timezone, 'Africa/Nairobi'))::date::text AS d,
              ((now() AT TIME ZONE COALESCE(t.timezone, 'Africa/Nairobi'))::date - 1)::text AS y FROM tenants t WHERE t.id = $1`,
      [A()],
    );
    today = day[0]!.d as string;
    yesterday = day[0]!.y as string;

    const year = await api("POST", `/v1/tenants/${A()}/academic-years`, admin, { label: "Absence 2026", starts_on: "2020-01-01", ends_on: "2035-12-31" });
    expect(year.statusCode).toBe(201);
    const yearId = year.json().academic_year.id as string;
    const term = await api("POST", `/v1/tenants/${A()}/academic-terms`, admin, { academic_year_id: yearId, index: 1, label: "Term", starts_on: "2020-01-01", ends_on: "2035-12-31" });
    expect(term.statusCode).toBe(201);
    termId = term.json().term.id as string;
    const cls = await api("POST", `/v1/tenants/${A()}/classes`, admin, { academic_year_id: yearId, name: "Absence Class" });
    expect(cls.statusCode).toBe(201);
    classId = cls.json().school_class.id as string;

    const names = ["Amina Wanjiru", "Brian Otieno", "Cara Lonely", "Dan Corrected", "Eve Yesterday", "Fay Retry", "Gus Late", "Hal Excused", "Ivy Present", "Jon Afternoon", "Kim Stale", "Lee Bulk", "Max Bulk"];
    let n = 0;
    for (const name of names) {
      const id = await learner(A(), `ABS-${++n}`, name);
      L[name.split(" ")[0]!.toLowerCase()] = id;
      const m = await api("POST", `/v1/tenants/${A()}/class-memberships`, admin, { learner_id: id, class_id: classId });
      expect(m.statusCode, m.body).toBe(201);
    }

    // Amina: two parents with accounts, one guardian with no account, one whose account was revoked.
    F.p1 = await parentOf(L.amina!, "PT-0701");
    F.p2 = await parentOf(L.amina!, "PT-0702");
    const gNone = await guardianRecord(A(), "Amina NoAccount");
    await link(A(), gNone, L.amina!);
    const gRev = await guardianRecord(A(), "Amina Revoked");
    await link(A(), gRev, L.amina!);
    F.rev = await account(A(), gRev, L.amina!, "PT-0703");
    await q(`UPDATE guardian_accounts SET revoked_at = now(), revoke_reason = 'test' WHERE guardian_id = $1`, [gRev]);
    // Brian: one parent who has switched absence alerts off, with a device.
    F.p3 = await parentOf(L.brian!, "PT-0704");
    await q(`INSERT INTO notification_preferences (user_id, absence_today) VALUES ($1, false)`, [F.p3.userId]);
    // Cara: a guardian with no account only. Dan, Eve: one parent each.
    const gCara = await guardianRecord(A(), "Cara NoAccount");
    await link(A(), gCara, L.cara!);
    F.p4 = await parentOf(L.dan!, "PT-0705");
    F.p5 = await parentOf(L.eve!, "PT-0706");

    for (const [who, token] of [["p1", "fcm-device-token-absence-p1"], ["p3", "fcm-device-token-absence-p3"]] as const) {
      const dev = await ctx.app.inject({ method: "POST", url: "/v1/me/device-tokens", headers: { authorization: `Bearer ${F[who]!.token}` }, payload: { token, platform: "android" } });
      expect(dev.statusCode, dev.body).toBe(201);
    }
  }, 300_000);

  afterAll(async () => {
    await workerPool.end();
    await ctx.app.close();
    await ctx.pool.end();
  });

  // ================================================================================================= 1. the register write
  describe("the register write queues the notice job", () => {
    it("a morning absent today queues exactly one job: payload, key, ten minutes, the teacher who marked it", async () => {
      const res = await register(L.fay!, "absent");
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().outcome).toBe("applied");
      const jobs = await jobsOf(L.fay!);
      expect(jobs.length).toBe(1);
      const job = jobs[0]!;
      expect(job.payload).toEqual({ learnerId: L.fay, takenOn: today });
      expect(job.idempotency_key).toBe(`absence:${L.fay}:${today}`);
      expect(job.status).toBe("queued");
      expect(job.enqueued_by_user_id).toBe(ids.adminA);
      const minutes = (await rows(`SELECT extract(epoch FROM (run_after - enqueued_at)) / 60 AS m FROM jobs WHERE id = $1`, [job.id]))[0]!.m as number;
      expect(Number(minutes)).toBeGreaterThan(ABSENCE_NOTICE_DELAY_MINUTES - 0.5);
      expect(Number(minutes)).toBeLessThan(ABSENCE_NOTICE_DELAY_MINUTES + 0.5);
    });

    it("saving the register again the same day (a second tap, a changed note) queues nothing new", async () => {
      // each of these is a new, applied write (its marked_at is new), so the write itself asks for a job again: the key refuses it
      for (const extra of [{}, { note: "phoned in sick" }]) {
        const again = await register(L.fay!, "absent", extra);
        expect(again.statusCode, again.body).toBe(200);
        expect(again.json().outcome).toBe("applied");
      }
      expect((await jobsOf(L.fay!)).length).toBe(1);
    });

    it("marking present again does not delete the job (the job re-checks when it runs)", async () => {
      expect((await register(L.fay!, "present")).statusCode).toBe(200);
      const jobs = await jobsOf(L.fay!);
      expect(jobs.length).toBe(1);
      expect(jobs[0]!.status).toBe("queued");
    });

    it("present, late and excused queue nothing", async () => {
      for (const [who, mark] of [["ivy", "present"], ["gus", "late"], ["hal", "excused"]] as const) {
        expect((await register(L[who]!, mark)).statusCode).toBe(200);
        expect((await jobsOf(L[who]!)).length, mark).toBe(0);
      }
    });

    it("a register for another day queues nothing (an offline queue replaying yesterday)", async () => {
      const res = await register(L.ivy!, "absent", { taken_on: yesterday });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().outcome).toBe("applied");
      expect((await jobsOf(L.ivy!)).length).toBe(0);
    });

    it("an afternoon absent queues nothing: only the morning register tells parents", async () => {
      const settings = await api("PUT", `/v1/tenants/${A()}/attendance-settings`, admin, { afternoon_enabled: true, percentage_mode: "session" });
      expect(settings.statusCode, settings.body).toBe(200);
      const res = await register(L.jon!, "absent", { session: "afternoon" });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().register.session).toBe("afternoon");
      expect((await jobsOf(L.jon!)).length).toBe(0);
    });

    it("a stale replay of an older absent mark (newest wins, nothing applied) queues nothing", async () => {
      const fresh = new Date().toISOString();
      const old = new Date(Date.now() - 3600_000).toISOString();
      expect((await register(L.kim!, "present", { marked_at: fresh })).statusCode).toBe(200);
      const replay = await register(L.kim!, "absent", { marked_at: old });
      expect(replay.statusCode, replay.body).toBe(200);
      expect(replay.json().outcome).toBe("stale_ignored");
      expect((await jobsOf(L.kim!)).length).toBe(0);
    });

    it("the bulk register queues a job for each absent learner and nobody else, and a second save adds none", async () => {
      const body = {
        class_id: classId,
        term_id: termId,
        taken_on: today,
        entries: [
          { learner_id: L.lee!, mark: "absent" },
          { learner_id: L.max!, mark: "absent" },
          { learner_id: L.ivy!, mark: "present" },
          { learner_id: L.gus!, mark: "late" },
          { learner_id: L.hal!, mark: "excused" },
        ],
      };
      const first = await api("POST", `/v1/tenants/${A()}/attendance-registers/bulk`, admin, body);
      expect(first.statusCode, first.body).toBe(200);
      expect((await jobsOf(L.lee!)).length).toBe(1);
      expect((await jobsOf(L.max!)).length).toBe(1);
      for (const who of ["ivy", "gus", "hal"]) expect((await jobsOf(L[who]!)).length, who).toBe(0);
      const second = await api("POST", `/v1/tenants/${A()}/attendance-registers/bulk`, admin, body);
      expect(second.statusCode, second.body).toBe(200);
      expect((await jobsOf(L.lee!)).length).toBe(1);
      expect((await jobsOf(L.max!)).length).toBe(1);
    });

    it("the whole school's queue holds only the learners above (one job each)", async () => {
      const all = await rows(`SELECT payload->>'learnerId' AS learner FROM jobs WHERE tenant_id = $1 AND job_type = $2 ORDER BY 1`, [A(), JOB]);
      expect(all.map((r) => r.learner).sort()).toEqual([L.fay, L.lee, L.max].sort());
    });
  });

  // ================================================================================================= 2. the notice text
  describe("the notice words", () => {
    it("uses the first name and the school's own date, and nothing else about the child", () => {
      expect(absenceNoticeDate("2026-12-23")).toBe("Wed 23 Dec");
      const t = absenceNoticeText("Amina Wanjiru Kamau", "2026-12-23");
      expect(t.title).toBe("Absent today");
      expect(t.body).toBe("Amina was marked absent today (Wed 23 Dec). If this is unexpected, please contact the school.");
      expect(absenceNoticeText("  Mononym ", "2026-01-05").body).toContain("Mononym was marked absent today (Mon 5 Jan).");
    });
  });

  // ================================================================================================= 3. the worker
  describe("the worker tells the parents only if the learner is still absent today", () => {
    it("still absent: one in-app notice for each live guardian account, none for the guardian without an account or a revoked account", async () => {
      expect((await register(L.amina!, "absent")).statusCode).toBe(200);
      const [job] = await jobsOf(L.amina!);
      push.sent.length = 0;
      await runDueJobs(push);
      expect(await jobStatus(job!.id as string)).toBe("succeeded");

      const notices = await noticesOf(L.amina!);
      expect(notices.map((n) => n.recipient_user_id).sort()).toEqual([F.p1!.userId, F.p2!.userId].sort());
      for (const n of notices) {
        expect(n.category).toBe("attendance");
        expect(n.title).toBe("Absent today");
        expect(n.body).toBe(`Amina was marked absent today (${absenceNoticeDate(today)}). If this is unexpected, please contact the school.`);
        expect(n.metadata).toEqual({ learner_id: L.amina, taken_on: today }); // ids and the day only
        expect(n.read_at).toBeNull();
      }
      const outbox = await outboxOf(L.amina!);
      expect(outbox.length).toBe(1);
      expect(outbox[0]!.idempotency_key).toBe(`absence:${L.amina}:${today}`);
      expect(outbox[0]!.category).toBe("attendance");
      expect(outbox[0]!.channels).toEqual(["in_app", "push"]); // never sms
      expect(outbox[0]!.status).toBe("completed");
      // P1 has a device and the default preferences: one push; P2 has no device
      expect(push.sent.filter((m) => m.token === "fcm-device-token-absence-p1").length).toBe(1);
      expect(push.sent.length).toBe(1);
      // the parent reads it through the API, in their own school only
      const mine = await api("GET", `/v1/tenants/${A()}/notifications`, F.p1!.token);
      expect(mine.statusCode, mine.body).toBe(200);
      const titles = (mine.json().notifications as Json[]).filter((n) => n.event_type === "attendance.absence_notice").map((n) => n.title);
      expect(titles).toEqual(["Absent today"]);
    }, 120_000);

    it("no text message is ever written or sent", async () => {
      expect((await rows(`SELECT 1 FROM sms_messages`)).length).toBe(0);
      expect((await rows(`SELECT 1 FROM notification_delivery_attempts WHERE channel = 'sms'`)).length).toBe(0);
    });

    it("preferences are honoured: absence alerts off still leaves the in-app notice but sends no push", async () => {
      expect((await register(L.brian!, "absent")).statusCode).toBe(200);
      push.sent.length = 0;
      await runDueJobs(push);
      const notices = await noticesOf(L.brian!);
      expect(notices.map((n) => n.recipient_user_id)).toEqual([F.p3!.userId]);
      expect(push.sent.length).toBe(0);
      const attempts = await rows(
        `SELECT channel, status FROM notification_delivery_attempts WHERE outbox_id = (SELECT id FROM notification_outbox WHERE idempotency_key = $1) ORDER BY channel`,
        [`absence:${L.brian}:${today}`],
      );
      expect(attempts).toEqual([{ channel: "in_app", status: "delivered" }, { channel: "push", status: "skipped_preference" }]);
    }, 120_000);

    it("corrected to present before the job runs: nothing is sent, the job still succeeds", async () => {
      expect((await register(L.dan!, "absent")).statusCode).toBe(200);
      expect((await register(L.dan!, "present")).statusCode).toBe(200);
      const [job] = await jobsOf(L.dan!);
      await runDueJobs();
      expect(await jobStatus(job!.id as string)).toBe("succeeded");
      expect((await noticesOf(L.dan!)).length).toBe(0);
      expect((await outboxOf(L.dan!)).length).toBe(0);
    }, 120_000);

    it("the job runs on a later day: nothing is sent, however the register reads", async () => {
      // yesterday's absence, as if its job had waited until today (the register for yesterday queues no job by itself)
      expect((await register(L.eve!, "absent", { taken_on: yesterday })).statusCode).toBe(200);
      expect((await jobsOf(L.eve!)).length).toBe(0);
      const job = (await rows(
        `INSERT INTO jobs (tenant_id, job_type, payload, idempotency_key, run_after) VALUES ($1, $2, $3::jsonb, $4, now() - interval '1 second') RETURNING id`,
        [A(), JOB, JSON.stringify({ learnerId: L.eve, takenOn: yesterday }), `absence:${L.eve}:${yesterday}`],
      ))[0]!.id as string;
      await runDueJobs();
      expect(await jobStatus(job)).toBe("succeeded");
      expect((await noticesOf(L.eve!)).length).toBe(0);
      expect((await outboxOf(L.eve!)).length).toBe(0);
    }, 120_000);

    it("a learner whose guardians have no account: nothing is written, the job succeeds", async () => {
      expect((await register(L.cara!, "absent")).statusCode).toBe(200);
      const [job] = await jobsOf(L.cara!);
      await runDueJobs();
      expect(await jobStatus(job!.id as string)).toBe("succeeded");
      expect((await noticesOf(L.cara!)).length).toBe(0);
      expect((await outboxOf(L.cara!)).length).toBe(0);
    }, 120_000);

    it("a malformed payload is refused permanently and tells nobody", async () => {
      const bad = (await rows(
        `INSERT INTO jobs (tenant_id, job_type, payload, idempotency_key, run_after) VALUES ($1, $2, '{"learnerId":"not-an-id","takenOn":"today"}'::jsonb, 'absence:bad', now() - interval '1 second') RETURNING id`,
        [A(), JOB],
      ))[0]!.id as string;
      await runDueJobs();
      expect(await jobStatus(bad)).toBe("dead");
    }, 120_000);
  });

  // ================================================================================================= 4. schools never cross
  describe("one school's job can never notify another school", () => {
    let bLearner: string;
    let bParent: { userId: string; token: string };

    beforeAll(async () => {
      const y = (await rows(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, 'B-abs', '2020-01-01', '2035-12-31') RETURNING id`, [B()]))[0]!.id as string;
      const t = (await rows(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, 1, 'B1', '2020-01-01', '2035-12-31') RETURNING id`, [B(), y]))[0]!.id as string;
      const c = (await rows(`INSERT INTO classes (tenant_id, academic_year_id, name) VALUES ($1, $2, 'B class') RETURNING id`, [B(), y]))[0]!.id as string;
      bLearner = await learner(B(), "ABS-B1", "Bea OtherSchool");
      const bToday = (await rows(`SELECT (now() AT TIME ZONE COALESCE(timezone, 'Africa/Nairobi'))::date::text AS d FROM tenants WHERE id = $1`, [B()]))[0]!.d as string;
      await q(`INSERT INTO attendance (tenant_id, learner_id, class_id, term_id, taken_by, taken_on, mark) VALUES ($1, $2, $3, $4, $5, $6::date, 'absent')`, [B(), bLearner, c, t, ids.adminA, bToday]);
      const g = await guardianRecord(B(), "Bea Parent");
      await q(`INSERT INTO guardian_links (tenant_id, guardian_id, learner_id, relationship) VALUES ($1, $2, $3, 'mother')`, [B(), g, bLearner]);
      bParent = await account(B(), g, bLearner, "PT-0791");
      (bParent as Json).today = bToday;
    });

    it("school A's job naming school B's learner finds nothing and fails permanently; B's parent hears nothing", async () => {
      const job = (await rows(
        `INSERT INTO jobs (tenant_id, job_type, payload, idempotency_key, run_after) VALUES ($1, $2, $3::jsonb, 'absence:cross-a', now() - interval '1 second') RETURNING id`,
        [A(), JOB, JSON.stringify({ learnerId: bLearner, takenOn: today })],
      ))[0]!.id as string;
      await runDueJobs();
      expect(await jobStatus(job)).toBe("dead");
      expect((await noticesOf(bLearner)).length).toBe(0);
      expect((await outboxOf(bLearner)).length).toBe(0);
    }, 120_000);

    it("the database function itself writes nothing for another school's learner, whoever calls it", async () => {
      const c = await workerPool.connect();
      try {
        await c.query("BEGIN");
        await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [A()]);
        const cross = await c.query(`SELECT public.attendance_absence_notice_emit($1::uuid, $2::date, 'Absent today', 'x was absent') AS told`, [bLearner, (bParent as Json).today]);
        expect(cross.rows[0]!.told).toBe(0);
        // and with no school at all it refuses loudly
        await c.query(`SELECT set_config('app.tenant_id', '', true)`);
        await expect(c.query(`SELECT public.attendance_absence_notice_emit($1::uuid, $2::date, 'Absent today', 'x was absent')`, [bLearner, today])).rejects.toMatchObject({ code: "42501" });
      } finally {
        await c.query("ROLLBACK").catch(() => undefined);
        c.release();
      }
      expect((await outboxOf(bLearner)).length).toBe(0);
    });

    it("the function tells a family once: a second call for the same learner and day writes nothing more", async () => {
      expect((await register(L.max!, "present")).statusCode).toBe(200); // the bulk absence above is corrected: nothing to tell
      expect((await register(L.max!, "absent")).statusCode).toBe(200);
      await parentOf(L.max!, "PT-0792");
      const c = await workerPool.connect();
      try {
        await c.query("BEGIN");
        await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [A()]);
        const first = await c.query(`SELECT public.attendance_absence_notice_emit($1::uuid, $2::date, 'Absent today', 'Max was absent') AS told`, [L.max, today]);
        const second = await c.query(`SELECT public.attendance_absence_notice_emit($1::uuid, $2::date, 'Absent today', 'Max was absent') AS told`, [L.max, today]);
        expect(first.rows[0]!.told).toBe(1);
        expect(second.rows[0]!.told).toBe(0);
        // not today: nothing, even though the mark is absent
        const past = await c.query(`SELECT public.attendance_absence_notice_emit($1::uuid, $2::date, 'Absent today', 'Max was absent') AS told`, [L.max, yesterday]);
        expect(past.rows[0]!.told).toBe(0);
        expect((await c.query(`SELECT count(*)::int AS n FROM notification_outbox WHERE idempotency_key = $1`, [`absence:${L.max}:${today}`])).rows[0]!.n).toBe(1);
      } finally {
        await c.query("ROLLBACK").catch(() => undefined);
        c.release();
      }
    });

    it("the API role cannot run the function (it is the worker's)", async () => {
      const c = await ctx.runtimePool.connect();
      try {
        await c.query("BEGIN");
        await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [A()]);
        await expect(c.query(`SELECT public.attendance_absence_notice_emit($1::uuid, $2::date, 'Absent today', 'x')`, [L.amina, today])).rejects.toMatchObject({ code: "42501" });
      } finally {
        await c.query("ROLLBACK").catch(() => undefined);
        c.release();
      }
    });
  });
});
