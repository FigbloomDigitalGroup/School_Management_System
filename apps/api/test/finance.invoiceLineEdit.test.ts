import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Tx } from "../src/db/sql.js";
import { withSystemTenantTransaction } from "../src/db/systemTenantTransaction.js";
import { hashPassword } from "../src/modules/identity/password.js";
import { billTerm } from "../src/modules/finance/invoices.js";
import { buildInvoicePdfForTenant, invoicePdfLines } from "../src/modules/finance/invoicePdf.js";
import { childFees } from "../src/modules/family/fees.js";
import { createTestApp, type FixtureIds } from "./support.js";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";

/**
 * Edit a fee on an invoice (migration 209). Owner decision 23 Dec 2026: "without leaving the old figure staying on record and we dont need to have a
 * reason for that edit". So the line itself changes: the invoice, its totals, the PDF and the family's Fees read show the new amount only; no change of
 * the total is written and none is listed. The floors of "Change total" still hold (never below what is paid or charged), a voided invoice and a fee
 * taken off (migration 205) cannot change, and only a school administrator may edit.
 */

type Json = Record<string, any>;
const PASSWORD = "correct-horse-battery";
const ksh = (n: number) => n * 100;
const FEES = ksh(14_500); // School fees 12,500 + Swimming 2,000
const F = "/v1/tenants/{tenantId}/finance";

describe("edit a fee on an invoice", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: FixtureIds;
  let admin: string;
  let teacher: string;
  let adminB: string;
  let seq = 0;
  const spec = loadSpec();
  const A = () => ids.tenantA;
  const owner = async <R extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = []) => (await ctx.pool.query<R>(sql, params)).rows;
  const asApp = <R>(tenant: string, fn: (tx: Tx) => Promise<R>) => withSystemTenantTransaction(ctx.runtimePool, { tenantId: tenant, userId: ids.adminA }, fn);
  type Method = "GET" | "POST" | "PUT" | "PATCH";
  const api = (method: Method, path: string, payload?: unknown, token = admin, tenant = A(), headers: Record<string, string> = {}) =>
    ctx.app.inject({
      method,
      url: `/v1/tenants/${tenant}/finance${path}`,
      headers: { authorization: `Bearer ${token}`, "x-tenant-id": tenant, ...headers },
      ...(payload === undefined ? {} : { payload: payload as Json }),
    });
  const ok = async (method: Method, path: string, payload?: unknown, status = 200) => {
    const res = await api(method, path, payload);
    expect(res.statusCode, `${method} ${path} ${res.body}`).toBe(status);
    return res.json() as Json;
  };
  const conforms = (method: "GET" | "POST", template: string, body: unknown, status = 200) => {
    const schema = responseSchema(spec, method, template, status);
    expect(typeof schema, template).toBe("object");
    const errs = validate(spec, schema, body);
    expect(errs, `${template}: ${errs.join("; ")}`).toEqual([]);
  };
  const bill = (termId: string) => asApp(A(), (tx) => billTerm(tx, { tenantId: A(), actorUserId: ids.adminA, term_id: termId, due_on: "2035-12-31" }));
  const invoiceOf = async (termId: string, learnerId: string) =>
    (await owner<{ id: string }>(`SELECT id FROM finance_invoices WHERE tenant_id = $1 AND term_id = $2 AND learner_id = $3 AND voided_at IS NULL`, [A(), termId, learnerId]))[0]!.id;
  const lineOf = async (invoiceId: string, name: string) =>
    (await owner<{ id: string }>(`SELECT id FROM finance_invoice_lines WHERE invoice_id = $1 AND name LIKE $2`, [invoiceId, `${name}%`]))[0]!.id;
  const amountOf = async (lineId: string) => Number((await owner<{ amount_minor: string }>(`SELECT amount_minor FROM finance_invoice_lines WHERE id = $1`, [lineId]))[0]!.amount_minor);
  const detail = (invoiceId: string) => ok("GET", `/invoices/${invoiceId}`);
  const invoice = async (invoiceId: string) => (await detail(invoiceId)).invoice as Json;
  const edit = (invoiceId: string, lineId: string, body: Json, token = admin, tenant = A(), headers: Record<string, string> = {}) =>
    api("POST", `/invoices/${invoiceId}/lines/${lineId}/amount`, body, token, tenant, headers);
  const adjustmentsOf = (invoiceId: string) => owner(`SELECT id FROM finance_invoice_adjustments WHERE invoice_id = $1`, [invoiceId]);

  type School = Awaited<ReturnType<typeof school>>;
  /** A fresh academic year with one current term, a form-4 class and two fees: School fees 12,500 and Swimming 2,000. */
  async function school() {
    seq++;
    const tag = `${seq}${randomUUID().slice(0, 4)}`;
    const year = (await owner<{ id: string }>(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, $2, '2020-01-01', '2035-12-31') RETURNING id`, [A(), `LE${tag}`]))[0]!.id;
    const term = (await owner<{ id: string }>(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, 1, $3, '2020-01-01', '2035-12-31') RETURNING id`, [A(), year, `LE${tag} T1`]))[0]!.id;
    const form4 = (await owner<{ id: string }>(`INSERT INTO classes (tenant_id, academic_year_id, name, form_level) VALUES ($1, $2, $3, 4) RETURNING id`, [A(), year, `LE${tag} G4`]))[0]!.id;
    await owner(`UPDATE academic_terms SET is_current = false WHERE tenant_id = $1 AND is_current`, [A()]);
    await owner(`UPDATE academic_terms SET is_current = true WHERE id = $1`, [term]);
    const fee = async (name: string, amount: number) =>
      (await ok("POST", "/fees", { name: `${name} ${tag}`, applies_to: "all", amounts: [{ term_id: term, amount_minor: ksh(amount) }] }, 201)).fee.id as string;
    const tuition = await fee("School fees", 12_500);
    const swim = await fee("Swimming", 2_000);
    return { year, term, form4, tag, tuition, swim };
  }
  async function learner(s: School, no: string) {
    const id = (await owner<{ id: string }>(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`, [A(), `${s.tag}-${no}`, `Learner ${no} ${s.tag}`]))[0]!.id;
    await owner(`INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id) VALUES ($1, $2, $3, $4)`, [A(), id, s.form4, s.year]);
    return id;
  }
  /** A school with one learner billed: the invoice and its two lines. */
  async function billedInvoice() {
    const s = await school();
    const l = await learner(s, "a");
    await bill(s.term);
    const inv = await invoiceOf(s.term, l);
    return { s, learner: l, inv, tuition: await lineOf(inv, "School fees"), swim: await lineOf(inv, "Swimming") };
  }

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    const login = async (body: Json) => {
      const res = await ctx.app.inject({ method: "POST", url: body.email ? "/v1/auth/login/email" : "/v1/auth/login/login-id", payload: body });
      expect(res.statusCode, res.body).toBe(200);
      return res.json().token as string;
    };
    admin = await login({ email: "admin-a@example.com", password: PASSWORD });
    teacher = await login({ tenantId: A(), loginId: "TC-0001", password: PASSWORD });
    const email = `le-admin-b-${randomUUID().slice(0, 6)}@example.com`;
    const uid = (await owner<{ id: string }>(`INSERT INTO users (email, password_hash, full_name, status) VALUES ($1, $2, 'LE Admin B', 'active') RETURNING id`, [email, await hashPassword(PASSWORD)]))[0]!.id;
    await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'school_admin', 'AD-7782')`, [uid, ids.tenantB]);
    adminB = await login({ email, password: PASSWORD });
  }, 180_000);
  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });
  // each test bills the whole school, so only its own learners may be active
  beforeEach(async () => {
    await owner(`UPDATE learners SET active = false, archived_at = now() WHERE tenant_id = $1 AND active`, [A()]);
  });

  it("the line takes the new amount and the totals follow; nothing else is written or listed, and the old amount is kept nowhere", async () => {
    const { s, learner: l, inv, tuition, swim } = await billedInvoice();
    const res = await edit(inv, tuition, { expected_amount_minor: ksh(12_500), amount_minor: ksh(11_000) });
    expect(res.statusCode, res.body).toBe(200);
    conforms("POST", `${F}/invoices/{invoiceId}/lines/{lineId}/amount`, res.json());
    expect(res.json().invoice).toMatchObject({ lines_minor: ksh(13_000), adjustments_minor: 0, total_minor: ksh(13_000), balance_minor: ksh(13_000) });

    const d = await detail(inv);
    conforms("GET", `${F}/invoices/{invoiceId}`, d);
    expect((d.lines as Json[]).map((x) => [x.id, x.amount_minor])).toEqual([[tuition, ksh(11_000)], [swim, ksh(2_000)]]);
    expect(d.adjustments).toEqual([]);
    expect(d.charges).toEqual([]);
    expect(await adjustmentsOf(inv)).toEqual([]);

    // the security log says a fee on the invoice was edited, by whom; it carries neither amount
    const events = await owner<{ actor_user_id: string; detail: Json }>(
      `SELECT actor_user_id, detail FROM security_audit_events WHERE tenant_id = $1 AND event_type = 'finance.invoice.line_amount_changed' AND detail->>'invoiceId' = $2`,
      [A(), inv],
    );
    expect(events).toEqual([{ actor_user_id: ids.adminA, detail: { invoiceId: inv, lineId: tuition } }]);

    // the family's Fees read and the PDF show the new amount only
    const family = await asApp(A(), (tx) => childFees(tx, { tenantId: A(), learnerId: l }));
    expect(family[0]!.lines.map((x) => [x.name, x.amount_minor])).toEqual([[`School fees ${s.tag}`, ksh(11_000)], [`Swimming ${s.tag}`, ksh(2_000)]]);
    expect(family[0]!).toMatchObject({ total_minor: ksh(13_000), lines_minor: ksh(13_000), adjustments_minor: 0 });
    const { data } = await asApp(A(), (tx) => buildInvoicePdfForTenant(tx, { tenantId: A(), invoiceId: inv }));
    const text = invoicePdfLines(data).join("\n");
    expect(text).toMatch(/11,000/);
    expect(text).not.toMatch(/12,500/);

    // raising it works the same way
    const up = await edit(inv, swim, { expected_amount_minor: ksh(2_000), amount_minor: ksh(2_500) });
    expect(up.statusCode, up.body).toBe(200);
    expect(up.json().invoice.total_minor).toBe(ksh(13_500));
    expect(await adjustmentsOf(inv)).toEqual([]);
  });

  it("works on a part-paid invoice down to what is paid, never below; charges stay a floor too", async () => {
    const { inv, tuition, swim } = await billedInvoice();
    await ok("POST", "/payments", { invoice_id: inv, amount_minor: ksh(10_000), method: "cash" }, 201);
    // 14,500 - 12,500 + 7,000 = 9,000 < 10,000 paid
    const below = await edit(inv, tuition, { expected_amount_minor: ksh(12_500), amount_minor: ksh(7_000) });
    expect(below.statusCode, below.body).toBe(400);
    expect(below.json().error.message).toMatch(/below what is already paid/);
    expect(await amountOf(tuition)).toBe(ksh(12_500));
    // exactly what is paid is allowed: the invoice is then paid
    const exact = await edit(inv, tuition, { expected_amount_minor: ksh(12_500), amount_minor: ksh(8_000) });
    expect(exact.statusCode, exact.body).toBe(200);
    expect(exact.json().invoice).toMatchObject({ total_minor: ksh(10_000), paid_minor: ksh(10_000), balance_minor: 0, status: "paid" });
    // and back up: the balance comes back
    const up = await edit(inv, swim, { expected_amount_minor: ksh(2_000), amount_minor: ksh(3_000) });
    expect(up.json().invoice).toMatchObject({ total_minor: ksh(11_000), balance_minor: ksh(1_000) });
  });

  it("a discount larger than the fees left would be is refused: the total never goes below the charges (here none)", async () => {
    const { inv, tuition } = await billedInvoice();
    const disc = await api("POST", `/invoices/${inv}/discounts`, { expected_total_minor: FEES, amount_minor: ksh(10_000), reason: "Bursary" });
    expect(disc.statusCode, disc.body).toBe(200);
    // fees 14,500 - 12,500 + 2,000 = 4,000, less the 10,000 discount = -6,000
    const res = await edit(inv, tuition, { expected_amount_minor: ksh(12_500), amount_minor: ksh(2_000) });
    expect(res.statusCode, res.body).toBe(400);
    expect(await amountOf(tuition)).toBe(ksh(12_500));
    // 14,500 - 12,500 + 9,000 = 11,000, less 10,000 = 1,000: fine, and the discount stays the shillings it was
    const fine = await edit(inv, tuition, { expected_amount_minor: ksh(12_500), amount_minor: ksh(9_000) });
    expect(fine.statusCode, fine.body).toBe(200);
    expect(fine.json().invoice).toMatchObject({ lines_minor: ksh(11_000), adjustments_minor: -ksh(10_000), total_minor: ksh(1_000) });
  });

  it("refusals: a voided invoice, a fee taken off, a stale amount, the same amount, not whole shillings, zero, another invoice's line; nothing changes", async () => {
    const { s, inv, tuition, swim } = await billedInvoice();
    const refused = async (invoiceId: string, lineId: string, body: Json, status: number, message?: RegExp) => {
      const res = await edit(invoiceId, lineId, body);
      expect(res.statusCode, res.body).toBe(status);
      if (message) expect(res.json().error.message).toMatch(message);
    };
    await refused(inv, tuition, { expected_amount_minor: ksh(12_000), amount_minor: ksh(11_000) }, 409, /changed meanwhile/);
    await refused(inv, tuition, { expected_amount_minor: ksh(12_500), amount_minor: ksh(12_500) }, 400, /same as the current amount/);
    await refused(inv, tuition, { expected_amount_minor: ksh(12_500), amount_minor: ksh(11_000) + 50 }, 400, /whole shillings/);
    await refused(inv, tuition, { expected_amount_minor: ksh(12_500), amount_minor: 0 }, 400);
    await refused(inv, tuition, { expected_amount_minor: ksh(12_500), amount_minor: -ksh(100) }, 400);
    await refused(inv, tuition, { expected_amount_minor: ksh(12_500) }, 400);
    await refused(inv, tuition, { expected_amount_minor: ksh(12_500), amount_minor: ksh(11_000), reason: "not asked for" }, 400);
    await refused(inv, randomUUID(), { expected_amount_minor: ksh(12_500), amount_minor: ksh(11_000) }, 404);
    await refused(randomUUID(), tuition, { expected_amount_minor: ksh(12_500), amount_minor: ksh(11_000) }, 404);
    expect((await api("POST", `/invoices/${inv}/lines/not-a-uuid/amount`, { expected_amount_minor: ksh(12_500), amount_minor: ksh(11_000) })).statusCode).toBe(400);

    // another learner's invoice, with this invoice's line
    const other = await learner(s, "b");
    await bill(s.term);
    const otherInv = await invoiceOf(s.term, other);
    await refused(otherInv, tuition, { expected_amount_minor: ksh(12_500), amount_minor: ksh(11_000) }, 404);

    // a fee taken off with Take a fee off is gone from the invoice (migration 212): there is nothing left to edit
    const otherSwim = await lineOf(otherInv, "Swimming");
    const off = await api("POST", "/fee-removals", { term_id: s.term, line_ids: [otherSwim], reason: "Swimming is optional" });
    expect(off.statusCode, off.body).toBe(201);
    expect(off.json().fee_removal).toMatchObject({ lines_removed: 1 });
    await refused(otherInv, otherSwim, { expected_amount_minor: ksh(2_000), amount_minor: ksh(1_000) }, 404);

    // a fee taken off the old way (migration 205, before 212 deleted the line instead; a voided invoice may still have one; only the table's
    // owner can write one now) keeps the amount that came off
    await owner(
      `INSERT INTO finance_invoice_adjustments (tenant_id, invoice_id, from_total_minor, to_total_minor, delta_minor, reason, created_by, kind, removed_line_id)
       VALUES ($1, $2, $3, $4, $5, 'Swimming is optional', $6, 'fee_removed', $7)`,
      [A(), inv, FEES, FEES - ksh(2_000), -ksh(2_000), ids.adminA, swim],
    );
    await refused(inv, swim, { expected_amount_minor: ksh(2_000), amount_minor: ksh(1_000) }, 409, /taken off/);

    // a voided invoice is final
    await ok("POST", `/invoices/${inv}/void`, { reason: "Billed in error" });
    await refused(inv, tuition, { expected_amount_minor: ksh(12_500), amount_minor: ksh(11_000) }, 409, /voided/);

    expect([await amountOf(tuition), await amountOf(swim)]).toEqual([ksh(12_500), ksh(2_000)]);
  });

  it("is safe to send twice: the same key answers the first result; the same key with another amount is refused", async () => {
    const { inv, tuition } = await billedInvoice();
    const key = randomUUID();
    const body = { expected_amount_minor: ksh(12_500), amount_minor: ksh(12_000) };
    const first = await edit(inv, tuition, body, admin, A(), { "idempotency-key": key });
    const second = await edit(inv, tuition, body, admin, A(), { "idempotency-key": key });
    expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
    expect(second.headers["idempotent-replayed"]).toBe("true");
    expect(second.json().invoice.total_minor).toBe(ksh(14_000));
    expect((await edit(inv, tuition, { ...body, amount_minor: ksh(11_500) }, admin, A(), { "idempotency-key": key })).statusCode).toBe(422);
    expect(await amountOf(tuition)).toBe(ksh(12_000));
  });

  describe("permissions, tenant isolation and database guards", () => {
    it("only a school administrator edits; the bursar (the Fees area) and a teacher cannot", async () => {
      const { inv, tuition } = await billedInvoice();
      const body = { expected_amount_minor: ksh(12_500), amount_minor: ksh(11_000) };
      expect((await edit(inv, tuition, body, teacher)).statusCode).toBe(403);
      expect((await edit(inv, tuition, body, "not-a-token")).statusCode).toBe(401);
      await owner(`INSERT INTO staff_area_grants (tenant_id, user_id, area) VALUES ($1, $2, 'fees') ON CONFLICT DO NOTHING`, [A(), ids.teacherA]);
      try {
        expect((await edit(inv, tuition, body, teacher)).statusCode).toBe(403);
        expect((await api("GET", `/invoices/${inv}`, undefined, teacher)).statusCode).toBe(200);
      } finally {
        await owner(`DELETE FROM staff_area_grants WHERE user_id = $1 AND area = 'fees'`, [ids.teacherA]);
      }
      expect(await amountOf(tuition)).toBe(ksh(12_500));
      expect((await edit(inv, tuition, body)).statusCode).toBe(200);
    });

    it("a second school can neither see nor edit the first school's invoice lines", async () => {
      const { inv, tuition } = await billedInvoice();
      const body = { expected_amount_minor: ksh(12_500), amount_minor: ksh(1_000) };
      expect((await edit(inv, tuition, body, adminB, ids.tenantB)).statusCode).toBe(404);
      expect((await edit(inv, tuition, body, adminB, A())).statusCode).toBe(403);
      expect(await amountOf(tuition)).toBe(ksh(12_500));
    });

    it("the database lets the application change a line's amount only, under the guard, and the totals follow", async () => {
      const { inv, tuition, swim } = await billedInvoice();
      const run = (sql: string, params: unknown[]) => asApp(A(), (tx) => tx.query(sql, params));
      // of the columns, only amount_minor is granted (since migration 212 a whole line may also be deleted, under its own guard: finance.feeRemoval.test.ts)
      for (const col of ["name = 'x'", "fee_item_id = fee_item_id", "invoice_id = invoice_id", "category_name = 'x'", "missed_fees_run_id = NULL"]) {
        await expect(run(`UPDATE finance_invoice_lines SET ${col} WHERE id = $1`, [tuition])).rejects.toMatchObject({ code: "42501" });
      }
      // the guard: whole shillings above zero, never below paid or charged
      await expect(run(`UPDATE finance_invoice_lines SET amount_minor = $2 WHERE id = $1`, [tuition, ksh(1_000) + 1])).rejects.toMatchObject({ code: "23514" });
      await expect(run(`UPDATE finance_invoice_lines SET amount_minor = 0 WHERE id = $1`, [tuition])).rejects.toMatchObject({ code: "23514" });
      await owner(`INSERT INTO finance_charges (tenant_id, invoice_id, amount_minor, reason, created_by) VALUES ($1, $2, $3, 'Trip', $4)`, [A(), inv, ksh(1_000), ids.adminA]);
      await ok("POST", "/payments", { invoice_id: inv, amount_minor: ksh(5_000), method: "cash" }, 201);
      // 15,500 - 12,500 + 1,000 = 4,000 < 5,000 paid
      await expect(run(`UPDATE finance_invoice_lines SET amount_minor = $2 WHERE id = $1`, [tuition, ksh(1_000)])).rejects.toMatchObject({ code: "23514" });
      await run(`UPDATE finance_invoice_lines SET amount_minor = $2 WHERE id = $1`, [tuition, ksh(2_000)]);
      expect(await invoice(inv)).toMatchObject({ lines_minor: ksh(4_000), charges_minor: ksh(1_000), total_minor: ksh(5_000), paid_minor: ksh(5_000), status: "paid" });
      expect(await amountOf(swim)).toBe(ksh(2_000));
      // a fee taken off the old way (on a fresh, unpaid invoice; only the table's owner can write one since migration 212), then a direct
      // edit of it, is refused by the database too
      const fresh = await billedInvoice();
      await owner(
        `INSERT INTO finance_invoice_adjustments (tenant_id, invoice_id, from_total_minor, to_total_minor, delta_minor, reason, created_by, kind, removed_line_id)
         VALUES ($1, $2, $3, $4, $5, 'Guard test', $6, 'fee_removed', $7)`,
        [A(), fresh.inv, FEES, FEES - ksh(2_000), -ksh(2_000), ids.adminA, fresh.swim],
      );
      await expect(run(`UPDATE finance_invoice_lines SET amount_minor = $2 WHERE id = $1`, [fresh.swim, ksh(1_000)])).rejects.toMatchObject({ code: "23514" });
      // a voided invoice's line cannot change
      await ok("POST", `/invoices/${fresh.inv}/void`, { reason: "Billed in error" });
      await expect(run(`UPDATE finance_invoice_lines SET amount_minor = $2 WHERE id = $1`, [fresh.tuition, ksh(1_000)])).rejects.toMatchObject({ code: "23514" });
    });
  });
});
