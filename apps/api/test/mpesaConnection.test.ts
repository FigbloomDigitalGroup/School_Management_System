import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import {
  decryptConnectionSecret,
  encryptConnectionSecret,
  SchoolDarajaSource,
  type ConnectionSettings,
} from "../src/modules/finance/mpesaCredentials.js";
import { withSystemTenantTransaction } from "../src/db/systemTenantTransaction.js";
import { workerHandlers } from "../src/worker/handlers.js";
import { runCycle } from "../src/worker/runtime.js";
import { createTestApp } from "./support.js";
import { enableWorkerLogin, resetWorkerLogin } from "./support/financeHarness.js";

/**
 * A school's OWN M-Pesa connection (migration 176, docs/MPESA-SCHOOL-CONNECTION.md), through the real figbloom_app and figbloom_worker logins
 * and a stubbed Safaricom. The invariants:
 *   - the secrets are encrypted at rest, bound to their school and column, and appear in no answer, audit event or error;
 *   - only the school's finance administrator may connect, test or disconnect (and connecting and disconnecting need a recent sign-in);
 *   - every call to Safaricom (push, callback confirmation, settle job) is made with THAT school's credentials, never another school's;
 *   - a school with no tested connection cannot send a prompt, and one school's connection is invisible to another.
 */
const PASSWORD = "correct-horse-battery";
const CALLBACK_SECRET = "connection-callback-secret-0123456789abcdef";
const KEY = "connection-test-key-0123456789abcdefghij";
const A_SECRETS = { shortcode: "174379", environment: "sandbox", consumer_key: "aliceConsumerKey123", consumer_secret: "aliceConsumerSecret456", passkey: "alicePasskey789abcdef0123456789" } as const;
const SECRET_TEXTS = ["aliceConsumerKey123", "aliceConsumerSecret456", "alicePasskey789abcdef0123456789", "bobConsumerKey", "bobPasskey"];

type Json = any;

describe("a school's own M-Pesa connection", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let source: SchoolDarajaSource;
  let config: ConnectionSettings & Record<string, unknown>;
  let workerPool: Awaited<ReturnType<typeof enableWorkerLogin>>;
  let admin: string;
  let teacher: string;
  let parentA: { token: string; invoice: string };
  let parentB: { token: string; invoice: string };
  const A = () => ctx.ids.tenantA;
  const B = () => ctx.ids.tenantB;
  const owner = async (sql: string, p: unknown[] = []) => (await ctx.pool.query(sql, p)).rows as Json[];

  // ------------------------------------------------------------------------------ a stubbed Safaricom
  type Call = { path: string; auth: string | null; body: Json };
  const calls: Call[] = [];
  let oauth: "ok" | "refused" | "down" = "ok";
  let queryResultCode: string = "0";
  let pushes = 0;
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const safaricom = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ path: url.pathname, auth: headers.Authorization ?? null, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (url.pathname === "/oauth/v1/generate") {
      if (oauth === "down") throw new Error("network down");
      if (oauth === "refused") return reply({ errorMessage: "Bad Request - Invalid Credentials" }, 400);
      return reply({ access_token: `tok-${(headers.Authorization ?? "").slice(-8)}`, expires_in: "3599" });
    }
    if (url.pathname === "/mpesa/stkpush/v1/processrequest") {
      pushes++;
      return reply({ MerchantRequestID: `MR_${pushes}`, CheckoutRequestID: `ws_CO_CONN_${pushes}_${randomUUID().slice(0, 6)}`, ResponseCode: "0", ResponseDescription: "ok" });
    }
    if (url.pathname === "/mpesa/stkpushquery/v1/query") return reply({ ResponseCode: "0", ResultCode: queryResultCode, ResultDesc: "x" });
    return reply({}, 404);
  }) as typeof fetch;
  const callsTo = (path: string) => calls.filter((c) => c.path === path);
  const basic = (key: string, secret: string) => `Basic ${Buffer.from(`${key}:${secret}`).toString("base64")}`;

  // ------------------------------------------------------------------------------ helpers
  const hdr = (token: string, tenant = A()) => ({ authorization: `Bearer ${token}`, "x-tenant-id": tenant });
  const call = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, token: string, payload?: unknown, tenant = A()) =>
    app.inject({ method, url, headers: hdr(token, tenant), ...(payload === undefined ? {} : { payload: payload as Json }) });
  const conn = (suffix = "", tenant = A()) => `/v1/tenants/${tenant}/finance/mpesa/connection${suffix}`;
  const get = async () => (await call("GET", conn(), admin)).json().connection as Json;
  const put = (body: Record<string, unknown> = A_SECRETS) => call("PUT", conn(), admin, body);
  const test = () => call("POST", conn("/test"), admin);
  const login = async (body: Json) => {
    const r = await ctx.app.inject({ method: "POST", url: body.email ? "/v1/auth/login/email" : "/v1/auth/login/login-id", payload: body });
    expect(r.statusCode, r.body).toBe(200);
    return r.json().token as string;
  };
  /** Back to "never connected" for school A, as the migrator (the API itself never deletes). */
  const reset = async () => {
    await owner(`DELETE FROM finance_mpesa_connections WHERE tenant_id = ANY($1::uuid[])`, [[A(), B()]]);
    await owner(`UPDATE finance_payments SET status = 'failed', failure_reason = 'unreachable' WHERE tenant_id = ANY($1::uuid[]) AND status = 'pending'`, [[A(), B()]]);
    oauth = "ok";
    queryResultCode = "0";
    calls.length = 0;
  };
  const connectAndTest = async (body: Record<string, unknown> = A_SECRETS) => {
    expect((await put(body)).statusCode).toBe(200);
    const t = await test();
    expect(t.json().outcome, t.body).toBe("ok");
  };

  /** A guardian linked to a learner and a parent account that may pay for them (as family.reads.test.ts builds it). */
  async function family(tenant: string, loginId: string): Promise<{ token: string; invoice: string }> {
    const tag = randomUUID().slice(0, 6);
    const learner = (await owner(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`, [tenant, `MC${tag}`, `Conn ${tag}`]))[0].id as string;
    const g = (await owner(`INSERT INTO guardians (tenant_id, full_name, phone) VALUES ($1, 'A Guardian', '0712345678') RETURNING id`, [tenant]))[0].id as string;
    await owner(`INSERT INTO guardian_links (tenant_id, guardian_id, learner_id, relationship, is_primary_payer) VALUES ($1, $2, $3, 'mother', true)`, [tenant, g, learner]);
    const userId = randomUUID();
    const hash = (await owner(`SELECT password_hash AS h FROM users WHERE id = $1`, [ctx.ids.adminA]))[0].h as string;
    await owner(`INSERT INTO users (id, email, password_hash, full_name, status) VALUES ($1, NULL, $2, 'A Parent', 'active')`, [userId, hash]);
    await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'parent', $3)`, [userId, tenant, loginId]);
    const inv = (await owner(
      `INSERT INTO guardian_invitations (tenant_id, guardian_id, learner_id, contact_method, contact_value, token_hash, status, expires_at, accepted_at, accepted_by, contact_verification, closed_at)
       VALUES ($1, $2, $3, 'sms', '0712345678', $4, 'accepted', now() + interval '1 day', now(), $5, 'token_and_contact_echo', now()) RETURNING id`,
      [tenant, g, learner, randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, ""), userId],
    ))[0].id as string;
    await owner(`INSERT INTO guardian_accounts (tenant_id, guardian_id, user_id, invitation_id) VALUES ($1, $2, $3, $4)`, [tenant, g, userId, inv]);
    const year = (await owner(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, $2, '2020-01-01', '2035-12-31') RETURNING id`, [tenant, `Y${tag}`]))[0].id as string;
    const term = (await owner(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, 1, $3, '2020-01-01', '2035-12-31') RETURNING id`, [tenant, year, `T${tag}`]))[0].id as string;
    const item = (await owner(`INSERT INTO finance_fee_items (tenant_id, term_id, name, amount_minor) VALUES ($1, $2, 'Seed', 1000000) RETURNING id`, [tenant, term]))[0].id as string;
    const invoice = (await owner(`INSERT INTO finance_invoices (tenant_id, learner_id, term_id, due_on) VALUES ($1, $2, $3, '2035-12-31') RETURNING id`, [tenant, learner, term]))[0].id as string;
    await owner(`INSERT INTO finance_invoice_lines (tenant_id, invoice_id, fee_item_id, name, amount_minor) VALUES ($1, $2, $3, 'Seed', 1000000)`, [tenant, invoice, item]);
    return { token: await login({ tenantId: tenant, loginId, password: PASSWORD }), invoice };
  }
  const prompt = (who: { token: string; invoice: string }, tenant = A(), amount = 100_000) =>
    call("POST", `/v1/tenants/${tenant}/finance/mpesa/prompts`, who.token, { invoice_id: who.invoice, amount_minor: amount, msisdn: "254712345678" }, tenant);

  beforeAll(async () => {
    ctx = await createTestApp();
    config = {
      ...ctx.config,
      mpesaCredentialsKey: KEY,
      mpesaCallbackSecret: CALLBACK_SECRET,
      mpesaCallbackUrl: "http://localhost/v1/mpesa/callback",
      mpesaSettleDelaySeconds: 120,
      paymentProvider: "daraja",
    } as never;
    source = new SchoolDarajaSource(config as ConnectionSettings, safaricom);
    app = await buildApp(config as never, ctx.runtimePool, { mpesaProviderSource: source });
    await app.ready();
    admin = await login({ email: "admin-a@example.com", password: PASSWORD });
    teacher = await login({ tenantId: A(), loginId: "TC-0001", password: PASSWORD });
    parentA = await family(A(), "PT-8101");
    parentB = await family(B(), "PT-8102");
    workerPool = await enableWorkerLogin(ctx.pool, ctx.runtimeUrl);
    await owner(`UPDATE jobs SET run_after = now() + interval '1 day' WHERE status = 'queued'`);
  }, 180_000);

  afterAll(async () => {
    try {
      await workerPool?.end().catch(() => undefined);
    } finally {
      try {
        await resetWorkerLogin(ctx.pool).catch(() => undefined);
      } finally {
        await app?.close();
        await ctx?.app.close();
        await ctx?.pool.end();
      }
    }
  });

  // ============================================================================== encryption
  describe("encryption at rest", () => {
    const where = { tenantId: "11111111-1111-4111-8111-111111111111", field: "passkey" as const };
    it("round-trips, never contains the plaintext, and differs every time", () => {
      const a = encryptConnectionSecret({ mpesaCredentialsKey: KEY }, where, "alicePasskey789abcdef0123456789");
      const b = encryptConnectionSecret({ mpesaCredentialsKey: KEY }, where, "alicePasskey789abcdef0123456789");
      expect(a).toMatch(/^v1\.[\w-]+\.[\w-]+\.[\w-]+$/);
      expect(a).not.toContain("alicePasskey");
      expect(a).not.toBe(b);
      expect(decryptConnectionSecret({ mpesaCredentialsKey: KEY }, where, a)).toBe("alicePasskey789abcdef0123456789");
    });

    it("refuses a value moved to another school or column, a wrong key, and any damage (and says nothing about the value)", () => {
      const sealed = encryptConnectionSecret({ mpesaCredentialsKey: KEY }, where, "alicePasskey789abcdef0123456789");
      const attempts: Array<() => string> = [
        () => decryptConnectionSecret({ mpesaCredentialsKey: KEY }, { ...where, tenantId: "22222222-2222-4222-8222-222222222222" }, sealed),
        () => decryptConnectionSecret({ mpesaCredentialsKey: KEY }, { ...where, field: "consumer_key" }, sealed),
        () => decryptConnectionSecret({ mpesaCredentialsKey: KEY + "x" }, where, sealed),
        // Damage one character that is all data (the second-last one): overwriting the last two with a fixed "AA" left the value
        // unchanged whenever it already ended in "AA" (about 1 run in 256), and the decrypt then succeeded.
        () => decryptConnectionSecret({ mpesaCredentialsKey: KEY }, where, sealed.slice(0, -2) + (sealed.at(-2) === "A" ? "B" : "A") + sealed.slice(-1)),
        () => decryptConnectionSecret({ mpesaCredentialsKey: KEY }, where, "not-a-sealed-value"),
        () => decryptConnectionSecret({ mpesaCredentialsKey: KEY }, where, ""),
      ];
      for (const attempt of attempts) {
        expect(attempt).toThrow("unreadable connection secret");
        try {
          attempt();
        } catch (err) {
          expect(String((err as Error).message)).not.toContain("alicePasskey");
        }
      }
    });
  });

  // ============================================================================== who may, and what is refused
  describe("access and validation", () => {
    it("only the school's finance administrator: a teacher and a parent get 403 on all four operations", async () => {
      await reset();
      for (const token of [teacher, parentA.token]) {
        const results = [
          await call("GET", conn(), token),
          await call("PUT", conn(), token, A_SECRETS),
          await call("POST", conn("/test"), token),
          await call("DELETE", conn(), token),
        ];
        expect(results.map((r) => r.statusCode)).toEqual([403, 403, 403, 403]);
      }
      expect(await owner(`SELECT 1 FROM finance_mpesa_connections`)).toHaveLength(0);
      // another school's administrator path: the tenant in the URL must be the caller's own
      expect((await call("GET", conn("", B()), admin, undefined, B())).statusCode).toBe(403);
    });

    it("reports a school that never connected", async () => {
      expect(await get()).toEqual({
        available: true,
        connected: false,
        shortcode_kind: null,
        shortcode: null,
        environment: null,
        verified: false,
        verified_at: null,
        last_test_outcome: null,
        last_tested_at: null,
        updated_at: null,
      });
      expect((await test()).statusCode).toBe(409); // nothing to test yet
    });

    it("refuses a bad paybill, spaces or line breaks in a secret, extra fields, a missing field and the production environment on a non-production API, and never echoes a value", async () => {
      const bad: Array<Record<string, unknown>> = [
        { ...A_SECRETS, shortcode: "1234" },
        { ...A_SECRETS, shortcode: "12345678" },
        { ...A_SECRETS, consumer_key: "alice consumer key" },
        { ...A_SECRETS, consumer_secret: "aliceConsumerSecret456\n" },
        { ...A_SECRETS, passkey: "short" },
        { ...A_SECRETS, extra: "x" },
        { shortcode: A_SECRETS.shortcode, environment: "sandbox", consumer_key: A_SECRETS.consumer_key },
        { ...A_SECRETS, environment: "staging" },
      ];
      for (const body of bad) {
        const r = await put(body);
        expect(r.statusCode, JSON.stringify(body)).toBe(400);
        for (const text of SECRET_TEXTS) expect(r.body).not.toContain(text);
      }
      const production = await put({ ...A_SECRETS, environment: "production" });
      expect(production.statusCode).toBe(400);
      expect(production.json().error.message).toContain("production");
      expect(await owner(`SELECT 1 FROM finance_mpesa_connections`)).toHaveLength(0);
    });
  });

  // ============================================================================== saving, testing, disconnecting
  describe("connect, test and disconnect", () => {
    it("saves encrypted: the answer, the table and the audit trail hold no secret; saving does not call Safaricom", async () => {
      const r = await put();
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json().connection).toMatchObject({ available: true, connected: true, shortcode: "174379", environment: "sandbox", verified: false, last_test_outcome: null });
      for (const text of SECRET_TEXTS) expect(r.body).not.toContain(text);
      const row = (await owner(`SELECT * FROM finance_mpesa_connections WHERE tenant_id = $1`, [A()]))[0];
      for (const col of ["consumer_key_enc", "consumer_secret_enc", "passkey_enc"]) {
        expect(row[col]).toMatch(/^v1\./);
        for (const text of SECRET_TEXTS) expect(row[col]).not.toContain(text);
      }
      const audit = await owner(`SELECT event_type, detail FROM security_audit_events WHERE tenant_id = $1 AND event_type LIKE 'finance.mpesa.connection_%' ORDER BY occurred_at, id`, [A()]);
      expect(audit.map((e) => e.event_type)).toEqual(["finance.mpesa.connection_saved"]);
      expect(audit[0].detail).toEqual({ shortcode: "174379", environment: "sandbox", replaced: false });
      expect(JSON.stringify(audit)).not.toMatch(/aliceConsumer|alicePasskey/);
      expect(calls).toHaveLength(0);
    });

    it("an untested connection cannot take a payment: the prompt is refused and Safaricom is never asked", async () => {
      expect((await get()).verified).toBe(false);
      const r = await prompt(parentA);
      expect(r.statusCode, r.body).toBe(503);
      expect(r.json().error.message).toContain("not set up for this school");
      expect(callsTo("/mpesa/stkpush/v1/processrequest")).toHaveLength(0);
      expect(await owner(`SELECT 1 FROM finance_payments WHERE tenant_id = $1 AND method = 'mpesa'`, [A()])).toHaveLength(0);
    });

    it("a good test asks Safaricom with this school's key and secret only, and marks the connection tested", async () => {
      const t = await test();
      expect(t.statusCode, t.body).toBe(200);
      expect(t.json()).toMatchObject({ outcome: "ok", connection: { verified: true, last_test_outcome: "ok" } });
      expect(t.json().connection.verified_at).toBeTruthy();
      expect(calls.map((c) => c.path)).toEqual(["/oauth/v1/generate"]); // nothing but the access token: no push, no money
      expect(calls[0]!.auth).toBe(basic("aliceConsumerKey123", "aliceConsumerSecret456"));
      const audit = await owner(`SELECT detail FROM security_audit_events WHERE tenant_id = $1 AND event_type = 'finance.mpesa.connection_tested'`, [A()]);
      expect(audit.map((e) => e.detail)).toEqual([{ outcome: "ok" }]);
    });

    it("Safaricom refusing the key withdraws the proof; not reaching Safaricom proves nothing either way", async () => {
      oauth = "refused";
      const refused = await test();
      expect(refused.json()).toMatchObject({ outcome: "auth_failed", connection: { verified: false, last_test_outcome: "auth_failed" } });
      oauth = "ok";
      expect((await test()).json().connection.verified).toBe(true);
      oauth = "down";
      const down = await test();
      expect(down.json()).toMatchObject({ outcome: "unreachable", connection: { verified: true, last_test_outcome: "unreachable" } }); // still tested: an outage is not evidence against the key
      oauth = "ok";
    });

    it("saving again clears the proof, even with the same values", async () => {
      expect((await get()).verified).toBe(true);
      const again = await put();
      expect(again.json().connection).toMatchObject({ connected: true, verified: false, verified_at: null, last_test_outcome: null });
      const audit = await owner(`SELECT detail FROM security_audit_events WHERE tenant_id = $1 AND event_type = 'finance.mpesa.connection_saved' ORDER BY occurred_at DESC, id DESC LIMIT 1`, [A()]);
      expect(audit[0].detail).toMatchObject({ replaced: true });
      const t = await test();
      expect(t.json().outcome).toBe("ok");
    });

    it("a school with no connection of its own cannot use another school's: school B's parent is refused and nothing is pushed", async () => {
      calls.length = 0;
      const r = await prompt(parentB, B());
      expect(r.statusCode, r.body).toBe(503);
      expect(calls).toHaveLength(0);
      expect(await owner(`SELECT 1 FROM finance_payments WHERE tenant_id = $1 AND method = 'mpesa'`, [B()])).toHaveLength(0);
    });

    it("the prompt goes out with THIS school's paybill and credentials", async () => {
      calls.length = 0;
      const r = await prompt(parentA);
      expect(r.statusCode, r.body).toBe(201);
      const paths = calls.map((c) => c.path);
      expect(paths).toEqual(["/oauth/v1/generate", "/mpesa/stkpush/v1/processrequest"]);
      const oauthCall = calls[0]!;
      const push = calls[1]!;
      expect(oauthCall.auth).toBe(basic("aliceConsumerKey123", "aliceConsumerSecret456"));
      expect(push.auth).toBe(`Bearer tok-${oauthCall.auth!.slice(-8)}`);
      expect(push.body.BusinessShortCode).toBe("174379");
      expect(push.body.PartyB).toBe("174379");
      expect(Buffer.from(push.body.Password, "base64").toString()).toBe(`174379alicePasskey789abcdef0123456789${push.body.Timestamp}`);
      expect(push.body.CallBackURL).toContain("/v1/mpesa/callback?token="); // the platform's own address, the same for every school
      expect(r.json().payment).toMatchObject({ status: "pending", method: "mpesa" });
      for (const text of SECRET_TEXTS) expect(r.body).not.toContain(text);
    });

    it("while a prompt is in progress the paybill cannot change and the school cannot disconnect", async () => {
      const change = await put({ ...A_SECRETS, shortcode: "600111" });
      expect(change.statusCode, change.body).toBe(409);
      const off = await call("DELETE", conn(), admin);
      expect(off.statusCode, off.body).toBe(409);
      expect((await get()).shortcode).toBe("174379");
      // replacing only the secrets of the same paybill is allowed (its status can still be asked)
      expect((await put()).statusCode).toBe(200);
    });

    it("the callback is confirmed with THIS school's credentials, and settles the payment", async () => {
      await test(); // the save above cleared the proof; a confirmation does not need it, but keep the school in a normal state
      const pending = (await owner(`SELECT id, checkout_request_id FROM finance_payments WHERE tenant_id = $1 AND method = 'mpesa' AND status = 'pending'`, [A()]))[0];
      calls.length = 0;
      const cb = await app.inject({
        method: "POST",
        url: `/v1/mpesa/callback?token=${CALLBACK_SECRET}`,
        payload: {
          Body: {
            stkCallback: {
              MerchantRequestID: "MR_X",
              CheckoutRequestID: pending.checkout_request_id,
              ResultCode: 0,
              ResultDesc: "ok",
              CallbackMetadata: { Item: [{ Name: "Amount", Value: 1000 }, { Name: "MpesaReceiptNumber", Value: "QCN1234567" }, { Name: "PhoneNumber", Value: 254712345678 }] },
            },
          },
        },
      });
      expect(cb.statusCode, cb.body).toBe(200);
      const query = callsTo("/mpesa/stkpushquery/v1/query");
      expect(query).toHaveLength(1);
      expect(query[0]!.body.BusinessShortCode).toBe("174379");
      expect(query[0]!.body.CheckoutRequestID).toBe(pending.checkout_request_id);
      expect(callsTo("/oauth/v1/generate")[0]?.auth ?? basic("aliceConsumerKey123", "aliceConsumerSecret456")).toBe(basic("aliceConsumerKey123", "aliceConsumerSecret456"));
      expect((await owner(`SELECT status, mpesa_receipt FROM finance_payments WHERE id = $1`, [pending.id]))[0]).toMatchObject({ status: "success", mpesa_receipt: "QCN1234567" });
    });

    it("the settle job (figbloom_worker) reads the school's connection under row security and asks Safaricom with its credentials", async () => {
      expect((await get()).verified).toBe(true);
      const r = await prompt(parentA, A(), 200_000);
      expect(r.statusCode, r.body).toBe(201);
      const paymentId = r.json().payment.id as string;
      const checkout = (await owner(`SELECT checkout_request_id FROM finance_payments WHERE id = $1`, [paymentId]))[0].checkout_request_id as string;
      await owner(`UPDATE jobs SET run_after = now() + interval '1 day' WHERE status = 'queued' AND idempotency_key <> $1`, [`settle:${paymentId}`]);
      await owner(`UPDATE jobs SET run_after = now() - interval '1 second' WHERE idempotency_key = $1`, [`settle:${paymentId}`]);
      calls.length = 0;
      queryResultCode = "1032"; // the customer cancelled on the phone
      // The worker records a failure only when an authenticated callback already stored it (F-8, migration 047): plant that evidence, as the callback route would
      await owner(
        `INSERT INTO finance_mpesa_events (tenant_id, payment_id, checkout_request_id, source, result_code, outcome) VALUES ($1, $2, $3, 'callback', 1032, 'callback_received')`,
        [A(), paymentId, checkout],
      );
      const workerSource = new SchoolDarajaSource({ ...(config as ConnectionSettings) }, safaricom);
      for (let i = 0; i < 5; i++) {
        const outcome = await runCycle(workerPool, { workerName: "conn-worker", leaseSeconds: 30, handlers: workerHandlers(workerSource) });
        if (outcome === "idle") break;
      }
      const query = callsTo("/mpesa/stkpushquery/v1/query");
      expect(query.length).toBeGreaterThan(0);
      expect(query[0]!.body).toMatchObject({ BusinessShortCode: "174379", CheckoutRequestID: checkout });
      expect(callsTo("/oauth/v1/generate")[0]!.auth).toBe(basic("aliceConsumerKey123", "aliceConsumerSecret456"));
      expect((await owner(`SELECT status FROM finance_payments WHERE id = $1`, [paymentId]))[0].status).toBe("cancelled");
    });

    it("replacing the credentials takes effect at once (a new paybill is used by the next prompt)", async () => {
      expect((await put({ ...A_SECRETS, shortcode: "600222", consumer_key: "aliceSecondKey1234", consumer_secret: "aliceSecondSecret5678", passkey: "aliceSecondPasskey0123456789" })).statusCode).toBe(200);
      expect((await test()).json().outcome).toBe("ok");
      calls.length = 0;
      const r = await prompt(parentA, A(), 300_000);
      expect(r.statusCode, r.body).toBe(201);
      const push = callsTo("/mpesa/stkpush/v1/processrequest")[0]!;
      expect(push.body.BusinessShortCode).toBe("600222");
      expect(Buffer.from(push.body.Password, "base64").toString()).toBe(`600222aliceSecondPasskey0123456789${push.body.Timestamp}`);
      expect(callsTo("/oauth/v1/generate").map((c) => c.auth)).toEqual([basic("aliceSecondKey1234", "aliceSecondSecret5678")]);
    });

    it("disconnecting wipes the secrets, keeps the row for the audit trail, stops prompts, and is safe to repeat", async () => {
      await owner(`UPDATE finance_payments SET status = 'cancelled', failure_reason = 'cancelled' WHERE tenant_id = $1 AND status = 'pending'`, [A()]); // nothing in flight
      const off = await call("DELETE", conn(), admin);
      expect(off.statusCode, off.body).toBe(200);
      expect(off.json().connection).toMatchObject({ connected: false, shortcode: null, verified: false });
      const row = (await owner(`SELECT * FROM finance_mpesa_connections WHERE tenant_id = $1`, [A()]))[0];
      expect(row).toMatchObject({ shortcode: "600222", consumer_key_enc: null, consumer_secret_enc: null, passkey_enc: null, verified_at: null });
      expect(row.disconnected_at).toBeTruthy();
      expect(row.disconnected_by).toBe(ctx.ids.adminA);
      expect((await prompt(parentA)).statusCode).toBe(503);
      expect((await test()).statusCode).toBe(409);
      expect((await call("DELETE", conn(), admin)).statusCode).toBe(200);
      const audit = await owner(`SELECT detail FROM security_audit_events WHERE tenant_id = $1 AND event_type = 'finance.mpesa.connection_removed'`, [A()]);
      expect(audit.map((e) => e.detail)).toEqual([{ shortcode: "600222", environment: "sandbox" }]); // once: the repeat did nothing
      // and the school can connect again
      await connectAndTest();
      expect(await get()).toMatchObject({ connected: true, shortcode: "174379", verified: true });
    });
  });

  // ============================================================================== isolation
  describe("one school cannot see or use another's connection", () => {
    it("row security: school B (and no school at all) sees none of school A's row, through the API role and the worker role", async () => {
      await reset();
      await connectAndTest();
      const count = async (tenant: string | null, pool: typeof ctx.runtimePool = ctx.runtimePool) => {
        const c = await pool.connect();
        try {
          await c.query("BEGIN");
          if (tenant) await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenant]);
          return (await c.query(`SELECT count(*)::int AS n FROM finance_mpesa_connections`)).rows[0].n as number;
        } finally {
          await c.query("ROLLBACK").catch(() => undefined);
          c.release();
        }
      };
      expect(await count(A())).toBe(1);
      expect(await count(B())).toBe(0);
      expect(await count(null)).toBe(0);
      expect(await count(A(), workerPool)).toBe(1);
      expect(await count(B(), workerPool)).toBe(0);
    });

    it("the worker role can read but never write; the API role can never delete", async () => {
      const attempt = async (sql: string, params: unknown[], pool: typeof ctx.runtimePool) => {
        const c = await pool.connect();
        try {
          await c.query("BEGIN");
          await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [A()]);
          await c.query(sql, params);
          return null;
        } catch (err) {
          return (err as { code?: string }).code ?? "unknown";
        } finally {
          await c.query("ROLLBACK").catch(() => undefined);
          c.release();
        }
      };
      expect(await attempt(`UPDATE finance_mpesa_connections SET verified_at = now() WHERE tenant_id = $1`, [A()], workerPool)).toBe("42501");
      expect(await attempt(`INSERT INTO finance_mpesa_connections (tenant_id, shortcode, environment, consumer_key_enc, consumer_secret_enc, passkey_enc) VALUES ($1, '123456', 'sandbox', 'x', 'x', 'x')`, [B()], workerPool)).toBe("42501");
      expect(await attempt(`DELETE FROM finance_mpesa_connections WHERE tenant_id = $1`, [A()], workerPool)).toBe("42501");
      expect(await attempt(`DELETE FROM finance_mpesa_connections WHERE tenant_id = $1`, [A()], ctx.runtimePool)).toBe("42501");
      // the API role may not change identity or provenance columns either
      expect(await attempt(`UPDATE finance_mpesa_connections SET tenant_id = $1 WHERE tenant_id = $2`, [B(), A()], ctx.runtimePool)).toBe("42501");
      expect(await attempt(`UPDATE finance_mpesa_connections SET created_by = NULL WHERE tenant_id = $1`, [A()], ctx.runtimePool)).toBe("42501");
    });

    it("another school's encrypted values do not open under this school (they are bound to their school)", async () => {
      // the migrator copies school A's sealed secrets into school B's row: B's provider must stay off, and A's must keep working
      await owner(
        `INSERT INTO finance_mpesa_connections (tenant_id, shortcode, environment, consumer_key_enc, consumer_secret_enc, passkey_enc, verified_at)
         SELECT $2, shortcode, environment, consumer_key_enc, consumer_secret_enc, passkey_enc, now() FROM finance_mpesa_connections WHERE tenant_id = $1`,
        [A(), B()],
      );
      const status = async (tenant: string) =>
        withSystemTenantTransaction(ctx.runtimePool, { tenantId: tenant }, async (tx) => ({
          prompt: (await source.forPrompt(tx, tenant)).configured,
          query: (await source.forQuery(tx, tenant)).configured,
        }));
      expect(await status(B())).toEqual({ prompt: false, query: false });
      expect(await status(A())).toEqual({ prompt: true, query: true });
      calls.length = 0;
      expect((await prompt(parentB, B())).statusCode).toBe(503);
      expect(calls).toHaveLength(0);
    });
  });

  // ============================================================================== no key on this deployment
  describe("a deployment with no MPESA_CREDENTIALS_KEY", () => {
    it("says connections are not available, refuses to save or test them with 503 not_configured, and stores nothing", async () => {
      await reset();
      const bareConfig = { ...config, mpesaCredentialsKey: undefined } as never;
      const bare = await buildApp(bareConfig, ctx.runtimePool, { mpesaProviderSource: new SchoolDarajaSource(bareConfig, safaricom) });
      await bare.ready();
      try {
        const send = (method: "GET" | "PUT" | "POST", suffix = "", payload?: unknown) =>
          bare.inject({ method, url: conn(suffix), headers: hdr(admin), ...(payload === undefined ? {} : { payload: payload as Json }) });
        expect((await send("GET")).json().connection).toMatchObject({ available: false, connected: false });
        const saved = await send("PUT", "", A_SECRETS);
        expect(saved.statusCode).toBe(503);
        expect(saved.json().error.code).toBe("not_configured");
        const tested = await send("POST", "/test");
        expect(tested.statusCode).toBe(503);
        expect(tested.json().error.code).toBe("not_configured");
        expect(await owner(`SELECT 1 FROM finance_mpesa_connections`)).toHaveLength(0);
        expect(calls).toHaveLength(0);
      } finally {
        await bare.close();
      }
    });

    it("a connection saved earlier is off without the key: no prompt, nothing sent to Safaricom, and the school's own read says so", async () => {
      await connectAndTest();
      calls.length = 0;
      const bareConfig = { ...config, mpesaCredentialsKey: undefined } as never;
      const bare = await buildApp(bareConfig, ctx.runtimePool, { mpesaProviderSource: new SchoolDarajaSource(bareConfig, safaricom) });
      await bare.ready();
      try {
        const r = await bare.inject({
          method: "POST",
          url: `/v1/tenants/${A()}/finance/mpesa/prompts`,
          headers: hdr(parentA.token),
          payload: { invoice_id: parentA.invoice, amount_minor: 100_000, msisdn: "254712345678" },
        });
        expect(r.statusCode, r.body).toBe(503);
        expect(calls).toHaveLength(0);
        const tenant = await bare.inject({ method: "GET", url: `/v1/tenants/${A()}`, headers: hdr(parentA.token) });
        expect(tenant.json().mpesaPromptAvailable).toBe(false);
      } finally {
        await bare.close();
      }
    });
  });

  // ============================================================================== what every member sees
  describe("the school's own read says only whether a prompt can be sent", () => {
    it("mpesaPromptAvailable follows the connection: off, off until tested, on, off again after disconnecting", async () => {
      await reset();
      const flag = async (token: string) => (await call("GET", `/v1/tenants/${A()}`, token)).json().mpesaPromptAvailable as boolean;
      expect(await flag(parentA.token)).toBe(false);
      expect((await put()).statusCode).toBe(200);
      expect(await flag(parentA.token)).toBe(false); // saved, not tested
      expect((await test()).json().outcome).toBe("ok");
      expect(await flag(parentA.token)).toBe(true);
      expect(await flag(teacher)).toBe(true);
      const tenantRead = await call("GET", `/v1/tenants/${A()}`, parentA.token);
      for (const text of [...SECRET_TEXTS, "174379"]) expect(tenantRead.body).not.toContain(text); // the connection's own details are not shown to members
      expect((await call("DELETE", conn(), admin)).statusCode).toBe(200);
      expect(await flag(parentA.token)).toBe(false);
    });
  });

  // ============================================================================== the step-up (last: it ages every session)
  describe("a recent sign-in", () => {
    it("connecting and disconnecting need one (403 reauth_required); reading and testing do not", async () => {
      await reset();
      await connectAndTest();
      await owner(`UPDATE sessions SET created_at = created_at - interval '1 hour', expires_at = expires_at - interval '1 hour'`); // age every session, as auth.reauth.test.ts does
      const stalePut = await put();
      expect(stalePut.statusCode).toBe(403);
      expect(stalePut.json().error.code).toBe("reauth_required");
      const staleDelete = await call("DELETE", conn(), admin);
      expect(staleDelete.statusCode).toBe(403);
      expect(staleDelete.json().error.code).toBe("reauth_required");
      expect((await call("GET", conn(), admin)).statusCode).toBe(200);
      expect((await test()).statusCode).toBe(200);
      expect(await get()).toMatchObject({ connected: true, shortcode: "174379" }); // nothing changed
    });
  });
});
