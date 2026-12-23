import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPool, workerPoolOptions, type AppPool } from "../src/db/pool.js";
import { withIdentityUserScope } from "../src/db/identityAccess.js";
import type { IdentityDb } from "../src/db/sql.js";
import { withSystemTenantTransaction } from "../src/db/systemTenantTransaction.js";
import { setLogSink } from "../src/log.js";
import type { MpesaProvider } from "../src/modules/finance/mpesaProvider.js";
import {
  encryptSmsSecret,
  sendSms,
  setSmsConnectionFetchForTesting,
  setSmsProviderForTesting,
  smsCredentialsConfig,
  smsStatus,
  type SmsItem,
  type SmsProvider,
  type SmsProviderMessage,
  type SmsProviderResult,
  type TenantRunner,
} from "../src/modules/sms/index.js";
import { workerHandlers } from "../src/worker/handlers.js";
import { runCycle } from "../src/worker/runtime.js";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";
import { createTestApp } from "./support.js";
import { enableWorkerLogin, PASSWORD, resetWorkerLogin } from "./support/financeHarness.js";

/**
 * A school's OWN SMS account (migration 211, docs/SMS-SCHOOL-ACCOUNTS.md) through the real figbloom_app and figbloom_worker logins, a FAKE
 * Figbloom Celcom and a STUBBED fetch for the school's own provider: nothing here ever calls Celcom or Onfon. The invariants:
 *   - the runtime roles can only READ sms_connections; every write is a super-administrator definer function; a school sees only its row;
 *   - a school with a connected row sends ONLY through it (never through Figbloom's account), and only once a test has succeeded;
 *   - Figbloom's monthly limit does not apply to a school's own account, and only Figbloom's account is counted for the limit and the bill;
 *   - no key and no ciphertext ever appears in a response, an audit event or a log line.
 */
type Json = any;

const KEY = "unit-test-sms-credentials-key-0123456789abcdef";
const API_KEY = "FAKEKEY-ONFON-aaaa1111bbbb2222cccc3333";
const CLIENT_ID = "FAKECLIENT-ONFON-7788";
const SENDER = "KIJANI";

class FakeFigbloomSms implements SmsProvider {
  configured = true;
  sent: SmsProviderMessage[] = [];
  private result(m: SmsProviderMessage): SmsProviderResult {
    this.sent.push(m);
    return { clientId: m.clientId, ok: true, providerMessageId: `fig-${this.sent.length}`, errorCode: null, retryable: false };
  }
  async send(m: SmsProviderMessage) {
    return this.result(m);
  }
  async sendBulk(ms: SmsProviderMessage[]) {
    return ms.map((m) => this.result(m));
  }
  async balance(): Promise<number | null> {
    return 4321;
  }
}

interface StubCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Json;
}
const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const noMpesa = {
  configured: false,
  async stkPush() {
    return { accepted: false, responseCode: "not_configured" };
  },
  async stkQuery() {
    return { done: false };
  },
} as unknown as MpesaProvider;

describe("a school's own SMS account", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let workerLogin: Awaited<ReturnType<typeof enableWorkerLogin>>;
  let workerPool: AppPool;
  let fake: FakeFigbloomSms;
  let admin: string;
  let teacher: string;
  let parent: string;
  let orgAdmin: string;
  let su: string;
  let logs: string[];
  let restoreLog: () => void;
  let calls: StubCall[];
  let handler: (c: StubCall) => Response | Promise<Response>;
  const A = () => ctx.ids.tenantA;
  const B = () => ctx.ids.tenantB;
  const owner = async (sql: string, p: unknown[] = []) => (await ctx.pool.query(sql, p)).rows as Json[];
  const asSuper = <T>(fn: (db: IdentityDb) => Promise<T>) => withIdentityUserScope(ctx.runtimePool, ctx.ids.superAdmin, fn);
  const runnerFor = (pool: pg.Pool, tenant: string): TenantRunner => (fn) => withSystemTenantTransaction(pool, { tenantId: tenant, userId: null }, fn);
  const appRunner = (tenant = A()) => runnerFor(ctx.runtimePool, tenant);
  const phone = (n: number) => `2547000000${String(n).padStart(2, "0")}`;
  const item = (n: number, extra: Partial<SmsItem> = {}): SmsItem => ({ purpose: "announcement", phone: phone(n), text: `Notice ${n}`, ...extra });
  const rows = (tenant = A()) => owner(`SELECT * FROM sms_messages WHERE tenant_id = $1 ORDER BY created_at, id`, [tenant]);
  const login = async (payload: Json) => {
    const r = await ctx.app.inject({ method: "POST", url: payload.email ? "/v1/auth/login/email" : "/v1/auth/login/login-id", payload });
    expect(r.statusCode, r.body).toBe(200);
    return r.json().token as string;
  };
  const reauth = () => ctx.pool.query(`UPDATE sessions SET reauthenticated_at = now()`);
  const stale = () => ctx.pool.query(`UPDATE sessions SET reauthenticated_at = NULL, created_at = created_at - interval '1 hour', expires_at = expires_at - interval '1 hour'`);
  const url = (school: string, tail = "") => `/v1/platform/schools/${school}/sms-connection${tail}`;
  const req = (method: "GET" | "PUT" | "DELETE" | "POST", path: string, token: string | null, payload?: unknown) =>
    ctx.app.inject({ method, url: path, headers: token ? { authorization: `Bearer ${token}` } : {}, ...(payload === undefined ? {} : { payload: payload as Json }) });
  const body = (o: Json = {}) => ({ provider: "onfon", sender_id: SENDER, api_key: API_KEY, account_id: CLIENT_ID, ...o });
  const tenantName = async (tenant = A()) => (await owner(`SELECT name FROM tenants WHERE id = $1`, [tenant]))[0].name as string;

  /** Connect a school's own account straight through the definer functions (as the super administrator); `verify` also records a good test. */
  async function connect(tenant: string, o: { provider?: "celcom" | "onfon"; sender?: string; apiKey?: string; accountId?: string; verify?: boolean } = {}): Promise<string> {
    const cfg = smsCredentialsConfig();
    return asSuper(async (db) => {
      const saved = await db.query<{ v: string }>(`SELECT public.platform_sms_connection_save($1::uuid, $2, $3, $4, $5) AS v`, [
        tenant,
        o.provider ?? "onfon",
        o.sender ?? SENDER,
        encryptSmsSecret(cfg, { tenantId: tenant, field: "api_key" }, o.apiKey ?? API_KEY),
        encryptSmsSecret(cfg, { tenantId: tenant, field: "account_id" }, o.accountId ?? CLIENT_ID),
      ]);
      const version = saved.rows[0]!.v;
      if (o.verify) {
        const t = await db.query<{ t: boolean }>(`SELECT public.platform_sms_connection_tested($1::uuid, $2, 'ok') AS t`, [tenant, version]);
        expect(t.rows[0]!.t).toBe(true);
      }
      return version;
    });
  }
  const getRow = (tenant: string) => asSuper(async (db) => (await db.query<Json>(`SELECT * FROM public.platform_sms_connection_get($1::uuid)`, [tenant])).rows[0] as Json | undefined);
  const stored = (tenant: string) => owner(`SELECT * FROM sms_connections WHERE tenant_id = $1`, [tenant]).then((r) => r[0] as Json | undefined);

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
        applicationName: "figbloom-worker-sms-own-account-test",
      }),
    );
    // routes and the SMS service read the key when they use it (the worker does the same): set it after the app is built
    process.env.MPESA_CREDENTIALS_KEY = KEY;
    logs = [];
    restoreLog = setLogSink((line) => logs.push(line));
    admin = await login({ email: "admin-a@example.com", password: PASSWORD });
    teacher = await login({ tenantId: A(), loginId: "TC-0001", password: PASSWORD });
    parent = await login({ tenantId: A(), loginId: "PT-0001", password: PASSWORD });
    orgAdmin = await login({ email: "orgadmin@example.com", password: PASSWORD });
    su = await login({ email: "super@example.com", password: PASSWORD });
  }, 180_000);
  afterAll(async () => {
    restoreLog?.();
    delete process.env.MPESA_CREDENTIALS_KEY;
    setSmsConnectionFetchForTesting(null);
    setSmsProviderForTesting(null);
    await workerPool?.end().catch(() => undefined);
    await workerLogin?.end().catch(() => undefined);
    await resetWorkerLogin(ctx.pool).catch(() => undefined);
    await ctx.app.close();
    await ctx.runtimePool.end();
    await ctx.pool.end();
  });
  beforeEach(async () => {
    process.env.MPESA_CREDENTIALS_KEY = KEY;
    fake = new FakeFigbloomSms();
    setSmsProviderForTesting(fake);
    calls = [];
    logs.length = 0;
    handler = (c) => {
      if (c.url.includes("/Balance")) return jsonResponse({ ErrorCode: 0, ErrorDescription: "Success", Data: [{ PluginType: "SMS", Credits: "KSh1,234.5600" }] });
      if (c.url.endsWith("/SendBulkSMS")) {
        return jsonResponse({
          ErrorCode: 0,
          ErrorDescription: "Success",
          Data: (c.body.MessageParameters as Json[]).map((m, i) => ({ MessageErrorCode: 0, MessageErrorDescription: "Success", MobileNumber: m.Number, MessageId: `onfon-${i + 1}` })),
        });
      }
      if (c.url.endsWith("/getbalance/")) return jsonResponse({ "respose-code": 200, credit: "55.5" });
      if (c.url.endsWith("/sendsms/")) return jsonResponse({ responses: [{ "respose-code": 200, mobile: c.body.mobile, messageid: "celcom-own-1" }] });
      return jsonResponse({ error: "unexpected" }, 404);
    };
    setSmsConnectionFetchForTesting((async (input: unknown, init?: RequestInit) => {
      const call: StubCall = {
        url: String(input),
        method: init?.method ?? "GET",
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        body: init?.body ? JSON.parse(String(init.body)) : null,
      };
      calls.push(call);
      return handler(call);
    }) as typeof fetch);
    await owner(`DELETE FROM sms_messages`);
    await owner(`DELETE FROM sms_connections`);
    await owner(`UPDATE sms_settings SET monthly_limit = 1000`);
    await reauth();
  });

  // ------------------------------------------------------------------------------------------------- the migration
  describe("migration 211", () => {
    it("the runtime roles can only read sms_connections, and the log gained account and provider", async () => {
      for (const role of ["figbloom_app", "figbloom_worker"]) {
        const p = (await owner(
          `SELECT has_table_privilege($1, 'public.sms_connections', 'SELECT') AS s, has_table_privilege($1, 'public.sms_connections', 'INSERT') AS i,
                  has_table_privilege($1, 'public.sms_connections', 'UPDATE') AS u, has_table_privilege($1, 'public.sms_connections', 'DELETE') AS d,
                  has_table_privilege($1, 'public.sms_connections', 'TRUNCATE') AS t,
                  has_column_privilege($1, 'public.sms_connections', 'api_key_enc', 'UPDATE') AS cu,
                  has_column_privilege($1, 'public.sms_connections', 'api_key_enc', 'INSERT') AS ci`,
          [role],
        ))[0];
        expect(p, role).toEqual({ s: true, i: false, u: false, d: false, t: false, cu: false, ci: false });
      }
      const t = (await owner(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.sms_connections'::regclass`))[0];
      expect(t).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      const cols = await owner(`SELECT column_name, column_default FROM information_schema.columns WHERE table_name = 'sms_messages' AND column_name IN ('account', 'provider') ORDER BY 1`);
      expect(cols.map((c) => c.column_name)).toEqual(["account", "provider"]);
      expect(cols[0].column_default).toContain("figbloom");
    });

    it("a runtime login cannot write the table by hand, and sees only its own school's row (app and worker)", async () => {
      await connect(A());
      await connect(B(), { provider: "celcom", sender: "BLUEHILL" });
      for (const pool of [ctx.runtimePool, workerLogin as pg.Pool]) {
        const seen = await runnerFor(pool, A())((tx) => tx.query<{ tenant_id: string }>(`SELECT tenant_id FROM sms_connections`));
        expect(seen.rows.map((r) => r.tenant_id)).toEqual([A()]);
        const none = await pool.query(`SELECT count(*)::int AS n FROM sms_connections`);
        expect(none.rows[0].n).toBe(0); // no school context: no rows
      }
      for (const sql of [
        `INSERT INTO sms_connections (tenant_id, provider, sender_id, api_key_enc, account_id_enc) VALUES ($1, 'onfon', 'X', 'aaaaaaaaaaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbbbbbbbbbb')`,
        `UPDATE sms_connections SET provider = 'celcom' WHERE tenant_id = $1`,
        `UPDATE sms_connections SET verified_at = now() WHERE tenant_id = $1`,
        `DELETE FROM sms_connections WHERE tenant_id = $1`,
      ]) {
        await expect(runnerFor(ctx.runtimePool, A())((tx) => tx.query(sql, [A()])), sql).rejects.toMatchObject({ code: "42501" });
      }
      expect((await stored(A()))!.provider).toBe("onfon");
    });

    it("each definer function refuses anyone who is not a platform super administrator (42501)", async () => {
      const v = "2026-01-01T00:00:00.000000";
      const calls: Array<[string, unknown[]]> = [
        [`SELECT * FROM public.platform_sms_connection_get($1::uuid)`, [A()]],
        [`SELECT public.platform_sms_connection_save($1::uuid, 'onfon', 'KIJANI', 'a1a1a1a1a1a1a1a1a1a1a1', 'b2b2b2b2b2b2b2b2b2b2b2')`, [A()]],
        [`SELECT public.platform_sms_connection_tested($1::uuid, $2, 'ok')`, [A(), v]],
        [`SELECT public.platform_sms_connection_disconnect($1::uuid)`, [A()]],
        [`SELECT * FROM public.platform_sms_connections($1::uuid[])`, [[A()]]],
      ];
      for (const user of [ctx.ids.adminA, ctx.ids.teacherA, ctx.ids.orgAdmin]) {
        for (const [sql, params] of calls) {
          await expect(withIdentityUserScope(ctx.runtimePool, user, (db) => db.query(sql, params)), sql).rejects.toMatchObject({ code: "42501" });
        }
      }
      expect(await stored(A())).toBeUndefined();
    });

    it("save, test and disconnect: the version, the proof and the audit trail", async () => {
      const t = randomUUID();
      await owner(`INSERT INTO tenants (id, organization_id, name, slug, status) VALUES ($1, $2, 'Lifecycle School', $3, 'active')`, [t, ctx.ids.orgA, `life-${t.slice(0, 8)}`]);
      const v1 = await connect(t);
      const first = (await getRow(t))!;
      expect(first).toMatchObject({ provider: "onfon", sender_id: SENDER, connected: true, verified_at: null, last_test_outcome: null, last_tested_at: null, version: v1 });
      expect(first.api_key_enc).toMatch(/^v1\./);

      // ok: verified, version unchanged, updated_at unchanged
      expect(await asSuper(async (db) => (await db.query(`SELECT public.platform_sms_connection_tested($1::uuid, $2, 'ok') AS r`, [t, v1])).rows[0]!.r)).toBe(true);
      const ok = (await getRow(t))!;
      expect(ok.verified_at).not.toBeNull();
      expect(ok.last_test_outcome).toBe("ok");
      expect(ok.version).toBe(v1);
      expect(new Date(ok.updated_at).getTime()).toBe(new Date(first.updated_at).getTime());

      // unreachable proves nothing: the proof stays; rejected withdraws it
      await asSuper((db) => db.query(`SELECT public.platform_sms_connection_tested($1::uuid, $2, 'unreachable')`, [t, v1]));
      expect((await getRow(t))!).toMatchObject({ last_test_outcome: "unreachable" });
      expect((await getRow(t))!.verified_at).not.toBeNull();
      await asSuper((db) => db.query(`SELECT public.platform_sms_connection_tested($1::uuid, $2, 'rejected')`, [t, v1]));
      expect((await getRow(t))!.verified_at).toBeNull();
      expect((await getRow(t))!.last_test_outcome).toBe("rejected");

      // a stale version returns false and writes nothing
      const before = await stored(t);
      const staleVersion = "2020-01-01T00:00:00.000000";
      expect(await asSuper(async (db) => (await db.query(`SELECT public.platform_sms_connection_tested($1::uuid, $2, 'ok') AS r`, [t, staleVersion])).rows[0]!.r)).toBe(false);
      expect(await stored(t)).toEqual(before);
      // a bad outcome is refused
      await expect(asSuper((db) => db.query(`SELECT public.platform_sms_connection_tested($1::uuid, $2, 'fine')`, [t, v1]))).rejects.toMatchObject({ code: "22023" });

      // saving again clears the proof and the test, and changes the version; the old version can no longer record anything
      const v2 = await connect(t, { sender: "NEWNAME" });
      expect(v2).not.toBe(v1);
      expect((await getRow(t))!).toMatchObject({ sender_id: "NEWNAME", verified_at: null, last_test_outcome: null, last_tested_at: null, connected: true });
      expect(await asSuper(async (db) => (await db.query(`SELECT public.platform_sms_connection_tested($1::uuid, $2, 'ok') AS r`, [t, v1])).rows[0]!.r)).toBe(false);
      expect((await getRow(t))!.verified_at).toBeNull();

      // disconnect: keys gone, row kept, never verified; a second disconnect and a late test do nothing
      await asSuper((db) => db.query(`SELECT public.platform_sms_connection_tested($1::uuid, $2, 'ok')`, [t, v2]));
      expect(await asSuper(async (db) => (await db.query(`SELECT public.platform_sms_connection_disconnect($1::uuid) AS r`, [t])).rows[0]!.r)).toBe(true);
      const gone = (await stored(t))!;
      expect(gone).toMatchObject({ api_key_enc: null, account_id_enc: null, verified_at: null });
      expect(gone.disconnected_at).not.toBeNull();
      expect(gone.disconnected_by).toBe(ctx.ids.superAdmin);
      expect((await getRow(t))!.connected).toBe(false);
      expect(await asSuper(async (db) => (await db.query(`SELECT public.platform_sms_connection_disconnect($1::uuid) AS r`, [t])).rows[0]!.r)).toBe(false);
      expect(await asSuper(async (db) => (await db.query(`SELECT public.platform_sms_connection_tested($1::uuid, $2, 'ok') AS r`, [t, v2])).rows[0]!.r)).toBe(false);
      expect((await stored(t))!.verified_at).toBeNull();
      // connecting again after a disconnect clears the disconnect
      await connect(t);
      expect((await stored(t))!).toMatchObject({ disconnected_at: null, disconnected_by: null });

      // the audit trail: provider and sender name, never a key or ciphertext
      const audit = await owner(`SELECT event_type, actor_user_id, tenant_id, detail FROM security_audit_events WHERE event_type LIKE 'platform.sms.connection_%' AND detail->>'tenantId' = $1 ORDER BY occurred_at, id`, [t]);
      expect(audit.map((a) => a.event_type)).toEqual([
        "platform.sms.connection_saved",
        "platform.sms.connection_tested",
        "platform.sms.connection_tested",
        "platform.sms.connection_tested",
        "platform.sms.connection_saved",
        "platform.sms.connection_tested",
        "platform.sms.connection_disconnected",
        "platform.sms.connection_saved",
      ]);
      expect(audit[0]).toMatchObject({ actor_user_id: ctx.ids.superAdmin, tenant_id: null, detail: { tenantId: t, provider: "onfon", senderId: SENDER, previousProvider: null } });
      expect(audit[4]!.detail).toMatchObject({ senderId: "NEWNAME", previousProvider: "onfon" });
      expect(audit[1]!.detail).toEqual({ tenantId: t, provider: "onfon", outcome: "ok" });
      const text = JSON.stringify(audit);
      expect(text).not.toContain(API_KEY);
      expect(text).not.toContain(CLIENT_ID);
      expect(text).not.toMatch(/v1\.[A-Za-z0-9_-]{10,}\./);
    });

    it("refuses a bad provider, sender name or sealed value (22023) and an unknown school (P0002), and the table CHECKs hold", async () => {
      const sealed = "v1.aaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbbbb.cccc";
      const save = (tenant: string, provider: string, sender: string, a = sealed, b = sealed) =>
        asSuper((db) => db.query(`SELECT public.platform_sms_connection_save($1::uuid, $2, $3, $4, $5)`, [tenant, provider, sender, a, b]));
      for (const [provider, sender, a, b] of [
        ["twilio", "KIJANI", sealed, sealed],
        ["onfon", "TWELVE-CHARS", sealed, sealed],
        ["onfon", "bad/sender", sealed, sealed],
        ["onfon", " lead", sealed, sealed],
        ["onfon", "", sealed, sealed],
        ["onfon", "KIJANI", "short", sealed],
        ["onfon", "KIJANI", sealed, "short"],
      ] as const) {
        await expect(save(A(), provider, sender, a, b), `${provider}/${sender}`).rejects.toMatchObject({ code: "22023" });
      }
      await expect(save(randomUUID(), "onfon", "KIJANI")).rejects.toMatchObject({ code: "P0002" });
      await expect(asSuper((db) => db.query(`SELECT * FROM public.platform_sms_connection_get($1::uuid)`, [randomUUID()]))).rejects.toMatchObject({ code: "P0002" });
      expect(await stored(A())).toBeUndefined();
      // direct inserts by the owner still hit the CHECKs
      await expect(owner(`INSERT INTO sms_connections (tenant_id, provider, sender_id, api_key_enc, account_id_enc) VALUES ($1, 'onfon', 'KIJANI', NULL, NULL)`, [A()])).rejects.toMatchObject({ code: "23514" });
      await expect(owner(`INSERT INTO sms_connections (tenant_id, provider, sender_id, api_key_enc, account_id_enc, disconnected_at, verified_at) VALUES ($1, 'onfon', 'KIJANI', NULL, NULL, now(), now())`, [A()])).rejects.toMatchObject({ code: "23514" });
      await expect(owner(`INSERT INTO sms_connections (tenant_id, provider, sender_id, api_key_enc, account_id_enc, last_test_outcome) VALUES ($1, 'onfon', 'KIJANI', $2, $2, 'maybe')`, [A(), sealed])).rejects.toMatchObject({ code: "23514" });
      await expect(owner(`INSERT INTO sms_connections (tenant_id, provider, sender_id, api_key_enc, account_id_enc) VALUES ($1, 'onfon', 'KIJANI', $2, $2)`, [A(), sealed])).resolves.toBeDefined();
      await owner(`DELETE FROM sms_connections`);
      await expect(owner(`INSERT INTO sms_messages (tenant_id, purpose, phone, body, segments, status, account) VALUES ($1, 'announcement', '1', 'x', 1, 'sent', 'other')`, [A()])).rejects.toMatchObject({ code: "23514" });
      await expect(owner(`INSERT INTO sms_messages (tenant_id, purpose, phone, body, segments, status, provider) VALUES ($1, 'announcement', '1', 'x', 1, 'sent', 'twilio')`, [A()])).rejects.toMatchObject({ code: "23514" });
    });

    it("platform_sms_overview counts only Figbloom's account; platform_sms_connections counts the school's own", async () => {
      await connect(A(), { verify: true });
      const insert = (account: string, segments: number, status = "sent", tenant = A()) =>
        owner(`INSERT INTO sms_messages (tenant_id, purpose, phone, body, segments, status, account, provider) VALUES ($1, 'announcement', '254700000001', 'x', $2, $3, $4, 'onfon')`, [tenant, segments, status, account]);
      await insert("figbloom", 2);
      await insert("school", 3);
      await insert("school", 2);
      await insert("school", 3, "failed"); // failed texts do not count
      const overview = await asSuper(async (db) => (await db.query<Json>(`SELECT * FROM public.platform_sms_overview(NULL, 200)`)).rows);
      expect(overview.find((r) => r.tenant_id === A())).toMatchObject({ monthly_limit: 1000, used_this_month: 2 });
      const own = await asSuper(async (db) => (await db.query<Json>(`SELECT * FROM public.platform_sms_connections($1::uuid[])`, [[A(), B()]])).rows);
      expect(own).toEqual([{ tenant_id: A(), provider: "onfon", sender_id: SENDER, verified: true, last_test_outcome: "ok", used_this_month: 5 }]);
      await expect(asSuper((db) => db.query(`SELECT * FROM public.platform_sms_connections($1::uuid[])`, [Array.from({ length: 202 }, () => randomUUID())]))).rejects.toMatchObject({ code: "22023" });
      // disconnected accounts are not listed
      await asSuper((db) => db.query(`SELECT public.platform_sms_connection_disconnect($1::uuid)`, [A()]));
      expect(await asSuper(async (db) => (await db.query(`SELECT * FROM public.platform_sms_connections($1::uuid[])`, [[A()]])).rows)).toEqual([]);
    });
  });

  // ------------------------------------------------------------------------------------------------- sending
  describe("sending", () => {
    it("a school with a VERIFIED Onfon account sends through it (the exact Onfon request), whatever Figbloom's limit says", async () => {
      await connect(A(), { verify: true });
      await owner(`UPDATE sms_settings SET monthly_limit = 0 WHERE tenant_id = $1`, [A()]);
      const name = await tenantName();
      const res = await sendSms(appRunner(), [item(1), item(2)]);
      expect(res.counts).toMatchObject({ sent: 2, refused_limit: 0 });
      expect(res).toMatchObject({ account: "school", provider: "onfon" });
      expect(res.outcomes.map((o) => [o.account, o.provider, o.status])).toEqual([["school", "onfon", "sent"], ["school", "onfon", "sent"]]);
      expect(fake.sent).toHaveLength(0); // Figbloom's account received nothing
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ url: "https://api.onfonmedia.co.ke/v1/sms/SendBulkSMS", method: "POST" });
      expect(calls[0]!.headers.accesskey).toBe(API_KEY);
      expect(calls[0]!.body).toEqual({
        SenderId: SENDER,
        MessageParameters: [
          { Number: phone(1), Text: `${name}: Notice 1` },
          { Number: phone(2), Text: `${name}: Notice 2` },
        ],
        ApiKey: API_KEY,
        ClientId: CLIENT_ID,
      });
      const log = await rows();
      expect(log.map((r) => [r.account, r.provider, r.status])).toEqual([["school", "onfon", "sent"], ["school", "onfon", "sent"]]);
      expect(log.map((r) => r.provider_message_id).sort()).toEqual(["onfon-1", "onfon-2"]);
    });

    it("a school with a verified Celcom account of its own uses its own partner ID and sender name", async () => {
      await connect(A(), { provider: "celcom", sender: "BLUEHILL", apiKey: "own-celcom-api-key-123456", accountId: "own-partner-42", verify: true });
      const res = await sendSms(appRunner(), [item(3)]);
      expect(res.counts.sent).toBe(1);
      expect(res.provider).toBe("celcom");
      expect(fake.sent).toHaveLength(0);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toMatch(/\/sendsms\/$/);
      expect(calls[0]!.body).toMatchObject({ apikey: "own-celcom-api-key-123456", partnerID: "own-partner-42", shortcode: "BLUEHILL", mobile: phone(3) });
      expect((await rows())[0]).toMatchObject({ account: "school", provider: "celcom", status: "sent", provider_message_id: "celcom-own-1" });
    });

    it("an UNVERIFIED connection records not_configured and Figbloom's account receives NOTHING (no fallback)", async () => {
      await connect(A());
      const res = await sendSms(appRunner(), [item(1), item(2)]);
      expect(res.counts).toMatchObject({ not_configured: 2, sent: 0 });
      expect(res.outcomes.every((o) => o.status === "not_configured" && o.account === "school" && o.provider === "onfon")).toBe(true);
      expect(fake.sent).toHaveLength(0);
      expect(calls).toHaveLength(0);
      expect((await rows()).map((r) => [r.account, r.provider, r.status, r.error_code])).toEqual([
        ["school", "onfon", "not_configured", "not_configured"],
        ["school", "onfon", "not_configured", "not_configured"],
      ]);
      // a test the provider REJECTED turns it off again
      const v = (await getRow(A()))!.version as string;
      await asSuper((db) => db.query(`SELECT public.platform_sms_connection_tested($1::uuid, $2, 'ok')`, [A(), v]));
      expect((await sendSms(appRunner(), [item(3, { dedupeKey: "a" })])).counts.sent).toBe(1);
      await asSuper((db) => db.query(`SELECT public.platform_sms_connection_tested($1::uuid, $2, 'rejected')`, [A(), v]));
      const off = await sendSms(appRunner(), [item(4, { dedupeKey: "b" })]);
      expect(off.counts.not_configured).toBe(1);
      expect(fake.sent).toHaveLength(0);
      expect(calls).toHaveLength(1);
    });

    it("saving again (new keys) turns the account off until it is tested again", async () => {
      await connect(A(), { verify: true });
      expect((await sendSms(appRunner(), [item(1)])).counts.sent).toBe(1);
      await connect(A(), { apiKey: "replacement-api-key-9999999999" });
      const res = await sendSms(appRunner(), [item(2)]);
      expect(res.counts.not_configured).toBe(1);
      expect(calls).toHaveLength(1);
      expect(fake.sent).toHaveLength(0);
    });

    it("keys that cannot be read (wrong school, damaged, no key on this deployment) mean not_configured and a log line with no secret", async () => {
      const cfg = smsCredentialsConfig();
      await connect(A(), { verify: true });
      // another school's sealed value copied into this school's row: the bound school id does not match
      const foreign = encryptSmsSecret(cfg, { tenantId: B(), field: "api_key" }, API_KEY);
      await owner(`UPDATE sms_connections SET api_key_enc = $2 WHERE tenant_id = $1`, [A(), foreign]);
      const moved = await sendSms(appRunner(), [item(1)]);
      expect(moved.counts.not_configured).toBe(1);
      expect(fake.sent).toHaveLength(0);

      await connect(A(), { verify: true });
      delete process.env.MPESA_CREDENTIALS_KEY;
      const noKey = await sendSms(appRunner(), [item(2)]);
      expect(noKey.counts.not_configured).toBe(1);
      expect(fake.sent).toHaveLength(0);
      expect(calls).toHaveLength(0);
      const text = logs.join("\n");
      expect(text).toContain("sms_connection_unusable");
      expect(text).not.toContain(API_KEY);
      expect(text).not.toContain(CLIENT_ID);
      expect(text).not.toMatch(/v1\.[A-Za-z0-9_-]{10,}\./);
    });

    it("disconnecting puts the school back on Figbloom's account, and its limit applies again", async () => {
      await connect(A(), { verify: true });
      await owner(`UPDATE sms_settings SET monthly_limit = 1 WHERE tenant_id = $1`, [A()]);
      expect((await sendSms(appRunner(), [item(1), item(2), item(3)])).counts.sent).toBe(3); // no limit on its own account
      await asSuper((db) => db.query(`SELECT public.platform_sms_connection_disconnect($1::uuid)`, [A()]));
      const res = await sendSms(appRunner(), [item(4), item(5)]);
      expect(res).toMatchObject({ account: "figbloom", provider: "celcom" });
      // the 3 own-account segments do not count against Figbloom's limit of 1: one text fits, the next is refused
      expect(res.counts).toMatchObject({ sent: 1, refused_limit: 1 });
      expect(fake.sent).toHaveLength(1);
      expect(calls).toHaveLength(1); // only the three own-account texts went to the stub
      // (rows of one call share a timestamp, so compare as a set)
      expect((await rows()).map((r) => [r.account, r.provider, r.status].join("/")).sort()).toEqual(
        ["figbloom/celcom/refused_limit", "figbloom/celcom/sent", "school/onfon/sent", "school/onfon/sent", "school/onfon/sent"],
      );
    });

    it("smsStatus on both accounts: the limit and the count belong to the account in use", async () => {
      const status = () => appRunner()((tx) => smsStatus(tx, A(), fake));
      await sendSms(appRunner(), [item(1), item(2)]);
      expect(await status()).toEqual({ configured: true, monthly_limit: 1000, used_this_month: 2, remaining: 998, account: "figbloom", provider: "celcom", sender_id: null, limit_applies: true });

      await connect(A()); // saved, not tested yet
      expect(await status()).toEqual({ configured: false, monthly_limit: 1000, used_this_month: 0, remaining: 10_000_000, account: "school", provider: "onfon", sender_id: SENDER, limit_applies: false });

      await connect(A(), { verify: true });
      await sendSms(appRunner(), [item(3)]);
      expect(await status()).toEqual({ configured: true, monthly_limit: 1000, used_this_month: 1, remaining: 10_000_000, account: "school", provider: "onfon", sender_id: SENDER, limit_applies: false });

      await asSuper((db) => db.query(`SELECT public.platform_sms_connection_disconnect($1::uuid)`, [A()]));
      expect(await status()).toMatchObject({ account: "figbloom", used_this_month: 2, remaining: 998, limit_applies: true });
      // the school's own screens show it, and the log says which account each text used
      const asAdmin = (path: string) => ctx.app.inject({ method: "GET", url: path, headers: { authorization: `Bearer ${admin}`, "x-tenant-id": A() } });
      const viaApi = await asAdmin(`/v1/tenants/${A()}/sms`);
      expect(viaApi.json()).toMatchObject({ account: "figbloom", provider: "celcom", sender_id: null, limit_applies: true });
      const log = await asAdmin(`/v1/tenants/${A()}/sms/messages`);
      expect(log.statusCode, log.body).toBe(200);
      const accounts = (log.json().messages as Json[]).map((m) => `${m.account}/${m.provider}`);
      expect(accounts).toContain("school/onfon");
      expect(accounts).toContain("figbloom/celcom");
    });

    it("the worker's announcement texts go through the school's own provider", async () => {
      const year = (await owner(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on, is_current) VALUES ($1, 'Own acct year', current_date - 100, current_date + 200, true) RETURNING id`, [A()]))[0].id as string;
      const cls = (await owner(`INSERT INTO classes (tenant_id, academic_year_id, name, form_level, education_level, active) VALUES ($1, $2, 'Grade 2', 2, 'primary', true) RETURNING id`, [A(), year]))[0].id as string;
      const learner = (await owner(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, 'Own Acct Learner', 'female') RETURNING id`, [A(), "OA" + randomUUID().slice(0, 6)]))[0].id as string;
      await owner(`INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id, active) VALUES ($1, $2, $3, $4, true)`, [A(), learner, cls, year]);
      const guardian = (await owner(`INSERT INTO guardians (tenant_id, full_name, phone) VALUES ($1, 'Own Acct Parent', '0700000077') RETURNING id`, [A()]))[0].id as string;
      await owner(`INSERT INTO guardian_links (tenant_id, guardian_id, learner_id, relationship) VALUES ($1, $2, $3, 'mother')`, [A(), guardian, learner]);
      await connect(A(), { verify: true });
      await owner(`UPDATE sms_settings SET monthly_limit = 0 WHERE tenant_id = $1`, [A()]);

      const made = await req("POST", `/v1/tenants/${A()}/communications/announcements`, admin, { subject: "Trip", body: "Bring lunch", audience: { kind: "whole_school" }, channels: ["in_app", "sms"] });
      expect(made.statusCode, made.body).toBe(201);
      const id = made.json().announcement.id as string;
      const pub = await ctx.app.inject({ method: "POST", url: `/v1/tenants/${A()}/communications/announcements/${id}/publish`, headers: { authorization: `Bearer ${admin}`, "x-tenant-id": A() } });
      expect(pub.statusCode, pub.body).toBe(200);
      const key = `announcement.sms:${id}`;
      await owner(`UPDATE jobs SET run_after = now() + interval '1 day' WHERE job_type = 'announcement.sms' AND status = 'queued' AND idempotency_key <> $1`, [key]);
      await owner(`UPDATE jobs SET run_after = now() - interval '1 second' WHERE job_type = 'announcement.sms' AND status = 'queued' AND idempotency_key = $1`, [key]);
      // no smsProvider dependency: the job asks the school's own account itself
      const handlers = workerHandlers(noMpesa);
      await runCycle(workerPool, { workerName: `own-acct-${process.pid}`, leaseSeconds: 60, handlers: { "announcement.sms": handlers["announcement.sms"]! } });

      expect(fake.sent).toHaveLength(0);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ url: "https://api.onfonmedia.co.ke/v1/sms/SendBulkSMS" });
      expect(calls[0]!.headers.accesskey).toBe(API_KEY);
      expect(calls[0]!.body.MessageParameters).toHaveLength(1);
      expect(calls[0]!.body.MessageParameters[0].Number).toBe("254700000077");
      const log = await owner(`SELECT account, provider, status FROM sms_messages WHERE source_id = $1`, [id]);
      expect(log).toEqual([{ account: "school", provider: "onfon", status: "sent" }]);
      const delivery = await owner(`SELECT status, detail FROM communications_announcement_deliveries WHERE announcement_id = $1 AND channel = 'sms'`, [id]);
      expect(delivery[0]).toMatchObject({ status: "sent", detail: { sent: 1, refused_limit: 0 } });
    });
  });

  // ------------------------------------------------------------------------------------------------- the platform console routes
  describe("routes", () => {
    const spec = loadSpec();
    const conform = (method: string, path: string, status: number, value: unknown) => {
      const schema = responseSchema(spec, method, path, status);
      expect(typeof schema, `${method} ${path} ${status}`).toBe("object");
      expect(validate(spec, schema, value), `${method} ${path}`).toEqual([]);
    };

    it("only a super administrator gets in; everyone else is refused; nobody is anonymous", async () => {
      const calls: Array<["GET" | "PUT" | "DELETE" | "POST", string, unknown]> = [
        ["GET", url(A()), undefined],
        ["PUT", url(A()), body()],
        ["DELETE", url(A()), undefined],
        ["POST", url(A(), "/test"), undefined],
      ];
      for (const [method, path, payload] of calls) {
        expect((await req(method, path, null, payload)).statusCode, `${method} anonymous`).toBe(401);
        for (const token of [admin, teacher, parent, orgAdmin]) {
          expect((await req(method, path, token, payload)).statusCode, `${method} ${token.slice(0, 4)}`).toBe(403);
        }
      }
      expect(await stored(A())).toBeUndefined();
    });

    it("saves, reads, tests and disconnects; no response ever holds a key; the answers follow the contract", async () => {
      const empty = await req("GET", url(A()), su);
      expect(empty.statusCode, empty.body).toBe(200);
      expect(empty.json()).toEqual({ available: true, connection: null });
      conform("get", "/v1/platform/schools/{schoolId}/sms-connection", 200, empty.json());

      const put = await req("PUT", url(A()), su, body({ provider: "onfon", sender_id: ` ${SENDER} `, api_key: `  ${API_KEY}  `, account_id: ` ${CLIENT_ID} ` }));
      expect(put.statusCode, put.body).toBe(200);
      expect(put.json()).toMatchObject({ available: true, connection: { provider: "onfon", sender_id: SENDER, verified: false, verified_at: null, last_test_outcome: null, last_tested_at: null } });
      conform("put", "/v1/platform/schools/{schoolId}/sms-connection", 200, put.json());
      // values are trimmed before they are sealed
      const row = (await stored(A()))!;
      expect(row.sender_id).toBe(SENDER);
      expect(row.api_key_enc).toMatch(/^v1\./);
      expect(row.api_key_enc).not.toContain(API_KEY);

      const test = await req("POST", url(A(), "/test"), su);
      expect(test.statusCode, test.body).toBe(200);
      expect(test.json()).toMatchObject({ outcome: "ok", balance: 1234.56, recorded: true, connection: { verified: true, last_test_outcome: "ok" } });
      conform("post", "/v1/platform/schools/{schoolId}/sms-connection/test", 200, test.json());
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ method: "GET" });
      expect(calls[0]!.url.startsWith("https://api.onfonmedia.co.ke/v1/sms/Balance?")).toBe(true);
      expect(calls[0]!.headers.accesskey).toBe(API_KEY);

      const get = await req("GET", url(A()), su);
      expect(get.json().connection).toMatchObject({ verified: true, last_test_outcome: "ok" });
      expect(get.json().connection.verified_at).toBeTruthy();

      const del = await req("DELETE", url(A()), su);
      expect(del.statusCode, del.body).toBe(200);
      expect(del.json()).toEqual({ disconnected: true });
      conform("delete", "/v1/platform/schools/{schoolId}/sms-connection", 200, del.json());
      expect((await req("DELETE", url(A()), su)).json()).toEqual({ disconnected: false });
      expect((await req("GET", url(A()), su)).json()).toEqual({ available: true, connection: null });

      // nothing the client sent, or the database holds, came back in any response, audit event or log line
      const everything = [put.body, test.body, get.body, del.body, logs.join("\n"), JSON.stringify(await owner(`SELECT detail FROM security_audit_events WHERE event_type LIKE 'platform.sms.connection_%'`))].join("\n");
      expect(everything).not.toContain(API_KEY);
      expect(everything).not.toContain(CLIENT_ID);
      expect(everything).not.toContain(row.api_key_enc);
      expect(everything).not.toContain(row.account_id_enc);
    });

    it("a stale sign-in cannot save or disconnect (reauth_required); testing needs none", async () => {
      await connect(A());
      await stale();
      for (const [method, path, payload] of [["PUT", url(A()), body()], ["DELETE", url(A()), undefined]] as const) {
        const r = await req(method, path, su, payload);
        expect(r.statusCode, method).toBe(403);
        expect(r.json().error.code).toBe("reauth_required");
      }
      expect((await stored(A()))!.disconnected_at).toBeNull();
      expect((await req("GET", url(A()), su)).statusCode).toBe(200);
      expect((await req("POST", url(A(), "/test"), su)).statusCode).toBe(200);
    });

    it("validates the body and never echoes a submitted value", async () => {
      const bad: Json[] = [
        body({ provider: "twilio" }),
        body({ sender_id: "TWELVE-CHARS" }),
        body({ sender_id: "bad/char" }),
        body({ sender_id: "   " }),
        body({ api_key: "short77" }),
        body({ api_key: "x".repeat(513) }),
        body({ account_id: "" }),
        body({ account_id: "y".repeat(129) }),
        { provider: "onfon", sender_id: SENDER, api_key: API_KEY },
        { ...body(), extra: "SNEAKY-EXTRA-VALUE" },
        body({ provider: 5 }),
      ];
      for (const payload of bad) {
        const r = await req("PUT", url(A()), su, payload);
        expect(r.statusCode, JSON.stringify(Object.keys(payload))).toBe(400);
        for (const v of [API_KEY, CLIENT_ID, "SNEAKY-EXTRA-VALUE", "bad/char", "TWELVE-CHARS", "twilio"]) expect(r.body).not.toContain(v);
      }
      expect((await req("PUT", url("not-a-uuid"), su, body())).statusCode).toBe(400);
      expect((await req("GET", url("not-a-uuid"), su)).statusCode).toBe(400);
      expect((await req("PUT", url(A()), su, undefined)).statusCode).toBe(400);
      expect(await stored(A())).toBeUndefined();
    });

    it("answers 404 for a school that does not exist", async () => {
      const unknown = randomUUID();
      expect((await req("GET", url(unknown), su)).statusCode).toBe(404);
      expect((await req("PUT", url(unknown), su, body())).statusCode).toBe(404);
      expect((await req("DELETE", url(unknown), su)).statusCode).toBe(404);
      expect((await req("POST", url(unknown, "/test"), su)).statusCode).toBe(404);
    });

    it("answers 503 when this deployment has no (or a short) credentials key, and keeps nothing", async () => {
      delete process.env.MPESA_CREDENTIALS_KEY;
      expect((await req("GET", url(A()), su)).json()).toEqual({ available: false, connection: null });
      for (const key of [undefined, "too-short-key"]) {
        if (key) process.env.MPESA_CREDENTIALS_KEY = key;
        const put = await req("PUT", url(A()), su, body());
        expect(put.statusCode, put.body).toBe(503);
        expect(put.body).not.toContain(API_KEY);
        expect((await req("POST", url(A(), "/test"), su)).statusCode).toBe(503);
        expect((await req("GET", url(A()), su)).json().available).toBe(false);
      }
      expect(await stored(A())).toBeUndefined();
    });

    it("testing needs a connection (409) and readable keys (409)", async () => {
      expect((await req("POST", url(A(), "/test"), su)).statusCode).toBe(409);
      await connect(A());
      await owner(`UPDATE sms_connections SET api_key_enc = $2 WHERE tenant_id = $1`, [A(), encryptSmsSecret(smsCredentialsConfig(), { tenantId: B(), field: "api_key" }, API_KEY)]);
      const r = await req("POST", url(A(), "/test"), su);
      expect(r.statusCode, r.body).toBe(409);
      expect(calls).toHaveLength(0);
      await asSuper((db) => db.query(`SELECT public.platform_sms_connection_disconnect($1::uuid)`, [A()]));
      expect((await req("POST", url(A(), "/test"), su)).statusCode).toBe(409); // disconnected: no own account
    });

    it("a rejected test withdraws the proof, an unreachable one changes nothing", async () => {
      await connect(A(), { verify: true });
      handler = () => jsonResponse({ ErrorCode: 7, ErrorDescription: "Invalid credentials" });
      const rejected = await req("POST", url(A(), "/test"), su);
      expect(rejected.json()).toMatchObject({ outcome: "rejected", balance: null, recorded: true, connection: { verified: false, last_test_outcome: "rejected" } });
      conform("post", "/v1/platform/schools/{schoolId}/sms-connection/test", 200, rejected.json());
      await connect(A(), { verify: true });
      for (const down of [() => new Response("bad gateway", { status: 502 }), () => Promise.reject(new Error("socket hang up"))]) {
        handler = down as never;
        const r = await req("POST", url(A(), "/test"), su);
        expect(r.json()).toMatchObject({ outcome: "unreachable", balance: null, recorded: true, connection: { verified: true, last_test_outcome: "unreachable" } });
        expect(r.body).not.toContain("socket hang up");
      }
      // unreachable proved nothing against the keys: the school's texts are still handed to its own provider (not held back as not_configured)
      expect((await sendSms(appRunner(), [item(9)])).counts.not_configured).toBe(0);
      expect(fake.sent).toHaveLength(0);
    });

    it("the provider is called OUTSIDE any transaction, and a save while it runs makes the answer stale (recorded false)", async () => {
      await connect(A(), { verify: true });
      let openWhileCalled = -1;
      handler = async () => {
        const open = await owner(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction' AND application_name = 'figbloom-api-test'`);
        openWhileCalled = open[0].n;
        // the keys are replaced while the provider is being asked
        const saved = await req("PUT", url(A()), su, body({ api_key: "replacement-api-key-9999999999", sender_id: "NEWNAME" }));
        expect(saved.statusCode, saved.body).toBe(200);
        return jsonResponse({ ErrorCode: 0, ErrorDescription: "Success", Data: [{ PluginType: "SMS", Credits: "10" }] });
      };
      const r = await req("POST", url(A(), "/test"), su);
      expect(r.statusCode, r.body).toBe(200);
      expect(openWhileCalled).toBe(0);
      expect(r.json()).toMatchObject({ outcome: "ok", balance: 10, recorded: false, connection: { sender_id: "NEWNAME", verified: false, last_test_outcome: null } });
      expect((await stored(A()))!.verified_at).toBeNull();
      conform("post", "/v1/platform/schools/{schoolId}/sms-connection/test", 200, r.json());
    });

    it("GET /v1/platform/sms lists each school's own account and counts Figbloom's account only", async () => {
      await connect(A(), { verify: true });
      await sendSms(appRunner(), [item(1), item(2)]); // own account
      await sendSms(appRunner(B()), [item(3)]); // Figbloom's account
      const res = await req("GET", "/v1/platform/sms?limit=100", su);
      expect(res.statusCode, res.body).toBe(200);
      conform("get", "/v1/platform/sms", 200, res.json());
      const a = res.json().schools.find((s: Json) => s.school_id === A());
      const b = res.json().schools.find((s: Json) => s.school_id === B());
      expect(a).toMatchObject({ used_this_month: 0, own_account: { provider: "onfon", sender_id: SENDER, verified: true, last_test_outcome: "ok", used_this_month: 2 } });
      expect(b).toMatchObject({ used_this_month: 1, own_account: null });
      expect(res.json().balance).toBe(4321); // Figbloom's Celcom balance, unchanged
      expect(JSON.stringify(res.json())).not.toContain(API_KEY);
      // a disconnected account is no longer listed
      await req("DELETE", url(A()), su);
      expect((await req("GET", "/v1/platform/sms?limit=100", su)).json().schools.find((s: Json) => s.school_id === A()).own_account).toBeNull();
    });
  });
});
