import { createHash, randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withSystemTenantTransaction } from "../src/db/systemTenantTransaction.js";
import { mpesaProviderFromConfig } from "../src/modules/finance/mpesaProvider.js";
import { MockPushProvider } from "../src/modules/notifications/pushProvider.js";
import { workerHandlers } from "../src/worker/handlers.js";
import { runCycle } from "../src/worker/runtime.js";
import { createTestApp } from "./support.js";
import { enableWorkerLogin, PASSWORD, resetWorkerLogin } from "./support/financeHarness.js";

/**
 * Fee invoices reach parents IN THE APP (owner decision 23 Dec 2026, migration 203). Before 203 the API never found a guardian's
 * parent account, so "app notification" and "phone notification" sent nothing. The invariants:
 *   - an invoice send tells the live parent accounts of the learner's guardians (one outbox row, one notice per account) and the
 *     parent sees it in GET /notifications once the engine has run;
 *   - a guardian without an account, with a revoked account, an archived link or an inactive record is not told;
 *   - `finance_invoice_notice_users` answers only inside a school, only to staff, only for this school's live invoice, and only
 *     (guardian_id, user_id) pairs.
 */
type Json = Record<string, any>;

describe("fee invoices in the app (migration 203)", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let workerPool: Awaited<ReturnType<typeof enableWorkerLogin>>;
  let admin: string;
  let termId: string;
  const tag = randomUUID().slice(0, 6);
  /** login IDs are `XX-` and 4 to 9 digits: a per-run number keeps them unique across runs on one database */
  const runNo = String(1000 + Math.floor(Math.random() * 9000));
  let seq = 0;

  const A = () => ctx.ids.tenantA;
  const B = () => ctx.ids.tenantB;
  const owner = async (sql: string, p: unknown[] = []): Promise<Json[]> => (await ctx.pool.query(sql, p)).rows;
  const call = (method: "GET" | "POST", url: string, token: string, payload?: unknown, tenant = A()) =>
    ctx.app.inject({ method, url, headers: { authorization: `Bearer ${token}`, "x-tenant-id": tenant }, ...(payload === undefined ? {} : { payload: payload as Json }) });
  const asUser = <T>(tenant: string, userId: string | null, fn: (tx: pg.PoolClient) => Promise<T>) =>
    withSystemTenantTransaction(ctx.runtimePool, { tenantId: tenant, userId }, fn as never) as Promise<T>;
  const noticeUsers = (tenant: string, userId: string | null, invoice: string) =>
    asUser(tenant, userId, async (tx) => (await tx.query(`SELECT guardian_id, user_id FROM public.finance_invoice_notice_users($1::uuid)`, [invoice])).rows as Json[]);

  async function login(tenantId: string, loginId: string): Promise<string> {
    const res = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/login-id", payload: { tenantId, loginId, password: PASSWORD } });
    expect(res.statusCode, res.body).toBe(200);
    return res.json().token as string;
  }
  async function newTerm(tenant: string): Promise<string> {
    const year = (await owner(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, $2, '2020-01-01', '2035-12-31') RETURNING id`, [tenant, `InApp${tag}${++seq}`]))[0]!.id;
    const term = (await owner(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, 1, $3, '2020-01-01', '2035-12-31') RETURNING id`, [tenant, year, `InAppT${tag}${seq}`]))[0]!.id;
    await owner(`INSERT INTO finance_fee_items (tenant_id, term_id, name, amount_minor) VALUES ($1, $2, 'Tuition', 1000000)`, [tenant, term]);
    return term as string;
  }
  async function learnerWithInvoice(tenant: string, term: string, name: string): Promise<{ learner: string; invoice: string }> {
    const learner = (await owner(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`, [tenant, `IA${tag}${++seq}`, name]))[0]!.id as string;
    const invoice = (await owner(`INSERT INTO finance_invoices (tenant_id, learner_id, term_id, due_on) VALUES ($1, $2, $3, '2035-12-31') RETURNING id`, [tenant, learner, term]))[0]!.id as string;
    const feeItem = (await owner(`SELECT id FROM finance_fee_items WHERE tenant_id = $1 AND term_id = $2 LIMIT 1`, [tenant, term]))[0]!.id;
    await owner(`INSERT INTO finance_invoice_lines (tenant_id, invoice_id, fee_item_id, name, amount_minor) VALUES ($1, $2, $3, 'Tuition', 1000000)`, [tenant, invoice, feeItem]);
    return { learner, invoice };
  }
  async function guardianOf(tenant: string, learner: string, name: string): Promise<string> {
    const g = (await owner(`INSERT INTO guardians (tenant_id, full_name, phone) VALUES ($1, $2, '254700000071') RETURNING id`, [tenant, name]))[0]!.id as string;
    await owner(`INSERT INTO guardian_links (tenant_id, guardian_id, learner_id, relationship) VALUES ($1, $2, $3, 'mother')`, [tenant, g, learner]);
    return g;
  }
  /** A live parent account for a guardian record (as the migrator does; the accept flow itself is covered by guardian.invitations). */
  async function accountFor(tenant: string, guardian: string, learner: string): Promise<{ userId: string; loginId: string }> {
    const userId = randomUUID();
    const loginId = `PT-${runNo}${String(++seq).padStart(3, "0")}`;
    await owner(`INSERT INTO users (id, email, password_hash, full_name, status) SELECT $1, NULL, password_hash, 'Parent', 'active' FROM users WHERE id = $2`, [userId, ctx.ids.adminA]);
    await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'parent', $3)`, [userId, tenant, loginId]);
    const inv = (await owner(
      `INSERT INTO guardian_invitations (tenant_id, guardian_id, learner_id, contact_method, contact_value, token_hash, status, expires_at,
                                         accepted_at, accepted_by, contact_verification, closed_at)
       VALUES ($1, $2, $3, 'sms', '254700000071', $4, 'accepted', now() + interval '1 day', now(), $5, 'token_and_contact_echo', now()) RETURNING id`,
      [tenant, guardian, learner, createHash("sha256").update(randomBytes(16)).digest("hex"), userId],
    ))[0]!.id;
    await owner(`INSERT INTO guardian_accounts (tenant_id, guardian_id, user_id, invitation_id) VALUES ($1, $2, $3, $4)`, [tenant, guardian, userId, inv]);
    return { userId, loginId };
  }
  const send = (invoice: string, channels: string[] = ["in_app", "push"]) =>
    call("POST", `/v1/tenants/${A()}/finance/invoices/${invoice}/send`, admin, { channels });
  const outboxOf = (invoice: string) =>
    owner(`SELECT recipient_user_ids::text[] AS recipient_user_ids, category, channels::text[] AS channels, metadata FROM notification_outbox WHERE tenant_id = $1 AND event_type = 'finance.invoice.sent' AND metadata->>'invoice_id' = $2`, [A(), invoice]);

  async function runDispatch(): Promise<void> {
    await owner(`UPDATE jobs SET run_after = now() - interval '1 second' WHERE job_type = 'notification.dispatch' AND status = 'queued'`);
    const handlers = workerHandlers(mpesaProviderFromConfig(ctx.app.appConfig), { pushProvider: new MockPushProvider() });
    for (let i = 0; i < 200; i++) if ((await runCycle(workerPool, { workerName: "invoice-inapp-worker", leaseSeconds: 60, handlers })) === "idle") return;
    throw new Error("the job queue did not drain");
  }

  beforeAll(async () => {
    ctx = await createTestApp();
    workerPool = await enableWorkerLogin(ctx.pool, ctx.runtimeUrl);
    const res = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/email", payload: { email: "admin-a@example.com", password: PASSWORD } });
    expect(res.statusCode, res.body).toBe(200);
    admin = res.json().token as string;
    termId = await newTerm(A());
  }, 120_000);
  afterAll(async () => {
    await workerPool?.end();
    await resetWorkerLogin(ctx.pool);
    await ctx.app.close();
    await ctx.runtimePool.end();
    await ctx.pool.end();
  });

  it("a guardian without an account is not told, and the send says 0 app notifications (nothing to address)", async () => {
    const { learner, invoice } = await learnerWithInvoice(A(), termId, "No Account Learner");
    await guardianOf(A(), learner, "Paper Parent");
    const res = await send(invoice);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().delivery).toMatchObject({ recipients_count: 1, in_app_queued: 0, outbox_id: null });
    expect(await outboxOf(invoice)).toHaveLength(0);
  });

  it("revoked accounts, archived links and archived guardian records are not told", async () => {
    const { learner, invoice } = await learnerWithInvoice(A(), termId, "Stale Links Learner");
    const revoked = await guardianOf(A(), learner, "Revoked Parent");
    await accountFor(A(), revoked, learner);
    await owner(`UPDATE guardian_accounts SET revoked_at = now(), revoke_reason = 'test revoke' WHERE guardian_id = $1`, [revoked]);
    const unlinked = await guardianOf(A(), learner, "Unlinked Parent");
    await accountFor(A(), unlinked, learner);
    await owner(`UPDATE guardian_links SET archived_at = now() WHERE guardian_id = $1`, [unlinked]);
    const inactive = await guardianOf(A(), learner, "Archived Parent");
    await accountFor(A(), inactive, learner);
    await owner(`UPDATE guardians SET active = false, archived_at = now() WHERE id = $1`, [inactive]);
    expect(await noticeUsers(A(), ctx.ids.adminA, invoice)).toEqual([]);
    const res = await send(invoice);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().delivery.in_app_queued).toBe(0);
    expect(await outboxOf(invoice)).toHaveLength(0);
  });

  it("an invoice send tells each live parent account once, and the parent sees it in the app", async () => {
    const { learner, invoice } = await learnerWithInvoice(A(), termId, "Wanjiku Learner");
    const mum = await guardianOf(A(), learner, "Mum");
    const dad = await guardianOf(A(), learner, "Dad");
    await guardianOf(A(), learner, "Aunt Without Account");
    const mumAcc = await accountFor(A(), mum, learner);
    const dadAcc = await accountFor(A(), dad, learner);

    const res = await send(invoice);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().delivery).toMatchObject({ recipients_count: 3, in_app_queued: 2 });
    const outbox = await outboxOf(invoice);
    expect(outbox).toHaveLength(1);
    expect([...outbox[0]!.recipient_user_ids].sort()).toEqual([mumAcc.userId, dadAcc.userId].sort());
    expect(outbox[0]).toMatchObject({ category: "finance", channels: ["in_app", "push"] });
    expect(outbox[0]!.metadata).toMatchObject({ invoice_id: invoice, learner_id: learner });

    await runDispatch();
    const notes = await owner(`SELECT recipient_user_id, title FROM notifications WHERE event_type = 'finance.invoice.sent' AND metadata->>'invoice_id' = $1`, [invoice]);
    expect(notes.map((n) => n.recipient_user_id).sort()).toEqual([mumAcc.userId, dadAcc.userId].sort());
    expect(notes[0]!.title).toContain("Wanjiku Learner");

    const mumToken = await login(A(), mumAcc.loginId);
    const list = await call("GET", `/v1/tenants/${A()}/notifications`, mumToken);
    expect(list.statusCode, list.body).toBe(200);
    const mine = (list.json().notifications as Json[]).filter((n) => n.metadata?.invoice_id === invoice);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ category: "finance", read_at: null });
  });

  it("e-mail and text only (no app channel) asks nobody's account and queues nothing", async () => {
    const { learner, invoice } = await learnerWithInvoice(A(), termId, "Email Only Learner");
    const g = await guardianOf(A(), learner, "Email Parent");
    await accountFor(A(), g, learner);
    const res = await send(invoice, ["email"]);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().delivery.in_app_queued).toBe(0);
    expect(await outboxOf(invoice)).toHaveLength(0);
  });

  it("a term send counts the app notifications of every invoice", async () => {
    const term = await newTerm(A());
    for (const name of ["Term One", "Term Two"]) {
      const { learner } = await learnerWithInvoice(A(), term, name);
      const g = await guardianOf(A(), learner, `${name} Parent`);
      await accountFor(A(), g, learner);
    }
    const res = await call("POST", `/v1/tenants/${A()}/finance/terms/${term}/invoices/send`, admin, { channels: ["in_app"], status_filter: "all" });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().bulk_delivery).toMatchObject({ invoices_processed: 2, in_app_queued: 2 });
  });

  describe("finance_invoice_notice_users (the database's own rules)", () => {
    let invoice: string;
    let parent: { userId: string; loginId: string };
    let guardian: string;
    beforeAll(async () => {
      const made = await learnerWithInvoice(A(), termId, "Rules Learner");
      invoice = made.invoice;
      guardian = await guardianOf(A(), made.learner, "Rules Parent");
      parent = await accountFor(A(), guardian, made.learner);
    });

    it("answers the school's staff with (guardian_id, user_id) pairs and nothing else", async () => {
      const got = await noticeUsers(A(), ctx.ids.adminA, invoice);
      expect(got).toEqual([{ guardian_id: guardian, user_id: parent.userId }]);
      expect(await noticeUsers(A(), ctx.ids.teacherA, invoice)).toHaveLength(1);
    });

    it("needs a school and a person (42501), and answers nothing to a parent", async () => {
      await expect(noticeUsers(A(), null, invoice)).rejects.toMatchObject({ code: "42501" });
      expect(await noticeUsers(A(), ctx.ids.parentA, invoice)).toEqual([]);
      expect(await noticeUsers(A(), parent.userId, invoice)).toEqual([]);
    });

    it("answers nothing for another school's invoice, an unknown id or a voided invoice", async () => {
      expect(await noticeUsers(B(), ctx.ids.teacherB, invoice)).toEqual([]);
      expect(await noticeUsers(A(), ctx.ids.adminA, randomUUID())).toEqual([]);
      const { learner, invoice: voided } = await learnerWithInvoice(A(), termId, "Voided Learner");
      const g = await guardianOf(A(), learner, "Voided Parent");
      await accountFor(A(), g, learner);
      expect(await noticeUsers(A(), ctx.ids.adminA, voided)).toHaveLength(1);
      await owner(`UPDATE finance_invoices SET voided_at = now(), voided_by = $2, void_reason = 'test void' WHERE id = $1`, [voided, ctx.ids.adminA]);
      expect(await noticeUsers(A(), ctx.ids.adminA, voided)).toEqual([]);
    });

    it("a staff member who has left (archived membership) gets nothing", async () => {
      const staff = randomUUID();
      await owner(`INSERT INTO users (id, email, password_hash, full_name, status) SELECT $1, NULL, password_hash, 'Leaver', 'active' FROM users WHERE id = $2`, [staff, ctx.ids.adminA]);
      await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'staff', $3)`, [staff, A(), `ST-${runNo}999`]);
      expect(await noticeUsers(A(), staff, invoice)).toHaveLength(1);
      await owner(`UPDATE school_memberships SET archived_at = now() WHERE user_id = $1 AND tenant_id = $2`, [staff, A()]);
      expect(await noticeUsers(A(), staff, invoice)).toEqual([]);
    });
  });
});
