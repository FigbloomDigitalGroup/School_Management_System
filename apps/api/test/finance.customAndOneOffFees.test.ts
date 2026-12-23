import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hashPassword } from "../src/modules/identity/password.js";
import { createTestApp, type FixtureIds } from "./support.js";

/**
 * Migration 206 (modules/finance/fees.ts, billingPlan.ts): a fee for ONE learner of the school's choice, at the amount typed for them
 * (`applies_to: 'learner'` + `learner_id`), and a ONE-OFF fee (`frequency: 'one_off'`), billed once ever per learner: in the first term
 * they are billed that has an amount for it, never again in a later term or academic year, and again only if that invoice is voided.
 * Both go through the one billing planner, so billing, its preview and "Add missed fees" agree.
 */

type Json = Record<string, any>;
type Method = "GET" | "POST" | "PUT" | "PATCH";
const PASSWORD = "correct-horse-battery";
const ksh = (n: number) => n * 100;

describe("fees for one learner and one-off fees (migration 206)", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: FixtureIds;
  let admin: string;
  let teacher: string;
  let adminB: string;
  let seq = 0;
  const A = () => ids.tenantA;
  const owner = async <T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = []) => (await ctx.pool.query<T>(sql, params)).rows;
  const req = (method: Method, path: string, payload?: unknown, token = admin, tenant = A()) =>
    ctx.app.inject({ method, url: `/v1/tenants/${tenant}${path}`, headers: { authorization: `Bearer ${token}`, "x-tenant-id": tenant }, ...(payload === undefined ? {} : { payload: payload as Json }) });
  const fin = async (method: Method, path: string, payload?: unknown, status = 200) => {
    const res = await req(method, `/finance${path}`, payload);
    expect(res.statusCode, `${method} ${path} ${res.body}`).toBe(status);
    return res.json() as Json;
  };
  /** A request that must be refused with `status`; answers the error message. */
  const refused = async (method: Method, path: string, payload: unknown, status = 400) => {
    const res = await req(method, `/finance${path}`, payload);
    expect(res.statusCode, `${method} ${path} ${JSON.stringify(payload)} ${res.body}`).toBe(status);
    return (res.json() as Json).error?.message as string;
  };

  /** An academic year with `terms` terms. */
  async function year(terms: number, tag: string) {
    const y = (await owner<{ id: string }>(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, $2, '2020-01-01', '2035-12-31') RETURNING id`, [A(), `CF${tag}`]))[0]!.id;
    const t: string[] = [];
    for (let i = 1; i <= terms; i++) {
      t.push((await owner<{ id: string }>(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, $3, $4, '2020-01-01', '2035-12-31') RETURNING id`, [A(), y, i, `CF${tag} T${i}`]))[0]!.id);
    }
    return { id: y, t };
  }
  function school(terms = 1) {
    seq++;
    const tag = `${seq}${randomUUID().slice(0, 4)}`;
    return year(terms, tag).then((y) => ({ year: y.id, t: y.t as [string, string, string], tag }));
  }
  async function learner(s: { tag: string }, no: string, tenant = A()) {
    return (await owner<{ id: string }>(
      `INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`,
      [tenant, `${s.tag}-${no}`, `Learner ${no}`],
    ))[0]!.id;
  }
  async function fee(terms: string[], name: string, amounts: Array<number | null>, o: Json = {}) {
    const body = { name, applies_to: "all", amounts: amounts.flatMap((a, i) => (a === null ? [] : [{ term_id: terms[i], amount_minor: ksh(a) }])), ...o };
    return (await fin("POST", "/fees", body, 201)).fee as Json;
  }
  const bill = (termId: string) => fin("POST", "/billing-runs", { term_id: termId, due_on: "2035-12-31" }, 201);
  const invoiceOf = async (termId: string, learnerId: string) =>
    (await owner<{ id: string; total: number }>(
      `SELECT id, total_minor::int AS total FROM finance_invoices WHERE tenant_id = $1 AND term_id = $2 AND learner_id = $3 AND voided_at IS NULL`,
      [A(), termId, learnerId],
    ))[0];
  const lineNames = async (termId: string, learnerId: string) =>
    (await owner<{ name: string }>(
      `SELECT ln.name FROM finance_invoice_lines ln JOIN finance_invoices i ON i.id = ln.invoice_id WHERE i.term_id = $1 AND i.learner_id = $2 AND i.voided_at IS NULL ORDER BY ln.name`,
      [termId, learnerId],
    )).map((r) => r.name);
  /** Live invoice lines of a fee for a learner, across every term and year. */
  const linesOfFee = async (feeId: string, learnerId: string) =>
    (await owner<{ n: number }>(
      `SELECT count(*)::int AS n FROM finance_invoice_lines ln JOIN finance_invoices i ON i.id = ln.invoice_id AND i.voided_at IS NULL
         JOIN finance_fee_items fi ON fi.id = ln.fee_item_id WHERE fi.fee_id = $1 AND i.learner_id = $2`,
      [feeId, learnerId],
    ))[0]!.n;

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
    const email = `cf-admin-b-${randomUUID().slice(0, 6)}@example.com`;
    const uid = (await owner<{ id: string }>(`INSERT INTO users (email, password_hash, full_name, status) VALUES ($1, $2, 'CF Admin B', 'active') RETURNING id`, [email, await hashPassword(PASSWORD)]))[0]!.id;
    await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'school_admin', 'AD-7779')`, [uid, ids.tenantB]);
    adminB = await login({ email, password: PASSWORD });
  }, 180_000);
  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });
  // each test plans the whole school: only its own learners may be active
  beforeEach(async () => {
    await owner(`UPDATE learners SET active = false, archived_at = now() WHERE tenant_id = $1 AND active`, [A()]);
  });

  it("a fee for one learner is billed to that learner alone, at its own amount; the preview agrees and the fee names the learner", async () => {
    const s = await school();
    await fee(s.t, "Tuition", [10_000]);
    const amina = await learner(s, "amina");
    const brian = await learner(s, "brian");
    const extra = await fee(s.t, "Extra tuition", [3_500], { applies_to: "learner", learner_id: amina });
    expect(extra).toMatchObject({ applies_to: "learner", learner_id: amina, learner_name: "Learner amina", learner_admission_no: `${s.tag}-amina`, form_level: null, optional: false, frequency: "term" });
    expect(extra.items).toEqual([expect.objectContaining({ term_id: s.t[0], amount_minor: ksh(3_500) })]);

    // every other fee says it is for no learner; the list carries the learner on the custom fee
    const listed = (await fin("GET", `/fees?academic_year_id=${s.year}`)).fees as Json[];
    expect(listed.map((f) => [f.name, f.applies_to, f.learner_id, f.learner_name]).sort()).toEqual([
      ["Extra tuition", "learner", amina, "Learner amina"],
      ["Tuition", "all", null, null],
    ]);
    // the term's items carry it too
    const items = (await fin("GET", `/fee-items?term_id=${s.t[0]}`)).fee_items as Json[];
    expect(items.map((i) => [i.name, i.applies_to, i.learner_id]).sort()).toEqual([["Extra tuition", "learner", amina], ["Tuition", "all", null]]);

    const preview = (await fin("GET", `/terms/${s.t[0]}/billing-preview`)).billing_preview as Json;
    expect(preview).toMatchObject({ would_create: 2, total_minor: ksh(10_000 + 10_000 + 3_500), problems: [] });
    expect((await bill(s.t[0])).billing_run).toMatchObject({ created: 2, total_minor: preview.total_minor });
    expect(await lineNames(s.t[0], amina)).toEqual(["Extra tuition", "Tuition"]);
    expect(await lineNames(s.t[0], brian)).toEqual(["Tuition"]);
    expect((await invoiceOf(s.t[0], amina))!.total).toBe(ksh(13_500));

    // a second learner's own fee of the same name, added after billing: "Add missed fees" puts it on that learner's invoice only
    const brianExtra = await fee(s.t, "Extra tuition", [2_000], { applies_to: "learner", learner_id: brian });
    const run = (await fin("POST", "/missed-fees-runs", { term_id: s.t[0], fee_ids: [brianExtra.id] }, 201)).missed_fees_run as Json;
    expect(run).toMatchObject({ invoices_changed: 1, lines_added: 1, total_minor: ksh(2_000) });
    expect(await lineNames(s.t[0], brian)).toEqual(["Extra tuition", "Tuition"]);
    expect((await invoiceOf(s.t[0], amina))!.total).toBe(ksh(13_500));

    // one audit event for the new fee, naming the learner
    const events = await owner<{ detail: Json }>(`SELECT detail FROM security_audit_events WHERE event_type = 'finance.fee.created' AND detail->>'feeId' = $1`, [extra.id]);
    expect(events).toHaveLength(1);
    expect(events[0]!.detail).toMatchObject({ appliesTo: "learner", learnerId: amina });
  });

  it("checks who a fee for one learner is for, on adding and on changing it; the database holds the same rules", async () => {
    const s = await school();
    const kid = await learner(s, "kid");
    const other = await learner(s, "other");
    const foreign = await learner(s, "foreign", ids.tenantB);
    const amounts = [{ term_id: s.t[0], amount_minor: ksh(1_000) }];

    // adding: a learner is required with `learner`, refused with any other audience, must be this school's, and the fee is fixed and not optional
    expect(await refused("POST", "/fees", { name: "X", applies_to: "learner", amounts })).toMatch(/learner_id is required/);
    expect(await refused("POST", "/fees", { name: "X", applies_to: "all", learner_id: kid, amounts })).toMatch(/learner_id is only used/);
    expect(await refused("POST", "/fees", { name: "X", applies_to: "learner", learner_id: kid, form_level: 3, amounts })).toMatch(/form_level is only used/);
    expect(await refused("POST", "/fees", { name: "X", applies_to: "learner", learner_id: foreign, amounts })).toMatch(/must belong to this school/);
    expect(await refused("POST", "/fees", { name: "X", applies_to: "learner", learner_id: randomUUID(), amounts })).toMatch(/must belong to this school/);
    expect(await refused("POST", "/fees", { name: "X", applies_to: "learner", learner_id: "nope", amounts })).toBeTruthy();
    expect(await refused("POST", "/fees", { name: "X", applies_to: "learner", learner_id: kid, optional: true, amounts })).toMatch(/cannot be optional/);
    expect(await refused("POST", "/fees", { name: "X", applies_to: "learner", learner_id: kid, source: "activity", amounts })).toMatch(/source fixed/);
    expect(await refused("POST", "/fees", { name: "X", applies_to: "learner", learner_id: kid, source: "transport", amounts: [{ term_id: s.t[0], amount_minor: 0 }] })).toMatch(/source fixed/);
    expect((await owner<{ n: number }>(`SELECT count(*)::int AS n FROM finance_fees WHERE tenant_id = $1 AND name = 'X'`, [A()]))[0]!.n).toBe(0);

    // changing: another learner, then every learner (the learner is cleared on the fee and its items), then back to one learner
    const custom = await fee(s.t, "Coaching", [1_000], { applies_to: "learner", learner_id: kid });
    expect((await fin("PATCH", `/fees/${custom.id}`, { learner_id: other })).fee).toMatchObject({ applies_to: "learner", learner_id: other, learner_name: "Learner other" });
    expect(await refused("PATCH", `/fees/${custom.id}`, { learner_id: null })).toMatch(/learner_id is required/);
    expect(await refused("PATCH", `/fees/${custom.id}`, { optional: true })).toMatch(/cannot be optional/);
    expect((await fin("PATCH", `/fees/${custom.id}`, { applies_to: "all" })).fee).toMatchObject({ applies_to: "all", learner_id: null, learner_name: null });
    expect((await owner<{ applies_to: string; learner_id: string | null }>(`SELECT applies_to, learner_id FROM finance_fee_items WHERE fee_id = $1`, [custom.id]))).toEqual([{ applies_to: "all", learner_id: null }]);
    expect(await refused("PATCH", `/fees/${custom.id}`, { applies_to: "learner" })).toMatch(/learner_id is required/);
    expect((await fin("PATCH", `/fees/${custom.id}`, { applies_to: "learner", learner_id: kid })).fee).toMatchObject({ applies_to: "learner", learner_id: kid });
    // an optional fee or an activity fee cannot become a fee for one learner
    const lunch = await fee(s.t, "Lunch", [500], { optional: true });
    expect(await refused("PATCH", `/fees/${lunch.id}`, { applies_to: "learner", learner_id: kid })).toMatch(/cannot be optional/);
    const club = await fee(s.t, "Club", [500], { source: "activity" });
    expect(await refused("PATCH", `/fees/${club.id}`, { applies_to: "learner", learner_id: kid })).toMatch(/source fixed/);

    // the older fee-item routes: never make one; a rename or a new amount is fine and keeps the learner; who pays is changed on the fee
    expect(await refused("POST", "/fee-items", { term_id: s.t[0], name: "Y", amount_minor: ksh(100), applies_to: "learner" })).toBeTruthy();
    const item = (await owner<{ id: string }>(`SELECT id FROM finance_fee_items WHERE fee_id = $1 AND active`, [custom.id]))[0]!.id;
    expect((await fin("PATCH", `/fee-items/${item}`, { name: "Coaching (maths)", amount_minor: ksh(1_200) })).fee_item).toMatchObject({ name: "Coaching (maths)", applies_to: "learner", learner_id: kid, amount_minor: ksh(1_200) });
    expect((await owner<{ name: string; learner_id: string }>(`SELECT name, learner_id FROM finance_fees WHERE id = $1`, [custom.id]))[0]).toEqual({ name: "Coaching (maths)", learner_id: kid });
    expect(await refused("PATCH", `/fee-items/${item}`, { applies_to: "all" })).toMatch(/changed on the fee/);

    // the Fees area only, and this school only
    const t = await req("POST", "/finance/fees", { name: "Z", applies_to: "learner", learner_id: kid, amounts }, teacher);
    expect(t.statusCode).toBe(403);
    const b = await req("POST", "/finance/fees", { name: "Z", applies_to: "learner", learner_id: kid, amounts: [] }, adminB, ids.tenantB);
    expect(b.statusCode, b.body).toBe(400);

    // the database: a learner exactly when the audience is one learner, never optional, never another school's learner
    const raw = (cols: string, vals: string, params: unknown[]) => ctx.pool.query(`INSERT INTO finance_fees (tenant_id, name, ${cols}) VALUES ($1, 'Raw', ${vals})`, params);
    await expect(raw("applies_to", "'learner'", [A()])).rejects.toMatchObject({ code: "23514" });
    await expect(raw("applies_to, learner_id", "'all', $2", [A(), kid])).rejects.toMatchObject({ code: "23514" });
    await expect(raw("applies_to, learner_id, optional", "'learner', $2, true", [A(), kid])).rejects.toMatchObject({ code: "23514" });
    await expect(raw("applies_to, learner_id", "'learner', $2", [A(), foreign])).rejects.toMatchObject({ code: "23503" });
    await expect(raw("applies_to, frequency", "'all', 'monthly'", [A()])).rejects.toMatchObject({ code: "23514" });
  });

  it("a one-off fee is billed once ever: the first term a learner is billed, never again that year or the next, again only after a void", async () => {
    const s = await school(2);
    const next = await year(1, `${s.tag}n`);
    const [t1, t2] = s.t;
    const u1 = next.t[0]!;
    await fee([t1, t2, u1], "Tuition", [10_000, 10_000, 11_000]);
    const levy = (await fee([t1, t2, u1], "Development levy", [2_000, 2_000, 2_500], { frequency: "one_off" })).id as string;
    const yearly = (await fee([t1, t2, u1], "Diary", [300, 300, 300], { frequency: "year" })).id as string;
    const early = await learner(s, "early");

    await bill(t1);
    expect(await lineNames(t1, early)).toEqual(["Development levy", "Diary", "Tuition"]);
    // a learner who joins in Term 2 is charged it then, once
    const late = await learner(s, "late");
    const preview = (await fin("GET", `/terms/${t2}/billing-preview`)).billing_preview as Json;
    expect(preview).toMatchObject({ would_create: 2, total_minor: ksh(10_000 + 10_000 + 2_000 + 300) });
    await bill(t2);
    expect(await lineNames(t2, early)).toEqual(["Tuition"]);
    expect(await lineNames(t2, late)).toEqual(["Development levy", "Diary", "Tuition"]);
    // the next academic year: the once-a-year fee is billed again, the one-off fee is not
    await bill(u1);
    expect(await lineNames(u1, early)).toEqual(["Diary", "Tuition"]);
    expect(await lineNames(u1, late)).toEqual(["Diary", "Tuition"]);
    expect([await linesOfFee(levy, early), await linesOfFee(levy, late), await linesOfFee(yearly, early)]).toEqual([1, 1, 2]);

    // "Add missed fees" keeps the rule: nothing to add anywhere
    for (const t of [t1, t2, u1]) {
      expect((await fin("GET", `/terms/${t}/missed-fees-preview?fee_ids=${levy}`)).missed_fees_preview).toMatchObject({ invoices: 0, lines: 0 });
    }
    // the invoice that carried it is voided: the next billing of that term charges it again, once
    await fin("POST", `/invoices/${(await invoiceOf(t1, early))!.id}/void`, { reason: "Billed the wrong class" });
    expect(await linesOfFee(levy, early)).toBe(0);
    await bill(t1);
    expect(await lineNames(t1, early)).toEqual(["Development levy", "Diary", "Tuition"]);
    expect(await linesOfFee(levy, early)).toBe(1);

    // a one-off fee added after billing: missed fees adds it to the learners' Term 2 invoices, and Term 2 of no one twice
    const kit = (await fee([t1, t2, u1], "Lab kit", [null, 900, 900], { frequency: "one_off" })).id as string;
    expect((await fin("POST", "/missed-fees-runs", { term_id: t2, fee_ids: [kit] }, 201)).missed_fees_run).toMatchObject({ lines_added: 2 });
    expect((await fin("GET", `/terms/${u1}/missed-fees-preview?fee_ids=${kit}`)).missed_fees_preview).toMatchObject({ invoices: 0, lines: 0 });
    // and the fee says so: frequency one_off on read and on change
    expect((await fin("PATCH", `/fees/${kit}`, { frequency: "term" })).fee).toMatchObject({ frequency: "term" });
    expect((await fin("PATCH", `/fees/${kit}`, { frequency: "one_off" })).fee).toMatchObject({ frequency: "one_off" });
    expect(await refused("PATCH", `/fees/${kit}`, { frequency: "once" })).toBeTruthy();
  });

  it("two billing runs of different academic years at the same moment charge a one-off fee once", async () => {
    const s = await school(1);
    const next = await year(1, `${s.tag}n`);
    const levy = (await fee([s.t[0]!, next.t[0]!], "Building fund", [5_000, 5_000], { frequency: "one_off" })).id as string;
    const kids = [await learner(s, "a"), await learner(s, "b"), await learner(s, "c")];
    const [x, y] = await Promise.all([
      req("POST", "/finance/billing-runs", { term_id: s.t[0], due_on: "2035-12-31" }),
      req("POST", "/finance/billing-runs", { term_id: next.t[0], due_on: "2035-12-31" }),
    ]);
    expect([x.statusCode, y.statusCode], `${x.body} ${y.body}`).toEqual([201, 201]);
    for (const k of kids) expect(await linesOfFee(levy, k)).toBe(1);
    // whichever ran first billed the fund; the other created no invoice (nothing else to bill)
    expect(x.json().billing_run.created + y.json().billing_run.created).toBe(3);
  });
});
