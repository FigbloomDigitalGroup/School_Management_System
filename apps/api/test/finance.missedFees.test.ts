import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Tx } from "../src/db/sql.js";
import { withSystemTenantTransaction } from "../src/db/systemTenantTransaction.js";
import { hashPassword } from "../src/modules/identity/password.js";
import { createTestApp, type FixtureIds } from "./support.js";

/**
 * "Add missed fees" (migration 195, modules/finance/missedFees.ts): a term is billed, then the school finds a fee that should be on some
 * invoices and is not. The preview (GET /finance/terms/{termId}/missed-fees-preview) and the run (POST /finance/missed-fees-runs) use the
 * one billing planner for the learners billing skips, and the run writes the missing lines onto the invoices they already have, even
 * invoices with payments (the line carries the run's id; the database guard of migration 195 lets only such a line onto a paid invoice).
 */

type Json = Record<string, any>;
type Method = "GET" | "POST" | "PUT" | "PATCH";
const PASSWORD = "correct-horse-battery";
const ksh = (n: number) => n * 100;

describe("add missed fees", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: FixtureIds;
  let admin: string;
  let teacher: string;
  let adminB: string;
  let seq = 0;
  const A = () => ids.tenantA;
  const owner = async <T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = []) => (await ctx.pool.query<T>(sql, params)).rows;
  /** a request under /v1/tenants/{tenant} (path starts with "/") */
  const req = (method: Method, path: string, payload?: unknown, token = admin, tenant = A()) =>
    ctx.app.inject({ method, url: `/v1/tenants/${tenant}${path}`, headers: { authorization: `Bearer ${token}`, "x-tenant-id": tenant }, ...(payload === undefined ? {} : { payload: payload as Json }) });
  const ok = async (method: Method, path: string, payload?: unknown, status = 200) => {
    const res = await req(method, path, payload);
    expect(res.statusCode, `${method} ${path} ${res.body}`).toBe(status);
    return res.json() as Json;
  };
  const fin = (method: Method, path: string, payload?: unknown, status = 200) => ok(method, `/finance${path}`, payload, status);

  async function school(terms = 1) {
    seq++;
    const tag = `${seq}${randomUUID().slice(0, 4)}`;
    const year = (await owner<{ id: string }>(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, $2, '2020-01-01', '2035-12-31') RETURNING id`, [A(), `MF${tag}`]))[0]!.id;
    const t: string[] = [];
    for (let i = 1; i <= terms; i++) {
      t.push((await owner<{ id: string }>(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, $3, $4, '2020-01-01', '2035-12-31') RETURNING id`, [A(), year, i, `MF${tag} T${i}`]))[0]!.id);
    }
    return { year, t: t as [string, string, string], tag };
  }
  async function klass(s: { year: string; tag: string }, form: number) {
    return (await ok("POST", "/classes", { academic_year_id: s.year, name: `MF${s.tag} F${form}`, form_level: form }, 201)).school_class.id as string;
  }
  async function learner(s: { tag: string; year: string }, no: string, o: { boarding?: boolean; newAdmission?: boolean; classId?: string } = {}) {
    const id = (await owner<{ id: string }>(
      `INSERT INTO learners (tenant_id, admission_no, full_name, gender, boarding, new_admission) VALUES ($1, $2, $3, 'female', $4, $5) RETURNING id`,
      [A(), `${s.tag}-${no}`, `Learner ${no}`, o.boarding ?? false, o.newAdmission ?? false],
    ))[0]!.id;
    if (o.classId) await owner(`INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id) VALUES ($1, $2, $3, $4)`, [A(), id, o.classId, s.year]);
    return id;
  }
  async function fee(s: { t: string[] }, name: string, amounts: Array<number | null>, o: Json = {}) {
    const body = { name, applies_to: "all", amounts: amounts.flatMap((a, i) => (a === null ? [] : [{ term_id: s.t[i], amount_minor: ksh(a) }])), ...o };
    return (await fin("POST", "/fees", body, 201)).fee.id as string;
  }
  const bill = (termId: string) => fin("POST", "/billing-runs", { term_id: termId, due_on: "2035-12-31" }, 201);
  const preview = async (termId: string, feeIds?: string[]) =>
    (await fin("GET", `/terms/${termId}/missed-fees-preview${feeIds ? `?fee_ids=${feeIds.join(",")}` : ""}`)).missed_fees_preview as Json;
  const run = async (termId: string, feeIds: string[]) => (await fin("POST", "/missed-fees-runs", { term_id: termId, fee_ids: feeIds }, 201)).missed_fees_run as Json;
  const invoiceOf = async (termId: string, learnerId: string) =>
    (await owner<{ id: string; total: number; paid: number }>(
      `SELECT id, total_minor::int AS total, paid_minor::int AS paid FROM finance_invoices WHERE tenant_id = $1 AND term_id = $2 AND learner_id = $3 AND voided_at IS NULL`,
      [A(), termId, learnerId],
    ))[0];
  const lineNames = async (termId: string, learnerId: string) =>
    (await owner<{ name: string }>(
      `SELECT ln.name FROM finance_invoice_lines ln JOIN finance_invoices i ON i.id = ln.invoice_id WHERE i.term_id = $1 AND i.learner_id = $2 AND i.voided_at IS NULL ORDER BY ln.name`,
      [termId, learnerId],
    )).map((r) => r.name);
  const pay = (invoiceId: string, amount: number) => fin("POST", "/payments", { invoice_id: invoiceId, amount_minor: ksh(amount), method: "cash" }, 201);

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
    const email = `mf-admin-b-${randomUUID().slice(0, 6)}@example.com`;
    const uid = (await owner<{ id: string }>(`INSERT INTO users (email, password_hash, full_name, status) VALUES ($1, $2, 'MF Admin B', 'active') RETURNING id`, [email, await hashPassword(PASSWORD)]))[0]!.id;
    await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'school_admin', 'AD-7778')`, [uid, ids.tenantB]);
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

  it("a fee added after billing reaches every billed invoice, paid ones too, once; the balance goes up and nothing paid moves", async () => {
    const s = await school();
    const cat = (await fin("POST", "/fee-categories", { name: `Exams ${s.tag}`, sort_order: 5 }, 201)).fee_category.id as string;
    const schoolFees = await fee(s, "School fees", [10_000]);
    const unpaid = await learner(s, "unpaid");
    const part = await learner(s, "part");
    const full = await learner(s, "full");
    expect((await bill(s.t[0])).billing_run).toMatchObject({ created: 3 });
    await pay((await invoiceOf(s.t[0], part))!.id, 4_000);
    await pay((await invoiceOf(s.t[0], full))!.id, 10_000);

    // nothing is missing yet
    expect(await preview(s.t[0])).toMatchObject({ invoices: 0, lines: 0, total_minor: 0, learners: [], problems: [], not_billed: 0 });

    const exam = await fee(s, "Exam", [1_500], { category_id: cat });
    const p = await preview(s.t[0]);
    expect(p).toMatchObject({ invoices: 3, lines: 3, total_minor: ksh(4_500), paid_invoices: 2, new_comers_charged: 0, not_billed: 0, learners_cut: false, same_name: [], same_name_count: 0, problems: [] });
    expect(p.by_fee).toEqual([{ fee_id: exam, name: "Exam", category_id: cat, category_name: `Exams ${s.tag}`, category_order: 5, learners: 3, total_minor: ksh(4_500) }]);
    expect(p.learners.map((l: Json) => [l.full_name, l.paid_minor, l.total_minor, l.lines.map((x: Json) => x.name)])).toEqual([
      ["Learner full", ksh(10_000), ksh(1_500), ["Exam"]],
      ["Learner part", ksh(4_000), ksh(1_500), ["Exam"]],
      ["Learner unpaid", 0, ksh(1_500), ["Exam"]],
    ]);
    // the preview writes nothing
    expect((await invoiceOf(s.t[0], full))!.total).toBe(ksh(10_000));

    const r = await run(s.t[0], [exam]);
    expect(r).toMatchObject({ invoices_changed: 3, lines_added: 3, total_minor: ksh(4_500), paid_invoices_changed: 2, same_name_skipped: 0 });
    expect(r.new_admissions_cleared).toBeUndefined();
    expect(await invoiceOf(s.t[0], unpaid)).toMatchObject({ total: ksh(11_500), paid: 0 });
    expect(await invoiceOf(s.t[0], part)).toMatchObject({ total: ksh(11_500), paid: ksh(4_000) });
    expect(await invoiceOf(s.t[0], full)).toMatchObject({ total: ksh(11_500), paid: ksh(10_000) });

    // the fully paid invoice is part paid now; the detail shows which line was added later, under its heading
    const fullInv = (await invoiceOf(s.t[0], full))!.id;
    const detail = await fin("GET", `/invoices/${fullInv}`);
    expect(detail.invoice.status).toBe("part_paid");
    expect(detail.lines.map((l: Json) => [l.name, l.category_name, l.missed_fees_run_id])).toEqual([
      ["Exam", `Exams ${s.tag}`, r.missed_fees_run_id],
      ["School fees", null, null],
    ]);

    // one audit event with the counts
    const events = await owner<{ detail: Json; actor_user_id: string }>(
      `SELECT detail, actor_user_id FROM security_audit_events WHERE event_type = 'finance.term.missed_fees_added' AND detail->>'missedFeesRunId' = $1`,
      [r.missed_fees_run_id],
    );
    expect(events).toHaveLength(1);
    expect(events[0]!.actor_user_id).toBe(ids.adminA);
    expect(events[0]!.detail).toMatchObject({ termId: s.t[0], feeIds: [exam], invoicesChanged: 3, linesAdded: 3, totalMinor: ksh(4_500), paidInvoicesChanged: 2, sameNameSkipped: 0 });

    // a second run adds nothing, and billing still sees every learner as billed
    expect(await run(s.t[0], [exam])).toMatchObject({ invoices_changed: 0, lines_added: 0, total_minor: 0 });
    expect(await preview(s.t[0])).toMatchObject({ invoices: 0 });
    expect((await bill(s.t[0])).billing_run).toMatchObject({ created: 0, already_billed: 3 });

    // the term's School fees item is replaced by a new one of the same fee at a new price: the fee is on every invoice already, so nothing
    // is added and nothing is reported as a same-named line either (the invoice carries the fee, not just its name)
    const oldItem = (await owner<{ id: string }>(`SELECT id FROM finance_fee_items WHERE fee_id = $1 AND term_id = $2 AND active`, [schoolFees, s.t[0]]))[0]!.id;
    await fin("POST", `/fee-items/${oldItem}/archive`, {});
    const newItem = (await fin("POST", "/fee-items", { term_id: s.t[0], name: "School fees", amount_minor: ksh(12_000), applies_to: "all" }, 201)).fee_item.id as string;
    expect((await owner<{ fee_id: string }>(`SELECT fee_id FROM finance_fee_items WHERE id = $1`, [newItem]))[0]!.fee_id).toBe(schoolFees);
    expect(await preview(s.t[0])).toMatchObject({ invoices: 0, lines: 0, same_name_count: 0 });
  });

  it("adds an optional fee chosen, an activity joined, a bus taken and a new-comer tick set after billing, at today's prices, and clears the tick", async () => {
    const s = await school();
    await fee(s, "Tuition", [8_000]);
    const lunch = await fee(s, "Lunch", [2_000], { optional: true });
    const admission = await fee(s, "Admission", [1_000], { new_learners_only: true });
    const clubs = await fee(s, "Activity fee", [1_500], { source: "activity" });
    const bus = await fee(s, "Transport", [0], { source: "transport" });
    const kid = await learner(s, "kid");
    const other = await learner(s, "other");
    await bill(s.t[0]);
    expect(await lineNames(s.t[0], kid)).toEqual(["Tuition"]);

    // after billing: lunch chosen, Karate joined (its own price), a bus with a priced stop, the admission tick set
    await fin("PUT", `/fees/${lunch}/choices`, { add: [kid] });
    const karate = (await ok("POST", "/activities", { name: `Karate ${s.tag}`, category: "sport", fee_id: clubs, price_minor: ksh(1_200) }, 201)).activity.id as string;
    expect((await req("POST", `/activities/${karate}/members`, { learner_id: kid })).statusCode).toBe(204);
    const band = (await fin("POST", "/transport/fare-bands", { name: `Zone ${s.tag}`, two_way_minor: ksh(3_500) }, 201)).fare_band.id as string;
    const route = (await ok("POST", "/transport-routes", { name: `Route ${s.tag}` }, 201)).route.id as string;
    const stop = (await ok("PUT", `/transport-routes/${route}/stops`, { stops: [{ name: "Gate", fare_band_id: band }] })).stops[0].id as string;
    await ok("PUT", "/learner-transport", { learner_id: kid, route_id: route, stop_id: stop });
    await owner(`UPDATE learners SET new_admission = true WHERE id = $1`, [kid]);

    const p = await preview(s.t[0]);
    expect(p).toMatchObject({ invoices: 1, lines: 4, total_minor: ksh(2_000 + 1_000 + 1_200 + 3_500), new_comers_charged: 1, problems: [] });
    expect(p.learners[0].lines.map((l: Json) => l.name).sort()).toEqual(["Activity fee, " + `Karate ${s.tag}`, "Admission", "Lunch", `Transport, Zone ${s.tag} (two way)`].sort());

    // only the chosen fees are added
    const r1 = await run(s.t[0], [lunch, clubs]);
    expect(r1).toMatchObject({ invoices_changed: 1, lines_added: 2, total_minor: ksh(3_200) });
    expect(await lineNames(s.t[0], kid)).toEqual([`Activity fee, Karate ${s.tag}`, "Lunch", "Tuition"]);
    const r2 = await run(s.t[0], [admission, bus]);
    expect(r2).toMatchObject({ invoices_changed: 1, lines_added: 2, total_minor: ksh(4_500), new_admissions_cleared: 1 });
    expect((await owner<{ n: boolean }>(`SELECT new_admission AS n FROM learners WHERE id = $1`, [kid]))[0]!.n).toBe(false);
    expect((await invoiceOf(s.t[0], kid))!.total).toBe(ksh(8_000 + 2_000 + 1_200 + 1_000 + 3_500));
    expect(await lineNames(s.t[0], other)).toEqual(["Tuition"]);

    // a move to another activity of the same fee adds nothing (the fee is on the invoice already)
    const ballet = (await ok("POST", "/activities", { name: `Ballet ${s.tag}`, category: "arts", fee_id: clubs, price_minor: ksh(1_800) }, 201)).activity.id as string;
    expect((await req("POST", `/activities/${ballet}/members`, { learner_id: kid, replace: true })).statusCode).toBe(204);
    expect(await preview(s.t[0])).toMatchObject({ invoices: 0, lines: 0 });
  });

  it("leaves out a yearly fee billed earlier in the year and a same-named fee after a class move; counts learners with no invoice", async () => {
    const s = await school(2);
    const f3 = await klass(s, 3);
    const f4 = await klass(s, 4);
    await fee(s, "Tuition", [10_000, 10_000], { applies_to: "form_level", form_level: 3 });
    const t4 = await fee(s, "Tuition", [11_000, 11_000], { applies_to: "form_level", form_level: 4 });
    const kid = await learner(s, "kid", { classId: f3 });
    await bill(s.t[0]);
    await bill(s.t[1]);
    // a yearly fee added after both terms were billed: Term 1 gets it, Term 2 then skips it as billing would
    const diary = await fee(s, "Diary", [500, 500], { frequency: "year" });
    expect(await run(s.t[0], [diary])).toMatchObject({ lines_added: 1 });
    expect(await preview(s.t[1], [diary])).toMatchObject({ invoices: 0, lines: 0 });

    // the learner moves from form 3 to form 4 after billing: form 4's "Tuition" is NOT added on top of form 3's
    await owner(`UPDATE class_memberships SET class_id = $2 WHERE learner_id = $1 AND academic_year_id = $3`, [kid, f4, s.year]);
    const p = await preview(s.t[1]);
    expect(p).toMatchObject({ invoices: 0, lines: 0, same_name_count: 1 });
    expect(p.same_name).toEqual([{ learner_id: kid, full_name: "Learner kid", class_name: `MF${s.tag} F4`, fee_id: t4, name: "Tuition", amount_minor: ksh(11_000) }]);
    expect(await run(s.t[1], [t4])).toMatchObject({ lines_added: 0, same_name_skipped: 1 });
    expect(await lineNames(s.t[1], kid)).toEqual(["Tuition"]);

    // a learner with no invoice is billing's business: counted, not changed
    await learner(s, "late", { classId: f4 });
    expect(await preview(s.t[1])).toMatchObject({ not_billed: 1, invoices: 0 });
  });

  it("refuses while a line it would add cannot be priced; a rider already billed for transport is no problem; a voided invoice is never changed", async () => {
    const s = await school();
    await fee(s, "Tuition", [5_000]);
    const bus = await fee(s, "Transport", [0], { source: "transport" });
    const band = (await fin("POST", "/transport/fare-bands", { name: `Zone ${s.tag}`, two_way_minor: ksh(3_000) }, 201)).fare_band.id as string;
    const route = (await ok("POST", "/transport-routes", { name: `Route ${s.tag}` }, 201)).route.id as string;
    const stops = (await ok("PUT", `/transport-routes/${route}/stops`, { stops: [{ name: "Priced", fare_band_id: band }, { name: "Unpriced" }] })).stops.map((x: Json) => x.id as string);
    const billedRider = await learner(s, "billed-rider");
    await ok("PUT", "/learner-transport", { learner_id: billedRider, route_id: route, stop_id: stops[0] });
    const late = await learner(s, "late-rider");
    const gone = await learner(s, "voided");
    await bill(s.t[0]);
    expect(await lineNames(s.t[0], billedRider)).toEqual(["Transport, Zone " + s.tag + " (two way)", "Tuition"]);

    // the billed rider moves to an unpriced stop: already billed, so nothing to fix
    await ok("PUT", "/learner-transport", { learner_id: billedRider, route_id: route, stop_id: stops[1] });
    expect(await preview(s.t[0])).toMatchObject({ problems: [], invoices: 0 });
    // a learner who starts riding after billing at the unpriced stop: a problem, and the run refuses with billing's words
    await ok("PUT", "/learner-transport", { learner_id: late, route_id: route, stop_id: stops[1] });
    const p = await preview(s.t[0]);
    expect(p.problems).toEqual([expect.objectContaining({ code: "transport_stop_no_band", count: 1 })]);
    const refused = await req("POST", "/finance/missed-fees-runs", { term_id: s.t[0], fee_ids: [bus] });
    expect(refused.statusCode, refused.body).toBe(422);
    expect(refused.json().error.message).toMatch(/^The missed fees cannot be added yet: Stop "Unpriced"/);
    expect(refused.json().error.details[0]).toMatchObject({ field: "problems", code: "transport_stop_no_band" });

    // priced: added; the voided learner's invoice stays as it was
    await owner(`UPDATE route_stops SET fare_band_id = $2 WHERE id = $1`, [stops[1], band]);
    await ok("PUT", "/learner-transport", { learner_id: gone, route_id: route, stop_id: stops[0] });
    const voidedId = (await invoiceOf(s.t[0], gone))!.id;
    await fin("POST", `/invoices/${voidedId}/void`, { reason: "Billed by mistake" });
    expect(await run(s.t[0], [bus])).toMatchObject({ invoices_changed: 1, lines_added: 1, total_minor: ksh(3_000) });
    expect(await lineNames(s.t[0], late)).toEqual([`Transport, Zone ${s.tag} (two way)`, "Tuition"]);
    expect((await owner<{ n: number }>(`SELECT count(*)::int AS n FROM finance_invoice_lines WHERE invoice_id = $1`, [voidedId]))[0]!.n).toBe(1);
  });

  it("validates its input, needs the Fees area, keeps to the school, and two runs at once add each line once", async () => {
    const s = await school();
    await fee(s, "Tuition", [5_000]);
    await learner(s, "a");
    await learner(s, "b");
    await bill(s.t[0]);
    const extra = await fee(s, "Extra", [700]);
    const foreignFee = (await req("POST", "/finance/fees", { name: "Foreign", applies_to: "all", amounts: [] }, adminB, ids.tenantB));
    const foreignId = foreignFee.statusCode === 201 ? (foreignFee.json().fee.id as string) : randomUUID();

    const bad = async (payload: Json, status = 400) => expect((await req("POST", "/finance/missed-fees-runs", payload)).statusCode, JSON.stringify(payload)).toBe(status);
    await bad({ term_id: s.t[0], fee_ids: [] });
    await bad({ term_id: s.t[0] });
    await bad({ term_id: s.t[0], fee_ids: ["nope"] });
    await bad({ term_id: s.t[0], fee_ids: [extra], due_on: "2035-01-01" });
    await bad({ term_id: s.t[0], fee_ids: [randomUUID()] });
    await bad({ term_id: s.t[0], fee_ids: [foreignId] });
    await bad({ term_id: randomUUID(), fee_ids: [extra] }, 404);
    expect((await req("GET", `/finance/terms/${s.t[0]}/missed-fees-preview?fee_ids=nope`)).statusCode).toBe(400);
    expect((await req("GET", `/finance/terms/${s.t[0]}/missed-fees-preview?fee_ids=${randomUUID()}`)).statusCode).toBe(400);
    expect((await req("GET", `/finance/terms/${s.t[0]}/missed-fees-preview?fee_ids=${Array.from({ length: 101 }, () => randomUUID()).join(",")}`)).statusCode).toBe(400);
    // a fee with no item in this term
    const otherTerm = await school();
    const elsewhere = await fee(otherTerm, "Elsewhere", [100]);
    await bad({ term_id: s.t[0], fee_ids: [elsewhere] });

    // a teacher has no Fees area; another school's administrator cannot reach this school
    expect((await req("GET", `/finance/terms/${s.t[0]}/missed-fees-preview`, undefined, teacher)).statusCode).toBe(403);
    expect((await req("POST", "/finance/missed-fees-runs", { term_id: s.t[0], fee_ids: [extra] }, teacher)).statusCode).toBe(403);
    expect((await req("GET", `/finance/terms/${s.t[0]}/missed-fees-preview`, undefined, adminB)).statusCode).toBe(403);
    expect((await req("POST", "/finance/missed-fees-runs", { term_id: s.t[0], fee_ids: [extra] }, adminB)).statusCode).toBe(403);
    expect((await req("GET", `/finance/terms/${s.t[0]}/missed-fees-preview`, undefined, adminB, ids.tenantB)).statusCode).toBe(404);

    // two runs at once: they queue on billing's lock, so each line is written once
    const [x, y] = await Promise.all([
      req("POST", "/finance/missed-fees-runs", { term_id: s.t[0], fee_ids: [extra] }),
      req("POST", "/finance/missed-fees-runs", { term_id: s.t[0], fee_ids: [extra] }),
    ]);
    expect([x.statusCode, y.statusCode]).toEqual([201, 201]);
    expect(x.json().missed_fees_run.lines_added + y.json().missed_fees_run.lines_added).toBe(2);
    expect((await owner<{ n: number }>(`SELECT count(*)::int AS n FROM finance_invoice_lines ln JOIN finance_invoices i ON i.id = ln.invoice_id WHERE i.term_id = $1 AND ln.name = 'Extra'`, [s.t[0]]))[0]!.n).toBe(2);
  });

  it("the database still refuses a billing line on a paid invoice and any line on a voided one; only a missed-fees line reaches a paid invoice", async () => {
    const s = await school();
    await fee(s, "Tuition", [5_000]);
    const paid = await learner(s, "paid");
    const voided = await learner(s, "voided");
    await bill(s.t[0]);
    const later = await fee(s, "Later", [300]);
    const item = (await owner<{ id: string }>(`SELECT id FROM finance_fee_items WHERE fee_id = $1 AND term_id = $2`, [later, s.t[0]]))[0]!.id;
    const paidInv = (await invoiceOf(s.t[0], paid))!.id;
    const voidedInv = (await invoiceOf(s.t[0], voided))!.id;
    await pay(paidInv, 1_000);
    await fin("POST", `/invoices/${voidedInv}/void`, { reason: "Billed by mistake" });

    // as the application role, inside the school's tenant
    const asApp = (sql: string, params: unknown[]) =>
      withSystemTenantTransaction(ctx.runtimePool, { tenantId: A(), userId: ids.adminA }, async (tx: Tx) => {
        await tx.query(sql, params);
      });
    const insert = `INSERT INTO finance_invoice_lines (tenant_id, invoice_id, fee_item_id, name, amount_minor, missed_fees_run_id) VALUES ($1, $2, $3, 'Later', 30000, $4)`;
    await expect(asApp(insert, [A(), paidInv, item, null])).rejects.toMatchObject({ code: "23514" });
    await expect(asApp(insert, [A(), voidedInv, item, randomUUID()])).rejects.toMatchObject({ code: "23514" });
    await asApp(insert, [A(), paidInv, item, randomUUID()]);
    expect(await invoiceOf(s.t[0], paid)).toMatchObject({ total: ksh(5_300), paid: ksh(1_000) });
    // lines keep their name; since migration 209 (Edit a fee, owner decision) the amount may change, and since migration 212 (Take a fee off
    // deletes the line, owner decision) a line may be deleted, both under a guard that never lets the invoice drop below what is paid
    // (Tuition 5,000 -> 1 would leave 301 against 1,000 paid; deleting both lines would leave nothing)
    await expect(asApp(`UPDATE finance_invoice_lines SET amount_minor = 100 WHERE invoice_id = $1`, [paidInv])).rejects.toMatchObject({ code: "23514" });
    await expect(asApp(`UPDATE finance_invoice_lines SET name = 'Renamed' WHERE invoice_id = $1`, [paidInv])).rejects.toMatchObject({ code: "42501" });
    await expect(asApp(`DELETE FROM finance_invoice_lines WHERE invoice_id = $1`, [paidInv])).rejects.toMatchObject({ code: "23514" });
    expect(await invoiceOf(s.t[0], paid)).toMatchObject({ total: ksh(5_300), paid: ksh(1_000) });
  });
});
