import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withSystemTenantTransaction } from "../src/db/systemTenantTransaction.js";
import {
  NotConfiguredSmsProvider,
  reserveSms,
  sendSms,
  setSmsProviderForTesting,
  smsStatus,
  type SmsItem,
  type SmsProvider,
  type SmsProviderMessage,
  type SmsProviderResult,
  type TenantRunner,
} from "../src/modules/sms/index.js";
import { createTestApp } from "./support.js";
import { enableWorkerLogin, PASSWORD, resetWorkerLogin } from "./support/financeHarness.js";

/**
 * Text messages (docs/SMS.md, migration 199) through the real figbloom_app and figbloom_worker logins and a FAKE Celcom: nothing here ever
 * calls the real API, and every number is a 2547000000xx test number. The invariants:
 *   - a school never goes over its monthly limit (even with two senders at once); failed, refused, invalid and unconfigured texts do not count;
 *   - the log is the school's own, masked, and a school can neither read another's nor change its own limit;
 *   - the platform changes a limit only as a recently signed-in super administrator, and the change is audited (ids and counts only);
 *   - the fee invoice's SMS channel goes through the same service.
 */
type Json = any;

class FakeSms implements SmsProvider {
  configured = true;
  sent: SmsProviderMessage[] = [];
  bulkCalls = 0;
  singleCalls = 0;
  failTo = new Set<string>();
  balanceValue: number | null = 4321;
  private result(m: SmsProviderMessage): SmsProviderResult {
    this.sent.push(m);
    if (this.failTo.has(m.to)) return { clientId: m.clientId, ok: false, providerMessageId: null, errorCode: "low_credit", retryable: false };
    return { clientId: m.clientId, ok: true, providerMessageId: `fake-${this.sent.length}`, errorCode: null, retryable: false };
  }
  async send(m: SmsProviderMessage) {
    this.singleCalls++;
    return this.result(m);
  }
  async sendBulk(ms: SmsProviderMessage[]) {
    this.bulkCalls++;
    // out of order on purpose: results are matched by clientId
    return ms.map((m) => this.result(m)).reverse();
  }
  async balance(): Promise<number | null> {
    return this.balanceValue;
  }
}

describe("text messages (SMS)", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let workerPool: Awaited<ReturnType<typeof enableWorkerLogin>>;
  let fake: FakeSms;
  let admin: string;
  let teacher: string;
  let su: string;
  const A = () => ctx.ids.tenantA;
  const B = () => ctx.ids.tenantB;
  const owner = async (sql: string, p: unknown[] = []) => (await ctx.pool.query(sql, p)).rows as Json[];
  const runnerFor = (pool: pg.Pool, tenant: string, userId: string | null = null): TenantRunner => (fn) => withSystemTenantTransaction(pool, { tenantId: tenant, userId }, fn);
  const appRunner = (tenant = A()) => runnerFor(ctx.runtimePool, tenant);
  const phone = (n: number) => `2547000000${String(n).padStart(2, "0")}`;
  const item = (n: number, extra: Partial<SmsItem> = {}): SmsItem => ({ purpose: "announcement", phone: phone(n), text: `Notice ${n}`, ...extra });
  const setLimit = (tenant: string, limit: number) => owner(`UPDATE sms_settings SET monthly_limit = $2 WHERE tenant_id = $1`, [tenant, limit]);
  const clearLog = async () => {
    // the API roles never delete; the migrator does, between cases
    await owner(`DELETE FROM sms_messages`);
    await owner(`DELETE FROM security_audit_events WHERE event_type IN ('platform.sms.limit_updated', 'finance.invoice.sent')`).catch(() => undefined);
  };
  const rows = (tenant = A()) => owner(`SELECT * FROM sms_messages WHERE tenant_id = $1 ORDER BY created_at, id`, [tenant]);
  const login = async (payload: Json) => {
    const r = await ctx.app.inject({ method: "POST", url: payload.email ? "/v1/auth/login/email" : "/v1/auth/login/login-id", payload });
    expect(r.statusCode, r.body).toBe(200);
    return r.json().token as string;
  };
  const call = (method: "GET" | "POST" | "PUT", url: string, token: string, payload?: unknown, tenant = A()) =>
    ctx.app.inject({ method, url, headers: { authorization: `Bearer ${token}`, "x-tenant-id": tenant }, ...(payload === undefined ? {} : { payload: payload as Json }) });
  const platformGet = (token: string | null, query = "") =>
    ctx.app.inject({ method: "GET", url: `/v1/platform/sms${query}`, headers: token ? { authorization: `Bearer ${token}` } : {} });

  beforeAll(async () => {
    ctx = await createTestApp();
    workerPool = await enableWorkerLogin(ctx.pool, ctx.runtimeUrl);
    admin = await login({ email: "admin-a@example.com", password: PASSWORD });
    teacher = await login({ tenantId: A(), loginId: "TC-0001", password: PASSWORD });
    su = await login({ email: "super@example.com", password: PASSWORD });
  }, 120_000);
  afterAll(async () => {
    setSmsProviderForTesting(null);
    await workerPool?.end();
    await resetWorkerLogin(ctx.pool);
    await ctx.app.close();
    await ctx.runtimePool.end();
    await ctx.pool.end();
  });
  beforeEach(async () => {
    fake = new FakeSms();
    setSmsProviderForTesting(fake);
    await clearLog();
    await setLimit(A(), 1000);
    await setLimit(B(), 1000);
  });

  describe("limit and counting", () => {
    it("every school has a settings row, and the default limit is 1000", async () => {
      const r = await owner(`SELECT tenant_id, monthly_limit FROM sms_settings WHERE tenant_id = ANY($1::uuid[])`, [[A(), B()]]);
      expect(r).toHaveLength(2);
      const t = (await owner(`INSERT INTO tenants (id, organization_id, name, slug, status) VALUES ($1, $2, 'Fresh School', $3, 'active') RETURNING id`, [randomUUID(), ctx.ids.orgA, `fresh-${randomUUID().slice(0, 8)}`]))[0];
      expect((await owner(`SELECT monthly_limit FROM sms_settings WHERE tenant_id = $1`, [t.id]))[0].monthly_limit).toBe(1000);
      // a school with no row at all is treated as having 1000
      await owner(`DELETE FROM sms_settings WHERE tenant_id = $1`, [t.id]);
      const status = await runnerFor(ctx.runtimePool, t.id)((tx) => smsStatus(tx, t.id, fake));
      expect(status).toEqual({ configured: true, monthly_limit: 1000, used_this_month: 0, remaining: 1000, account: "figbloom", provider: "celcom", sender_id: null, limit_applies: true });
      await owner(`DELETE FROM tenants WHERE id = $1`, [t.id]);
    });

    it("limit 0 refuses every text, logs it, and calls nobody", async () => {
      await setLimit(A(), 0);
      const res = await sendSms(appRunner(), [item(1), item(2)]);
      expect(res.counts.refused_limit).toBe(2);
      expect(res.counts.sent).toBe(0);
      expect(fake.sent).toHaveLength(0);
      const log = await rows();
      expect(log.map((r) => r.status)).toEqual(["refused_limit", "refused_limit"]);
      expect(log.every((r) => r.error_code === "monthly_limit" && r.sent_at === null)).toBe(true);
      expect((await appRunner()((tx) => smsStatus(tx, A(), fake))).used_this_month).toBe(0);
    });

    it("stops exactly at the limit: the texts that fit are sent, the rest are refused", async () => {
      await setLimit(A(), 3);
      const res = await sendSms(appRunner(), [item(1), item(2), item(3), item(4), item(5)]);
      expect(res.outcomes.map((o) => o.status)).toEqual(["sent", "sent", "sent", "refused_limit", "refused_limit"]);
      expect(fake.sent).toHaveLength(3);
      expect(new Set(fake.sent.map((m) => m.to))).toEqual(new Set([phone(1), phone(2), phone(3)]));
      expect(await appRunner()((tx) => smsStatus(tx, A(), fake))).toEqual({ configured: true, monthly_limit: 3, used_this_month: 3, remaining: 0, account: "figbloom", provider: "celcom", sender_id: null, limit_applies: true });
      // a later call in the same month is refused outright
      expect((await sendSms(appRunner(), [item(6)])).counts.refused_limit).toBe(1);
    });

    it("two senders at once cannot go over the limit", async () => {
      await setLimit(A(), 5);
      const [one, two] = await Promise.all([sendSms(appRunner(), [item(1), item(2), item(3)]), sendSms(appRunner(), [item(4), item(5), item(6)])]);
      expect(one.counts.sent + two.counts.sent).toBe(5);
      expect(one.counts.refused_limit + two.counts.refused_limit).toBe(1);
      expect(fake.sent).toHaveLength(5);
      const used = await owner(`SELECT COALESCE(sum(segments), 0)::int AS n FROM sms_messages WHERE tenant_id = $1 AND status IN ('queued', 'sent')`, [A()]);
      expect(used[0].n).toBe(5);
    });

    it("a long text counts every segment it takes", async () => {
      await setLimit(A(), 3);
      const res = await sendSms(appRunner(), [item(1, { text: "x".repeat(200), prefixSchool: false }), item(2, { text: "y".repeat(200), prefixSchool: false })]);
      expect(res.outcomes.map((o) => [o.status, o.segments])).toEqual([["sent", 2], ["refused_limit", 2]]);
      expect((await appRunner()((tx) => smsStatus(tx, A(), fake))).used_this_month).toBe(2);
      // never more than 3 segments, cut with ...
      await setLimit(A(), 100);
      const huge = await sendSms(appRunner(), [item(3, { text: "word ".repeat(300), prefixSchool: false })]);
      expect(huge.outcomes[0]).toMatchObject({ status: "sent", segments: 3 });
      expect(fake.sent.at(-1)!.message.endsWith("...")).toBe(true);
    });

    it("failed, refused, invalid and unconfigured texts do not count", async () => {
      await setLimit(A(), 10);
      fake.failTo.add(phone(2));
      const res = await sendSms(appRunner(), [item(1), item(2), item(3, { phone: "12345" })]);
      expect(res.outcomes.map((o) => o.status)).toEqual(["sent", "failed", "invalid_number"]);
      expect(res.outcomes[1]).toMatchObject({ errorCode: "low_credit", providerMessageId: null });
      expect(res.outcomes[0]!.providerMessageId).toMatch(/^fake-/);
      expect((await appRunner()((tx) => smsStatus(tx, A(), fake))).used_this_month).toBe(1);
      const log = await rows();
      expect(log.map((r) => r.status).sort()).toEqual(["failed", "invalid_number", "sent"]);
      const failed = log.find((r) => r.status === "failed")!;
      expect(failed).toMatchObject({ error_code: "low_credit", provider_message_id: null, sent_at: null });
      expect(log.find((r) => r.status === "sent")!.sent_at).not.toBeNull();

      const off = new NotConfiguredSmsProvider();
      setSmsProviderForTesting(off);
      const none = await sendSms(appRunner(), [item(4)]);
      expect(none.outcomes[0]).toMatchObject({ status: "not_configured", errorCode: "not_configured" });
      expect(fake.sent).toHaveLength(2);
      expect(await appRunner()((tx) => smsStatus(tx, A(), off))).toMatchObject({ configured: false, used_this_month: 1 });
    });

    it("a number Celcom cannot use is invalid_number and never sent; every Kenyan form is accepted", async () => {
      const res = await sendSms(appRunner(), [item(1, { phone: "+254 700 000 011" }), item(2, { phone: "0700000012" }), item(3, { phone: "700000013" }), item(4, { phone: null }), item(5, { phone: "+1 415 555 0100" })]);
      expect(res.outcomes.map((o) => o.status)).toEqual(["sent", "sent", "sent", "invalid_number", "invalid_number"]);
      expect(new Set(fake.sent.map((m) => m.to))).toEqual(new Set(["254700000011", "254700000012", "254700000013"]));
      expect((await rows()).map((r) => r.phone).sort()).toEqual(["+1 415 555 0100", "-", "254700000011", "254700000012", "254700000013"]);
    });

    it("the school's name starts every text", async () => {
      await sendSms(appRunner(), [item(1)]);
      const name = (await owner(`SELECT name FROM tenants WHERE id = $1`, [A()]))[0].name as string;
      expect(fake.sent[0]!.message).toBe(`${name}: Notice 1`);
      expect((await rows())[0].body).toBe(`${name}: Notice 1`);
    });
  });

  describe("dedupe and invitation bodies", () => {
    it("one text per dedupe key: a repeat in the same call or a later one is a duplicate with no row and no send", async () => {
      const first = await sendSms(appRunner(), [item(1, { dedupeKey: "k1" }), item(2, { dedupeKey: "k1" }), item(3, { dedupeKey: "k2" }), item(4)]);
      expect(first.outcomes.map((o) => o.status)).toEqual(["sent", "duplicate", "sent", "sent"]);
      expect(first.outcomes[1]!.messageId).toBeNull();
      const again = await sendSms(appRunner(), [item(1, { dedupeKey: "k1" }), item(9, { dedupeKey: "k3" })]);
      expect(again.outcomes.map((o) => o.status)).toEqual(["duplicate", "sent"]);
      expect(fake.sent).toHaveLength(4);
      expect((await rows()).filter((r) => r.dedupe_key !== null)).toHaveLength(3);
      // a duplicate does not use up the limit: 4 used, limit 5, so one more fits
      await setLimit(A(), 5 + 1);
      const edge = await sendSms(appRunner(), [item(1, { dedupeKey: "k1" }), item(22), item(23), item(24)]);
      expect(edge.outcomes.map((o) => o.status)).toEqual(["duplicate", "sent", "sent", "refused_limit"]);
      // the same key in another school is a different text
      expect((await sendSms(appRunner(B()), [item(1, { dedupeKey: "k1" })])).outcomes[0]!.status).toBe("sent");
    });

    it("an invitation is sent with its link but stored with [link]: the token never reaches the log", async () => {
      const token = "tok_SECRET_0123456789abcdef";
      const link = `https://app.example.test/accept-invite?token=${token}`;
      await sendSms(appRunner(), [{ purpose: "invitation", phone: phone(5), text: `Open ${link} to sign in.`, logBody: "Open [link] to sign in." }]);
      expect(fake.sent[0]!.message).toContain(token);
      const log = await rows();
      expect(log[0].body).toContain("Open [link] to sign in.");
      expect(JSON.stringify(log)).not.toContain(token);
    });
  });

  describe("who sees and changes what", () => {
    it("a school reads only its own log, masked, and cannot change a limit, delete or edit a finished text", async () => {
      await sendSms(appRunner(), [item(1, { sourceId: randomUUID() }), item(2)]);
      await sendSms(appRunner(B()), [item(3, { text: "Only school B" })]);
      // tenant isolation through the real app login
      expect(await appRunner(B())((tx) => tx.query(`SELECT id FROM sms_messages`).then((r) => r.rowCount))).toBe(1);
      expect(await appRunner(A())((tx) => tx.query(`SELECT id FROM sms_messages`).then((r) => r.rowCount))).toBe(2);
      expect(await appRunner(B())((tx) => tx.query(`SELECT tenant_id FROM sms_settings`).then((r) => r.rows.map((x) => x.tenant_id)))).toEqual([B()]);
      // the HTTP log
      const res = await call("GET", `/v1/tenants/${A()}/sms/messages`, admin);
      expect(res.statusCode, res.body).toBe(200);
      const body = res.json();
      expect(body.messages).toHaveLength(2);
      for (const m of body.messages) {
        expect(m.phone_masked).toMatch(/^\*{9}\d{3}$/);
        expect(m).toMatchObject({ purpose: "announcement", status: "sent", segments: 1 });
      }
      expect(body.messages.map((m: Json) => m.phone_masked.slice(-3)).sort()).toEqual(["001", "002"]);
      expect(JSON.stringify(body)).not.toContain("2547000000");
      expect(JSON.stringify(body)).not.toContain("Only school B");
      // a super administrator reading school B sees B's one text only
      const b = await call("GET", `/v1/tenants/${B()}/sms/messages`, su, undefined, B());
      expect(b.statusCode, b.body).toBe(200);
      expect(b.json().messages).toHaveLength(1);
      expect(b.json().messages[0].phone_masked.slice(-3)).toBe("003");

      const denied = async (sql: string) => {
        await expect(appRunner()((tx) => tx.query(sql))).rejects.toMatchObject({ code: expect.stringMatching(/^(42501|23514)$/) });
      };
      await denied(`UPDATE sms_settings SET monthly_limit = 999999 WHERE tenant_id = '${A()}'`);
      await denied(`INSERT INTO sms_settings (tenant_id, monthly_limit) VALUES ('${randomUUID()}', 5)`);
      await denied(`DELETE FROM sms_messages`);
      await denied(`DELETE FROM sms_settings`);
      await denied(`UPDATE sms_messages SET body = 'changed'`);
      await denied(`UPDATE sms_messages SET segments = 1, phone = '1'`);
      // a text that is already sent cannot be turned into failed to free up the limit
      await denied(`UPDATE sms_messages SET status = 'failed' WHERE status = 'sent'`);
      // and one school cannot write another's rows
      await expect(
        appRunner(A())((tx) => tx.query(`INSERT INTO sms_messages (tenant_id, purpose, phone, body, segments, status) VALUES ($1, 'announcement', '254700000099', 'x', 1, 'queued')`, [B()])),
      ).rejects.toMatchObject({ code: "42501" });
      expect(await rows(A())).toHaveLength(2);
    });

    it("the status needs a permission to send texts; the log needs the school administrator", async () => {
      const ok = await call("GET", `/v1/tenants/${A()}/sms`, admin);
      expect(ok.statusCode, ok.body).toBe(200);
      expect(ok.json()).toEqual({ configured: true, monthly_limit: 1000, used_this_month: 0, remaining: 1000, account: "figbloom", provider: "celcom", sender_id: null, limit_applies: true });
      setSmsProviderForTesting(new NotConfiguredSmsProvider());
      expect((await call("GET", `/v1/tenants/${A()}/sms`, admin)).json().configured).toBe(false);
      setSmsProviderForTesting(fake);
      expect((await call("GET", `/v1/tenants/${A()}/sms`, teacher)).statusCode).toBe(403);
      expect((await call("GET", `/v1/tenants/${A()}/sms/messages`, teacher)).statusCode).toBe(403);
      expect((await call("GET", `/v1/tenants/${A()}/sms/messages?purpose=nonsense`, admin)).statusCode).toBe(400);
      expect((await ctx.app.inject({ method: "GET", url: `/v1/tenants/${A()}/sms` })).statusCode).toBe(401);
    });

    it("the log pages newest first with a cursor, and filters by purpose", async () => {
      for (let i = 1; i <= 5; i++) await sendSms(appRunner(), [item(i, { purpose: i % 2 ? "announcement" : "invoice" })]);
      const seen: string[] = [];
      let cursor: string | null = null;
      for (let guard = 0; guard < 5; guard++) {
        const res = await call("GET", `/v1/tenants/${A()}/sms/messages?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, admin);
        expect(res.statusCode, res.body).toBe(200);
        seen.push(...res.json().messages.map((m: Json) => m.phone_masked.slice(-3)));
        cursor = res.json().page.next_cursor;
        if (!cursor) break;
      }
      expect(seen).toEqual(["005", "004", "003", "002", "001"]);
      const inv = await call("GET", `/v1/tenants/${A()}/sms/messages?purpose=invoice`, admin);
      expect(inv.json().messages.map((m: Json) => m.purpose)).toEqual(["invoice", "invoice"]);
      // a cursor from one filter is refused under another
      const first = await call("GET", `/v1/tenants/${A()}/sms/messages?limit=1`, admin);
      expect((await call("GET", `/v1/tenants/${A()}/sms/messages?limit=1&purpose=invoice&cursor=${encodeURIComponent(first.json().page.next_cursor)}`, admin)).statusCode).toBe(400);
    });
  });

  describe("the worker", () => {
    it("reserves and records under its own tenant only", async () => {
      const w = (tenant: string) => runnerFor(workerPool, tenant);
      const res = await sendSms(w(A()), [item(1), item(2)], { createdBy: null });
      expect(res.counts.sent).toBe(2);
      expect((await rows()).map((r) => r.status)).toEqual(["sent", "sent"]);
      // the worker's view is its tenant's rows, and nobody else's
      expect(await w(A())((tx) => tx.query(`SELECT 1 FROM sms_messages`).then((r) => r.rowCount))).toBe(2);
      expect(await w(B())((tx) => tx.query(`SELECT 1 FROM sms_messages`).then((r) => r.rowCount))).toBe(0);
      const name = (await owner(`SELECT name FROM tenants WHERE id = $1`, [A()]))[0].name;
      expect(await w(A())((tx) => tx.query(`SELECT public.sms_tenant_display_name() AS n`).then((r) => r.rows[0]!.n))).toBe(name);
      // it cannot reserve into another tenant, change a limit, or delete
      await expect(w(A())((tx) => tx.query(`INSERT INTO sms_messages (tenant_id, purpose, phone, body, segments, status) VALUES ($1, 'invoice', '254700000098', 'x', 1, 'queued')`, [B()]))).rejects.toMatchObject({ code: "42501" });
      await expect(w(A())((tx) => tx.query(`UPDATE sms_settings SET monthly_limit = 1`))).rejects.toMatchObject({ code: "42501" });
      await expect(w(A())((tx) => tx.query(`DELETE FROM sms_messages`))).rejects.toMatchObject({ code: "42501" });
      // the limit binds the worker like anyone else
      await setLimit(A(), 2);
      expect((await sendSms(w(A()), [item(3)])).counts.refused_limit).toBe(1);
    });

    it("the new job types are allowed and every earlier one is kept", async () => {
      const def = (await owner(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'jobs_type_chk'`))[0].d as string;
      for (const t of ["mpesa.stk_settle", "announcement.push", "notification.dispatch", "export.generate", "announcement.sms", "attendance.absence_notice"]) expect(def, t).toContain(`'${t}'`);
      expect(def).not.toContain("absence_sms");
    });

    it("reserve and deliver are separate steps: the rows are queued (and counted) before Celcom is called", async () => {
      const run = appRunner();
      const reservation = await run((tx) => reserveSms(tx, [item(1), item(2)], { provider: fake }));
      expect(reservation.items.map((i) => i.status)).toEqual(["queued", "queued"]);
      expect(fake.sent).toHaveLength(0);
      expect((await run((tx) => smsStatus(tx, A(), fake))).used_this_month).toBe(2);
      expect((await rows()).map((r) => r.status)).toEqual(["queued", "queued"]);
    });
  });

  describe("platform", () => {
    const reauth = () => ctx.pool.query(`UPDATE sessions SET reauthenticated_at = now()`);
    const stale = () => ctx.pool.query(`UPDATE sessions SET reauthenticated_at = NULL, created_at = created_at - interval '1 hour', expires_at = expires_at - interval '1 hour'`);

    it("lists every school's limit and usage with the Celcom balance, for the super administrator only", async () => {
      await setLimit(B(), 40);
      await sendSms(appRunner(), [item(1), item(2)]);
      await sendSms(appRunner(B()), [item(3)]);
      const res = await platformGet(su, "?limit=100");
      expect(res.statusCode, res.body).toBe(200);
      const body = res.json();
      expect(body).toMatchObject({ configured: true, balance: 4321 });
      const a = body.schools.find((s: Json) => s.school_id === A());
      const b = body.schools.find((s: Json) => s.school_id === B());
      expect(a).toMatchObject({ monthly_limit: 1000, used_this_month: 2 });
      expect(b).toMatchObject({ monthly_limit: 40, used_this_month: 1 });
      expect(typeof a.name).toBe("string");
      // an unreadable balance is null, never an error
      fake.balanceValue = null;
      expect((await platformGet(su)).json().balance).toBeNull();
      fake.balance = async () => {
        throw new Error("boom");
      };
      expect((await platformGet(su)).json().balance).toBeNull();
      setSmsProviderForTesting(new NotConfiguredSmsProvider());
      expect((await platformGet(su)).json()).toMatchObject({ configured: false, balance: null });
      for (const token of [admin, teacher]) expect((await platformGet(token)).statusCode).toBe(403);
      expect((await platformGet(null)).statusCode).toBe(401);
      // paging by school
      const page1 = await platformGet(su, "?limit=1");
      expect(page1.json().schools).toHaveLength(1);
      expect(page1.json().page.next_cursor).toBeTruthy();
    });

    it("changes a limit only for a recently signed-in super administrator, and audits it (ids and counts only)", async () => {
      const put = (token: string, school: string, body: unknown) =>
        ctx.app.inject({ method: "PUT", url: `/v1/platform/schools/${school}/sms-limit`, headers: { authorization: `Bearer ${token}` }, payload: body as Json });
      await sendSms(appRunner(), [item(1, { text: "SECRET-BODY-TEXT" })]);
      await stale();
      const old = await put(su, A(), { monthly_limit: 50 });
      expect(old.statusCode).toBe(403);
      expect(old.json().error.code).toBe("reauth_required");
      await reauth();
      // school staff are refused, whatever their sign-in
      for (const token of [admin, teacher]) expect((await put(token, A(), { monthly_limit: 50 })).statusCode).toBe(403);
      expect((await put(su, A(), { monthly_limit: -1 })).statusCode).toBe(400);
      expect((await put(su, A(), { monthly_limit: 1.5 })).statusCode).toBe(400);
      expect((await put(su, A(), { monthly_limit: 10_000_001 })).statusCode).toBe(400);
      expect((await put(su, A(), { monthly_limit: 5, extra: 1 })).statusCode).toBe(400);
      expect((await put(su, randomUUID(), { monthly_limit: 5 })).statusCode).toBe(404);
      expect((await owner(`SELECT monthly_limit FROM sms_settings WHERE tenant_id = $1`, [A()]))[0].monthly_limit).toBe(1000);

      const ok = await put(su, A(), { monthly_limit: 50 });
      expect(ok.statusCode, ok.body).toBe(200);
      expect(ok.json()).toEqual({ changed: true, monthly_limit: 50 });
      expect((await owner(`SELECT monthly_limit, limit_updated_by FROM sms_settings WHERE tenant_id = $1`, [A()]))[0]).toMatchObject({ monthly_limit: 50, limit_updated_by: ctx.ids.superAdmin });
      expect((await call("GET", `/v1/tenants/${A()}/sms`, admin)).json()).toMatchObject({ monthly_limit: 50, used_this_month: 1, remaining: 49 });
      expect((await put(su, A(), { monthly_limit: 50 })).json()).toEqual({ changed: false, monthly_limit: 50 });
      const audit = await owner(`SELECT actor_user_id, tenant_id, detail FROM security_audit_events WHERE event_type = 'platform.sms.limit_updated'`);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ actor_user_id: ctx.ids.superAdmin, detail: { tenantId: A(), previousLimit: 1000, monthlyLimit: 50 } });
      expect(JSON.stringify(audit)).not.toMatch(/SECRET-BODY-TEXT|2547000000/);
      // 0 stops the school
      expect((await put(su, A(), { monthly_limit: 0 })).json().changed).toBe(true);
      expect((await sendSms(appRunner(), [item(2)])).counts.refused_limit).toBe(1);
    });
  });

  describe("fee invoices", () => {
    const tag = randomUUID().slice(0, 6);
    async function newTerm(label: string): Promise<string> {
      const year = (await owner(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, $2, '2020-01-01', '2035-12-31') RETURNING id`, [A(), `${label}Y${tag}`]))[0].id as string;
      const t = (await owner(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, 1, $3, '2020-01-01', '2035-12-31') RETURNING id`, [A(), year, `${label}T${tag}`]))[0].id as string;
      await owner(`INSERT INTO finance_fee_items (tenant_id, term_id, name, amount_minor) VALUES ($1, $2, 'Seed', 1000000)`, [A(), t]);
      return t;
    }
    async function invoiceFor(termId: string, n: number, guardianPhone: string | null): Promise<string> {
      const learner = (await owner(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`, [A(), `SM${tag}${n}`, `Sms Learner ${n}`]))[0].id as string;
      const g = (await owner(`INSERT INTO guardians (tenant_id, full_name, phone) VALUES ($1, $2, $3) RETURNING id`, [A(), `Sms Guardian ${n}`, guardianPhone]))[0].id as string;
      await owner(`INSERT INTO guardian_links (tenant_id, guardian_id, learner_id, relationship, is_primary_payer) VALUES ($1, $2, $3, 'mother', true)`, [A(), g, learner]);
      const invoice = (await owner(`INSERT INTO finance_invoices (tenant_id, learner_id, term_id, due_on) VALUES ($1, $2, $3, '2035-12-31') RETURNING id`, [A(), learner, termId]))[0].id as string;
      const feeItem = (await owner(`SELECT id FROM finance_fee_items WHERE tenant_id = $1 AND term_id = $2 LIMIT 1`, [A(), termId]))[0].id as string;
      await owner(`INSERT INTO finance_invoice_lines (tenant_id, invoice_id, fee_item_id, name, amount_minor) VALUES ($1, $2, $3, 'Seed', 1000000)`, [A(), invoice, feeItem]);
      return invoice;
    }
    const send = (inv: string) => call("POST", `/v1/tenants/${A()}/finance/invoices/${inv}/send`, admin, { channels: ["sms"] });
    const auditOf = (inv: string) => owner(`SELECT detail FROM security_audit_events WHERE event_type = 'finance.invoice.sent' AND detail->>'invoiceId' = $1 ORDER BY occurred_at DESC`, [inv]);

    it("the SMS channel goes through the service: logged, counted, reported", async () => {
      const inv = await invoiceFor(await newTerm("S1"), 1, "0700000031");
      const res = await send(inv);
      expect(res.statusCode, res.body).toBe(200);
      const out = res.json().delivery.external_outcomes;
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({ channel: "sms", target: "0700000031", status: "sent", provider: "celcom" });
      expect(fake.sent).toHaveLength(1);
      expect(fake.sent[0]).toMatchObject({ to: "254700000031" });
      expect(fake.sent[0]!.message).toContain("Sms Learner 1");
      const log = await rows();
      expect(log).toHaveLength(1);
      expect(log[0]).toMatchObject({ purpose: "invoice", source_id: inv, status: "sent", phone: "254700000031" });
      expect(log[0].guardian_id).not.toBeNull();
      expect((await call("GET", `/v1/tenants/${A()}/sms`, admin)).json().used_this_month).toBe(1);
      expect((await auditOf(inv))[0].detail).toMatchObject({ externalSent: 1, externalRefusedLimit: 0, externalInvalidNumber: 0 });
    });

    it("reports refused_limit, invalid_number and not_configured, and counts them in the audit", async () => {
      const termId = await newTerm("S2");
      const inv = await invoiceFor(termId, 2, "0700000032");
      await setLimit(A(), 0);
      const refused = await send(inv);
      expect(refused.statusCode, refused.body).toBe(200);
      expect(refused.json().delivery.external_outcomes[0]).toMatchObject({ channel: "sms", status: "refused_limit", provider: "not_sent", error: "monthly_limit" });
      expect(fake.sent).toHaveLength(0);
      expect((await rows())[0]).toMatchObject({ status: "refused_limit", purpose: "invoice" });
      const audits = await auditOf(inv);
      expect(audits[0].detail).toMatchObject({ externalSent: 0, externalRefusedLimit: 1 });
      expect(JSON.stringify(audits)).not.toContain("0700000032");

      await setLimit(A(), 1000);
      const bad = await invoiceFor(termId, 3, "not a number");
      expect((await send(bad)).json().delivery.external_outcomes[0]).toMatchObject({ status: "invalid_number", provider: "not_sent" });
      setSmsProviderForTesting(new NotConfiguredSmsProvider());
      expect((await send(inv)).json().delivery.external_outcomes[0]).toMatchObject({ status: "not_configured", provider: "not_configured" });
    });

    it("a term send reserves and sends every text in one batch, and stops at the limit", async () => {
      const termId = await newTerm("S3");
      for (let n = 10; n < 14; n++) await invoiceFor(termId, n, `07000000${n + 30}`);
      await setLimit(A(), 3);
      const res = await call("POST", `/v1/tenants/${A()}/finance/terms/${termId}/invoices/send`, admin, { channels: ["sms"], status_filter: "all" });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().bulk_delivery).toMatchObject({ invoices_processed: 4, external_sent: 3, external_refused_limit: 1, external_failed: 0, external_not_configured: 0, external_invalid_number: 0 });
      // one call to Celcom for the whole run, not one per guardian
      expect(fake.bulkCalls).toBe(1);
      expect(fake.singleCalls).toBe(0);
      expect(fake.sent).toHaveLength(3);
      expect((await rows()).map((r) => r.status).sort()).toEqual(["refused_limit", "sent", "sent", "sent"]);
    });
  });
});
