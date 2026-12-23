import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  NotConfiguredSmsProvider,
  setSmsProviderForTesting,
  type SmsProvider,
  type SmsProviderMessage,
  type SmsProviderResult,
} from "../src/modules/sms/index.js";
import { buildPaymentReceiptText, formatShillingsForText, receiptTermLabel } from "../src/modules/finance/paymentReceipt.js";
import { createTestApp } from "./support.js";
import { PASSWORD } from "./support/financeHarness.js";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";

/**
 * Payment receipts to parents (owner decisions 23 Dec 2026, migration 207, docs/SMS.md) through the real figbloom_app login and a FAKE
 * Celcom: nothing here calls the real API, and every number is a 2547000000xx test number. The invariants:
 *   - recording a payment by hand, or matching a bank line to an invoice, texts each distinct guardian phone once (purpose `payment`,
 *     logged and counted) and tells each live parent account in the app, in the payment's own transaction;
 *   - the school's switch (on by default) stops the texts but not the in-app notice; only a full school administrator changes it, audited;
 *   - a text that cannot go (not set up, limit used up, provider failure) never fails the payment, and the answer says what happened;
 *   - a replayed request and a bank line matched to an EXISTING payment tell nobody again.
 */
type Json = any;

class FakeSms implements SmsProvider {
  configured = true;
  sent: SmsProviderMessage[] = [];
  failAll = false;
  private result(m: SmsProviderMessage): SmsProviderResult {
    this.sent.push(m);
    if (this.failAll) return { clientId: m.clientId, ok: false, providerMessageId: null, errorCode: "provider_busy", retryable: true };
    return { clientId: m.clientId, ok: true, providerMessageId: `fake-${this.sent.length}`, errorCode: null, retryable: false };
  }
  async send(m: SmsProviderMessage) {
    return this.result(m);
  }
  async sendBulk(ms: SmsProviderMessage[]) {
    return ms.map((m) => this.result(m));
  }
  async balance(): Promise<number | null> {
    return 100;
  }
}

describe("payment receipts (migration 207)", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let fake: FakeSms;
  let admin: string;
  let teacher: string;
  let termId: string;
  const spec = loadSpec();
  const tag = randomUUID().slice(0, 6);
  const runNo = String(1000 + Math.floor(Math.random() * 9000));
  let seq = 0;

  const A = () => ctx.ids.tenantA;
  const owner = async (sql: string, p: unknown[] = []): Promise<Json[]> => (await ctx.pool.query(sql, p)).rows;
  const call = (method: "GET" | "POST" | "PUT", url: string, token: string, payload?: unknown, headers: Record<string, string> = {}) =>
    ctx.app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${token}`, "x-tenant-id": A(), ...headers },
      ...(payload === undefined ? {} : { payload: payload as Json }),
    });
  const login = async (payload: Json) => {
    const r = await ctx.app.inject({ method: "POST", url: payload.email ? "/v1/auth/login/email" : "/v1/auth/login/login-id", payload });
    expect(r.statusCode, r.body).toBe(200);
    return r.json().token as string;
  };
  function conforms(method: string, path: string, status: number, body: unknown) {
    const schema = responseSchema(spec, method, path, status);
    expect(typeof schema, `${method} ${path} ${status}`).toBe("object");
    const errs = validate(spec, schema, body);
    expect(errs, `${path} ${status}: ${errs.join("; ")}`).toEqual([]);
  }
  const setSwitch = (on: boolean) => call("PUT", `/v1/tenants/${A()}/sms/preferences`, admin, { payment_receipts: on });
  const payments = (body: Json, headers: Record<string, string> = {}) => call("POST", `/v1/tenants/${A()}/finance/payments`, admin, body, headers);
  const smsRows = (paymentId: string) => owner(`SELECT * FROM sms_messages WHERE tenant_id = $1 AND purpose = 'payment' AND source_id = $2 ORDER BY created_at, id`, [A(), paymentId]);
  const outboxOf = (paymentId: string) =>
    owner(
      `SELECT recipient_user_ids::text[] AS recipient_user_ids, category, title, body, metadata FROM notification_outbox
        WHERE tenant_id = $1 AND event_type = 'finance.payment.received' AND metadata->>'payment_id' = $2`,
      [A(), paymentId],
    );

  async function learnerWithInvoice(name: string, totalMinor = 1_000_000): Promise<{ learner: string; invoice: string; adm: string }> {
    const adm = `PR${tag}${++seq}`;
    const learner = (await owner(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`, [A(), adm, name]))[0]!.id as string;
    const invoice = (await owner(`INSERT INTO finance_invoices (tenant_id, learner_id, term_id, due_on) VALUES ($1, $2, $3, '2035-12-31') RETURNING id`, [A(), learner, termId]))[0]!.id as string;
    const feeItem = (await owner(`SELECT id FROM finance_fee_items WHERE tenant_id = $1 AND term_id = $2 LIMIT 1`, [A(), termId]))[0]!.id;
    await owner(`INSERT INTO finance_invoice_lines (tenant_id, invoice_id, fee_item_id, name, amount_minor) VALUES ($1, $2, $3, 'Tuition', $4)`, [A(), invoice, feeItem, totalMinor]);
    return { learner, invoice, adm };
  }
  async function guardianOf(learner: string, name: string, phone: string | null): Promise<string> {
    const g = (await owner(`INSERT INTO guardians (tenant_id, full_name, phone) VALUES ($1, $2, $3) RETURNING id`, [A(), name, phone]))[0]!.id as string;
    await owner(`INSERT INTO guardian_links (tenant_id, guardian_id, learner_id, relationship) VALUES ($1, $2, $3, 'mother')`, [A(), g, learner]);
    return g;
  }
  /** A live parent account for a guardian record (as invoiceDelivery.inApp does). */
  async function accountFor(guardian: string, learner: string): Promise<string> {
    const userId = randomUUID();
    await owner(`INSERT INTO users (id, email, password_hash, full_name, status) SELECT $1, NULL, password_hash, 'Parent', 'active' FROM users WHERE id = $2`, [userId, ctx.ids.adminA]);
    await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'parent', $3)`, [userId, A(), `PT-${runNo}${String(++seq).padStart(3, "0")}`]);
    const inv = (await owner(
      `INSERT INTO guardian_invitations (tenant_id, guardian_id, learner_id, contact_method, contact_value, token_hash, status, expires_at,
                                         accepted_at, accepted_by, contact_verification, closed_at)
       VALUES ($1, $2, $3, 'sms', '254700000071', $4, 'accepted', now() + interval '1 day', now(), $5, 'token_and_contact_echo', now()) RETURNING id`,
      [A(), guardian, learner, createHash("sha256").update(randomBytes(16)).digest("hex"), userId],
    ))[0]!.id;
    await owner(`INSERT INTO guardian_accounts (tenant_id, guardian_id, user_id, invitation_id) VALUES ($1, $2, $3, $4)`, [A(), guardian, userId, inv]);
    return userId;
  }

  beforeAll(async () => {
    ctx = await createTestApp();
    admin = await login({ email: "admin-a@example.com", password: PASSWORD });
    teacher = await login({ tenantId: A(), loginId: "TC-0001", password: PASSWORD });
    const year = (await owner(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, $2, '2020-01-01', '2035-12-31') RETURNING id`, [A(), `Y${tag}`]))[0]!.id;
    termId = (await owner(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, 1, $3, '2020-01-01', '2035-12-31') RETURNING id`, [A(), year, `Term 1 R${tag}`]))[0]!.id as string;
    await owner(`INSERT INTO finance_fee_items (tenant_id, term_id, name, amount_minor) VALUES ($1, $2, 'Tuition', 1000000)`, [A(), termId]);
  }, 120_000);
  afterAll(async () => {
    setSmsProviderForTesting(null);
    await ctx.app.close();
    await ctx.runtimePool.end();
    await ctx.pool.end();
  });
  beforeEach(async () => {
    fake = new FakeSms();
    setSmsProviderForTesting(fake);
    await owner(`UPDATE sms_settings SET monthly_limit = 1000 WHERE tenant_id = $1`, [A()]);
    await owner(`DELETE FROM sms_school_preferences WHERE tenant_id = $1`, [A()]);
  });

  describe("the text", () => {
    it("says the amount, how it was paid, the learner and the balance, and fits one text for usual names", () => {
      const text = buildPaymentReceiptText({
        amountMinor: 500_000,
        method: "mpesa",
        reference: "QWE12ABC34",
        learnerName: "Jane Wanjiru",
        admissionNo: "1234",
        termLabel: "Term 1 2027",
        balanceMinor: 1_200_000,
      });
      expect(text).toBe("Payment of KES 5,000 received for Jane Wanjiru (Adm 1234), M-Pesa QWE12ABC34. Term 1 2027 balance: KES 12,000. Thank you.");
      expect(`Kijani Ridge Academy: ${text}`.length).toBeLessThanOrEqual(160);
      expect(buildPaymentReceiptText({ amountMinor: 250_050, method: "cash", reference: null, learnerName: "A", admissionNo: "9", termLabel: "Term 2", balanceMinor: 0 })).toBe(
        "Payment of KES 2,500.50 received for A (Adm 9), cash. Term 2 fees are fully paid. Thank you.",
      );
      // a long bank reference is cut so the text stays short
      const bank = buildPaymentReceiptText({ amountMinor: 100, method: "bank", reference: "X".repeat(60), learnerName: "B", admissionNo: "1", termLabel: "T", balanceMinor: 100 });
      expect(bank).toContain(`bank ${"X".repeat(24)}.`);
      expect(formatShillingsForText(123_456_700)).toBe("KES 1,234,567");
      expect(receiptTermLabel("Term 1", "2027")).toBe("Term 1 2027");
      expect(receiptTermLabel("Term 1 2027", "2027")).toBe("Term 1 2027");
      expect(receiptTermLabel(null, null)).toBe("This term");
    });
  });

  describe("recording a payment by hand", () => {
    it("texts each distinct guardian phone once, logs and counts it, and answers what happened", async () => {
      const { learner, invoice, adm } = await learnerWithInvoice("Receipt Learner One");
      await guardianOf(learner, "Mum", "0700000041");
      await guardianOf(learner, "Dad (same phone)", "+254 700 000 041");
      await guardianOf(learner, "Aunt", "254700000042");
      await guardianOf(learner, "Grandma (no phone)", null);
      const usedBefore = (await call("GET", `/v1/tenants/${A()}/sms`, admin)).json().used_this_month as number;

      const res = await payments({ invoice_id: invoice, amount_minor: 400_000, method: "mpesa", reference: "qa1b2c3d4" });
      expect(res.statusCode, res.body).toBe(201);
      conforms("POST", "/v1/tenants/{tenantId}/finance/payments", 201, res.json());
      const body = res.json();
      expect(body.receipt).toEqual({
        texts_on: true,
        in_app_queued: 0,
        guardians_without_phone: 1,
        sms: { phones: 2, sent: 2, failed: 0, refused_limit: 0, not_configured: 0, invalid_number: 0 },
      });
      expect(fake.sent.map((m) => m.to).sort()).toEqual(["254700000041", "254700000042"]);
      const msg = fake.sent[0]!.message;
      expect(msg).toContain("Payment of KES 4,000 received for Receipt Learner One");
      expect(msg).toContain(`(Adm ${adm})`);
      expect(msg).toContain("M-Pesa QA1B2C3D4");
      expect(msg).toContain("balance: KES 6,000");
      expect(msg).toMatch(/: Payment of/); // the school's name is put in front

      const log = await smsRows(body.payment.id);
      expect(log).toHaveLength(2);
      for (const row of log) expect(row).toMatchObject({ purpose: "payment", status: "sent", source_id: body.payment.id, created_by: ctx.ids.adminA });
      expect((await call("GET", `/v1/tenants/${A()}/sms`, admin)).json().used_this_month).toBe(usedBefore + 2);
      const filtered = await call("GET", `/v1/tenants/${A()}/sms/messages?purpose=payment&limit=50`, admin);
      expect(filtered.statusCode, filtered.body).toBe(200);
      expect(filtered.json().messages.length).toBeGreaterThanOrEqual(2);
      expect(filtered.json().messages.every((m: Json) => m.purpose === "payment")).toBe(true);
    });

    it("says the term is fully paid when the payment clears it", async () => {
      const { learner, invoice } = await learnerWithInvoice("Clearing Learner");
      await guardianOf(learner, "Mum", "0700000043");
      const res = await payments({ invoice_id: invoice, amount_minor: 1_000_000, method: "cash" });
      expect(res.statusCode, res.body).toBe(201);
      expect(fake.sent[0]!.message).toMatch(/KES 10,000 received for Clearing Learner \(Adm [^)]+\), cash\. Term 1 R\w+ Y\w+ fees are fully paid\. Thank you\.$/);
    });

    it("tells each live parent account in the app, with the payment, even when receipt texts are off", async () => {
      const { learner, invoice } = await learnerWithInvoice("App Parent Learner");
      const mum = await guardianOf(learner, "Mum", "0700000044");
      const mumUser = await accountFor(mum, learner);
      await guardianOf(learner, "Dad without account", "0700000045");
      expect((await setSwitch(false)).json()).toEqual({ changed: true, payment_receipts: false });

      const res = await payments({ invoice_id: invoice, amount_minor: 300_000, method: "cheque", reference: "CHQ 000123" });
      expect(res.statusCode, res.body).toBe(201);
      expect(res.json().receipt).toEqual({
        texts_on: false,
        in_app_queued: 1,
        guardians_without_phone: 0,
        sms: { phones: 0, sent: 0, failed: 0, refused_limit: 0, not_configured: 0, invalid_number: 0 },
      });
      expect(fake.sent).toHaveLength(0);
      expect(await smsRows(res.json().payment.id)).toHaveLength(0);
      const outbox = await outboxOf(res.json().payment.id);
      expect(outbox).toHaveLength(1);
      expect(outbox[0]).toMatchObject({ recipient_user_ids: [mumUser], category: "finance", title: "Payment received - App Parent Learner" });
      expect(outbox[0].body).toContain("cheque CHQ 000123");
      expect(outbox[0].metadata).toMatchObject({ invoice_id: invoice, learner_id: learner, amount_minor: 300_000, balance_minor: 700_000, method: "cheque" });
    });

    it("a payment that confirms a parent's proof gets the same receipt", async () => {
      const { learner, invoice } = await learnerWithInvoice("Proof Learner");
      await guardianOf(learner, "Mum", "0700000046");
      const proof = (await owner(
        `INSERT INTO finance_payment_proofs (tenant_id, invoice_id, sms_text, txn_code, txn_amount_minor, submitted_by, submitted_via)
         VALUES ($1, $2, 'QPR00F1234 Confirmed. Ksh2,000.00 sent to SCHOOL', 'QPR00F1234', 200000, $3, 'office') RETURNING id`,
        [A(), invoice, ctx.ids.adminA],
      ))[0]!.id;
      const res = await payments({ invoice_id: invoice, amount_minor: 200_000, method: "mpesa", reference: "QPR00F1234", proof_id: proof });
      expect(res.statusCode, res.body).toBe(201);
      expect(res.json().receipt.sms.sent).toBe(1);
      expect(fake.sent[0]!.message).toContain("M-Pesa QPR00F1234");
    });

    it("a replayed request tells nobody again (receipt null, one text in the log)", async () => {
      const { learner, invoice } = await learnerWithInvoice("Replay Learner");
      await guardianOf(learner, "Mum", "0700000047");
      const key = `receipt-replay-${randomUUID()}`;
      const first = await payments({ invoice_id: invoice, amount_minor: 100_000, method: "cash" }, { "idempotency-key": key });
      expect(first.statusCode, first.body).toBe(201);
      expect(first.json().receipt.sms.sent).toBe(1);
      const again = await payments({ invoice_id: invoice, amount_minor: 100_000, method: "cash" }, { "idempotency-key": key });
      expect(again.statusCode, again.body).toBe(201);
      expect(again.headers["idempotent-replayed"]).toBe("true");
      expect(again.json().receipt).toBeNull();
      conforms("POST", "/v1/tenants/{tenantId}/finance/payments", 201, again.json());
      expect(again.json().payment.id).toBe(first.json().payment.id);
      expect(fake.sent).toHaveLength(1);
      expect(await smsRows(first.json().payment.id)).toHaveLength(1);
      expect(await outboxOf(first.json().payment.id)).toHaveLength(0);
    });

    it("a text that cannot go never fails the payment: not set up, limit used up, provider failure, wrong number", async () => {
      const { learner, invoice } = await learnerWithInvoice("Trouble Learner");
      await guardianOf(learner, "Mum", "0700000048");
      await guardianOf(learner, "Wrong number", "12345");

      setSmsProviderForTesting(new NotConfiguredSmsProvider());
      let res = await payments({ invoice_id: invoice, amount_minor: 100_000, method: "cash" });
      expect(res.statusCode, res.body).toBe(201);
      expect(res.json().receipt.sms).toEqual({ phones: 2, sent: 0, failed: 0, refused_limit: 0, not_configured: 1, invalid_number: 1 });

      setSmsProviderForTesting(fake);
      await owner(`UPDATE sms_settings SET monthly_limit = 0 WHERE tenant_id = $1`, [A()]);
      res = await payments({ invoice_id: invoice, amount_minor: 100_000, method: "cash" });
      expect(res.statusCode, res.body).toBe(201);
      expect(res.json().receipt.sms).toMatchObject({ phones: 2, sent: 0, refused_limit: 1, invalid_number: 1 });

      await owner(`UPDATE sms_settings SET monthly_limit = 1000 WHERE tenant_id = $1`, [A()]);
      fake.failAll = true;
      res = await payments({ invoice_id: invoice, amount_minor: 100_000, method: "cash" });
      expect(res.statusCode, res.body).toBe(201);
      expect(res.json().receipt.sms).toMatchObject({ phones: 2, sent: 0, failed: 1, invalid_number: 1 });
      expect(res.json().invoice.paid_minor).toBe(300_000);
    });
  });

  describe("matching a bank line", () => {
    async function importLine(amountMinor: number, reference: string): Promise<string> {
      const res = await call("POST", `/v1/tenants/${A()}/finance/bank-reconciliation/statements`, admin, {
        bank_name: "Test Bank",
        account_number: `ACC${tag}`,
        lines: [{ txn_date: "2026-12-01", reference, description: "Fee deposit", amount_minor: amountMinor, direction: "credit", balance_minor: null }],
      });
      expect(res.statusCode, res.body).toBe(201);
      return res.json().lines[0].id as string;
    }

    it("to an invoice records a bank payment and sends its receipt", async () => {
      const { learner, invoice } = await learnerWithInvoice("Bank Learner");
      await guardianOf(learner, "Mum", "0700000049");
      const line = await importLine(250_000, `BNK${tag}1`);
      const res = await call("POST", `/v1/tenants/${A()}/finance/bank-reconciliation/lines/${line}/match`, admin, { invoice_id: invoice });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().created_payment).toBeTruthy();
      expect(res.json().receipt).toMatchObject({ texts_on: true, sms: { phones: 1, sent: 1 } });
      expect(fake.sent[0]!.message).toContain(`KES 2,500 received for Bank Learner`);
      expect(fake.sent[0]!.message).toContain(`bank BNK${tag}1.`);
      expect(await smsRows(res.json().created_payment.id)).toHaveLength(1);
    });

    it("to an existing payment records nothing new and tells nobody", async () => {
      const { learner, invoice } = await learnerWithInvoice("Bank Existing Learner");
      await guardianOf(learner, "Mum", "0700000050");
      const paid = await payments({ invoice_id: invoice, amount_minor: 150_000, method: "cash" });
      expect(paid.statusCode, paid.body).toBe(201);
      fake.sent = [];
      const line = await importLine(150_000, `ZZ${tag}9`);
      const res = await call("POST", `/v1/tenants/${A()}/finance/bank-reconciliation/lines/${line}/match`, admin, { payment_id: paid.json().payment.id });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().receipt).toBeUndefined();
      expect(fake.sent).toHaveLength(0);
    });
  });

  describe("the school's switch", () => {
    it("is on by default; only a full school administrator changes it, audited; the same value changes nothing", async () => {
      const read = await call("GET", `/v1/tenants/${A()}/sms/preferences`, admin);
      expect(read.statusCode, read.body).toBe(200);
      conforms("GET", "/v1/tenants/{tenantId}/sms/preferences", 200, read.json());
      expect(read.json()).toEqual({ payment_receipts: true });

      expect((await call("PUT", `/v1/tenants/${A()}/sms/preferences`, teacher, { payment_receipts: false })).statusCode).toBe(403);
      expect((await call("PUT", `/v1/tenants/${A()}/sms/preferences`, admin, { payment_receipts: "no" })).statusCode).toBe(400);
      expect((await call("PUT", `/v1/tenants/${A()}/sms/preferences`, admin, { payment_receipts: false, extra: 1 })).statusCode).toBe(400);

      // the audit log is append-only: only this case's events are read back
      const since = (await owner(`SELECT clock_timestamp() AS t`))[0]!.t as Date;
      const off = await setSwitch(false);
      expect(off.statusCode, off.body).toBe(200);
      conforms("PUT", "/v1/tenants/{tenantId}/sms/preferences", 200, off.json());
      expect(off.json()).toEqual({ changed: true, payment_receipts: false });
      expect((await setSwitch(false)).json()).toEqual({ changed: false, payment_receipts: false });
      expect((await call("GET", `/v1/tenants/${A()}/sms/preferences`, admin)).json()).toEqual({ payment_receipts: false });
      expect((await owner(`SELECT payment_receipts, updated_by FROM sms_school_preferences WHERE tenant_id = $1`, [A()]))[0]).toEqual({
        payment_receipts: false,
        updated_by: ctx.ids.adminA,
      });
      expect((await setSwitch(true)).json()).toEqual({ changed: true, payment_receipts: true });
      const audit = await owner(
        `SELECT actor_user_id, tenant_id, detail FROM security_audit_events WHERE event_type = 'sms.preferences.updated' AND occurred_at >= $1 ORDER BY occurred_at`,
        [since],
      );
      expect(audit.map((a) => a.detail)).toEqual([
        { paymentReceipts: false, previousPaymentReceipts: true },
        { paymentReceipts: true, previousPaymentReceipts: false },
      ]);
      expect(audit[0]).toMatchObject({ actor_user_id: ctx.ids.adminA, tenant_id: A() });
    });

    it("is the school's own: another school's row is invisible and cannot be written through the app login", async () => {
      const B = ctx.ids.tenantB;
      await owner(`INSERT INTO sms_school_preferences (tenant_id, payment_receipts) VALUES ($1, false) ON CONFLICT (tenant_id) DO UPDATE SET payment_receipts = false`, [B]);
      expect((await call("GET", `/v1/tenants/${A()}/sms/preferences`, admin)).json()).toEqual({ payment_receipts: true });
      // through school A's context, a row for school B is refused by the policy
      const { withSystemTenantTransaction } = await import("../src/db/systemTenantTransaction.js");
      await expect(
        withSystemTenantTransaction(ctx.runtimePool, { tenantId: A(), userId: ctx.ids.adminA }, (tx) =>
          tx.query(`INSERT INTO sms_school_preferences (tenant_id, payment_receipts) VALUES ($1, true)`, [B]),
        ),
      ).rejects.toMatchObject({ code: "42501" });
      const seen = await withSystemTenantTransaction(ctx.runtimePool, { tenantId: A(), userId: ctx.ids.adminA }, (tx) =>
        tx.query(`SELECT tenant_id FROM sms_school_preferences`),
      );
      expect(seen.rows.every((r: Json) => r.tenant_id === A())).toBe(true);
      await owner(`DELETE FROM sms_school_preferences WHERE tenant_id = $1`, [B]);
    });
  });
});
