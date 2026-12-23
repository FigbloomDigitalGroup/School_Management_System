import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Tx } from "../src/db/sql.js";
import { withSystemTenantTransaction } from "../src/db/systemTenantTransaction.js";
import { hashPassword } from "../src/modules/identity/password.js";
import { billTerm } from "../src/modules/finance/invoices.js";
import { percentOfFeesMinor, percentToBp } from "../src/modules/finance/invoiceDiscounts.js";
import { createTestApp, type FixtureIds } from "./support.js";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";

/**
 * A discount on a learner's school fees (migration 198): one term's invoice, an amount or a percentage of the invoice's fees, with a reason,
 * given by a school administrator only; and the Fee discounts report, which the bursar reads too. The fees follow the Lite View Junior Academy
 * sheet: a Term 1 invoice of 16,500.
 */

type Json = Record<string, any>;
const PASSWORD = "correct-horse-battery";
const ksh = (n: number) => n * 100;
const FEES = ksh(16_500);

describe("fee discounts: give one on an invoice, and the report", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: FixtureIds;
  let admin: string;
  let teacher: string;
  let adminB: string;
  let seq = 0;
  const spec = loadSpec();
  const A = () => ids.tenantA;
  const T = "/v1/tenants/{tenantId}/finance";
  const owner = async <R extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = []) => (await ctx.pool.query<R>(sql, params)).rows;
  const asApp = <R>(tenant: string, fn: (tx: Tx) => Promise<R>) => withSystemTenantTransaction(ctx.runtimePool, { tenantId: tenant, userId: ids.adminA }, fn);
  const api = (method: "GET" | "POST", path: string, payload?: unknown, token = admin, tenant = A(), headers: Record<string, string> = {}) =>
    ctx.app.inject({
      method,
      url: `/v1/tenants/${tenant}/finance${path}`,
      headers: { authorization: `Bearer ${token}`, "x-tenant-id": tenant, ...headers },
      ...(payload === undefined ? {} : { payload: payload as Json }),
    });
  const ok = async (method: "GET" | "POST", path: string, payload?: unknown, status = 200) => {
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
  const detail = (invoiceId: string) => ok("GET", `/invoices/${invoiceId}`);
  const total = async (invoiceId: string) => ((await detail(invoiceId)).invoice as Json).total_minor as number;
  const discount = (invoiceId: string, body: Json, token = admin, headers: Record<string, string> = {}) =>
    api("POST", `/invoices/${invoiceId}/discounts`, body, token, A(), headers);
  const report = (termId: string, token = admin) => api("GET", `/reports/discounts?term_id=${termId}`, undefined, token);
  const discountRows = (invoiceId: string) =>
    owner<{ delta_minor: string; kind: string | null; discount_percent: string | null }>(
      `SELECT delta_minor, kind, discount_percent FROM finance_invoice_adjustments WHERE invoice_id = $1 ORDER BY created_at, id`, [invoiceId]);

  type School = Awaited<ReturnType<typeof school>>;
  /** A fresh academic year with two terms (the first is the CURRENT term), classes for form levels 4 and 5, and the Term 1 fees billed below. */
  async function school() {
    seq++;
    const tag = `${seq}${randomUUID().slice(0, 4)}`;
    const year = (await owner<{ id: string }>(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, $2, '2020-01-01', '2035-12-31') RETURNING id`, [A(), `DS${tag}`]))[0]!.id;
    const t: string[] = [];
    for (let i = 1; i <= 2; i++) {
      t.push((await owner<{ id: string }>(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, $3, $4, '2020-01-01', '2035-12-31') RETURNING id`, [A(), year, i, `DS${tag} T${i}`]))[0]!.id);
    }
    const forms: Record<number, string> = {};
    for (const f of [4, 5]) {
      forms[f] = (await owner<{ id: string }>(`INSERT INTO classes (tenant_id, academic_year_id, name, form_level) VALUES ($1, $2, $3, $4) RETURNING id`, [A(), year, `DS${tag} G${f}`, f]))[0]!.id;
    }
    await owner(`UPDATE academic_terms SET is_current = false WHERE tenant_id = $1 AND is_current`, [A()]);
    await owner(`UPDATE academic_terms SET is_current = true WHERE id = $1`, [t[0]]);
    // Term 1: 500 + 500 + 1,500 + 500 + 500 + 500 + 12,500 = 16,500; Term 2: 12,500
    const fees: Array<[string, number]> = [["Maintenance", 500], ["Assessment book", 500], ["Coding and robotics", 1_500], ["Diary", 500], ["French", 500], ["Exam", 500], ["School fees", 12_500]];
    for (const [name, amount] of fees) {
      const amounts = [{ term_id: t[0], amount_minor: ksh(amount) }, ...(name === "School fees" ? [{ term_id: t[1], amount_minor: ksh(amount) }] : [])];
      await ok("POST", "/fees", { name: `${name} ${tag}`, applies_to: "all", amounts }, 201);
    }
    return { year, t: t as [string, string], forms, tag };
  }
  async function learner(s: School, no: string, form?: 4 | 5) {
    const id = (await owner<{ id: string }>(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`, [A(), `${s.tag}-${no}`, `Learner ${no} ${s.tag}`]))[0]!.id;
    if (form) await owner(`INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id) VALUES ($1, $2, $3, $4)`, [A(), id, s.forms[form], s.year]);
    return id;
  }
  /** A school with one learner in form 4, billed for Term 1 (16,500). */
  async function billed() {
    const s = await school();
    const l = await learner(s, "a", 4);
    await bill(s.t[0]);
    return { s, l, invoice: await invoiceOf(s.t[0], l) };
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
    const email = `ds-admin-b-${randomUUID().slice(0, 6)}@example.com`;
    const uid = (await owner<{ id: string }>(`INSERT INTO users (email, password_hash, full_name, status) VALUES ($1, $2, 'DS Admin B', 'active') RETURNING id`, [email, await hashPassword(PASSWORD)]))[0]!.id;
    await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'school_admin', 'AD-7779')`, [uid, ids.tenantB]);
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

  // ------------------------------------------------------------------------------------------------ the arithmetic
  it("a percentage is that share of the fees, to the nearest whole shilling; it has at most two decimals, above 0 and at most 100", () => {
    expect(percentOfFeesMinor(FEES, percentToBp(10)!)).toBe(ksh(1_650));
    expect(percentOfFeesMinor(FEES, percentToBp(12.5)!)).toBe(ksh(2_063)); // 2,062.50 -> 2,063
    expect(percentOfFeesMinor(FEES, percentToBp(33.33)!)).toBe(ksh(5_499)); // 5,499.45 -> 5,499
    expect(percentOfFeesMinor(FEES, percentToBp(100)!)).toBe(FEES);
    expect(percentOfFeesMinor(ksh(100_000_000), percentToBp(99.99)!)).toBe(ksh(99_990_000));
    expect(percentToBp(0.07)).toBe(7); // a float that is not exact in binary is still two decimals
    for (const bad of [0, -5, 100.01, 12.345, Number.NaN, Number.POSITIVE_INFINITY]) expect(percentToBp(bad), String(bad)).toBeNull();
  });

  // ------------------------------------------------------------------------------------------------ giving a discount
  describe("giving a discount", () => {
    it("a percentage of the fees comes off the total; the detail marks it a discount; the audit event says so without the reason", async () => {
      const { invoice } = await billed();
      const res = await discount(invoice, { expected_total_minor: FEES, percent: 10, reason: "  Sibling discount " });
      expect(res.statusCode, res.body).toBe(200);
      conforms("POST", `${T}/invoices/{invoiceId}/discounts`, res.json());
      expect(res.json().invoice).toMatchObject({ lines_minor: FEES, adjustments_minor: -ksh(1_650), total_minor: ksh(14_850), balance_minor: ksh(14_850) });

      const d = await detail(invoice);
      conforms("GET", `${T}/invoices/{invoiceId}`, d);
      expect(d.adjustments).toEqual([
        expect.objectContaining({ from_total_minor: FEES, to_total_minor: ksh(14_850), delta_minor: -ksh(1_650), reason: "Sibling discount", kind: "discount", discount_percent: 10, created_by: ids.adminA }),
      ]);
      const [event] = await owner<{ detail: Json }>(`SELECT detail FROM security_audit_events WHERE tenant_id = $1 AND event_type = 'finance.invoice.adjusted' AND detail->>'invoiceId' = $2`, [A(), invoice]);
      expect(event!.detail).toEqual({ invoiceId: invoice, fromTotalMinor: FEES, toTotalMinor: ksh(14_850), kind: "discount", discountMinor: ksh(1_650), discountPercent: 10 });
      expect(JSON.stringify(event!.detail)).not.toContain("Sibling");
    });

    it("an amount comes off as it is; a second discount adds to the first; a plain change of total stays a change of total", async () => {
      const { invoice } = await billed();
      await ok("POST", `/invoices/${invoice}/discounts`, { expected_total_minor: FEES, amount_minor: ksh(1_000), reason: "Staff child" });
      await ok("POST", `/invoices/${invoice}/adjustments`, { expected_total_minor: ksh(15_500), new_total_minor: ksh(15_000), reason: "Bursary" });
      await ok("POST", `/invoices/${invoice}/discounts`, { expected_total_minor: ksh(15_000), percent: 12.5, reason: "Early payment" });
      expect(await total(invoice)).toBe(ksh(15_000 - 2_063));
      expect(await discountRows(invoice)).toEqual([
        { delta_minor: String(-ksh(1_000)), kind: "discount", discount_percent: null },
        { delta_minor: String(-ksh(500)), kind: null, discount_percent: null },
        { delta_minor: String(-ksh(2_063)), kind: "discount", discount_percent: "12.50" },
      ]);
      expect(((await detail(invoice)).adjustments as Json[]).map((a) => [a.kind, a.discount_percent])).toEqual([["discount", null], [null, null], ["discount", 12.5]]);
    });

    it("only the fees are discounted: a percentage ignores the charges on top, and the total never goes below them", async () => {
      const { invoice } = await billed();
      await ok("POST", `/invoices/${invoice}/charges`, { amount_minor: ksh(2_800), reason: "Uniform" });
      expect(await total(invoice)).toBe(FEES + ksh(2_800));
      await ok("POST", `/invoices/${invoice}/discounts`, { expected_total_minor: FEES + ksh(2_800), percent: 10, reason: "Sibling discount" });
      expect(await total(invoice)).toBe(FEES + ksh(2_800) - ksh(1_650));
      // the whole of the fees may come off; the charges stay
      const all = await discount(invoice, { expected_total_minor: FEES + ksh(1_150), percent: 90, reason: "Full bursary" });
      expect(all.statusCode, all.body).toBe(200);
      expect(all.json().invoice.total_minor).toBe(ksh(2_800));
    });

    it("refuses what would not add up: both or neither of amount and percent, a bad percentage or amount, a short reason, more than the fees, below what is paid", async () => {
      const { invoice } = await billed();
      const base = { expected_total_minor: FEES, reason: "Sibling discount" };
      for (const [body, what] of [
        [{ ...base, amount_minor: ksh(100), percent: 10 }, "both"],
        [{ ...base }, "neither"],
        [{ ...base, percent: 0 }, "0%"],
        [{ ...base, percent: 100.5 }, "over 100%"],
        [{ ...base, percent: 12.345 }, "three decimals"],
        [{ ...base, percent: "10" }, "a string"],
        [{ ...base, amount_minor: 5_050 }, "half a shilling"],
        [{ ...base, amount_minor: 0 }, "nothing"],
        [{ ...base, amount_minor: ksh(100), reason: "ok" }, "a short reason"],
        [{ ...base, amount_minor: ksh(100), extra: 1 }, "an unknown field"],
        [{ ...base, amount_minor: FEES + ksh(1) }, "more than the fees"],
      ] as Array<[Json, string]>) {
        const res = await discount(invoice, body);
        expect(res.statusCode, `${what}: ${res.body}`).toBe(400);
      }
      expect(await discountRows(invoice)).toEqual([]);

      await ok("POST", `/invoices/${invoice}/discounts`, { ...base, percent: 60 });
      const over = await discount(invoice, { expected_total_minor: FEES - ksh(9_900), percent: 50, reason: "Second discount" });
      expect(over.statusCode).toBe(400);
      expect(over.json().error.message).toMatch(/more than its fees/);

      await ok("POST", "/payments", { invoice_id: invoice, amount_minor: ksh(6_000), method: "cash" }, 201);
      const belowPaid = await discount(invoice, { expected_total_minor: FEES - ksh(9_900), amount_minor: ksh(1_000), reason: "After paying" });
      expect(belowPaid.statusCode).toBe(400);
      expect(belowPaid.json().error.message).toMatch(/less than what is already paid/);
      expect(await total(invoice)).toBe(FEES - ksh(9_900));
    });

    it("a stale total is a 409, a voided invoice a 409, an unknown invoice a 404, and a repeated key gives one discount", async () => {
      const { invoice } = await billed();
      expect((await discount(invoice, { expected_total_minor: FEES + ksh(1), amount_minor: ksh(100), reason: "Stale" })).statusCode).toBe(409);
      expect((await discount(randomUUID(), { expected_total_minor: FEES, amount_minor: ksh(100), reason: "Nobody" })).statusCode).toBe(404);
      expect((await api("POST", "/invoices/not-a-uuid/discounts", { expected_total_minor: FEES, amount_minor: ksh(100), reason: "Bad id" })).statusCode).toBe(400);

      const key = randomUUID();
      const body = { expected_total_minor: FEES, amount_minor: ksh(500), reason: "Sibling discount" };
      const first = await discount(invoice, body, admin, { "idempotency-key": key });
      const second = await discount(invoice, body, admin, { "idempotency-key": key });
      expect(first.statusCode, first.body).toBe(200);
      expect(second.statusCode).toBe(200);
      expect(second.headers["idempotent-replayed"]).toBe("true");
      expect(second.json().invoice.total_minor).toBe(FEES - ksh(500));
      expect(await discountRows(invoice)).toHaveLength(1);
      expect((await discount(invoice, { ...body, amount_minor: ksh(600) }, admin, { "idempotency-key": key })).statusCode).toBe(422);

      const other = await billed();
      await ok("POST", `/invoices/${other.invoice}/void`, { reason: "Billed in error" });
      expect((await discount(other.invoice, { expected_total_minor: FEES, amount_minor: ksh(100), reason: "Too late" })).statusCode).toBe(409);
    });
  });

  // ------------------------------------------------------------------------------------------------ the report
  describe("the Fee discounts report", () => {
    it("lists every discount on the term's live invoices with the learner, class, who gave it and the figures; not other changes, not voided invoices", async () => {
      const s = await school();
      const a = await learner(s, "a", 4);
      const b = await learner(s, "b", 5);
      const c = await learner(s, "c");
      await bill(s.t[0]);
      const [ia, ib, ic] = [await invoiceOf(s.t[0], a), await invoiceOf(s.t[0], b), await invoiceOf(s.t[0], c)];
      await ok("POST", `/invoices/${ib}/discounts`, { expected_total_minor: FEES, percent: 10, reason: "Sibling discount" });
      await ok("POST", `/invoices/${ia}/discounts`, { expected_total_minor: FEES, amount_minor: ksh(1_000), reason: "Staff child" });
      await ok("POST", `/invoices/${ia}/adjustments`, { expected_total_minor: ksh(15_500), new_total_minor: ksh(15_000), reason: "Bursary" });
      await ok("POST", `/invoices/${ic}/discounts`, { expected_total_minor: FEES, amount_minor: ksh(2_000), reason: "Billed twice" });
      await ok("POST", `/invoices/${ic}/void`, { reason: "Left the school" });
      // the next term is billed in full and has no discount
      await bill(s.t[1]);
      expect(await total(await invoiceOf(s.t[1], a))).toBe(ksh(12_500));

      const res = await report(s.t[0]);
      expect(res.statusCode, res.body).toBe(200);
      conforms("GET", `${T}/reports/discounts`, res.json());
      const r = res.json().discount_report as Json;
      expect(r).toMatchObject({ term_id: s.t[0], academic_year_id: s.year, voided_left_out: 1, totals: { discounts: 2, learners: 2, discount_minor: ksh(2_650) } });
      expect(r.discounts).toEqual([
        expect.objectContaining({
          invoice_id: ia, learner_id: a, admission_no: `${s.tag}-a`, full_name: `Learner a ${s.tag}`, class_name: `DS${s.tag} G4`, form_level: 4,
          fees_minor: FEES, discount_minor: ksh(1_000), percent: null, from_total_minor: FEES, to_total_minor: ksh(15_500), reason: "Staff child", given_by: ids.adminA,
        }),
        expect.objectContaining({
          invoice_id: ib, learner_id: b, class_name: `DS${s.tag} G5`, form_level: 5, discount_minor: ksh(1_650), percent: 10, to_total_minor: ksh(14_850), reason: "Sibling discount",
        }),
      ]);
      expect(r.discounts[0].given_on).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(typeof r.discounts[0].given_by_name).toBe("string");

      const empty = (await report(s.t[1])).json().discount_report as Json;
      expect(empty).toMatchObject({ discounts: [], totals: { discounts: 0, learners: 0, discount_minor: 0 }, voided_left_out: 0 });
    });

    it("needs a real term of the school: 400 without one or with a bad id, 404 for one it does not know", async () => {
      expect((await api("GET", "/reports/discounts")).statusCode).toBe(400);
      expect((await api("GET", "/reports/discounts?term_id=not-a-uuid")).statusCode).toBe(400);
      expect((await report(randomUUID())).statusCode).toBe(404);
    });
  });

  // ------------------------------------------------------------------------------------------------ who may
  describe("permissions, tenant isolation and database guards", () => {
    it("only a school administrator gives a discount; the bursar (the Fees area) reads the report but cannot give one; a teacher neither", async () => {
      const { s, invoice } = await billed();
      const body = { expected_total_minor: FEES, amount_minor: ksh(100), reason: "Sibling discount" };
      expect((await discount(invoice, body, teacher)).statusCode).toBe(403);
      expect((await report(s.t[0], teacher)).statusCode).toBe(403);
      expect((await discount(invoice, body, "not-a-token")).statusCode).toBe(401);

      await owner(`INSERT INTO staff_area_grants (tenant_id, user_id, area) VALUES ($1, $2, 'fees') ON CONFLICT DO NOTHING`, [A(), ids.teacherA]);
      try {
        expect((await discount(invoice, body, teacher)).statusCode).toBe(403);
        const read = await report(s.t[0], teacher);
        expect(read.statusCode, read.body).toBe(200);
      } finally {
        await owner(`DELETE FROM staff_area_grants WHERE user_id = $1 AND area = 'fees'`, [ids.teacherA]);
      }
      expect(await discountRows(invoice)).toEqual([]);
      expect((await discount(invoice, body)).statusCode).toBe(200);
    });

    it("a second school cannot give a discount on, or read the discounts of, the first", async () => {
      const { s, invoice } = await billed();
      await ok("POST", `/invoices/${invoice}/discounts`, { expected_total_minor: FEES, amount_minor: ksh(100), reason: "Sibling discount" });
      const body = { expected_total_minor: FEES - ksh(100), amount_minor: ksh(100), reason: "From school B" };
      expect((await api("POST", `/invoices/${invoice}/discounts`, body, adminB, ids.tenantB)).statusCode).toBe(404);
      expect((await api("POST", `/invoices/${invoice}/discounts`, body, adminB, A())).statusCode).toBe(403);
      expect((await api("GET", `/reports/discounts?term_id=${s.t[0]}`, undefined, adminB, ids.tenantB)).statusCode).toBe(404);
      expect((await api("GET", `/reports/discounts?term_id=${s.t[0]}`, undefined, adminB, A())).statusCode).toBe(403);
      expect(await discountRows(invoice)).toHaveLength(1);
    });

    it("the database keeps a discount a lowering of the total, a percentage only on a discount, and the record unchangeable", async () => {
      const { invoice } = await billed();
      const insert = (delta: number, kind: string | null, percent: string | null) =>
        asApp(A(), (tx) =>
          tx.query(
            `INSERT INTO finance_invoice_adjustments (tenant_id, invoice_id, from_total_minor, to_total_minor, delta_minor, reason, created_by, kind, discount_percent)
             VALUES ($1, $2, $3, $4, $5, 'Guard test', $6, $7, $8)`,
            [A(), invoice, FEES, FEES + delta, delta, ids.adminA, kind, percent],
          ));
      await expect(insert(ksh(100), "discount", null)).rejects.toMatchObject({ code: "23514" }); // a discount that raises the total
      await expect(insert(-ksh(100), "waiver", null)).rejects.toMatchObject({ code: "23514" }); // an unknown kind
      await expect(insert(-ksh(100), null, "10.00")).rejects.toMatchObject({ code: "23514" }); // a percentage on a plain change
      await expect(insert(-ksh(100), "discount", "0.00")).rejects.toMatchObject({ code: "23514" });
      await expect(insert(-ksh(100), "discount", "100.01")).rejects.toMatchObject({ code: "23514" });
      await insert(-ksh(100), "discount", "5.00");
      await expect(asApp(A(), (tx) => tx.query(`UPDATE finance_invoice_adjustments SET kind = NULL WHERE invoice_id = $1`, [invoice]))).rejects.toMatchObject({ code: "42501" });
      await expect(asApp(A(), (tx) => tx.query(`DELETE FROM finance_invoice_adjustments WHERE invoice_id = $1`, [invoice]))).rejects.toMatchObject({ code: "42501" });
    });
  });
});
