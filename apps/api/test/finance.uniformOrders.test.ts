import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Tx } from "../src/db/sql.js";
import { withSystemTenantTransaction } from "../src/db/systemTenantTransaction.js";
import { hashPassword } from "../src/modules/identity/password.js";
import { billTerm } from "../src/modules/finance/invoices.js";
import { createTestApp, type FixtureIds } from "./support.js";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";

/**
 * Uniform orders (migration 191): uniform chosen for a learner BEFORE it is billed. A waiting order is billed once, by the next Bill term run for
 * the current term (the one billing planner, so the preview shows it) or at once by "bill now" for a learner who already has an invoice; both
 * write what a uniform sale writes. Numbers follow the Lite View sheet: a continuing learner's Term 1 invoice is 16,500.
 */

type Json = Record<string, any>;
const PASSWORD = "correct-horse-battery";
const ksh = (n: number) => n * 100;

describe("uniform orders: chosen before billing, billed with the term or now", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: FixtureIds;
  let admin: string;
  let teacher: string;
  let adminB: string;
  let seq = 0;
  const spec = loadSpec();
  const A = () => ids.tenantA;
  const owner = async <T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = []) => (await ctx.pool.query<T>(sql, params)).rows;
  const asApp = <T>(tenant: string, fn: (tx: Tx) => Promise<T>) => withSystemTenantTransaction(ctx.runtimePool, { tenantId: tenant, userId: ids.adminA }, fn);
  const base = (tenant = A()) => `/v1/tenants/${tenant}/finance`;
  const api = (method: "GET" | "POST" | "PUT" | "PATCH", path: string, payload?: unknown, token = admin, tenant = A(), headers: Record<string, string> = {}) =>
    ctx.app.inject({
      method,
      url: `${base(tenant)}${path}`,
      headers: { authorization: `Bearer ${token}`, "x-tenant-id": tenant, ...headers },
      ...(payload === undefined ? {} : { payload: payload as Json }),
    });
  const ok = async (method: "GET" | "POST" | "PUT" | "PATCH", path: string, payload?: unknown, status = 200) => {
    const res = await api(method, path, payload);
    expect(res.statusCode, `${method} ${path} ${res.body}`).toBe(status);
    return res.json() as Json;
  };
  const bill = (termId: string) => asApp(A(), (tx) => billTerm(tx, { tenantId: A(), actorUserId: ids.adminA, term_id: termId, due_on: "2035-12-31" }));
  const T = "/v1/tenants/{tenantId}/finance";
  const conforms = (method: "GET" | "POST" | "PUT", template: string, body: unknown, status = 200) => {
    const schema = responseSchema(spec, method, template, status);
    expect(typeof schema, template).toBe("object");
    const errs = validate(spec, schema, body);
    expect(errs, `${template}: ${errs.join("; ")}`).toEqual([]);
  };

  type School = Awaited<ReturnType<typeof school>>;
  /** A fresh academic year with two terms (the first is the CURRENT term) and classes for form levels 4 and 5. */
  async function school() {
    seq++;
    const tag = `${seq}${randomUUID().slice(0, 4)}`;
    const year = (await owner<{ id: string }>(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, $2, '2020-01-01', '2035-12-31') RETURNING id`, [A(), `UO${tag}`]))[0]!.id;
    const t: string[] = [];
    for (let i = 1; i <= 2; i++) {
      t.push((await owner<{ id: string }>(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, $3, $4, '2020-01-01', '2035-12-31') RETURNING id`, [A(), year, i, `UO${tag} T${i}`]))[0]!.id);
    }
    const forms: Record<number, string> = {};
    for (const f of [4, 5]) {
      forms[f] = (await owner<{ id: string }>(`INSERT INTO classes (tenant_id, academic_year_id, name, form_level) VALUES ($1, $2, $3, $4) RETURNING id`, [A(), year, `UO${tag} G${f}`, f]))[0]!.id;
    }
    await setCurrent(t[0]!);
    return { year, t: t as [string, string], forms, tag };
  }
  async function setCurrent(termId: string | null) {
    await owner(`UPDATE academic_terms SET is_current = false WHERE tenant_id = $1 AND is_current`, [A()]);
    if (termId) await owner(`UPDATE academic_terms SET is_current = true WHERE id = $1`, [termId]);
  }
  async function learner(s: School, no: string, form?: 4 | 5) {
    const id = (await owner<{ id: string }>(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`, [A(), `${s.tag}-${no}`, `Learner ${no} ${s.tag}`]))[0]!.id;
    if (form) await owner(`INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id) VALUES ($1, $2, $3, $4)`, [A(), id, s.forms[form], s.year]);
    return id;
  }
  /** The fees of the term: 500 + 500 + 1,500 + 500 + 500 + 500 + 12,500 = 16,500 in Term 1 (the same sheet as the uniform tests). */
  async function sheet(s: School) {
    const fees: Array<[string, number]> = [["Maintenance", 500], ["Assessment book", 500], ["Coding and robotics", 1_500], ["Diary", 500], ["French", 500], ["Exam", 500], ["School fees", 12_500]];
    for (const [name, amount] of fees) {
      await ok("POST", "/fees", { name: `${name} ${s.tag}`, applies_to: "all", amounts: [{ term_id: s.t[0], amount_minor: ksh(amount) }, { term_id: s.t[1], amount_minor: ksh(amount) }] }, 201);
    }
  }
  const invoiceOf = async (termId: string, learnerId: string) =>
    (await owner<{ id: string }>(`SELECT id FROM finance_invoices WHERE tenant_id = $1 AND term_id = $2 AND learner_id = $3 AND voided_at IS NULL`, [A(), termId, learnerId]))[0]?.id;
  let itemNo = 0;
  async function item(name: string, price: number, o: Json = {}) {
    itemNo++;
    return (await ok("POST", "/uniform/items", { name: `${name} ${seq}.${itemNo}`, price_minor: ksh(price), applies_to: "all", ...o }, 201)).uniform_item as Json;
  }
  const choose = (learnerId: string, lines: Array<{ uniform_item_id: string; quantity: number }>, token = admin, tenant = A()) =>
    api("PUT", `/uniform/orders/learners/${learnerId}`, { lines }, token, tenant);
  const waiting = async (learnerId: string) => (await ok("GET", `/uniform/orders?learner_id=${learnerId}&status=waiting`)).uniform_orders as Json[];
  const orderRows = (learnerId: string) =>
    owner<Json>(`SELECT id, uniform_item_id, quantity, billed_at, sale_id, cancelled_at FROM finance_uniform_orders WHERE tenant_id = $1 AND learner_id = $2 ORDER BY created_at, id`, [A(), learnerId]);
  const preview = async (termId: string) => (await ok("GET", `/terms/${termId}/billing-preview`)).billing_preview as Json;
  const invoiceNow = async (invoiceId: string) => (await ok("GET", `/invoices/${invoiceId}`)).invoice as Json;
  const events = (type: string) => owner<{ detail: Json }>(`SELECT detail FROM security_audit_events WHERE tenant_id = $1 AND event_type = $2 ORDER BY occurred_at, id`, [A(), type]);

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
    const email = `uo-admin-b-${randomUUID().slice(0, 6)}@example.com`;
    const uid = (await owner<{ id: string }>(`INSERT INTO users (email, password_hash, full_name, status) VALUES ($1, $2, 'UO Admin B', 'active') RETURNING id`, [email, await hashPassword(PASSWORD)]))[0]!.id;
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

  // ------------------------------------------------------------------------------------------------ choosing
  describe("choosing what a learner is to be billed", () => {
    it("sets the whole waiting set: adds, changes a quantity, cancels what is left out, and leaves a line that does not change alone", async () => {
      const s = await school();
      const l = await learner(s, "a", 4);
      const suit = await item("Track suit", 1_800, { size_label: "32-34" });
      const shirt = await item("Shirt", 600);
      const jersey = await item("Jersey", 1_200);

      const first = await ok("PUT", `/uniform/orders/learners/${l}`, { lines: [{ uniform_item_id: suit.id, quantity: 1 }, { uniform_item_id: shirt.id, quantity: 2 }] });
      conforms("PUT", `${T}/uniform/orders/learners/{learnerId}`, first);
      expect(first.uniform_orders).toHaveLength(2);
      const byItem = (list: Json[]) => Object.fromEntries(list.map((o) => [o.uniform_item_id, o]));
      expect(byItem(first.uniform_orders)[suit.id]).toMatchObject({ learner_id: l, status: "waiting", quantity: 1, unit_minor: ksh(1_800), total_minor: ksh(1_800), size_label: "32-34", item_active: true, billed_at: null, sale_id: null, invoiced_this_term: false });
      expect(byItem(first.uniform_orders)[shirt.id]).toMatchObject({ quantity: 2, total_minor: ksh(1_200) });
      const suitOrder = byItem(first.uniform_orders)[suit.id].id as string;

      // shirt x3 (changed), jersey (added), suit left out (cancelled)
      const second = await ok("PUT", `/uniform/orders/learners/${l}`, { lines: [{ uniform_item_id: shirt.id, quantity: 3 }, { uniform_item_id: jersey.id, quantity: 1 }] });
      expect(second.uniform_orders.map((o: Json) => o.uniform_item_id).sort()).toEqual([shirt.id, jersey.id].sort());
      expect(byItem(second.uniform_orders)[shirt.id].quantity).toBe(3);
      const rows = await orderRows(l);
      expect(rows).toHaveLength(3);
      expect(rows.find((r) => r.id === suitOrder)).toMatchObject({ cancelled_at: expect.anything(), billed_at: null });

      // the same set again changes nothing (no new row, no audit event for it)
      const eventsBefore = (await events("finance.uniform.orders_changed")).length;
      await ok("PUT", `/uniform/orders/learners/${l}`, { lines: [{ uniform_item_id: shirt.id, quantity: 3 }, { uniform_item_id: jersey.id, quantity: 1 }] });
      expect(await orderRows(l)).toHaveLength(3);
      expect((await events("finance.uniform.orders_changed")).length).toBe(eventsBefore);

      // an empty list cancels what is waiting; asking for a cancelled item again makes a NEW order
      expect((await ok("PUT", `/uniform/orders/learners/${l}`, { lines: [] })).uniform_orders).toEqual([]);
      expect((await orderRows(l)).filter((r) => r.cancelled_at)).toHaveLength(3);
      const again = await ok("PUT", `/uniform/orders/learners/${l}`, { lines: [{ uniform_item_id: suit.id, quantity: 1 }] });
      expect(again.uniform_orders[0].id).not.toBe(suitOrder);

      // nothing about the invoice or the charges changed: no sale, no charge
      expect(await owner(`SELECT 1 FROM finance_uniform_sales WHERE learner_id = $1`, [l])).toHaveLength(0);
      const changed = await events("finance.uniform.orders_changed");
      expect(changed.map((e) => e.detail)).toEqual(expect.arrayContaining([expect.objectContaining({ learnerId: l, added: 2, changed: 0, cancelled: 0 }), expect.objectContaining({ learnerId: l, added: 1, changed: 1, cancelled: 1 })]));
    });

    it("refuses what a sale would refuse: an item switched off, one not sold to the learner's class, an archived learner, no current term, bad input", async () => {
      const s = await school();
      const l4 = await learner(s, "a", 4);
      const noClass = await learner(s, "b");
      const off = await item("Retired", 300);
      await ok("PATCH", `/uniform/items/${off.id}`, { active: false });
      const f5 = await item("Form 5 blazer", 2_000, { applies_to: "form_level", form_level: 5 });
      const all = await item("Everyone", 100);

      const offRes = await choose(l4, [{ uniform_item_id: off.id, quantity: 1 }]);
      expect(offRes.statusCode).toBe(422);
      expect(offRes.json().error.message).toMatch(/no longer on the price list/);
      const fitRes = await choose(l4, [{ uniform_item_id: f5.id, quantity: 1 }]);
      expect(fitRes.statusCode).toBe(422);
      expect(fitRes.json().error.message).toMatch(/is only sold to form level 5, and Learner a .* is in form level 4/);
      expect((await choose(noClass, [{ uniform_item_id: f5.id, quantity: 1 }])).json().error.message).toMatch(/not in a class this year/);
      expect((await choose(noClass, [{ uniform_item_id: all.id, quantity: 1 }])).statusCode).toBe(200);
      expect(await orderRows(l4)).toHaveLength(0);

      // bad input and unknown ids
      expect((await choose(l4, [{ uniform_item_id: all.id, quantity: 0 }])).statusCode).toBe(400);
      expect((await choose(l4, [{ uniform_item_id: all.id, quantity: 21 }])).statusCode).toBe(400);
      expect((await choose(l4, [{ uniform_item_id: all.id, quantity: 1 }, { uniform_item_id: all.id, quantity: 2 }])).statusCode).toBe(400);
      expect((await choose(l4, [{ uniform_item_id: randomUUID(), quantity: 1 }])).statusCode).toBe(404);
      expect((await choose(randomUUID(), [{ uniform_item_id: all.id, quantity: 1 }])).statusCode).toBe(404);
      expect((await api("PUT", `/uniform/orders/learners/${l4}`, { lines: [{ uniform_item_id: all.id, quantity: 1, price_minor: 1 }] })).statusCode).toBe(400);
      expect((await api("PUT", `/uniform/orders/learners/${l4}`, {})).statusCode).toBe(400);

      // an archived learner takes no new order; a school with no current term cannot take one
      await owner(`UPDATE learners SET active = false, archived_at = now() WHERE id = $1`, [noClass]);
      expect((await choose(noClass, [{ uniform_item_id: all.id, quantity: 3 }])).statusCode).toBe(409);
      await setCurrent(null);
      try {
        const res = await choose(l4, [{ uniform_item_id: all.id, quantity: 1 }]);
        expect(res.statusCode).toBe(422);
        expect(res.json().error.message).toMatch(/no current term/);
      } finally {
        await setCurrent(s.t[0]);
      }
    });

    it("lists orders with their status, narrowed by learner and status, and pages them", async () => {
      const s = await school();
      const l = await learner(s, "a", 4);
      const other = await learner(s, "b", 4);
      const a = await item("List item A", 100);
      const b = await item("List item B", 200);
      await choose(l, [{ uniform_item_id: a.id, quantity: 1 }, { uniform_item_id: b.id, quantity: 1 }]);
      await choose(other, [{ uniform_item_id: a.id, quantity: 4 }]);
      const cancelled = (await waiting(l)).find((o) => o.uniform_item_id === b.id)!;
      await ok("POST", `/uniform/orders/${cancelled.id}/cancel`);
      const all = await ok("GET", `/uniform/orders?learner_id=${l}`);
      conforms("GET", `${T}/uniform/orders`, all);
      expect(all.uniform_orders.map((o: Json) => o.status).sort()).toEqual(["cancelled", "waiting"]);
      expect(all.uniform_orders.every((o: Json) => o.learner_id === l && typeof o.class_name === "string")).toBe(true);
      expect((await waiting(l)).map((o) => o.uniform_item_id)).toEqual([a.id]);
      expect((await ok("GET", `/uniform/orders?learner_id=${l}&status=cancelled`)).uniform_orders).toHaveLength(1);
      expect((await ok("GET", `/uniform/orders?learner_id=${l}&status=billed`)).uniform_orders).toHaveLength(0);
      const paged = await ok("GET", `/uniform/orders?learner_id=${l}&limit=1`);
      expect(paged.uniform_orders).toHaveLength(1);
      expect(paged.page.next_cursor).toBeTruthy();
      expect((await api("GET", `/uniform/orders?status=nonsense`)).statusCode).toBe(400);
    });

    it("cancelling one order: waiting yes, twice and billed no", async () => {
      const { l, suit } = await billedSchool();
      const [order] = await choose(l, [{ uniform_item_id: suit.id, quantity: 1 }]).then((r) => r.json().uniform_orders as Json[]);
      const cancelled = await ok("POST", `/uniform/orders/${order!.id}/cancel`);
      expect(cancelled.uniform_order).toMatchObject({ id: order!.id, status: "cancelled", billed_at: null });
      expect((await api("POST", `/uniform/orders/${order!.id}/cancel`)).statusCode).toBe(409);
      expect((await api("POST", `/uniform/orders/${randomUUID()}/cancel`)).statusCode).toBe(404);
      // a billed order cannot be cancelled: its sale is voided instead
      await choose(l, [{ uniform_item_id: suit.id, quantity: 1 }]);
      const sold = await ok("POST", `/uniform/orders/learners/${l}/bill`, undefined, 201);
      const billedOrder = (await ok("GET", `/uniform/orders?learner_id=${l}&status=billed`)).uniform_orders[0] as Json;
      expect(billedOrder).toMatchObject({ status: "billed", sale_id: sold.uniform_sales[0].id });
      const res = await api("POST", `/uniform/orders/${billedOrder.id}/cancel`);
      expect(res.statusCode).toBe(409);
      expect(res.json().error.message).toMatch(/already billed/);
      expect((await events("finance.uniform.order_cancelled")).some((e) => e.detail.uniformOrderId === order!.id)).toBe(true);
    });
  });

  // a school with the sheet billed for Term 1, one billed learner, and the uniform price list
  async function billedSchool() {
    const s = await school();
    await sheet(s);
    const l = await learner(s, "a", 4);
    await bill(s.t[0]);
    const suit = await item("Track suit", 1_800, { size_label: "32-34" });
    return { s, l, suit, invoice: (await invoiceOf(s.t[0], l))! };
  }

  // ------------------------------------------------------------------------------------------------ billed with the term
  describe("billed by the Bill term run", () => {
    it("the preview counts the orders, the run writes them as sales on the new invoice, and a second run bills nothing twice", async () => {
      const s = await school();
      await sheet(s);
      const a = await learner(s, "a", 4);
      const b = await learner(s, "b", 4);
      const c = await learner(s, "c", 5);
      const suit = await item("Track suit", 1_800, { size_label: "32-34" });
      const shirt = await item("Shirt", 600);
      await choose(a, [{ uniform_item_id: suit.id, quantity: 1 }, { uniform_item_id: shirt.id, quantity: 2 }]);
      await choose(c, [{ uniform_item_id: shirt.id, quantity: 1 }]);

      const before = await preview(s.t[0]);
      conforms("GET", `${T}/terms/{termId}/billing-preview`, { billing_preview: before });
      expect(before.problems).toEqual([]);
      expect(before.would_create).toBe(3);
      expect(before.uniform).toEqual({ learners: 2, orders: 3, total_minor: ksh(1_800 + 1_200 + 600) });
      expect(before.total_minor).toBe(ksh(16_500 * 3 + 3_600));
      // the fee headings are fees only: the uniform is not in them
      expect(before.by_category.reduce((n: number, x: Json) => n + x.total_minor, 0)).toBe(ksh(16_500 * 3));

      const run = await bill(s.t[0]);
      expect(run).toMatchObject({ created: 3, total_minor: before.total_minor, uniform_orders_billed: 3 });
      const invA = await invoiceNow((await invoiceOf(s.t[0], a))!);
      expect(invA).toMatchObject({ lines_minor: ksh(16_500), charges_minor: ksh(3_000), total_minor: ksh(19_500) });
      expect(await invoiceNow((await invoiceOf(s.t[0], b))!)).toMatchObject({ charges_minor: 0, total_minor: ksh(16_500) });
      expect(await invoiceNow((await invoiceOf(s.t[0], c))!)).toMatchObject({ charges_minor: ksh(600), total_minor: ksh(17_100) });

      // each order is billed with its own sale; the sale is an ordinary uniform sale (report, void, history all see it)
      const orders = await orderRows(a);
      expect(orders).toHaveLength(2);
      for (const o of orders) expect(o).toMatchObject({ billed_at: expect.anything(), cancelled_at: null, sale_id: expect.any(String) });
      const sales = (await ok("GET", `/uniform/sales?learner_id=${a}`)).uniform_sales as Json[];
      expect(sales.map((x) => [x.item_name, x.quantity, x.total_minor, x.size_label]).sort()).toEqual(
        [[suit.name, 1, ksh(1_800), "32-34"], [shirt.name, 2, ksh(1_200), null]].sort(),
      );
      const charges = await owner<{ reason: string; amount_minor: string }>(`SELECT reason, amount_minor FROM finance_charges WHERE invoice_id = $1 AND voided_at IS NULL ORDER BY reason`, [(await invoiceOf(s.t[0], a))!]);
      expect(charges.map((x) => x.reason)).toEqual([`Uniform: ${shirt.name} x 2`, `Uniform: ${suit.name} (32-34) x 1`]);
      const report = (await ok("GET", "/reports/uniform?from=2020-01-01&to=2035-12-31")).uniform_report as Json;
      expect(report.by_item.find((x: Json) => x.uniform_item_id === suit.id)).toMatchObject({ quantity: 1, revenue_minor: ksh(1_800) });
      // the audit trail: one sold event per sale carrying its order, and the run's own event counts them
      const sold = (await events("finance.uniform.sold")).filter((e) => e.detail.learnerId === a);
      expect(sold).toHaveLength(2);
      expect(sold.every((e) => typeof e.detail.uniformOrderId === "string")).toBe(true);
      expect((await events("finance.term.billed")).some((e) => e.detail.termId === s.t[0] && e.detail.uniformOrdersBilled === 3)).toBe(true);

      // running again bills nobody twice, and the preview no longer counts the orders
      expect(await bill(s.t[0])).toMatchObject({ created: 0, already_billed: 3 });
      expect((await preview(s.t[0])).uniform).toEqual({ learners: 0, orders: 0, total_minor: 0 });
      expect(await invoiceNow((await invoiceOf(s.t[0], a))!)).toMatchObject({ total_minor: ksh(19_500) });
      expect(await owner(`SELECT 1 FROM finance_uniform_sales WHERE learner_id = $1`, [a])).toHaveLength(2);
    });

    it("bills the price list's price on the day of the run, not the price the order was made at", async () => {
      const s = await school();
      await sheet(s);
      const l = await learner(s, "a", 4);
      const suit = await item("Track suit", 1_800);
      await choose(l, [{ uniform_item_id: suit.id, quantity: 2 }]);
      await ok("PATCH", `/uniform/items/${suit.id}`, { price_minor: ksh(2_000) });
      expect((await waiting(l))[0]).toMatchObject({ unit_minor: ksh(2_000), total_minor: ksh(4_000) });
      await bill(s.t[0]);
      const sale = (await ok("GET", `/uniform/sales?learner_id=${l}`)).uniform_sales[0] as Json;
      expect(sale).toMatchObject({ unit_minor: ksh(2_000), total_minor: ksh(4_000) });
      // the sale keeps its copy: a later price change does not touch the billed order
      await ok("PATCH", `/uniform/items/${suit.id}`, { price_minor: ksh(2_500) });
      expect((await ok("GET", `/uniform/orders?learner_id=${l}&status=billed`)).uniform_orders[0]).toMatchObject({ unit_minor: ksh(2_000), total_minor: ksh(4_000) });
    });

    it("only the CURRENT term's run bills orders: another term's run leaves them waiting", async () => {
      const s = await school();
      await sheet(s);
      const l = await learner(s, "a", 4);
      const suit = await item("Track suit", 1_800);
      await choose(l, [{ uniform_item_id: suit.id, quantity: 1 }]);
      expect((await preview(s.t[1])).uniform).toEqual({ learners: 0, orders: 0, total_minor: 0 });
      await bill(s.t[1]);
      expect(await invoiceNow((await invoiceOf(s.t[1], l))!)).toMatchObject({ charges_minor: 0, total_minor: ksh(16_500) });
      expect(await waiting(l)).toHaveLength(1);
      // then the current term's run bills them
      await ok("POST", "/billing-runs", { term_id: s.t[0], due_on: "2035-12-31" }, 201);
      expect(await waiting(l)).toHaveLength(0);
      expect(await invoiceNow((await invoiceOf(s.t[0], l))!)).toMatchObject({ charges_minor: ksh(1_800) });
    });

    it("a learner with nothing else to pay is still invoiced for the uniform; a cancelled order is never billed", async () => {
      const s = await school();
      // the only fee is optional and nobody chose it: the learner owes no fee at all
      await ok("POST", "/fees", { name: `Optional ${s.tag}`, applies_to: "all", optional: true, amounts: [{ term_id: s.t[0], amount_minor: ksh(1_000) }] }, 201);
      const l = await learner(s, "a", 4);
      const gone = await learner(s, "b", 4);
      const suit = await item("Track suit", 1_800);
      await choose(l, [{ uniform_item_id: suit.id, quantity: 1 }]);
      await choose(gone, [{ uniform_item_id: suit.id, quantity: 1 }]);
      await choose(gone, []);
      const p = await preview(s.t[0]);
      expect(p).toMatchObject({ would_create: 1, nothing_to_bill: 1 });
      expect(await bill(s.t[0])).toMatchObject({ created: 1, total_minor: ksh(1_800), uniform_orders_billed: 1 });
      expect(await invoiceNow((await invoiceOf(s.t[0], l))!)).toMatchObject({ lines_minor: 0, charges_minor: ksh(1_800), total_minor: ksh(1_800) });
      expect(await invoiceOf(s.t[0], gone)).toBeUndefined();
    });

    it("an order that cannot be billed stops the run and is named: an item switched off, an item no longer for the learner's class", async () => {
      const s = await school();
      await sheet(s);
      const a = await learner(s, "a", 4);
      const b = await learner(s, "b", 4);
      const retired = await item("Old blazer", 2_000);
      const f4 = await item("Form 4 tie", 300, { applies_to: "form_level", form_level: 4 });
      await choose(a, [{ uniform_item_id: retired.id, quantity: 1 }]);
      await choose(b, [{ uniform_item_id: f4.id, quantity: 1 }]);
      await ok("PATCH", `/uniform/items/${retired.id}`, { active: false });
      await owner(`UPDATE class_memberships SET class_id = $2 WHERE learner_id = $1`, [b, s.forms[5]]);

      const p = await preview(s.t[0]);
      expect(p.problems.map((x: Json) => x.code).sort()).toEqual(["uniform_item_inactive", "uniform_item_not_for_learner"]);
      expect(p.problems.find((x: Json) => x.code === "uniform_item_inactive").message).toMatch(new RegExp(`"${retired.name}" is on order but is switched off on the price list \\(1 learner: Learner a`));
      expect(p.problems.find((x: Json) => x.code === "uniform_item_not_for_learner").message).toMatch(/only sold to form level 4/);
      const res = await api("POST", "/billing-runs", { term_id: s.t[0], due_on: "2035-12-31" });
      expect(res.statusCode).toBe(422);
      expect(res.json().error.message).toMatch(/The term cannot be billed yet: Uniform/);
      expect(await owner(`SELECT 1 FROM finance_invoices WHERE term_id = $1`, [s.t[0]])).toHaveLength(0);
      expect(await orderRows(a)).toMatchObject([{ billed_at: null, cancelled_at: null }]);

      // cancel the two orders and the term bills
      for (const o of [...(await waiting(a)), ...(await waiting(b))]) await ok("POST", `/uniform/orders/${o.id}/cancel`);
      expect((await preview(s.t[0])).problems).toEqual([]);
      expect(await bill(s.t[0])).toMatchObject({ created: 2 });
    });

    it("an order cancelled after the plan was read is not billed (the run reads the orders again under a lock)", async () => {
      const s = await school();
      await sheet(s);
      const l = await learner(s, "a", 4);
      const suit = await item("Track suit", 1_800);
      const shirt = await item("Shirt", 600);
      await choose(l, [{ uniform_item_id: suit.id, quantity: 1 }, { uniform_item_id: shirt.id, quantity: 1 }]);
      const suitOrder = (await waiting(l)).find((o) => o.uniform_item_id === suit.id)!;
      // the run plans (both orders), and just before it writes the invoices another request cancels the suit order and commits
      let cancelled = false;
      const run = await asApp(A(), async (tx) => {
        const racing = new Proxy(tx, {
          get(target, prop, receiver) {
            if (prop !== "query") return Reflect.get(target, prop, receiver);
            return async (sql: unknown, params?: unknown[]) => {
              if (!cancelled && typeof sql === "string" && sql.includes("INSERT INTO finance_invoices")) {
                cancelled = true;
                await owner(`UPDATE finance_uniform_orders SET cancelled_at = now() WHERE id = $1`, [suitOrder.id]);
              }
              return (target.query as (s: unknown, p?: unknown[]) => Promise<unknown>)(sql, params);
            };
          },
        });
        return billTerm(racing, { tenantId: A(), actorUserId: ids.adminA, term_id: s.t[0], due_on: "2035-12-31" });
      });
      expect(cancelled).toBe(true);
      expect(run).toMatchObject({ created: 1, uniform_orders_billed: 1, total_minor: ksh(16_500 + 600) });
      expect(await invoiceNow((await invoiceOf(s.t[0], l))!)).toMatchObject({ charges_minor: ksh(600) });
    });
  });

  // ------------------------------------------------------------------------------------------------ bill now
  describe("billed now, for a learner who already has an invoice", () => {
    it("a term run skips them; bill now puts the waiting orders on their invoice, once", async () => {
      const { s, l, suit, invoice } = await billedSchool();
      const shirt = await item("Shirt", 600);
      const chosen = await ok("PUT", `/uniform/orders/learners/${l}`, { lines: [{ uniform_item_id: suit.id, quantity: 1 }, { uniform_item_id: shirt.id, quantity: 2 }] });
      expect(chosen.uniform_orders.every((o: Json) => o.invoiced_this_term === true)).toBe(true);
      // the run for the same term finds the learner already billed and leaves the orders waiting
      expect(await bill(s.t[0])).toMatchObject({ created: 0, already_billed: 1 });
      expect(await waiting(l)).toHaveLength(2);
      expect(await invoiceNow(invoice)).toMatchObject({ charges_minor: 0 });

      const key = randomUUID();
      const res = await api("POST", `/uniform/orders/learners/${l}/bill`, undefined, admin, A(), { "idempotency-key": key });
      expect(res.statusCode, res.body).toBe(201);
      const body = res.json() as Json;
      conforms("POST", `${T}/uniform/orders/learners/{learnerId}/bill`, body, 201);
      expect(body.uniform_sales).toHaveLength(2);
      expect(body.invoice).toMatchObject({ id: invoice, charges_minor: ksh(1_800 + 1_200), total_minor: ksh(16_500 + 3_000) });
      expect(await waiting(l)).toHaveLength(0);
      const billed = (await ok("GET", `/uniform/orders?learner_id=${l}&status=billed`)).uniform_orders as Json[];
      expect(billed.map((o) => o.sale_id).sort()).toEqual(body.uniform_sales.map((x: Json) => x.id).sort());

      // a repeated request with the same key answers the same lines and sells nothing twice; without a key, nothing waits any more
      const replay = await api("POST", `/uniform/orders/learners/${l}/bill`, undefined, admin, A(), { "idempotency-key": key });
      expect(replay.statusCode).toBe(201);
      expect(replay.headers["idempotent-replayed"]).toBe("true");
      expect((replay.json() as Json).uniform_sales.map((x: Json) => x.id).sort()).toEqual(body.uniform_sales.map((x: Json) => x.id).sort());
      const empty = await api("POST", `/uniform/orders/learners/${l}/bill`);
      expect(empty.statusCode).toBe(422);
      expect(empty.json().error.message).toMatch(/no uniform waiting/);
      expect(await owner(`SELECT 1 FROM finance_uniform_sales WHERE learner_id = $1`, [l])).toHaveLength(2);
      expect(await invoiceNow(invoice)).toMatchObject({ charges_minor: ksh(3_000) });
    });

    it("refuses with the sale's own words, bills nothing, and keeps the orders waiting: no invoice, an item switched off, a class that no longer fits", async () => {
      const s = await school();
      await sheet(s);
      const l = await learner(s, "a", 4);
      const f4 = await item("Form 4 tie", 300, { applies_to: "form_level", form_level: 4 });
      const gone = await item("Old blazer", 2_000);
      await choose(l, [{ uniform_item_id: f4.id, quantity: 1 }]);
      // no invoice yet for the term
      const noInvoice = await api("POST", `/uniform/orders/learners/${l}/bill`);
      expect(noInvoice.statusCode).toBe(422);
      expect(noInvoice.json().error.message).toMatch(/Bill the term for this learner first/);
      await bill(s.t[0]);
      // that run billed the order, so choose a new one
      await choose(l, [{ uniform_item_id: gone.id, quantity: 1 }]);
      await ok("PATCH", `/uniform/items/${gone.id}`, { active: false });
      const off = await api("POST", `/uniform/orders/learners/${l}/bill`);
      expect(off.statusCode).toBe(422);
      expect(off.json().error.message).toMatch(/no longer on the price list/);
      await ok("PATCH", `/uniform/items/${gone.id}`, { active: true });
      await choose(l, [{ uniform_item_id: f4.id, quantity: 1 }]);
      await owner(`UPDATE class_memberships SET class_id = $2 WHERE learner_id = $1`, [l, s.forms[5]]);
      const wrongClass = await api("POST", `/uniform/orders/learners/${l}/bill`);
      expect(wrongClass.statusCode).toBe(422);
      expect(wrongClass.json().error.message).toMatch(/is only sold to form level 4/);
      expect(await waiting(l)).toHaveLength(1);
      expect(await owner(`SELECT 1 FROM finance_uniform_sales WHERE learner_id = $1 AND voided_at IS NULL`, [l])).toHaveLength(1); // the one the term run billed
    });

    it("voiding the sale of a billed order leaves the order billed; choosing the item again makes a new waiting order", async () => {
      const { l, suit } = await billedSchool();
      await choose(l, [{ uniform_item_id: suit.id, quantity: 1 }]);
      const sold = await ok("POST", `/uniform/orders/learners/${l}/bill`, undefined, 201);
      await ok("POST", `/uniform/sales/${sold.uniform_sales[0].id}/void`, { reason: "Wrong size" });
      const billed = (await ok("GET", `/uniform/orders?learner_id=${l}&status=billed`)).uniform_orders as Json[];
      expect(billed).toHaveLength(1);
      expect(await waiting(l)).toHaveLength(0);
      const again = await choose(l, [{ uniform_item_id: suit.id, quantity: 1 }]);
      expect(again.json().uniform_orders).toHaveLength(1);
      expect(again.json().uniform_orders[0].id).not.toBe(billed[0]!.id);
    });
  });

  // ------------------------------------------------------------------------------------------------ permissions, isolation, guards
  describe("permissions, tenant isolation and database guards", () => {
    it("a teacher is refused; a Fees-area holder (the bursar) chooses, bills and cancels; read alone only reads", async () => {
      const { l, suit } = await billedSchool();
      const calls: Array<["GET" | "POST" | "PUT", string, unknown]> = [
        ["GET", "/uniform/orders", undefined],
        ["PUT", `/uniform/orders/learners/${l}`, { lines: [{ uniform_item_id: suit.id, quantity: 1 }] }],
        ["POST", `/uniform/orders/learners/${l}/bill`, undefined],
        ["POST", `/uniform/orders/${randomUUID()}/cancel`, undefined],
      ];
      for (const [method, path, payload] of calls) expect((await api(method, path, payload, teacher)).statusCode, `${method} ${path}`).toBe(403);
      expect((await api("GET", "/uniform/orders", undefined, "not-a-token")).statusCode).toBe(401);
      expect(await orderRows(l)).toHaveLength(0);

      await owner(`INSERT INTO role_permissions (role, permission_code) VALUES ('teacher', 'resource.finance.read') ON CONFLICT DO NOTHING`);
      try {
        expect((await api("GET", "/uniform/orders", undefined, teacher)).statusCode).toBe(200);
        for (const [method, path, payload] of calls.slice(1)) expect((await api(method, path, payload, teacher)).statusCode, `read only: ${method} ${path}`).toBe(403);
      } finally {
        await owner(`DELETE FROM role_permissions WHERE role = 'teacher' AND permission_code = 'resource.finance.read'`);
      }

      await owner(`INSERT INTO staff_area_grants (tenant_id, user_id, area) VALUES ($1, $2, 'fees') ON CONFLICT DO NOTHING`, [A(), ids.teacherA]);
      try {
        const put = await choose(l, [{ uniform_item_id: suit.id, quantity: 2 }], teacher);
        expect(put.statusCode, put.body).toBe(200);
        const bill = await api("POST", `/uniform/orders/learners/${l}/bill`, undefined, teacher);
        expect(bill.statusCode, bill.body).toBe(201);
        expect(bill.json().uniform_sales[0].sold_by).toBe(ids.teacherA);
        const again = await choose(l, [{ uniform_item_id: suit.id, quantity: 1 }], teacher);
        expect((await api("POST", `/uniform/orders/${again.json().uniform_orders[0].id}/cancel`, undefined, teacher)).statusCode).toBe(200);
      } finally {
        await owner(`DELETE FROM staff_area_grants WHERE user_id = $1 AND area = 'fees'`, [ids.teacherA]);
      }
    });

    it("a second school cannot see, choose, bill or cancel any of it, and row security hides the rows", async () => {
      const { l, suit } = await billedSchool();
      const [order] = (await choose(l, [{ uniform_item_id: suit.id, quantity: 1 }]).then((r) => r.json().uniform_orders)) as Json[];
      expect((await api("GET", "/uniform/orders", undefined, adminB, ids.tenantB)).json().uniform_orders.some((o: Json) => o.id === order!.id)).toBe(false);
      for (const [method, path, payload] of [
        ["PUT", `/uniform/orders/learners/${l}`, { lines: [{ uniform_item_id: suit.id, quantity: 1 }] }],
        ["POST", `/uniform/orders/learners/${l}/bill`, undefined],
        ["POST", `/uniform/orders/${order!.id}/cancel`, undefined],
      ] as const) {
        expect((await api(method, path, payload, adminB, ids.tenantB)).statusCode, `${method} ${path}`).toBe(404);
        expect((await api(method, path, payload, adminB, ids.tenantA)).statusCode, `${method} ${path} on school A`).toBe(403);
      }
      expect((await api("GET", "/uniform/orders", undefined, adminB, ids.tenantA)).statusCode).toBe(403);
      const bSees = await asApp(ids.tenantB, async (tx) => (await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM finance_uniform_orders WHERE tenant_id = $1`, [A()])).rows[0]!.n);
      expect(bSees).toBe(0);
      await expect(
        asApp(ids.tenantB, (tx) => tx.query(`INSERT INTO finance_uniform_orders (tenant_id, learner_id, uniform_item_id, quantity) VALUES ($1, $2, $3, 1)`, [A(), l, suit.id])),
      ).rejects.toMatchObject({ code: "42501" });
      expect(await waiting(l)).toHaveLength(1);
    });

    it("the database keeps an order honest: one waiting order per learner and item, no delete, final once billed or cancelled, a billed order needs its own sale", async () => {
      const { l, suit, invoice } = await billedSchool();
      const other = await learner(await schoolOf(l), "z", 4);
      const shirt = await item("Shirt", 600);
      await choose(l, [{ uniform_item_id: suit.id, quantity: 1 }]);
      const order = (await orderRows(l))[0]!;
      const run = <T>(fn: (tx: Tx) => Promise<T>) => asApp(A(), fn);

      // one waiting order per learner and item
      await expect(run((tx) => tx.query(`INSERT INTO finance_uniform_orders (tenant_id, learner_id, uniform_item_id, quantity) VALUES ($1, $2, $3, 1)`, [A(), l, suit.id]))).rejects.toMatchObject({ code: "23505" });
      // quantity range, and an order starts waiting
      await expect(run((tx) => tx.query(`INSERT INTO finance_uniform_orders (tenant_id, learner_id, uniform_item_id, quantity) VALUES ($1, $2, $3, 21)`, [A(), l, shirt.id]))).rejects.toMatchObject({ code: "23514" });
      await expect(run((tx) => tx.query(`INSERT INTO finance_uniform_orders (tenant_id, learner_id, uniform_item_id, quantity, cancelled_at) VALUES ($1, $2, $3, 1, now())`, [A(), l, shirt.id]))).rejects.toMatchObject({ code: "23514" });
      // never deleted by the application role; who and what never move
      await expect(run((tx) => tx.query(`DELETE FROM finance_uniform_orders WHERE id = $1`, [order.id]))).rejects.toMatchObject({ code: "42501" });
      await expect(run((tx) => tx.query(`UPDATE finance_uniform_orders SET learner_id = $2 WHERE id = $1`, [order.id, other]))).rejects.toMatchObject({ code: "42501" });
      await expect(owner(`UPDATE finance_uniform_orders SET uniform_item_id = $2 WHERE id = $1`, [order.id, shirt.id])).rejects.toMatchObject({ code: "23514" });
      // billed means a sale, of the same learner and item
      await expect(run((tx) => tx.query(`UPDATE finance_uniform_orders SET billed_at = now() WHERE id = $1`, [order.id]))).rejects.toMatchObject({ code: "23514" });
      const sale = await ok("POST", "/uniform/sales", { learner_id: l, lines: [{ uniform_item_id: shirt.id, quantity: 1 }] }, 201);
      await expect(run((tx) => tx.query(`UPDATE finance_uniform_orders SET billed_at = now(), sale_id = $2 WHERE id = $1`, [order.id, sale.uniform_sales[0].id]))).rejects.toMatchObject({ code: "23514" });
      // billed and cancelled together is refused; a billed or cancelled order is final
      await ok("POST", `/uniform/orders/${order.id}/cancel`);
      await expect(run((tx) => tx.query(`UPDATE finance_uniform_orders SET quantity = 5 WHERE id = $1`, [order.id]))).rejects.toMatchObject({ code: "23514" });
      await expect(owner(`UPDATE finance_uniform_orders SET cancelled_at = NULL, cancelled_by = NULL WHERE id = $1`, [order.id])).rejects.toMatchObject({ code: "23514" });
      expect(invoice).toBeTruthy();
    });
  });
  // ------------------------------------------------------------------------------------------------ with Add missed fees (migration 195)
  describe("with Add missed fees on one invoice", () => {
    const missedPreview = async (termId: string) => (await ok("GET", `/terms/${termId}/missed-fees-preview`)).missed_fees_preview as Json;
    const missedRun = async (termId: string, feeIds: string[]) => (await ok("POST", "/missed-fees-runs", { term_id: termId, fee_ids: feeIds }, 201)).missed_fees_run as Json;

    it("a fee added after billing and a uniform order both reach the same invoice, in either order, and a missed-fees run never bills an order", async () => {
      const s = await school();
      await sheet(s);
      const l1 = await learner(s, "one", 4);
      const l2 = await learner(s, "two", 4);
      expect(await bill(s.t[0])).toMatchObject({ created: 2 });
      const inv1 = (await invoiceOf(s.t[0], l1))!;
      const inv2 = (await invoiceOf(s.t[0], l2))!;
      const suit = await item("Track suit", 1_800);
      const shirt = await item("Shirt", 600);
      await ok("PUT", `/uniform/orders/learners/${l1}`, { lines: [{ uniform_item_id: suit.id, quantity: 1 }] });
      await ok("PUT", `/uniform/orders/learners/${l2}`, { lines: [{ uniform_item_id: shirt.id, quantity: 2 }] });
      // a third learner, not billed yet, with an order waiting too
      const l3 = await learner(s, "three", 4);
      await ok("PUT", `/uniform/orders/learners/${l3}`, { lines: [{ uniform_item_id: shirt.id, quantity: 1 }] });
      // a fee found missing after billing
      const trip = (await ok("POST", "/fees", { name: `Trip ${s.tag}`, applies_to: "all", amounts: [{ term_id: s.t[0], amount_minor: ksh(1_000) }, { term_id: s.t[1], amount_minor: ksh(1_000) }] }, 201)).fee.id as string;

      // learner two: the uniform goes onto the invoice first, then the missed fee
      const b2 = await ok("POST", `/uniform/orders/learners/${l2}/bill`, undefined, 201);
      expect(b2.invoice).toMatchObject({ id: inv2, charges_minor: ksh(1_200), total_minor: ksh(16_500 + 1_200) });

      // the preview counts fee lines only: the two invoiced learners, and the learner with no invoice is only counted as not billed
      const p = await missedPreview(s.t[0]);
      expect(p).toMatchObject({ invoices: 2, lines: 2, total_minor: ksh(2_000), not_billed: 1, problems: [] });
      const r = await missedRun(s.t[0], [trip]);
      expect(r).toMatchObject({ invoices_changed: 2, lines_added: 2, total_minor: ksh(2_000) });
      // the run billed no order and made no invoice for learner three
      expect(await waiting(l1)).toHaveLength(1);
      expect(await waiting(l3)).toHaveLength(1);
      expect(await invoiceOf(s.t[0], l3)).toBeUndefined();
      expect(await invoiceNow(inv1)).toMatchObject({ charges_minor: 0, total_minor: ksh(17_500) });
      expect(await invoiceNow(inv2)).toMatchObject({ charges_minor: ksh(1_200), total_minor: ksh(16_500 + 1_200 + 1_000) });

      // learner one: the missed fee is already on, then the uniform
      const b1 = await ok("POST", `/uniform/orders/learners/${l1}/bill`, undefined, 201);
      expect(b1.invoice).toMatchObject({ id: inv1, charges_minor: ksh(1_800), total_minor: ksh(16_500 + 1_000 + 1_800) });
      const detail = await ok("GET", `/invoices/${inv1}`);
      expect(detail.lines.filter((l: Json) => l.missed_fees_run_id === r.missed_fees_run_id)).toHaveLength(1);
      expect(detail.charges).toHaveLength(1);
      // a second missed-fees run adds nothing (the line is there; a uniform charge is not a line)
      expect(await missedPreview(s.t[0])).toMatchObject({ invoices: 0, lines: 0, total_minor: 0 });

      // the term run bills learner three: the fees (the missed one too), and the order beside them, once
      const pv = await preview(s.t[0]);
      expect(pv).toMatchObject({ would_create: 1, already_billed: 2, uniform: { learners: 1, orders: 1, total_minor: ksh(600) }, total_minor: ksh(16_500 + 1_000 + 600) });
      expect(await bill(s.t[0])).toMatchObject({ created: 1, already_billed: 2, uniform_orders_billed: 1, total_minor: ksh(16_500 + 1_000 + 600) });
      expect(await invoiceNow((await invoiceOf(s.t[0], l3))!)).toMatchObject({ charges_minor: ksh(600), total_minor: ksh(16_500 + 1_000 + 600) });
      expect(await waiting(l3)).toHaveLength(0);
      expect(await missedPreview(s.t[0])).toMatchObject({ invoices: 0, lines: 0, not_billed: 0 });
    });
  });
  async function schoolOf(learnerId: string): Promise<School> {
    const row = (await owner<{ academic_year_id: string }>(`SELECT academic_year_id FROM class_memberships WHERE learner_id = $1 LIMIT 1`, [learnerId]))[0]!;
    const terms = await owner<{ id: string }>(`SELECT id FROM academic_terms WHERE academic_year_id = $1 ORDER BY index`, [row.academic_year_id]);
    const classes = await owner<{ id: string; form_level: number }>(`SELECT id, form_level FROM classes WHERE academic_year_id = $1`, [row.academic_year_id]);
    return { year: row.academic_year_id, t: [terms[0]!.id, terms[1]!.id], forms: Object.fromEntries(classes.map((c) => [c.form_level, c.id])), tag: `s${seq}` };
  }
});
