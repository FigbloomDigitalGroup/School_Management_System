import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPool, workerPoolOptions, type AppPool } from "../src/db/pool.js";
import { announcementSmsText, buildAnnouncementSmsItems, smsScopeForAudience, ANNOUNCEMENT_SMS_CHUNK } from "../src/modules/communications/announcementSms.js";
import type { MpesaProvider } from "../src/modules/finance/mpesaProvider.js";
import { normaliseKenyaPhone, setSmsProviderForTesting, type SmsProvider, type SmsProviderMessage, type SmsProviderResult } from "../src/modules/sms/index.js";
import { workerHandlers } from "../src/worker/handlers.js";
import { runCycle } from "../src/worker/runtime.js";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";
import { createTestApp } from "./support.js";
import { enableWorkerLogin, PASSWORD, resetWorkerLogin } from "./support/financeHarness.js";

/**
 * Announcement texts (docs/SMS.md, slice S2, migration 200) through the real figbloom_app and figbloom_worker logins and a FAKE Celcom:
 * nothing here ever calls the real API, and every number is a 2547000000xx test number. The invariants:
 *   - publishing with the sms channel enqueues job `announcement.sms` (no delivery row until the worker has finished);
 *   - the job texts the GUARDIANS the audience reaches, one text per distinct phone, and never staff, learners, archived people or
 *     another school's guardians; class and year-group audiences follow the in-app rule (year NUMBER only, current academic year);
 *   - it stops at the school's monthly limit, records "not configured" honestly, and a repeated job sends nothing twice;
 *   - the composer's "this reaches N phones" is the number of phones the job would text.
 */
type Json = any;

class FakeSms implements SmsProvider {
  configured = true;
  sent: SmsProviderMessage[] = [];
  bulkCalls = 0;
  singleCalls = 0;
  private result(m: SmsProviderMessage): SmsProviderResult {
    this.sent.push(m);
    return { clientId: m.clientId, ok: true, providerMessageId: `fake-${this.sent.length}`, errorCode: null, retryable: false };
  }
  async send(m: SmsProviderMessage) {
    this.singleCalls++;
    return this.result(m);
  }
  async sendBulk(ms: SmsProviderMessage[]) {
    this.bulkCalls++;
    return ms.map((m) => this.result(m));
  }
  async balance(): Promise<number | null> {
    return 1000;
  }
  tos(): string[] {
    return this.sent.map((m) => m.to).sort();
  }
}

const noMpesa = {
  configured: false,
  async stkPush() {
    return { accepted: false, responseCode: "not_configured" };
  },
  async stkQuery() {
    return { done: false };
  },
} as unknown as MpesaProvider;

function isoDay(offsetDays: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

describe("announcement texts (SMS, slice S2)", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let workerLogin: Awaited<ReturnType<typeof enableWorkerLogin>>;
  let workerPool: AppPool;
  let fake: FakeSms;
  let admin: string;
  let teacher: string;
  const spec = loadSpec();
  const A = () => ctx.ids.tenantA;
  const B = () => ctx.ids.tenantB;
  const owner = async (sql: string, p: unknown[] = []) => (await ctx.pool.query(sql, p)).rows as Json[];
  const ph = (n: number) => `2547000000${String(n).padStart(2, "0")}`;
  const login = async (payload: Json) => {
    const r = await ctx.app.inject({ method: "POST", url: payload.email ? "/v1/auth/login/email" : "/v1/auth/login/login-id", payload });
    expect(r.statusCode, r.body).toBe(200);
    return r.json().token as string;
  };
  const call = (method: "GET" | "POST", url: string, token: string, payload?: unknown, tenant = A()) =>
    ctx.app.inject({ method, url, headers: { authorization: `Bearer ${token}`, "x-tenant-id": tenant }, ...(payload === undefined ? {} : { payload: payload as Json }) });

  // ------------------------------------------------------------------------------------------------- the world (school A)
  const cls = {} as { g2a: string; g2b: string; f3: string; old: string };
  let year: string;
  let oldYear: string;
  async function klass(name: string, formLevel: number, academicYear: string): Promise<string> {
    return (await owner(
      `INSERT INTO classes (tenant_id, academic_year_id, name, form_level, education_level, active) VALUES ($1, $2, $3, $4, 'primary', true) RETURNING id`,
      [A(), academicYear, name, formLevel],
    ))[0].id as string;
  }
  async function learner(name: string, classId: string | null, opts: { academicYear?: string; archivedMembership?: boolean; inactive?: boolean; tenant?: string } = {}): Promise<string> {
    const tenant = opts.tenant ?? A();
    const id = (await owner(
      `INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`,
      [tenant, "S" + randomUUID().slice(0, 8), name],
    ))[0].id as string;
    if (classId) {
      await owner(
        `INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id, active, archived_at) VALUES ($1, $2, $3, $4, $5, ${opts.archivedMembership ? "now()" : "NULL"})`,
        [tenant, id, classId, opts.academicYear ?? year, !opts.archivedMembership],
      );
    }
    return id;
  }
  async function guardian(name: string, phone: string | null, learnerIds: string[], opts: { archived?: boolean; archivedLink?: boolean; tenant?: string } = {}): Promise<string> {
    const tenant = opts.tenant ?? A();
    const id = (await owner(`INSERT INTO guardians (tenant_id, full_name, phone) VALUES ($1, $2, $3) RETURNING id`, [tenant, name, phone]))[0].id as string;
    for (const l of learnerIds) {
      await owner(`INSERT INTO guardian_links (tenant_id, guardian_id, learner_id, relationship) VALUES ($1, $2, $3, 'mother')`, [tenant, id, l]);
    }
    // an archived guardian cannot be linked, so the archiving comes after the links
    if (opts.archivedLink) await owner(`UPDATE guardian_links SET archived_at = now() WHERE guardian_id = $1`, [id]);
    if (opts.archived) await owner(`UPDATE guardians SET active = false, archived_at = now() WHERE id = $1`, [id]);
    return id;
  }

  async function publish(audience: Json, channels: string[] = ["in_app", "sms"], subject = "Trip", body = "Bring lunch"): Promise<string> {
    const made = await call("POST", `/v1/tenants/${A()}/communications/announcements`, admin, { subject, body, audience, channels });
    expect(made.statusCode, made.body).toBe(201);
    const id = made.json().announcement.id as string;
    const pub = await call("POST", `/v1/tenants/${A()}/communications/announcements/${id}/publish`, admin);
    expect(pub.statusCode, pub.body).toBe(200);
    return id;
  }
  /** Runs `announcement.sms` for this announcement (and only it) on the real worker login. */
  async function runJob(announcementId: string, key = `announcement.sms:${announcementId}`): Promise<string> {
    await owner(`UPDATE jobs SET run_after = now() + interval '1 day' WHERE job_type = 'announcement.sms' AND status = 'queued' AND idempotency_key <> $1`, [key]);
    await owner(`UPDATE jobs SET run_after = now() - interval '1 second' WHERE job_type = 'announcement.sms' AND status = 'queued' AND idempotency_key = $1`, [key]);
    const handlers = workerHandlers(noMpesa, { smsProvider: fake });
    return runCycle(workerPool, { workerName: `ann-sms-${process.pid}`, leaseSeconds: 60, handlers: { "announcement.sms": handlers["announcement.sms"]! } });
  }
  const deliveries = (id: string) => owner(`SELECT channel, status, detail FROM communications_announcement_deliveries WHERE announcement_id = $1 ORDER BY channel`, [id]);
  const smsLog = (id: string) => owner(`SELECT phone, status, guardian_id, body, dedupe_key, purpose FROM sms_messages WHERE source_id = $1 ORDER BY phone`, [id]);

  // the guardians of the world, by name
  const g = {} as Record<string, string>;

  beforeAll(async () => {
    ctx = await createTestApp();
    workerLogin = await enableWorkerLogin(ctx.pool, ctx.runtimeUrl);
    workerPool = createPool(
      workerPoolOptions({
        databaseUrl: workerLogin.connectionString,
        poolMax: 2,
        poolAcquireTimeoutMs: 5_000,
        statementTimeoutMs: 30_000,
        lockTimeoutMs: 5_000,
        idleInTransactionSessionTimeoutMs: 30_000,
        clientQueryTimeoutMs: 40_000,
        applicationName: "figbloom-worker-announcement-sms-test",
      }),
    );
    admin = await login({ email: "admin-a@example.com", password: PASSWORD });
    teacher = await login({ tenantId: A(), loginId: "TC-0001", password: PASSWORD });

    year = (await owner(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on, is_current) VALUES ($1, 'This year', $2, $3, true) RETURNING id`, [A(), isoDay(-200), isoDay(160)]))[0].id as string;
    oldYear = (await owner(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on, is_current) VALUES ($1, 'Last year', $2, $3, false) RETURNING id`, [A(), isoDay(-600), isoDay(-300)]))[0].id as string;
    cls.g2a = await klass("Grade 2A", 2, year);
    cls.g2b = await klass("Grade 2B", 2, year);
    cls.f3 = await klass("Grade 3", 3, year);
    cls.old = await klass("Grade 2 (last year)", 2, oldYear);

    const l1 = await learner("L1", cls.g2a);
    const l2 = await learner("L2", cls.g2a);
    const l3 = await learner("L3", cls.g2b);
    const l4 = await learner("L4", cls.f3);
    const l5 = await learner("L5", null); // no class
    const l6 = await learner("L6", cls.g2a, { archivedMembership: true }); // left the class
    const l7 = await learner("L7", cls.g2a);
    const l8 = await learner("L8", cls.old, { academicYear: oldYear }); // only on last year's roll

    // one parent with three children in three classes: one text; the number is written in different ways on purpose
    g.anne = await guardian("Anne", "0700000001", [l1, l2, l4]);
    g.brian = await guardian("Brian", "+254 700 000 002", [l3]);
    g.cate = await guardian("Cate", "0700000003", [l5]);
    g.dan = await guardian("Dan", "254700000001", [l3]); // the same phone as Anne
    g.eve = await guardian("Eve", "0700000005", [l1], { archived: true });
    g.fay = await guardian("Fay", "0700000006", [l1], { archivedLink: true });
    g.gus = await guardian("Gus", "0700000007", [l7]);
    g.hal = await guardian("Hal", null, [l1]);
    g.ivy = await guardian("Ivy", "not-a-phone", [l1]);
    g.jo = await guardian("Jo", "0700000010", [l6]);
    g.kim = await guardian("Kim", "0700000011", [l8]);
    // an inactive learner cannot be enrolled or linked, so Gus's child leaves the school once everything is in place
    await owner(`UPDATE learners SET active = false, archived_at = now() WHERE id = $1`, [l7]);
    // staff are never texted, even with a phone number on file
    await owner(`INSERT INTO staff_members (tenant_id, full_name, classification, phone) VALUES ($1, 'Teacher Tom', 'teacher', '0700000020')`, [A()]);
    // another school's guardian
    const bl = await learner("B1", null, { tenant: B() });
    await guardian("Bea", "0700000030", [bl], { tenant: B() });
  }, 180_000);

  afterAll(async () => {
    setSmsProviderForTesting(null);
    await workerPool?.end().catch(() => undefined);
    await workerLogin?.end().catch(() => undefined);
    await resetWorkerLogin(ctx.pool).catch(() => undefined);
    await ctx.app.close();
    await ctx.runtimePool.end();
    await ctx.pool.end();
  });

  beforeEach(async () => {
    fake = new FakeSms();
    setSmsProviderForTesting(fake);
    await owner(`DELETE FROM sms_messages`);
    await owner(`UPDATE sms_settings SET monthly_limit = 1000`);
  });

  // ------------------------------------------------------------------------------------------------- publish
  describe("publishing", () => {
    it("the sms channel enqueues announcement.sms and writes no delivery row yet; e-mail is still skipped", async () => {
      const id = await publish({ kind: "whole_school" }, ["in_app", "sms", "email"]);
      const jobs = await owner(`SELECT job_type, idempotency_key, payload, enqueued_by_user_id FROM jobs WHERE tenant_id = $1 AND idempotency_key = $2`, [A(), `announcement.sms:${id}`]);
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({ job_type: "announcement.sms", payload: { announcementId: id } });
      expect(jobs[0].enqueued_by_user_id).toBe(ctx.ids.adminA);
      expect((await deliveries(id)).map((d) => [d.channel, d.status])).toEqual([["email", "skipped_no_provider"]]);
      expect(fake.sent).toHaveLength(0);
      // publishing again changes nothing
      await call("POST", `/v1/tenants/${A()}/communications/announcements/${id}/publish`, admin);
      expect(await owner(`SELECT 1 FROM jobs WHERE tenant_id = $1 AND job_type = 'announcement.sms' AND idempotency_key = $2`, [A(), `announcement.sms:${id}`])).toHaveLength(1);
    });

    it("an announcement without the sms channel enqueues no text job", async () => {
      const id = await publish({ kind: "whole_school" }, ["in_app", "push"]);
      expect(await owner(`SELECT 1 FROM jobs WHERE tenant_id = $1 AND idempotency_key = $2`, [A(), `announcement.sms:${id}`])).toHaveLength(0);
    });
  });

  // ------------------------------------------------------------------------------------------------- who is texted
  describe("the job", () => {
    it("whole school: every guardian with a child at the school, once per phone, with the school's name in front", async () => {
      const id = await publish({ kind: "whole_school" });
      expect(await runJob(id)).toBe("succeeded");
      // Anne = Dan (one phone), Brian, Cate, Jo, Kim. Not Eve (archived), Fay (link archived), Gus (inactive learner), Hal (no phone), not staff, not school B.
      expect(fake.tos()).toEqual([ph(1), ph(2), ph(3), ph(10), ph(11)]);
      expect(fake.sent.every((m) => m.message === "School A: Trip. Bring lunch")).toBe(true);
      const log = await smsLog(id);
      expect(log.filter((r) => r.status === "sent")).toHaveLength(5);
      expect(log.filter((r) => r.status === "invalid_number").map((r) => r.guardian_id)).toEqual([g.ivy]); // Ivy's number is recorded, not sent
      expect(log.every((r) => r.purpose === "announcement" && r.body === "School A: Trip. Bring lunch")).toBe(true);
      const keys = log.filter((r) => r.status === "sent").map((r) => r.dedupe_key).sort();
      expect(keys).toEqual([ph(1), ph(2), ph(3), ph(10), ph(11)].map((p) => `announcement:${id}:${p}`));
      const smsRow = (await deliveries(id)).find((d) => d.channel === "sms")!;
      expect(smsRow.status).toBe("sent");
      expect(smsRow.detail).toEqual({ sent: 5, failed: 0, refused_limit: 0, invalid_number: 1, not_configured: 0, duplicate: 0, phones: 5 });
      // the school's own usage went up by exactly what was sent
      const used = await owner(`SELECT COALESCE(sum(segments), 0)::int AS n FROM sms_messages WHERE tenant_id = $1 AND status IN ('queued', 'sent')`, [A()]);
      expect(used[0].n).toBe(5);
      expect(await owner(`SELECT 1 FROM sms_messages WHERE tenant_id = $1`, [B()])).toHaveLength(0);
    });

    it("a role audience that includes parents texts every guardian; roles without parents, one user and named people text nobody", async () => {
      const parents = await publish({ kind: "role", role: "parent" });
      expect(await runJob(parents)).toBe("succeeded");
      expect(fake.tos()).toEqual([ph(1), ph(2), ph(3), ph(10), ph(11)]);

      for (const audience of [
        { kind: "role", role: "teacher" },
        { kind: "roles", roles: ["teacher", "student"] },
        { kind: "user", user_id: ctx.ids.teacherA },
        { kind: "people", profile_ids: [ctx.ids.teacherA] },
      ]) {
        fake.sent = [];
        const id = await publish(audience);
        expect(await runJob(id)).toBe("succeeded");
        expect(fake.sent, JSON.stringify(audience)).toHaveLength(0);
        const row = (await deliveries(id)).find((d) => d.channel === "sms")!;
        expect(row.detail).toMatchObject({ phones: 0, sent: 0, reason: "no_phones" });
      }
      const mixed = await publish({ kind: "roles", roles: ["teacher", "parent"] });
      fake.sent = [];
      await runJob(mixed);
      expect(fake.tos()).toEqual([ph(1), ph(2), ph(3), ph(10), ph(11)]);
    });

    it("a class: only guardians of learners on that class's roll now", async () => {
      const id = await publish({ kind: "class", class_id: cls.g2a });
      expect(await runJob(id)).toBe("succeeded");
      // Anne (L1, L2). Not Jo (L6 left), not Gus (inactive L7), not Fay / Eve, not Brian or Dan (Grade 2B), not Cate or Kim. Ivy is recorded, not sent.
      expect(fake.tos()).toEqual([ph(1)]);
      expect((await smsLog(id)).map((r) => r.status).sort()).toEqual(["invalid_number", "sent"]);

      fake.sent = [];
      const b = await publish({ kind: "class", class_id: cls.g2b });
      await runJob(b);
      expect(fake.tos()).toEqual([ph(1), ph(2)]); // Dan's phone is Anne's phone: texted once because it is one phone

      // the in-app `recipients` list in an audience is ignored, as it is for the inbox
      fake.sent = [];
      const withRecipients = await publish({ kind: "class", class_id: cls.f3, recipients: ["staff"] });
      await runJob(withRecipients);
      expect(fake.tos()).toEqual([ph(1)]);
    });

    it("a year group: the year NUMBER only, current academic year only", async () => {
      const id = await publish({ kind: "form_level", form_level: 2 });
      expect(await runJob(id)).toBe("succeeded");
      // Grade 2A and Grade 2B this year: Anne, Brian, Dan (= Anne's phone). Not Kim (last year's roll), not Jo (left), not Grade 3.
      expect(fake.tos()).toEqual([ph(1), ph(2)]);

      fake.sent = [];
      const three = await publish({ kind: "form_level", form_level: 3 });
      await runJob(three);
      expect(fake.tos()).toEqual([ph(1)]);

      fake.sent = [];
      const nine = await publish({ kind: "form_level", form_level: 9 });
      await runJob(nine);
      expect(fake.sent).toHaveLength(0);
      expect((await deliveries(nine)).find((d) => d.channel === "sms")!.detail).toMatchObject({ phones: 0, reason: "no_phones" });
    });

    it("never texts a learner, a teacher or a guardian of another school", async () => {
      const id = await publish({ kind: "whole_school" });
      await runJob(id);
      const staffPhone = ph(20);
      const otherSchool = ph(30);
      expect(fake.tos()).not.toContain(staffPhone);
      expect(fake.tos()).not.toContain(otherSchool);
      expect(await owner(`SELECT 1 FROM sms_messages WHERE phone = $1`, [staffPhone])).toHaveLength(0);
    });
  });

  // ------------------------------------------------------------------------------------------------- limits, configuration, repeats
  describe("limit, configuration and repeats", () => {
    it("stops at the school's monthly limit: the texts that fit go, the rest are refused and counted", async () => {
      await owner(`UPDATE sms_settings SET monthly_limit = 2 WHERE tenant_id = $1`, [A()]);
      const id = await publish({ kind: "whole_school" });
      expect(await runJob(id)).toBe("succeeded");
      expect(fake.sent).toHaveLength(2);
      const row = (await deliveries(id)).find((d) => d.channel === "sms")!;
      expect(row.status).toBe("sent");
      expect(row.detail).toMatchObject({ sent: 2, refused_limit: 3, invalid_number: 1, phones: 5 });
      const used = await owner(`SELECT COALESCE(sum(segments), 0)::int AS n FROM sms_messages WHERE tenant_id = $1 AND status IN ('queued', 'sent')`, [A()]);
      expect(used[0].n).toBe(2);
    });

    it("a school with no texts left sends nothing and the delivery row says so", async () => {
      await owner(`UPDATE sms_settings SET monthly_limit = 0 WHERE tenant_id = $1`, [A()]);
      const id = await publish({ kind: "whole_school" });
      await runJob(id);
      expect(fake.sent).toHaveLength(0);
      const row = (await deliveries(id)).find((d) => d.channel === "sms")!;
      expect(row.status).toBe("failed");
      expect(row.detail).toMatchObject({ reason: "monthly_limit", sent: 0, refused_limit: 5, phones: 5 });
    });

    it("when SMS is not configured nothing is sent and the delivery row is honest about it", async () => {
      fake.configured = false;
      const id = await publish({ kind: "whole_school" });
      expect(await runJob(id)).toBe("succeeded");
      expect(fake.sent).toHaveLength(0);
      expect(fake.bulkCalls + fake.singleCalls).toBe(0);
      const row = (await deliveries(id)).find((d) => d.channel === "sms")!;
      expect(row.status).toBe("skipped_no_provider");
      expect(row.detail).toMatchObject({ reason: "sms_not_configured", sent: 0, not_configured: 5, invalid_number: 1, phones: 5 });
      expect((await smsLog(id)).filter((r) => r.status === "not_configured")).toHaveLength(5);
      // and no text counted against the month
      const used = await owner(`SELECT COALESCE(sum(segments), 0)::int AS n FROM sms_messages WHERE tenant_id = $1 AND status IN ('queued', 'sent')`, [A()]);
      expect(used[0].n).toBe(0);
    });

    it("running the job again sends nothing twice", async () => {
      const id = await publish({ kind: "whole_school" });
      await runJob(id);
      expect(fake.sent).toHaveLength(5);

      // 1. a repeat after the delivery row was written does nothing at all
      const again = randomUUID();
      await owner(`INSERT INTO jobs (tenant_id, job_type, payload, idempotency_key, run_after) VALUES ($1, 'announcement.sms', $2::jsonb, $3, now() - interval '1 second')`, [A(), JSON.stringify({ announcementId: id }), again]);
      expect(await runJob(id, again)).toBe("succeeded");
      expect(fake.sent).toHaveLength(5);
      expect((await deliveries(id)).filter((d) => d.channel === "sms")).toHaveLength(1);

      // 2. a job that crashed before the delivery row: every phone comes back as a duplicate, none is sent, and the row still reports all five
      await owner(`DELETE FROM communications_announcement_deliveries WHERE announcement_id = $1 AND channel = 'sms'`, [id]);
      const third = randomUUID();
      await owner(`INSERT INTO jobs (tenant_id, job_type, payload, idempotency_key, run_after) VALUES ($1, 'announcement.sms', $2::jsonb, $3, now() - interval '1 second')`, [A(), JSON.stringify({ announcementId: id }), third]);
      expect(await runJob(id, third)).toBe("succeeded");
      expect(fake.sent).toHaveLength(5);
      const row = (await deliveries(id)).find((d) => d.channel === "sms")!;
      expect(row.status).toBe("sent");
      expect(row.detail).toMatchObject({ sent: 5, duplicate: 6, phones: 5 }); // the invalid number's guardian key is a duplicate too
      expect(await smsLog(id)).toHaveLength(6);
    });
  });

  // ------------------------------------------------------------------------------------------------- isolation
  describe("tenant isolation", () => {
    it("a job of school B naming school A's announcement finds nothing and sends nothing", async () => {
      const id = await publish({ kind: "whole_school" });
      const foreign = randomUUID();
      await owner(`INSERT INTO jobs (tenant_id, job_type, payload, idempotency_key, run_after) VALUES ($1, 'announcement.sms', $2::jsonb, $3, now() - interval '1 second')`, [B(), JSON.stringify({ announcementId: id }), foreign]);
      await owner(`UPDATE jobs SET run_after = now() + interval '1 day' WHERE job_type = 'announcement.sms' AND status = 'queued' AND idempotency_key <> $1`, [foreign]);
      const handlers = workerHandlers(noMpesa, { smsProvider: fake });
      const outcome = await runCycle(workerPool, { workerName: `ann-sms-iso-${process.pid}`, leaseSeconds: 60, handlers: { "announcement.sms": handlers["announcement.sms"]! } });
      expect(outcome).toBe("dead");
      expect(fake.sent).toHaveLength(0);
      expect(await owner(`SELECT 1 FROM sms_messages WHERE source_id = $1`, [id])).toHaveLength(0);
      expect(await owner(`SELECT 1 FROM communications_announcement_deliveries WHERE tenant_id = $1`, [B()])).toHaveLength(0);
    });

    it("a payload that is not an announcement id is refused for good", async () => {
      const bad = randomUUID();
      await owner(`INSERT INTO jobs (tenant_id, job_type, payload, idempotency_key, run_after) VALUES ($1, 'announcement.sms', $2::jsonb, $3, now() - interval '1 second')`, [A(), JSON.stringify({ announcementId: "nope" }), bad]);
      expect(await runJob(randomUUID(), bad)).toBe("dead");
      expect(fake.sent).toHaveLength(0);
    });
  });

  // ------------------------------------------------------------------------------------------------- the composer's count
  describe("reach (the composer's 'texts N phones')", () => {
    const REACH_PATH = "/v1/tenants/{tenantId}/communications/announcements/reach";
    const readReach = async (token = admin, tenant = A()): Promise<Json> => {
      const r = await call("GET", `/v1/tenants/${tenant}/communications/announcements/reach`, token, undefined, tenant);
      expect(r.statusCode, r.body).toBe(200);
      const schema = responseSchema(spec, "GET", REACH_PATH, 200);
      const errs = validate(spec, schema, r.json());
      expect(errs, errs.join("; ")).toEqual([]);
      return r.json().reach as Json;
    };

    it("counts distinct phones by the same rules as the job, and leaves the account counts alone", async () => {
      const reach = await readReach();
      expect(reach.sms.whole_school).toBe(5);
      const byClass = Object.fromEntries(reach.sms.classes.map((c: Json) => [c.class_id, c.phones]));
      expect(byClass).toEqual({ [cls.g2a]: 1, [cls.g2b]: 2, [cls.f3]: 1, [cls.old]: 1 });
      const byLevel = Object.fromEntries(reach.sms.form_levels.map((f: Json) => [f.form_level, f.phones]));
      expect(byLevel).toEqual({ 2: 2, 3: 1 });
      // the existing fields are still there
      expect(Object.keys(reach).sort()).toEqual(["classes", "everyone", "form_levels", "roles", "sms"]);
      expect(reach.classes.length).toBeGreaterThanOrEqual(4);
    });

    it("equals the number of phones the job texts, for every audience", async () => {
      const reach = await readReach();
      const cases: [Json, number][] = [
        [{ kind: "whole_school" }, reach.sms.whole_school],
        [{ kind: "class", class_id: cls.g2a }, reach.sms.classes.find((c: Json) => c.class_id === cls.g2a).phones],
        [{ kind: "class", class_id: cls.g2b }, reach.sms.classes.find((c: Json) => c.class_id === cls.g2b).phones],
        [{ kind: "form_level", form_level: 2 }, reach.sms.form_levels.find((f: Json) => f.form_level === 2).phones],
        [{ kind: "form_level", form_level: 3 }, reach.sms.form_levels.find((f: Json) => f.form_level === 3).phones],
      ];
      for (const [audience, expected] of cases) {
        fake.sent = [];
        const id = await publish(audience);
        await runJob(id);
        expect(new Set(fake.tos()).size, JSON.stringify(audience)).toBe(expected);
        expect((await deliveries(id)).find((d) => d.channel === "sms")!.detail.phones, JSON.stringify(audience)).toBe(expected);
      }
    });

    it("is the school's own: school B sees only its own phones, and a teacher may not ask", async () => {
      const reachB = await ctx.app.inject({ method: "GET", url: `/v1/tenants/${B()}/communications/announcements/reach`, headers: { authorization: `Bearer ${admin}`, "x-tenant-id": B() } });
      expect(reachB.statusCode).toBe(403); // an administrator of school A has no rights at school B
      expect((await call("GET", `/v1/tenants/${A()}/communications/announcements/reach`, teacher)).statusCode).toBe(403);
      // the definer function refuses to run without a school and a person
      await expect(ctx.pool.query(`SELECT public.communications_announcement_sms_reach()`)).rejects.toMatchObject({ code: "42501" });
      // and it counts only the school the transaction is set to
      const client = await ctx.runtimePool.connect();
      try {
        await client.query("BEGIN");
        await client.query(`SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)`, [B(), ctx.ids.adminA]);
        const r = await client.query(`SELECT public.communications_announcement_sms_reach() AS sms`);
        expect(r.rows[0].sms.whole_school).toBe(1);
        expect(r.rows[0].sms.classes).toEqual([]);
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
    });
  });

  // ------------------------------------------------------------------------------------------------- units
  describe("rules in code", () => {
    it("the SQL phone normaliser and the TypeScript one agree", async () => {
      const inputs = ["0712345678", "0112345678", "712345678", "112345678", "254712345678", "+254 712 345 678", "00254712345678", "0722-123-456", "(0733) 123456", "0812345678", "071234567", "25471234567", "2547123456789", "abc", "", "   ", "+1 415 555 2671", "254112345678", "0100000000"];
      for (const raw of inputs) {
        const r = await owner(`SELECT public.sms_normalise_kenya_phone($1) AS p`, [raw]);
        expect(r[0].p, JSON.stringify(raw)).toBe(normaliseKenyaPhone(raw));
      }
      expect((await owner(`SELECT public.sms_normalise_kenya_phone(NULL) AS p`))[0].p).toBeNull();
    });

    it("audience scopes follow the in-app rules", () => {
      expect(smsScopeForAudience({ kind: "whole_school" })).toEqual({ kind: "all" });
      expect(smsScopeForAudience({ kind: "role", role: "parent" })).toEqual({ kind: "all" });
      expect(smsScopeForAudience({ kind: "roles", roles: ["teacher", "parent"] })).toEqual({ kind: "all" });
      expect(smsScopeForAudience({ kind: "role", role: "teacher" })).toEqual({ kind: "none" });
      expect(smsScopeForAudience({ kind: "user", user_id: randomUUID() })).toEqual({ kind: "none" });
      expect(smsScopeForAudience({ kind: "people", profile_ids: [randomUUID()] })).toEqual({ kind: "none" });
      expect(smsScopeForAudience({ kind: "class", class_id: "not-a-uuid" })).toEqual({ kind: "none" });
      expect(smsScopeForAudience({ kind: "form_level", form_level: "2" })).toEqual({ kind: "none" });
      expect(smsScopeForAudience({ kind: "form_level", form_level: 2 })).toEqual({ kind: "form_level", formLevel: 2 });
      expect(smsScopeForAudience(null)).toEqual({ kind: "none" });
    });

    it("the text is 'Subject. Body', without a doubled full stop", () => {
      expect(announcementSmsText("Trip", "Bring lunch")).toBe("Trip. Bring lunch");
      expect(announcementSmsText("Trip!", "Bring lunch")).toBe("Trip! Bring lunch");
      expect(announcementSmsText("  Trip  ", "  Bring lunch ")).toBe("Trip. Bring lunch");
    });

    it("one item per distinct phone, a stable key per phone", () => {
      const id = randomUUID();
      const { items, phones } = buildAnnouncementSmsItems(id, "t", [
        { guardianId: "g1", phone: "0700000001" },
        { guardianId: "g2", phone: "+254 700 000 001" },
        { guardianId: "g3", phone: "0700000002" },
        { guardianId: "g4", phone: "x" },
      ]);
      expect(phones).toBe(2);
      expect(items.map((i) => i.dedupeKey)).toEqual([`announcement:${id}:254700000001`, `announcement:${id}:254700000002`, `announcement:${id}:guardian:g4`]);
    });
  });

  // ------------------------------------------------------------------------------------------------- a big school (last: it adds guardians)
  describe("a large audience", () => {
    it("is texted in chunks, each phone once", async () => {
      const total = ANNOUNCEMENT_SMS_CHUNK * 2 + 30;
      await owner(`UPDATE sms_settings SET monthly_limit = 5000 WHERE tenant_id = $1`, [A()]);
      const bigClass = await klass("Big Class", 6, year);
      await owner(
        `WITH l AS (
           INSERT INTO learners (tenant_id, admission_no, full_name, gender)
           SELECT $1, 'BIG' || n, 'Big ' || n, 'female' FROM generate_series(1, $3::int) n RETURNING id, admission_no
         ), m AS (
           INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id) SELECT $1, id, $2, $4 FROM l
         ), gu AS (
           INSERT INTO guardians (tenant_id, full_name, phone)
           SELECT $1, 'Big guardian ' || n, '2547' || lpad((10000000 + n)::text, 8, '0') FROM generate_series(1, $3::int) n RETURNING id, full_name
         )
         INSERT INTO guardian_links (tenant_id, guardian_id, learner_id, relationship)
         SELECT $1, gu.id, l.id, 'mother'
           FROM gu JOIN l ON substring(gu.full_name from 14) = substring(l.admission_no from 4)`,
        [A(), bigClass, total, year],
      );
      const id = await publish({ kind: "class", class_id: bigClass });
      expect(await runJob(id)).toBe("succeeded");
      expect(fake.sent).toHaveLength(total);
      expect(new Set(fake.tos()).size).toBe(total);
      expect(fake.bulkCalls).toBe(3); // 500 + 500 + 30
      const row = (await deliveries(id)).find((d) => d.channel === "sms")!;
      expect(row.status).toBe("sent");
      expect(row.detail).toMatchObject({ sent: total, phones: total, refused_limit: 0, failed: 0 });
      // the composer's count stays quick on a school whose tables have never been analysed (migration 200 forces hash joins)
      const started = Date.now();
      const reach = await call("GET", `/v1/tenants/${A()}/communications/announcements/reach`, admin);
      expect(reach.statusCode, reach.body).toBe(200);
      expect(reach.json().reach.sms.classes.find((c: Json) => c.class_id === bigClass).phones).toBe(total);
      expect(Date.now() - started).toBeLessThan(5_000);
    }, 120_000);
  });
});

