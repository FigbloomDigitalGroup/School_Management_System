import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Tx } from "../src/db/sql.js";
import { withSystemTenantTransaction } from "../src/db/systemTenantTransaction.js";
import { hashPassword } from "../src/modules/identity/password.js";
import { billTerm } from "../src/modules/finance/invoices.js";
import { createTestApp, type FixtureIds } from "./support.js";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";

/**
 * Fee structure slice 4: uniform (migration 186). A price list, sales that put a charge on the learner's invoice, voids, and a report.
 * Numbers follow the Lite View Junior Academy sheet: a continuing learner's Term 1 invoice is 16,500; uniform 2,800 and a track suit
 * (size 32-34) 1,800 make it 21,100.
 */

type Json = Record<string, any>;
const PASSWORD = "correct-horse-battery";
const ksh = (n: number) => n * 100;

describe("uniform: price list, sales on the invoice, voids and the report", () => {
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
  const conforms = (method: "GET" | "POST", template: string, body: unknown, status = 200) => {
    const schema = responseSchema(spec, method, template, status);
    expect(typeof schema, template).toBe("object");
    const errs = validate(spec, schema, body);
    expect(errs, `${template}: ${errs.join("; ")}`).toEqual([]);
  };
  const T = "/v1/tenants/{tenantId}/finance";

  type School = Awaited<ReturnType<typeof school>>;
  /** A fresh academic year with two terms (the first is the CURRENT term) and classes for form levels 4 and 5. */
  async function school() {
    seq++;
    const tag = `${seq}${randomUUID().slice(0, 4)}`;
    const year = (await owner<{ id: string }>(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, $2, '2020-01-01', '2035-12-31') RETURNING id`, [A(), `UN${tag}`]))[0]!.id;
    const t: string[] = [];
    for (let i = 1; i <= 2; i++) {
      t.push((await owner<{ id: string }>(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, $3, $4, '2020-01-01', '2035-12-31') RETURNING id`, [A(), year, i, `UN${tag} T${i}`]))[0]!.id);
    }
    const forms: Record<number, string> = {};
    for (const f of [4, 5]) {
      forms[f] = (await owner<{ id: string }>(`INSERT INTO classes (tenant_id, academic_year_id, name, form_level) VALUES ($1, $2, $3, $4) RETURNING id`, [A(), year, `UN${tag} G${f}`, f]))[0]!.id;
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
  /** Term 1 fees of the acceptance example: 500 + 500 + 1,500 + 500 + 500 + 500 + 12,500 = 16,500. */
  async function sheet(s: School) {
    const fees: Array<[string, number]> = [["Maintenance", 500], ["Assessment book", 500], ["Coding and robotics", 1_500], ["Diary", 500], ["French", 500], ["Exam", 500], ["School fees", 12_500]];
    for (const [name, amount] of fees) await ok("POST", "/fees", { name: `${name} ${s.tag}`, applies_to: "all", amounts: [{ term_id: s.t[0], amount_minor: ksh(amount) }] }, 201);
  }
  /** The school with the sheet billed, one billed learner, and the price list. */
  async function billed(o: { form?: 4 | 5 } = {}) {
    const s = await school();
    await sheet(s);
    const l = await learner(s, "a", o.form);
    await bill(s.t[0]);
    return { s, l, invoice: await invoiceOf(s.t[0], l) };
  }
  const invoiceOf = async (termId: string, learnerId: string) =>
    (await owner<{ id: string }>(`SELECT id FROM finance_invoices WHERE tenant_id = $1 AND term_id = $2 AND learner_id = $3 AND voided_at IS NULL`, [A(), termId, learnerId]))[0]!.id;
  let itemNo = 0;
  async function item(name: string, price: number, o: Json = {}) {
    itemNo++;
    return (await ok("POST", "/uniform/items", { name: `${name} ${seq}.${itemNo}`, price_minor: ksh(price), applies_to: "all", ...o }, 201)).uniform_item as Json;
  }
  const sell = (learner_id: string, lines: Array<{ uniform_item_id: string; quantity: number }>, headers: Record<string, string> = {}, token = admin, tenant = A()) =>
    api("POST", "/uniform/sales", { learner_id, lines }, token, tenant, headers);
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
    const email = `un-admin-b-${randomUUID().slice(0, 6)}@example.com`;
    const uid = (await owner<{ id: string }>(`INSERT INTO users (email, password_hash, full_name, status) VALUES ($1, $2, 'UN Admin B', 'active') RETURNING id`, [email, await hashPassword(PASSWORD)]))[0]!.id;
    await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'school_admin', 'AD-7778')`, [uid, ids.tenantB]);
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

  // ------------------------------------------------------------------------------------------------ price list
  describe("price list", () => {
    it("creates, lists, edits and deactivates items; the same item and size is refused ignoring case and spacing", async () => {
      const tag = `PL${randomUUID().slice(0, 6)}`;
      const made = await ok("POST", "/uniform/items", { name: `  Track suit ${tag} `, size_label: " 32-34 ", price_minor: ksh(1_800), applies_to: "all" }, 201);
      expect(made.uniform_item).toMatchObject({ name: `Track suit ${tag}`, size_label: "32-34", price_minor: ksh(1_800), applies_to: "all", form_level: null, active: true });
      conforms("POST", `${T}/uniform/items`, made, 201);
      const id = made.uniform_item.id as string;
      // a second size is a second item; a repeat of the same name and size is a 409 whatever its case or spacing
      const other = await ok("POST", "/uniform/items", { name: `Track suit ${tag}`, size_label: "35-37", price_minor: ksh(1_900), applies_to: "all" }, 201);
      expect((await api("POST", "/uniform/items", { name: `TRACK  SUIT ${tag}`.replace("  ", " "), size_label: "32-34", price_minor: ksh(2_000), applies_to: "all" })).statusCode).toBe(409);
      expect((await api("POST", "/uniform/items", { name: `track suit ${tag}`, size_label: " 32-34", price_minor: ksh(2_000), applies_to: "all" })).statusCode).toBe(409);
      // the same name and size for a form level is another audience, so another item
      await ok("POST", "/uniform/items", { name: `Track suit ${tag}`, size_label: "32-34", price_minor: ksh(1_700), applies_to: "form_level", form_level: 4 }, 201);

      const list = await ok("GET", "/uniform/items");
      conforms("GET", `${T}/uniform/items`, list);
      expect(list.uniform_items.filter((i: Json) => i.name === `Track suit ${tag}`).map((i: Json) => [i.size_label, i.applies_to, i.form_level])).toEqual([
        ["32-34", "all", null],
        ["32-34", "form_level", 4],
        ["35-37", "all", null],
      ]);

      const patched = await ok("PATCH", `/uniform/items/${id}`, { price_minor: ksh(2_000) });
      conforms("GET", `${T}/uniform/items`, { uniform_items: [patched.uniform_item] });
      expect(patched.uniform_item).toMatchObject({ id, price_minor: ksh(2_000), size_label: "32-34" });
      expect((await ok("PATCH", `/uniform/items/${id}`, { size_label: null })).uniform_item.size_label).toBeNull();
      expect((await ok("PATCH", `/uniform/items/${id}`, { active: false })).uniform_item.active).toBe(false);
      expect((await ok("GET", "/uniform/items?active=false")).uniform_items.map((i: Json) => i.id)).toContain(id);
      expect((await ok("GET", "/uniform/items?active=true")).uniform_items.map((i: Json) => i.id)).not.toContain(id);
      // renaming into another item's key is a 409
      expect((await api("PATCH", `/uniform/items/${id}`, { size_label: "35-37" })).statusCode).toBe(409);
      expect(other.uniform_item.id).not.toBe(id);
      // an item can be switched between audiences; a form level goes with form_level only
      expect((await ok("PATCH", `/uniform/items/${other.uniform_item.id}`, { applies_to: "form_level", form_level: 5 })).uniform_item).toMatchObject({ applies_to: "form_level", form_level: 5 });
      expect((await api("PATCH", `/uniform/items/${other.uniform_item.id}`, { applies_to: "form_level", form_level: null })).statusCode).toBe(400);
      expect((await ok("PATCH", `/uniform/items/${other.uniform_item.id}`, { applies_to: "all" })).uniform_item).toMatchObject({ applies_to: "all", form_level: null });
      // never deleted: no such route, and the app role has no DELETE
      expect((await api("PATCH", `/uniform/items/${randomUUID()}`, { active: false })).statusCode).toBe(404);
      await expect(asApp(A(), (tx) => tx.query(`DELETE FROM finance_uniform_items WHERE id = $1`, [id]))).rejects.toMatchObject({ code: "42501" });
    });

    it("refuses bad bodies: prices that are not whole shillings or not positive, scope mix-ups, long names, unknown fields", async () => {
      const good = { name: `Bad ${randomUUID().slice(0, 6)}`, price_minor: ksh(100), applies_to: "all" };
      for (const [why, patch] of [
        ["price with cents", { price_minor: 150 }],
        ["zero price", { price_minor: 0 }],
        ["negative price", { price_minor: -100 }],
        ["price a float", { price_minor: 100.5 }],
        ["price beyond 1e11", { price_minor: 100_000_000_100 }],
        ["no name", { name: "" }],
        ["name of 81 characters", { name: "x".repeat(81) }],
        ["size of 21 characters", { size_label: "s".repeat(21) }],
        ["form level without form_level", { applies_to: "form_level" }],
        ["form_level with all", { applies_to: "all", form_level: 4 }],
        ["form level 13", { applies_to: "form_level", form_level: 13 }],
        ["boarders is not an audience", { applies_to: "boarders" }],
        ["unknown field", { stock: 5 }],
      ] as Array<[string, Json]>) {
        const res = await api("POST", "/uniform/items", { ...good, ...patch });
        expect(res.statusCode, `${why}: ${res.body}`).toBe(400);
      }
      expect((await api("PATCH", `/uniform/items/${randomUUID()}`, {})).statusCode).toBe(400);
      expect((await api("PATCH", "/uniform/items/not-a-uuid", { active: true })).statusCode).toBe(400);
    });
  });

  // ------------------------------------------------------------------------------------------------ sales
  describe("sales", () => {
    it("puts exactly the right charges on the invoice: 16,500 + uniform 2,800 + track suit 1,800 = 21,100", async () => {
      const { invoice, l, s } = await billed();
      expect(await invoiceNow(invoice)).toMatchObject({ total_minor: ksh(16_500), charges_minor: 0, balance_minor: ksh(16_500) });
      const uniform = await item("Uniform", 2_800);
      const track = await item("Track suit", 1_800, { size_label: "32-34" });

      const res = await sell(l, [{ uniform_item_id: uniform.id, quantity: 1 }, { uniform_item_id: track.id, quantity: 1 }]);
      expect(res.statusCode, res.body).toBe(201);
      const body = res.json() as Json;
      conforms("POST", `${T}/uniform/sales`, body, 201);
      expect(body.invoice).toMatchObject({ id: invoice, lines_minor: ksh(16_500), charges_minor: ksh(4_600), total_minor: ksh(21_100), paid_minor: 0, balance_minor: ksh(21_100) });
      expect(body.uniform_sales).toHaveLength(2);
      const byName = new Map<string, Json>(body.uniform_sales.map((x: Json) => [x.item_name, x]));
      expect(byName.get(uniform.name)).toMatchObject({ learner_id: l, invoice_id: invoice, term_id: s.t[0], quantity: 1, unit_minor: ksh(2_800), total_minor: ksh(2_800), size_label: null, voided_at: null });
      expect(byName.get(track.name)).toMatchObject({ quantity: 1, unit_minor: ksh(1_800), total_minor: ksh(1_800), size_label: "32-34" });
      expect(new Set(body.uniform_sales.map((x: Json) => x.batch_id)).size).toBe(1);

      // each sale is one ordinary charge on the invoice, with its own reason; the existing invoice detail shows them
      const charges = await owner<{ id: string; amount_minor: string; reason: string; created_by: string }>(`SELECT id, amount_minor, reason, created_by FROM finance_charges WHERE invoice_id = $1 ORDER BY reason`, [invoice]);
      expect(charges.map((c) => [c.reason, Number(c.amount_minor)])).toEqual([[`Uniform: ${track.name} (32-34) x 1`, ksh(1_800)], [`Uniform: ${uniform.name} x 1`, ksh(2_800)]]);
      expect(charges.every((c) => c.created_by === ids.adminA)).toBe(true);
      expect(new Set(charges.map((c) => c.id))).toEqual(new Set(body.uniform_sales.map((x: Json) => x.charge_id)));
      const detail = await ok("GET", `/invoices/${invoice}`);
      expect(detail.charges.map((c: Json) => c.reason).sort()).toEqual(charges.map((c) => c.reason).sort());
      expect(detail.invoice.total_minor).toBe(ksh(21_100));

      // a payment settles the invoice as usual, against the new total
      await ok("POST", "/payments", { invoice_id: invoice, amount_minor: ksh(10_000), method: "cash" }, 201);
      expect(await invoiceNow(invoice)).toMatchObject({ total_minor: ksh(21_100), paid_minor: ksh(10_000), balance_minor: ksh(11_100), status: expect.stringMatching(/part_paid|unpaid|overdue/) });
    });

    it("multiplies by the quantity and reads the price from the price list only; the price at sale time is kept", async () => {
      const { invoice, l } = await billed();
      const fleece = await item("Fleece jacket", 2_000);
      const res = await sell(l, [{ uniform_item_id: fleece.id, quantity: 3 }]);
      expect(res.statusCode, res.body).toBe(201);
      expect(res.json().invoice).toMatchObject({ charges_minor: ksh(6_000), total_minor: ksh(22_500) });
      expect(res.json().uniform_sales[0]).toMatchObject({ quantity: 3, unit_minor: ksh(2_000), total_minor: ksh(6_000) });
      expect((await owner<{ reason: string }>(`SELECT reason FROM finance_charges WHERE invoice_id = $1`, [invoice]))[0]!.reason).toBe(`Uniform: ${fleece.name} x 3`);
      // a later price change does not touch the sale or its charge; the next sale uses the new price
      await ok("PATCH", `/uniform/items/${fleece.id}`, { price_minor: ksh(2_500), name: "Fleece jacket renamed" });
      const old = (await ok("GET", `/uniform/sales?invoice_id=${invoice}`)).uniform_sales[0] as Json;
      expect(old).toMatchObject({ item_name: fleece.name, unit_minor: ksh(2_000), total_minor: ksh(6_000) });
      const again = await sell(l, [{ uniform_item_id: fleece.id, quantity: 1 }]);
      expect(again.json().invoice).toMatchObject({ charges_minor: ksh(8_500), total_minor: ksh(25_000) });
      // there is no free amount: any amount field is refused
      const sneaky = await api("POST", "/uniform/sales", { learner_id: l, lines: [{ uniform_item_id: fleece.id, quantity: 1, unit_minor: 100 }] });
      expect(sneaky.statusCode).toBe(400);
      expect((await api("POST", "/uniform/sales", { learner_id: l, amount_minor: 100, lines: [{ uniform_item_id: fleece.id, quantity: 1 }] })).statusCode).toBe(400);
    });

    it("refuses a bad quantity, a repeated item, an empty or oversized sale and an unknown item or learner", async () => {
      const { invoice, l } = await billed();
      const it1 = await item("Tie", 300);
      const it2 = await item("Socks", 200);
      for (const [why, lines] of [
        ["zero", [{ uniform_item_id: it1.id, quantity: 0 }]],
        ["21", [{ uniform_item_id: it1.id, quantity: 21 }]],
        ["a fraction", [{ uniform_item_id: it1.id, quantity: 1.5 }]],
        ["negative", [{ uniform_item_id: it1.id, quantity: -1 }]],
        ["no lines", []],
        ["31 lines", Array.from({ length: 31 }, () => ({ uniform_item_id: randomUUID(), quantity: 1 }))],
      ] as Array<[string, Json[]]>) {
        const res = await sell(l, lines as any);
        expect(res.statusCode, `${why}: ${res.body}`).toBe(400);
      }
      // the same item twice is refused (raise the quantity), a boundary quantity of 20 and 1 is accepted
      expect((await sell(l, [{ uniform_item_id: it1.id, quantity: 1 }, { uniform_item_id: it1.id, quantity: 2 }])).statusCode).toBe(400);
      expect((await sell(l, [{ uniform_item_id: randomUUID(), quantity: 1 }])).statusCode).toBe(404);
      expect((await sell(randomUUID(), [{ uniform_item_id: it1.id, quantity: 1 }])).statusCode).toBe(404);
      expect((await sell(l, [{ uniform_item_id: it1.id, quantity: 20 }, { uniform_item_id: it2.id, quantity: 1 }])).statusCode).toBe(201);
      expect(await invoiceNow(invoice)).toMatchObject({ charges_minor: ksh(300 * 20 + 200) });
      // an unknown item anywhere in the sale refuses all of it: nothing is written
      const before = await owner<{ n: number }>(`SELECT count(*)::int AS n FROM finance_charges WHERE invoice_id = $1`, [invoice]);
      expect((await sell(l, [{ uniform_item_id: it2.id, quantity: 1 }, { uniform_item_id: randomUUID(), quantity: 1 }])).statusCode).toBe(404);
      expect((await owner<{ n: number }>(`SELECT count(*)::int AS n FROM finance_charges WHERE invoice_id = $1`, [invoice]))[0]!.n).toBe(before[0]!.n);
    });

    it("an item whose audience does not fit the learner is refused with a clear 422, and so is a deactivated item", async () => {
      const { s, l: l4 } = await billed({ form: 4 });
      const l5 = await learner(s, "five", 5);
      const lNone = await learner(s, "none");
      await bill(s.t[0]);
      const five = await item("Form five blazer", 2_500, { applies_to: "form_level", form_level: 5 });
      const all = await item("Badge", 150);
      const refused = await sell(l4, [{ uniform_item_id: five.id, quantity: 1 }]);
      expect(refused.statusCode).toBe(422);
      expect(refused.json().error.message).toMatch(/only sold to form level 5/);
      expect(refused.json().error.message).toMatch(/form level 4/);
      const none = await sell(lNone, [{ uniform_item_id: five.id, quantity: 1 }]);
      expect(none.statusCode).toBe(422);
      expect(none.json().error.message).toMatch(/not in a class this year/);
      // one unfit line refuses the whole sale
      expect((await sell(l4, [{ uniform_item_id: all.id, quantity: 1 }, { uniform_item_id: five.id, quantity: 1 }])).statusCode).toBe(422);
      expect(await owner(`SELECT 1 FROM finance_uniform_sales WHERE learner_id = $1`, [l4])).toHaveLength(0);
      // the right level and the 'all' audience are fine
      expect((await sell(l5, [{ uniform_item_id: five.id, quantity: 1 }])).statusCode).toBe(201);
      expect((await sell(l4, [{ uniform_item_id: all.id, quantity: 2 }])).statusCode).toBe(201);
      expect((await sell(lNone, [{ uniform_item_id: all.id, quantity: 1 }])).statusCode).toBe(201);
      // a deactivated item cannot be sold, an existing sale of it stays
      await ok("PATCH", `/uniform/items/${all.id}`, { active: false });
      const gone = await sell(l4, [{ uniform_item_id: all.id, quantity: 1 }]);
      expect(gone.statusCode).toBe(422);
      expect(gone.json().error.message).toMatch(/no longer on the price list/);
      expect((await ok("GET", `/uniform/sales?learner_id=${l4}`)).uniform_sales).toHaveLength(1);
    });

    it("needs a live invoice for the current term: otherwise 422 'bill the term for this learner first'", async () => {
      const s = await school();
      await sheet(s);
      const billedL = await learner(s, "billed");
      await bill(s.t[0]);
      const late = await learner(s, "late"); // arrived after billing
      const it1 = await item("Cap", 400);
      const unbilled = await sell(late, [{ uniform_item_id: it1.id, quantity: 1 }]);
      expect(unbilled.statusCode).toBe(422);
      expect(unbilled.json().error.message).toMatch(/bill the term for this learner first/i);
      expect(unbilled.json().error.code).toBe("validation_error");
      expect(await owner(`SELECT 1 FROM finance_charges c JOIN finance_invoices i ON i.id = c.invoice_id WHERE i.learner_id = $1`, [late])).toHaveLength(0);
      // billing is idempotent: bill the new comer, then sell
      await bill(s.t[0]);
      expect((await sell(late, [{ uniform_item_id: it1.id, quantity: 1 }])).statusCode).toBe(201);

      // a voided invoice is not a live invoice
      const inv = await invoiceOf(s.t[0], billedL);
      await ok("POST", `/invoices/${inv}/void`, { reason: "billed by mistake" });
      const voided = await sell(billedL, [{ uniform_item_id: it1.id, quantity: 1 }]);
      expect(voided.statusCode).toBe(422);
      expect(voided.json().error.message).toMatch(/bill the term for this learner first/i);
      // an invoice of another term than the current one does not count (charges only go to the current term's invoice)
      await setCurrent(s.t[1]);
      const other = await sell(late, [{ uniform_item_id: it1.id, quantity: 1 }]);
      expect(other.statusCode).toBe(422);
      expect(other.json().error.message).toMatch(/bill the term for this learner first/i);
      // and no current term at all is the same refusal
      await setCurrent(null);
      const nothing = await sell(late, [{ uniform_item_id: it1.id, quantity: 1 }]);
      expect(nothing.statusCode).toBe(422);
      expect(nothing.json().error.message).toMatch(/no current term/);
    });

    it("an Idempotency-Key makes a repeated sale answer the same lines instead of selling twice", async () => {
      const { invoice, l } = await billed();
      const it1 = await item("Jersey", 1_200);
      const key = `uniform-${randomBytes(6).toString("hex")}`;
      const lines = [{ uniform_item_id: it1.id, quantity: 2 }];
      const first = await sell(l, lines, { "idempotency-key": key });
      expect(first.statusCode).toBe(201);
      const second = await sell(l, lines, { "idempotency-key": key });
      expect(second.statusCode).toBe(201);
      expect(second.headers["idempotent-replayed"]).toBe("true");
      expect(second.json().uniform_sales.map((x: Json) => x.id)).toEqual(first.json().uniform_sales.map((x: Json) => x.id));
      expect(second.json().invoice.total_minor).toBe(ksh(16_500 + 2_400));
      expect(await owner(`SELECT 1 FROM finance_charges WHERE invoice_id = $1`, [invoice])).toHaveLength(1);
      // the same key for a different request is refused
      const changed = await sell(l, [{ uniform_item_id: it1.id, quantity: 3 }], { "idempotency-key": key });
      expect(changed.statusCode).toBe(422);
      expect(changed.json().error.code).toBe("idempotency_key_reused");
      expect(await owner(`SELECT 1 FROM finance_charges WHERE invoice_id = $1`, [invoice])).toHaveLength(1);
    });
  });

  // ------------------------------------------------------------------------------------------------ void
  describe("voiding a sale", () => {
    it("restores the total and the balance; a second void is a 409; the sale and its charge are kept", async () => {
      const { invoice, l } = await billed();
      const uniform = await item("Uniform", 2_800);
      const track = await item("Track suit", 1_800, { size_label: "32-34" });
      const sold = (await sell(l, [{ uniform_item_id: uniform.id, quantity: 1 }, { uniform_item_id: track.id, quantity: 1 }])).json() as Json;
      const trackSale = sold.uniform_sales.find((x: Json) => x.item_name === track.name) as Json;
      const res = await api("POST", `/uniform/sales/${trackSale.id}/void`, { reason: "Wrong size picked" });
      expect(res.statusCode, res.body).toBe(200);
      conforms("POST", `${T}/uniform/sales/{saleId}/void`, res.json());
      expect(res.json().uniform_sale).toMatchObject({ id: trackSale.id, voided_at: expect.any(String), void_reason: "Wrong size picked" });
      expect(res.json().invoice).toMatchObject({ charges_minor: ksh(2_800), total_minor: ksh(19_300), balance_minor: ksh(19_300) });
      // kept: the sale row and its charge still exist, the charge is voided with the same reason
      const charge = await owner<{ voided_at: Date | null; void_reason: string | null }>(`SELECT voided_at, void_reason FROM finance_charges WHERE id = $1`, [trackSale.charge_id]);
      expect(charge[0]).toMatchObject({ void_reason: "Wrong size picked" });
      expect(charge[0]!.voided_at).not.toBeNull();
      expect(await owner(`SELECT 1 FROM finance_uniform_sales WHERE id = $1 AND voided_by = $2`, [trackSale.id, ids.adminA])).toHaveLength(1);
      // twice is refused, and changes nothing
      const twice = await api("POST", `/uniform/sales/${trackSale.id}/void`, { reason: "Again" });
      expect(twice.statusCode).toBe(409);
      expect(twice.json().error.message).toMatch(/already voided/);
      expect(await invoiceNow(invoice)).toMatchObject({ total_minor: ksh(19_300) });
      // validation and unknown ids
      expect((await api("POST", `/uniform/sales/${trackSale.id}/void`, { reason: "x" })).statusCode).toBe(400);
      expect((await api("POST", `/uniform/sales/${randomUUID()}/void`, { reason: "Nothing here" })).statusCode).toBe(404);
      // the list says which sales are voided
      expect((await ok("GET", `/uniform/sales?invoice_id=${invoice}&voided=true`)).uniform_sales.map((x: Json) => x.id)).toEqual([trackSale.id]);
      expect((await ok("GET", `/uniform/sales?invoice_id=${invoice}&voided=false`)).uniform_sales.map((x: Json) => x.item_name)).toEqual([uniform.name]);
    });

    it("is refused with a 409 when the learner has already paid past what would remain; nothing changes", async () => {
      const { invoice, l } = await billed();
      const uniform = await item("Uniform", 2_800);
      const sale = (await sell(l, [{ uniform_item_id: uniform.id, quantity: 1 }])).json().uniform_sales[0] as Json;
      // total 19,300. Paying 19,000 is more than the 16,500 that would remain without the uniform
      await ok("POST", "/payments", { invoice_id: invoice, amount_minor: ksh(19_000), method: "cash" }, 201);
      const refused = await api("POST", `/uniform/sales/${sale.id}/void`, { reason: "Parent returned it" });
      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.json().error.message).toMatch(/already paid for/);
      expect(await invoiceNow(invoice)).toMatchObject({ total_minor: ksh(19_300), paid_minor: ksh(19_000), charges_minor: ksh(2_800) });
      const still = (await ok("GET", `/uniform/sales?invoice_id=${invoice}`)).uniform_sales[0] as Json;
      expect(still.voided_at).toBeNull();
      expect((await owner<{ voided_at: Date | null }>(`SELECT voided_at FROM finance_charges WHERE id = $1`, [sale.charge_id]))[0]!.voided_at).toBeNull();
    });

    it("is allowed while the invoice is paid exactly up to what would remain, and the invoice then reads as paid", async () => {
      const { invoice, l } = await billed();
      const uniform = await item("Uniform", 2_800);
      const sale = (await sell(l, [{ uniform_item_id: uniform.id, quantity: 1 }])).json().uniform_sales[0] as Json;
      await ok("POST", "/payments", { invoice_id: invoice, amount_minor: ksh(16_500), method: "cash" }, 201);
      const res = await api("POST", `/uniform/sales/${sale.id}/void`, { reason: "Not collected" });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().invoice).toMatchObject({ total_minor: ksh(16_500), paid_minor: ksh(16_500), balance_minor: 0, status: "paid" });
    });

    it("a sale whose charge an administrator voided through the charge route counts as voided; voiding it again is a 409", async () => {
      const { invoice, l } = await billed();
      const uniform = await item("Uniform", 2_800);
      const sale = (await sell(l, [{ uniform_item_id: uniform.id, quantity: 1 }])).json().uniform_sales[0] as Json;
      await ok("POST", `/invoices/${invoice}/charges/${sale.charge_id}/void`, { reason: "Admin undid it" });
      const listed = (await ok("GET", `/uniform/sales?invoice_id=${invoice}&voided=true`)).uniform_sales[0] as Json;
      expect(listed).toMatchObject({ id: sale.id, void_reason: "Admin undid it" });
      expect(listed.voided_at).not.toBeNull();
      expect((await api("POST", `/uniform/sales/${sale.id}/void`, { reason: "Also here" })).statusCode).toBe(409);
      expect((await ok("GET", "/reports/uniform")).uniform_report.by_item.some((r: Json) => r.item_name === uniform.name)).toBe(false);
    });
  });

  // ------------------------------------------------------------------------------------------------ list and report
  describe("list and report", () => {
    it("lists sales newest first with filters and pages", async () => {
      const s = await school();
      await sheet(s);
      const l1 = await learner(s, "one");
      const l2 = await learner(s, "two");
      await bill(s.t[0]);
      const it1 = await item("Shirt", 600);
      for (const l of [l1, l2, l1]) expect((await sell(l, [{ uniform_item_id: it1.id, quantity: 1 }])).statusCode).toBe(201);
      const all = await ok("GET", `/uniform/sales?term_id=${s.t[0]}`);
      conforms("GET", `${T}/uniform/sales`, all);
      expect(all.uniform_sales).toHaveLength(3);
      const times = all.uniform_sales.map((x: Json) => x.created_at);
      expect([...times].sort().reverse()).toEqual(times);
      expect((await ok("GET", `/uniform/sales?learner_id=${l1}`)).uniform_sales).toHaveLength(2);
      expect((await ok("GET", `/uniform/sales?learner_id=${l2}&term_id=${s.t[1]}`)).uniform_sales).toHaveLength(0);
      const first = await ok("GET", `/uniform/sales?term_id=${s.t[0]}&limit=2`);
      expect(first.uniform_sales).toHaveLength(2);
      expect(first.page.next_cursor).toEqual(expect.any(String));
      const next = await ok("GET", `/uniform/sales?term_id=${s.t[0]}&limit=2&cursor=${encodeURIComponent(first.page.next_cursor)}`);
      expect(next.uniform_sales).toHaveLength(1);
      expect(new Set([...first.uniform_sales, ...next.uniform_sales].map((x: Json) => x.id)).size).toBe(3);
      expect((await api("GET", "/uniform/sales?voided=maybe")).statusCode).toBe(400);
      expect((await api("GET", "/uniform/sales?learner_id=nope")).statusCode).toBe(400);
    });

    it("the report counts quantity and revenue per item and size and per learner, and leaves voided sales out", async () => {
      const s = await school();
      await sheet(s);
      const l1 = await learner(s, "r1");
      const l2 = await learner(s, "r2");
      await bill(s.t[0]);
      const trackA = await item("Track suit", 1_800, { size_label: "32-34" });
      const trackB = { ...trackA, ...(await item("Track suit", 1_900, { size_label: "35-37" })) };
      const fleece = await item("Fleece jacket", 2_000);
      await sell(l1, [{ uniform_item_id: trackA.id, quantity: 1 }, { uniform_item_id: fleece.id, quantity: 2 }]);
      await sell(l2, [{ uniform_item_id: trackA.id, quantity: 2 }, { uniform_item_id: trackB.id, quantity: 1 }]);
      const mistake = (await sell(l2, [{ uniform_item_id: fleece.id, quantity: 5 }])).json().uniform_sales[0] as Json;
      await ok("POST", `/uniform/sales/${mistake.id}/void`, { reason: "Entered on the wrong learner" });

      // the school's today, the day the report puts a sale on (not the UTC date: from midnight to 03:00 in Nairobi they differ)
      const today = (
        await owner<{ d: string }>(`SELECT (now() AT TIME ZONE COALESCE(timezone, 'Africa/Nairobi'))::date::text AS d FROM tenants WHERE id = $1`, [A()])
      )[0]!.d;
      const res = await ok("GET", `/reports/uniform?from=2020-01-01&to=2099-12-31`);
      conforms("GET", `${T}/reports/uniform`, res);
      const r = res.uniform_report as Json;
      const mine = (names: string[]) => r.by_item.filter((x: Json) => names.includes(x.item_name));
      expect(mine([trackA.name, trackB.name, fleece.name]).map((x: Json) => [x.item_name, x.size_label, x.quantity, x.revenue_minor])).toEqual(
        [[fleece.name, null, 2, ksh(4_000)], [trackA.name, "32-34", 3, ksh(5_400)], [trackB.name, "35-37", 1, ksh(1_900)]].sort((a, b) => String(a[0]).toLowerCase().localeCompare(String(b[0]).toLowerCase()) || String(a[1]).localeCompare(String(b[1]))),
      );
      // per learner: l1 = track suit 1,800 + 2 fleece 4,000; l2 = 2 track suits 3,600 + 1 track suit 1,900 (the voided fleece is out)
      expect(r.by_learner.filter((x: Json) => [l1, l2].includes(x.learner_id)).map((x: Json) => [x.learner_id, x.quantity, x.revenue_minor]).sort()).toEqual(
        [[l1, 3, ksh(5_800)], [l2, 3, ksh(5_500)]].sort(),
      );
      expect(r.voided_sales).toBeGreaterThanOrEqual(1);
      expect(r.voided_minor).toBeGreaterThanOrEqual(ksh(10_000));
      expect(r).toMatchObject({ from: "2020-01-01", to: "2099-12-31" });
      // the totals are the sums of the item rows
      expect(r.total_quantity).toBe(r.by_item.reduce((a: number, x: Json) => a + x.quantity, 0));
      expect(r.total_revenue_minor).toBe(r.by_item.reduce((a: number, x: Json) => a + x.revenue_minor, 0));
      // a range with no sales is empty, a range around today has them, and the dates are checked
      const future = (await ok("GET", "/reports/uniform?from=2099-01-01&to=2099-12-31")).uniform_report as Json;
      expect(future).toMatchObject({ total_quantity: 0, total_revenue_minor: 0, voided_sales: 0, by_item: [], by_learner: [] });
      const todayOnly = (await ok("GET", `/reports/uniform?from=${today}&to=${today}`)).uniform_report as Json;
      expect(todayOnly.by_item.some((x: Json) => x.item_name === trackA.name)).toBe(true);
      expect((await api("GET", "/reports/uniform?from=2026-02-30")).statusCode).toBe(400);
      expect((await api("GET", "/reports/uniform?from=2026-05-01&to=2026-04-01")).statusCode).toBe(400);
      expect((await api("GET", "/reports/uniform?to=yesterday")).statusCode).toBe(400);
    });
  });

  // ------------------------------------------------------------------------------------------------ permissions, isolation, guards, audit
  describe("permissions, tenant isolation, database guards and audit", () => {
    it("a teacher is refused every read and write; a Fees-area holder (the bursar) reads and sells but still cannot add a manual charge", async () => {
      const { invoice, l } = await billed();
      const it1 = await item("Perm item", 500);
      const sale = (await sell(l, [{ uniform_item_id: it1.id, quantity: 1 }])).json().uniform_sales[0] as Json;
      const calls: Array<["GET" | "POST" | "PATCH", string, unknown]> = [
        ["GET", "/uniform/items", undefined],
        ["POST", "/uniform/items", { name: "Teacher made", price_minor: ksh(100), applies_to: "all" }],
        ["PATCH", `/uniform/items/${it1.id}`, { price_minor: ksh(1) }],
        ["GET", "/uniform/sales", undefined],
        ["POST", "/uniform/sales", { learner_id: l, lines: [{ uniform_item_id: it1.id, quantity: 1 }] }],
        ["POST", `/uniform/sales/${sale.id}/void`, { reason: "Teacher voided" }],
        ["GET", "/reports/uniform", undefined],
      ];
      for (const [method, path, payload] of calls) {
        const res = await api(method, path, payload, teacher);
        expect(res.statusCode, `${method} ${path} ${res.body}`).toBe(403);
      }
      expect((await api("GET", "/uniform/items", undefined, "not-a-token")).statusCode).toBe(401);
      expect(await owner(`SELECT 1 FROM finance_uniform_items WHERE name = 'Teacher made'`)).toHaveLength(0);
      expect(await owner(`SELECT 1 FROM finance_uniform_sales WHERE id = $1 AND voided_at IS NOT NULL`, [sale.id])).toHaveLength(0);

      // read only: a holder of resource.finance.read WITHOUT write reads, and is refused every write
      await owner(`INSERT INTO role_permissions (role, permission_code) VALUES ('teacher', 'resource.finance.read') ON CONFLICT DO NOTHING`);
      try {
        for (const [method, path, payload] of calls) {
          const res = await api(method, path, payload, teacher);
          expect(res.statusCode, `read only: ${method} ${path} ${res.body}`).toBe(method === "GET" ? 200 : 403);
        }
      } finally {
        await owner(`DELETE FROM role_permissions WHERE role = 'teacher' AND permission_code = 'resource.finance.read'`);
      }

      // the Fees area gives read and write: selling and voiding a sale work, a manual charge of any amount stays administer
      await owner(`INSERT INTO staff_area_grants (tenant_id, user_id, area) VALUES ($1, $2, 'fees') ON CONFLICT DO NOTHING`, [A(), ids.teacherA]);
      try {
        expect((await api("GET", "/uniform/items", undefined, teacher)).statusCode).toBe(200);
        const bursarSale = await sell(l, [{ uniform_item_id: it1.id, quantity: 2 }], {}, teacher);
        expect(bursarSale.statusCode, bursarSale.body).toBe(201);
        expect(bursarSale.json().uniform_sales[0].sold_by).toBe(ids.teacherA);
        expect((await api("POST", `/uniform/sales/${bursarSale.json().uniform_sales[0].id}/void`, { reason: "Bursar undo" }, teacher)).statusCode).toBe(200);
        expect((await api("POST", "/uniform/items", { name: `Bursar item ${randomUUID().slice(0, 6)}`, price_minor: ksh(100), applies_to: "all" }, teacher)).statusCode).toBe(201);
        expect((await api("POST", `/invoices/${invoice}/charges`, { amount_minor: ksh(100), reason: "Any amount" }, teacher)).statusCode).toBe(403);
      } finally {
        await owner(`DELETE FROM staff_area_grants WHERE user_id = $1 AND area = 'fees'`, [ids.teacherA]);
      }
    });

    it("a second school cannot see, sell, change or void any of it", async () => {
      const { l, invoice } = await billed();
      const it1 = await item("Iso item", 700);
      const sale = (await sell(l, [{ uniform_item_id: it1.id, quantity: 1 }])).json().uniform_sales[0] as Json;
      // B's own lists show none of it; A's ids are 404 in B and A's tenant is 403 for B
      expect((await api("GET", "/uniform/items", undefined, adminB, ids.tenantB)).json().uniform_items.some((i: Json) => i.id === it1.id)).toBe(false);
      expect((await api("GET", "/uniform/sales", undefined, adminB, ids.tenantB)).json().uniform_sales.some((x: Json) => x.id === sale.id)).toBe(false);
      expect((await api("GET", "/reports/uniform", undefined, adminB, ids.tenantB)).json().uniform_report.by_item).toEqual([]);
      for (const [method, path, payload] of [
        ["PATCH", `/uniform/items/${it1.id}`, { price_minor: ksh(1) }],
        ["POST", `/uniform/sales/${sale.id}/void`, { reason: "Hijack void" }],
        ["POST", "/uniform/sales", { learner_id: l, lines: [{ uniform_item_id: it1.id, quantity: 1 }] }],
      ] as const) {
        expect((await api(method, path, payload, adminB, ids.tenantB)).statusCode, `${method} ${path}`).toBe(404);
      }
      for (const [method, path, payload] of [
        ["GET", "/uniform/items", undefined],
        ["GET", "/uniform/sales", undefined],
        ["GET", "/reports/uniform", undefined],
        ["POST", "/uniform/items", { name: "Hijack", price_minor: ksh(100), applies_to: "all" }],
        ["PATCH", `/uniform/items/${it1.id}`, { price_minor: ksh(1) }],
        ["POST", `/uniform/sales/${sale.id}/void`, { reason: "Hijack void" }],
        ["POST", "/uniform/sales", { learner_id: l, lines: [{ uniform_item_id: it1.id, quantity: 1 }] }],
      ] as const) {
        expect((await api(method, path, payload, adminB, ids.tenantA)).statusCode, `${method} ${path} on school A`).toBe(403);
      }
      // row level security: a session scoped to B sees none of A's rows and cannot write one for A
      const bSees = await asApp(ids.tenantB, async (tx) => (await tx.query<{ n: number }>(`SELECT (SELECT count(*) FROM finance_uniform_items WHERE tenant_id = $1)::int + (SELECT count(*) FROM finance_uniform_sales WHERE tenant_id = $1)::int AS n`, [A()])).rows[0]!.n);
      expect(bSees).toBe(0);
      await expect(asApp(ids.tenantB, (tx) => tx.query(`INSERT INTO finance_uniform_items (tenant_id, name, price_minor, applies_to) VALUES ($1, 'sneaky', 10000, 'all')`, [A()]))).rejects.toMatchObject({ code: "42501" });
      await expect(asApp(ids.tenantB, (tx) => tx.query(`UPDATE finance_uniform_items SET price_minor = 100 WHERE id = $1`, [it1.id]).then((r) => r.rowCount))).resolves.toBe(0);
      expect(await owner(`SELECT 1 FROM finance_uniform_items WHERE id = $1 AND price_minor = $2`, [it1.id, ksh(700)])).toHaveLength(1);
      expect(await invoiceNow(invoice)).toMatchObject({ charges_minor: ksh(700) });
      // B cannot link its own sale to A's charge, invoice or learner either (composite tenant foreign keys)
      const bLearner = (await owner<{ id: string }>(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, 'B learner', 'female') RETURNING id`, [ids.tenantB, `UB${randomUUID().slice(0, 6)}`]))[0]!.id;
      await expect(
        asApp(ids.tenantB, (tx) =>
          tx.query(
            `INSERT INTO finance_uniform_sales (tenant_id, batch_id, learner_id, invoice_id, uniform_item_id, item_name, quantity, unit_minor, total_minor, charge_id, sold_by)
             VALUES ($1, gen_random_uuid(), $2, $3, $4, 'x', 1, 70000, 70000, $5, $6)`,
            [ids.tenantB, bLearner, invoice, it1.id, sale.charge_id, ids.adminA],
          ),
        ),
      ).rejects.toMatchObject({ code: expect.stringMatching(/^(23503|23514|42501)$/) });
    });

    it("the database itself refuses a sale without its own matching live charge, edits of a sale, and a delete", async () => {
      const { s, invoice, l } = await billed();
      const other = await learner(s, "other");
      await bill(s.t[0]);
      const otherInvoice = await invoiceOf(s.t[0], other);
      const it1 = await item("Guard item", 500);
      const sale = (await sell(l, [{ uniform_item_id: it1.id, quantity: 1 }])).json().uniform_sales[0] as Json;
      const charge = async (inv: string, amount: number) =>
        (await owner<{ id: string }>(`INSERT INTO finance_charges (tenant_id, invoice_id, amount_minor, reason, created_by) VALUES ($1, $2, $3, 'Guard test', $4) RETURNING id`, [A(), inv, amount, ids.adminA]))[0]!.id;
      const insertSale = (o: { learner: string; invoice: string; charge: string; total: number; qty?: number; unit?: number }) =>
        asApp(A(), (tx) =>
          tx.query(
            `INSERT INTO finance_uniform_sales (tenant_id, batch_id, learner_id, invoice_id, uniform_item_id, item_name, quantity, unit_minor, total_minor, charge_id, sold_by)
             VALUES ($1, gen_random_uuid(), $2, $3, $4, 'Guard', $5, $6, $7, $8, $9)`,
            [A(), o.learner, o.invoice, it1.id, o.qty ?? 1, o.unit ?? o.total, o.total, o.charge, ids.adminA],
          ),
        );
      // a charge of another amount, a charge on another invoice, a learner who is not the invoice's, a charge already used
      await expect(insertSale({ learner: l, invoice, charge: await charge(invoice, ksh(100)), total: ksh(200) })).rejects.toMatchObject({ code: "23514" });
      await expect(insertSale({ learner: l, invoice, charge: await charge(otherInvoice, ksh(200)), total: ksh(200) })).rejects.toMatchObject({ code: "23514" });
      await expect(insertSale({ learner: other, invoice, charge: await charge(invoice, ksh(200)), total: ksh(200) })).rejects.toMatchObject({ code: "23514" });
      await expect(insertSale({ learner: l, invoice, charge: sale.charge_id, total: ksh(500) })).rejects.toMatchObject({ code: "23505" });
      // the totals rule and the quantity range are table checks
      await expect(insertSale({ learner: l, invoice, charge: await charge(invoice, ksh(300)), total: ksh(300), qty: 2, unit: ksh(100) })).rejects.toMatchObject({ code: "23514" });
      await expect(insertSale({ learner: l, invoice, charge: await charge(invoice, ksh(2_100)), total: ksh(2_100), qty: 21, unit: ksh(100) })).rejects.toMatchObject({ code: "23514" });
      // a sale is never edited (no column privilege), never deleted; it is stamped void only after its charge is voided
      await expect(asApp(A(), (tx) => tx.query(`UPDATE finance_uniform_sales SET quantity = 2 WHERE id = $1`, [sale.id]))).rejects.toMatchObject({ code: "42501" });
      await expect(asApp(A(), (tx) => tx.query(`UPDATE finance_uniform_sales SET total_minor = 1 WHERE id = $1`, [sale.id]))).rejects.toMatchObject({ code: "42501" });
      await expect(asApp(A(), (tx) => tx.query(`DELETE FROM finance_uniform_sales WHERE id = $1`, [sale.id]))).rejects.toMatchObject({ code: "42501" });
      await expect(asApp(A(), (tx) => tx.query(`UPDATE finance_uniform_sales SET voided_at = now(), voided_by = $2, void_reason = 'sneaky void' WHERE id = $1`, [sale.id, ids.adminA]))).rejects.toMatchObject({ code: "23514" });
      // an item cannot be deleted while a sale refers to it, nor an item's tenant or creator changed
      await expect(owner(`DELETE FROM finance_uniform_items WHERE id = $1`, [it1.id])).rejects.toMatchObject({ code: "23503" });
      await expect(asApp(A(), (tx) => tx.query(`UPDATE finance_uniform_items SET tenant_id = $2 WHERE id = $1`, [it1.id, ids.tenantB]))).rejects.toMatchObject({ code: "42501" });
      // every refused sale left no sale row behind: the learner still has the one real sale (the stray charges above were written by the owner role)
      expect(await owner(`SELECT 1 FROM finance_uniform_sales WHERE learner_id = $1`, [l])).toHaveLength(1);
      expect(await owner(`SELECT 1 FROM finance_uniform_sales WHERE tenant_id = $1 AND uniform_item_id = $2`, [A(), it1.id])).toHaveLength(1);
    });

    it("records the price list, the sale and the void in the audit log", async () => {
      const { invoice, l } = await billed();
      const created = await item("Audit item", 900, { size_label: "M" });
      await ok("PATCH", `/uniform/items/${created.id}`, { price_minor: ksh(950) });
      const sale = (await sell(l, [{ uniform_item_id: created.id, quantity: 2 }])).json().uniform_sales[0] as Json;
      await ok("POST", `/uniform/sales/${sale.id}/void`, { reason: "Audit void" });

      const mine = (rows: Array<{ detail: Json }>, key: string, value: string) => rows.filter((r) => r.detail[key] === value);
      const createdEvt = mine(await events("finance.uniform.item_created"), "uniformItemId", created.id);
      expect(createdEvt).toHaveLength(1);
      expect(createdEvt[0]!.detail).toMatchObject({ name: created.name, sizeLabel: "M", priceMinor: ksh(900), appliesTo: "all", formLevel: null });
      const updatedEvt = mine(await events("finance.uniform.item_updated"), "uniformItemId", created.id);
      expect(updatedEvt).toHaveLength(1);
      expect(updatedEvt[0]!.detail).toMatchObject({ from: { priceMinor: ksh(900) }, to: { priceMinor: ksh(950) } });
      const soldEvt = mine(await events("finance.uniform.sold"), "uniformSaleId", sale.id);
      expect(soldEvt).toHaveLength(1);
      expect(soldEvt[0]!.detail).toMatchObject({ learnerId: l, invoiceId: invoice, chargeId: sale.charge_id, uniformItemId: created.id, quantity: 2, unitMinor: ksh(950), totalMinor: ksh(1_900), batchId: sale.batch_id });
      // the charge is also audited as an ordinary charge, with the sale named
      const chargeEvt = mine(await events("finance.charge.added"), "chargeId", sale.charge_id);
      expect(chargeEvt).toHaveLength(1);
      expect(chargeEvt[0]!.detail).toMatchObject({ invoiceId: invoice, amountMinor: ksh(1_900), uniformSaleId: sale.id });
      const voidedEvt = mine(await events("finance.uniform.sale_voided"), "uniformSaleId", sale.id);
      expect(voidedEvt).toHaveLength(1);
      expect(voidedEvt[0]!.detail).toMatchObject({ invoiceId: invoice, chargeId: sale.charge_id, totalMinor: ksh(1_900) });
      expect(mine(await events("finance.charge.voided"), "chargeId", sale.charge_id)).toHaveLength(1);
      // a refused request writes none of them
      const before = (await events("finance.uniform.sold")).length;
      expect((await sell(l, [{ uniform_item_id: randomUUID(), quantity: 1 }])).statusCode).toBe(404);
      expect((await events("finance.uniform.sold")).length).toBe(before);
    });
  });

  // ------------------------------------------------------------------------------------------------ the price list for one learner
  describe("the price list for one learner (the Sell uniform window)", () => {
    it("lists only the items a learner may be sold: every learner's and their own year group's this year", async () => {
      const s = await school();
      const inForm4 = await learner(s, "f4", 4);
      const noClass = await learner(s, "nc");
      const all = await item("Mine all", 1_000);
      const form4 = await item("Mine form 4", 1_100, { applies_to: "form_level", form_level: 4 });
      const form5 = await item("Mine form 5", 1_200, { applies_to: "form_level", form_level: 5 });
      // the classes of this school name no level, so they count as secondary: an item for Form 4 fits, one for Grade 4 does not
      const secondary4 = await item("Mine Form 4 only", 1_300, { applies_to: "form_level", form_level: 4, education_level: "secondary" });
      const grade4 = await item("Mine Grade 4 only", 1_400, { applies_to: "form_level", form_level: 4, education_level: "primary" });
      const off = await item("Mine switched off", 1_500);
      await ok("PATCH", `/uniform/items/${off.id}`, { active: false });
      const names = async (q: string) => {
        const res = await ok("GET", `/uniform/items?${q}`);
        conforms("GET", `${T}/uniform/items`, res);
        return new Set<string>(res.uniform_items.map((x: Json) => x.name));
      };
      const mine = [all, form4, form5, secondary4, grade4, off].map((x) => x.name as string);
      const only = (got: Set<string>) => mine.filter((n) => got.has(n)).sort();
      expect(only(await names(`active=true&learner_id=${inForm4}`))).toEqual([all.name, form4.name, secondary4.name].sort());
      expect(only(await names(`learner_id=${inForm4}`))).toEqual([all.name, form4.name, secondary4.name, off.name].sort());
      expect(only(await names(`active=true&learner_id=${noClass}`))).toEqual([all.name]);
      // without the filter: the whole list, as before
      expect(only(await names("active=true"))).toEqual([all.name, form4.name, form5.name, secondary4.name, grade4.name].sort());
      // what the list offers is exactly what a sale takes: every listed item sells, the others are refused
      await sheet(s);
      await bill(s.t[0]);
      expect((await sell(inForm4, [{ uniform_item_id: form4.id, quantity: 1 }, { uniform_item_id: secondary4.id, quantity: 1 }, { uniform_item_id: all.id, quantity: 1 }])).statusCode).toBe(201);
      expect((await sell(inForm4, [{ uniform_item_id: grade4.id, quantity: 1 }])).statusCode).toBe(422);
      expect((await sell(inForm4, [{ uniform_item_id: form5.id, quantity: 1 }])).statusCode).toBe(422);
      // a learner who is not there, or another school's, is a 404; a malformed id is a 400
      expect((await api("GET", `/uniform/items?learner_id=${randomUUID()}`)).statusCode).toBe(404);
      const bLearner = (await owner<{ id: string }>(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, 'B mine', 'female') RETURNING id`, [ids.tenantB, `UM${randomUUID().slice(0, 6)}`]))[0]!.id;
      expect((await api("GET", `/uniform/items?learner_id=${bLearner}`)).statusCode).toBe(404);
      expect((await api("GET", "/uniform/items?learner_id=not-a-uuid")).statusCode).toBe(400);
      // with no current term nobody is in a class "this year": only the items for every learner
      await setCurrent(null);
      try {
        expect(only(await names(`active=true&learner_id=${inForm4}`))).toEqual([all.name]);
      } finally {
        await setCurrent(s.t[0]);
      }
    });
  });
});
