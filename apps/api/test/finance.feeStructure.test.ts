import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Tx } from "../src/db/sql.js";
import { withSystemTenantTransaction } from "../src/db/systemTenantTransaction.js";
import { hashPassword } from "../src/modules/identity/password.js";
import { billTerm } from "../src/modules/finance/invoices.js";
import { createTestApp, type FixtureIds } from "./support.js";

/**
 * Fee structure, slice 1 (docs/handoffs/FEE-STRUCTURE-DESIGN.md): categories, fees, choices, the one billing planner (billTerm and the
 * billing preview) and the rules it applies: new comers only, optional by choice, once a year. The acceptance numbers are the Lite View
 * Junior Academy sheet: 16,500 / 18,000 / 15,000 (Term 2). The 24,000 of the sheet needs transport (slice 2) and an activity (slice 3):
 * here an optional fixed fee stands in for each, to show the sum rule, and the real thing is tested in its own slice.
 */

type Json = Record<string, any>;
const PASSWORD = "correct-horse-battery";
const ksh = (n: number) => n * 100;

describe("fee structure core", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: FixtureIds;
  let admin: string;
  let teacher: string;
  let adminB: string;
  let seq = 0;
  const A = () => ids.tenantA;
  const owner = async <T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = []) => (await ctx.pool.query<T>(sql, params)).rows;
  const asApp = <T>(tenant: string, fn: (tx: Tx) => Promise<T>) => withSystemTenantTransaction(ctx.runtimePool, { tenantId: tenant, userId: ids.adminA }, fn);
  const base = (tenant = A()) => `/v1/tenants/${tenant}/finance`;
  const api = (method: "GET" | "POST" | "PUT" | "PATCH", path: string, payload?: unknown, token = admin, tenant = A()) =>
    ctx.app.inject({ method, url: `${base(tenant)}${path}`, headers: { authorization: `Bearer ${token}`, "x-tenant-id": tenant }, ...(payload === undefined ? {} : { payload: payload as Json }) });
  const ok = async (method: "GET" | "POST" | "PUT" | "PATCH", path: string, payload?: unknown, status = 200) => {
    const res = await api(method, path, payload);
    expect(res.statusCode, `${method} ${path} ${res.body}`).toBe(status);
    return res.json() as Json;
  };
  const bill = (termId: string, batchSize?: number) =>
    asApp(A(), (tx) => billTerm(tx, { tenantId: A(), actorUserId: ids.adminA, term_id: termId, due_on: "2035-12-31", ...(batchSize ? { batchSize } : {}) }));

  /** A fresh academic year with terms 1 and 2 (each test its own school year, so billing never meets another test's data). */
  async function school(terms = 2) {
    seq++;
    const tag = `${seq}${randomUUID().slice(0, 4)}`;
    const year = (await owner<{ id: string }>(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, $2, '2020-01-01', '2035-12-31') RETURNING id`, [A(), `FS${tag}`]))[0]!.id;
    const t: string[] = [];
    for (let i = 1; i <= terms; i++) {
      t.push((await owner<{ id: string }>(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, $3, $4, '2020-01-01', '2035-12-31') RETURNING id`, [A(), year, i, `FS${tag} T${i}`]))[0]!.id);
    }
    // up to three terms; a test reads only the ones it asked for
    return { year, t: t as [string, string, string], tag };
  }
  async function learner(s: { tag: string }, no: string, o: { boarding?: boolean; newAdmission?: boolean; active?: boolean } = {}) {
    const id = (await owner<{ id: string }>(
      `INSERT INTO learners (tenant_id, admission_no, full_name, gender, boarding, new_admission) VALUES ($1, $2, $3, 'female', $4, $5) RETURNING id`,
      [A(), `${s.tag}-${no}`, `Learner ${no}`, o.boarding ?? false, o.newAdmission ?? false],
    ))[0]!.id;
    if (o.active === false) await owner(`UPDATE learners SET active = false, archived_at = now() WHERE id = $1`, [id]);
    return id;
  }
  async function category(name: string, sort_order?: number) {
    return (await ok("POST", "/fee-categories", { name, ...(sort_order === undefined ? {} : { sort_order }) }, 201)).fee_category.id as string;
  }
  async function fee(s: { t: string[] }, name: string, amounts: Array<number | null>, o: Json = {}) {
    const body = {
      name,
      applies_to: "all",
      amounts: amounts.flatMap((a, i) => (a === null ? [] : [{ term_id: s.t[i], amount_minor: ksh(a) }])),
      ...o,
    };
    return (await ok("POST", "/fees", body, 201)).fee.id as string;
  }
  const totals = async (termId: string) =>
    Object.fromEntries(
      (await owner<{ admission_no: string; total: number }>(
        `SELECT l.admission_no, i.total_minor::int AS total FROM finance_invoices i JOIN learners l ON l.id = i.learner_id WHERE i.tenant_id = $1 AND i.term_id = $2 AND i.voided_at IS NULL`,
        [A(), termId],
      )).map((r) => [r.admission_no.replace(/^[^-]*-/, ""), r.total]),
    ) as Record<string, number>;
  const lineNames = async (termId: string, no: string) =>
    (await owner<{ name: string }>(
      `SELECT ln.name FROM finance_invoice_lines ln JOIN finance_invoices i ON i.id = ln.invoice_id JOIN learners l ON l.id = i.learner_id
        WHERE i.term_id = $1 AND i.voided_at IS NULL AND l.admission_no LIKE $2 ORDER BY ln.name`, [termId, `%-${no}`])).map((r) => r.name);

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
    // an administrator of school B, for the tenant isolation checks
    const email = `fs-admin-b-${randomUUID().slice(0, 6)}@example.com`;
    const uid = (await owner<{ id: string }>(`INSERT INTO users (email, password_hash, full_name, status) VALUES ($1, $2, 'FS Admin B', 'active') RETURNING id`, [email, await hashPassword(PASSWORD)]))[0]!.id;
    await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'school_admin', 'AD-7777')`, [uid, ids.tenantB]);
    adminB = await login({ email, password: PASSWORD });
  }, 180_000);
  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });
  // each test bills the whole school: only its own learners may be active
  beforeEach(async () => {
    await owner(`UPDATE learners SET active = false, archived_at = now() WHERE tenant_id = $1 AND active`, [A()]);
  });

  it("the Lite View sheet: 16,500 for a continuing learner, 18,000 for a new comer, 15,000 in Term 2, and a new comer with choices adds them up", async () => {
    const s = await school();
    const compulsory = await category("Compulsory", 10);
    const optional = await category("Optional", 20);
    // compulsory: term fees and yearly fees ("yearly" ones carry an amount in Term 2 too: it is the rule that skips them, not the absence of an item)
    await fee(s, "School fees", [12_500, 12_500], { category_id: compulsory });
    await fee(s, "Maintenance", [500, 500], { category_id: compulsory, frequency: "year" });
    await fee(s, "Assessment book", [500, 500], { category_id: compulsory, frequency: "year" });
    await fee(s, "Coding and robotics", [1_500, 1_500], { category_id: compulsory });
    await fee(s, "Diary", [500, 500], { category_id: compulsory, frequency: "year" });
    await fee(s, "French", [500, 500], { category_id: compulsory });
    await fee(s, "Exam", [500, 500], { category_id: compulsory });
    // one-off for new comers (also given a Term 2 amount, so only the tick keeps it from being billed again)
    await fee(s, "Admission", [1_000, 1_000], { category_id: compulsory, new_learners_only: true });
    await fee(s, "Interview", [500, 500], { category_id: compulsory, new_learners_only: true });
    const remedial = await fee(s, "Remedial", [1_000, 1_000], { category_id: optional, optional: true });
    const karate = await fee(s, "Karate (stand-in for the activity fee)", [1_500, 1_500], { category_id: optional, optional: true });
    const bus = await fee(s, "Transport band (stand-in for slice 2)", [3_500, 3_500], { category_id: optional, optional: true });

    await learner(s, "continuing");
    await learner(s, "newcomer", { newAdmission: true });
    const withRemedial = await learner(s, "newcomer-remedial", { newAdmission: true });
    const everything = await learner(s, "newcomer-all", { newAdmission: true });
    for (const [lid, fees] of [[withRemedial, [remedial]], [everything, [remedial, karate, bus]]] as const) {
      for (const f of fees) await ok("PUT", `/fees/${f}/choices`, { add: [lid] });
    }

    const preview = (await ok("GET", `/terms/${s.t[0]}/billing-preview`)).billing_preview;
    expect(preview).toMatchObject({ would_create: 4, already_billed: 0, nothing_to_bill: 0, new_comers_charged: 3, problems: [] });
    const run = (await ok("POST", "/billing-runs", { term_id: s.t[0], due_on: "2035-12-31" }, 201)).billing_run;
    expect(run).toMatchObject({ created: 4, already_billed: 0, nothing_to_bill: 0, total_minor: preview.total_minor, new_admissions_cleared: 3 });
    expect(await totals(s.t[0])).toEqual({
      continuing: ksh(16_500),
      newcomer: ksh(18_000),
      "newcomer-remedial": ksh(19_000), // 18,000 + the remedial choice (1,000)
      "newcomer-all": ksh(24_000), // 18,000 + remedial 1,000 + the 1,500 and 3,500 stand-ins for the activity and the transport band
    });
    expect(run.total_minor).toBe(ksh(16_500 + 18_000 + 19_000 + 24_000));

    // Term 2: the yearly fees were billed in Term 1, the new comers' one-off fees have been billed and their tick cleared
    const preview2 = (await ok("GET", `/terms/${s.t[1]}/billing-preview`)).billing_preview;
    expect(preview2).toMatchObject({ would_create: 4, new_comers_charged: 0 });
    const run2 = (await ok("POST", "/billing-runs", { term_id: s.t[1], due_on: "2035-12-31" }, 201)).billing_run;
    expect(run2).toMatchObject({ created: 4, total_minor: preview2.total_minor });
    expect(run2).not.toHaveProperty("new_admissions_cleared");
    expect(await totals(s.t[1])).toEqual({
      continuing: ksh(15_000), // coding 1,500 + French 500 + exam 500 + school fees 12,500
      newcomer: ksh(15_000),
      "newcomer-remedial": ksh(16_000),
      "newcomer-all": ksh(21_000),
    });
    expect(await lineNames(s.t[1], "continuing")).toEqual(["Coding and robotics", "Exam", "French", "School fees"]);
  });

  it("a new comer's tick is cleared only for learners who were charged a new-comers-only fee, and they are not charged again", async () => {
    const s = await school(1);
    await fee(s, "School fees", [10_000]);
    await fee(s, "Admission", [1_000], { new_learners_only: true });
    await fee(s, "Boarder admission", [2_000], { new_learners_only: true, applies_to: "boarders" });
    const charged = await learner(s, "charged", { newAdmission: true });
    const dayOnly = await learner(s, "second", { newAdmission: true }); // a day learner: the boarders-only one-off fee is not theirs, the plain Admission is
    const continuing = await learner(s, "continuing");
    const gone = await learner(s, "gone", { newAdmission: true, active: false });
    // a learner already billed for the term keeps their tick: they got nothing from this run
    const billedAlready = await learner(s, "billed", { newAdmission: true });
    const inv = (await owner<{ id: string }>(`INSERT INTO finance_invoices (tenant_id, learner_id, term_id, due_on) VALUES ($1, $2, $3, '2035-12-31') RETURNING id`, [A(), billedAlready, s.t[0]]))[0]!.id;
    const feeItem = (await owner<{ id: string }>(`SELECT id FROM finance_fee_items WHERE term_id = $1 AND name = 'School fees'`, [s.t[0]]))[0]!.id;
    await owner(`INSERT INTO finance_invoice_lines (tenant_id, invoice_id, fee_item_id, name, amount_minor) VALUES ($1, $2, $3, 'School fees', 1000000)`, [A(), inv, feeItem]);

    const run = await bill(s.t[0], 1);
    expect(run).toMatchObject({ created: 3, already_billed: 1, new_admissions_cleared: 2 });
    const tick = Object.fromEntries((await owner<{ id: string; new_admission: boolean }>(`SELECT id, new_admission FROM learners WHERE id = ANY($1::uuid[])`, [[charged, dayOnly, continuing, gone, billedAlready]])).map((r) => [r.id, r.new_admission]));
    expect(tick).toEqual({ [charged]: false, [dayOnly]: false, [continuing]: false, [gone]: true, [billedAlready]: true });
    expect(await lineNames(s.t[0], "charged")).toEqual(["Admission", "School fees"]);
    expect(await lineNames(s.t[0], "continuing")).toEqual(["School fees"]);
    // a rerun charges nobody again and clears nothing more
    expect(await bill(s.t[0], 1)).toMatchObject({ created: 0, already_billed: 4 });
    const audit = await owner<Json>(`SELECT detail FROM security_audit_events WHERE event_type = 'finance.term.billed' AND detail->>'billingRunId' = $1`, [run.billing_run_id]);
    expect(audit[0]!.detail).toMatchObject({ created: 3, newAdmissionsCleared: 2 });
  });

  it("a flagged learner who is audience-excluded from the one-off fee keeps the tick until a line is billed", async () => {
    const s = await school(2);
    await fee(s, "School fees", [10_000, 10_000]);
    await fee(s, "Boarder admission", [2_000, null], { new_learners_only: true, applies_to: "boarders" });
    const day = await learner(s, "day", { newAdmission: true });
    const boarder = await learner(s, "boarder", { newAdmission: true, boarding: true });
    expect(await bill(s.t[0])).toMatchObject({ created: 2, new_admissions_cleared: 1 });
    const tick = Object.fromEntries((await owner<{ id: string; new_admission: boolean }>(`SELECT id, new_admission FROM learners WHERE id = ANY($1::uuid[])`, [[day, boarder]])).map((r) => [r.id, r.new_admission]));
    expect(tick).toEqual({ [day]: true, [boarder]: false });
    expect(await totals(s.t[0])).toEqual({ day: ksh(10_000), boarder: ksh(12_000) });
  });

  it("an optional fee is billed only to learners who chose it; choices can be added, listed and removed, with their limits", async () => {
    const s = await school(1);
    await fee(s, "School fees", [10_000]);
    const remedial = await fee(s, "Remedial", [1_000], { optional: true });
    const plain = await fee(s, "Plain", []);
    const a = await learner(s, "a");
    const b = await learner(s, "b");
    const c = await learner(s, "c");
    const other = (await owner<{ id: string }>(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, 'Other school', 'male') RETURNING id`, [ids.tenantB, `B${s.tag}`]))[0]!.id;

    expect((await ok("PUT", `/fees/${remedial}/choices`, { add: [a, b] })).fee_choices).toEqual({ fee_id: remedial, added: 2, removed: 0, choices_count: 2 });
    expect((await ok("PUT", `/fees/${remedial}/choices`, { add: [a, c], remove: [b] })).fee_choices).toEqual({ fee_id: remedial, added: 1, removed: 1, choices_count: 2 });
    const listed = (await ok("GET", `/fees/${remedial}/choices`)).choices as Json[];
    expect(listed.map((r) => r.learner_id).sort()).toEqual([a, c].sort());
    expect(listed[0]).toEqual({ learner_id: expect.any(String), admission_no: expect.any(String), full_name: expect.any(String), created_at: expect.any(String) });
    // refused: a fee that is not optional, another school's learner, a learner in both lists, one in a list twice, more than 500 ids
    expect((await api("PUT", `/fees/${plain}/choices`, { add: [a] })).statusCode).toBe(409);
    expect((await api("PUT", `/fees/${remedial}/choices`, { add: [other] })).statusCode).toBe(400);
    expect((await api("PUT", `/fees/${remedial}/choices`, { add: [a], remove: [a] })).statusCode).toBe(400);
    expect((await api("PUT", `/fees/${remedial}/choices`, { add: [a, a] })).statusCode).toBe(400);
    expect((await api("PUT", `/fees/${remedial}/choices`, { add: Array.from({ length: 501 }, () => randomUUID()) })).statusCode).toBe(400);
    expect((await api("PUT", `/fees/${remedial}/choices`, { add: Array.from({ length: 300 }, () => randomUUID()), remove: Array.from({ length: 300 }, () => randomUUID()) })).statusCode).toBe(400);
    expect((await api("PUT", `/fees/${remedial}/choices`, {})).statusCode).toBe(400);
    expect((await ok("GET", `/fees?academic_year_id=${s.year}`)).fees.find((f: Json) => f.id === remedial)).toMatchObject({ optional: true, choices_count: 2 });

    expect(await bill(s.t[0])).toMatchObject({ created: 3 });
    expect(await totals(s.t[0])).toEqual({ a: ksh(11_000), b: ksh(10_000), c: ksh(11_000) });
    // the choice is the rule: a learner without one is not charged even though the fee has an amount
    expect(await lineNames(s.t[0], "b")).toEqual(["School fees"]);
  });

  it("the database refuses a choice for a fee that is not optional, an optional transport or activity fee, and a zero amount where a price is written", async () => {
    const s = await school(1);
    const plain = await fee(s, "Plain", [1_000]);
    const l = await learner(s, "x");
    await expect(owner(`INSERT INTO finance_fee_choices (tenant_id, learner_id, fee_id) VALUES ($1, $2, $3)`, [A(), l, plain])).rejects.toMatchObject({ code: "23514" });
    await expect(owner(`UPDATE finance_fees SET optional = true, source = 'transport' WHERE id = $1`, [plain])).rejects.toMatchObject({ code: "23514" });
    const transport = (await owner<{ id: string }>(`INSERT INTO finance_fees (tenant_id, name, source) VALUES ($1, 'Transport', 'transport') RETURNING id`, [A()]))[0]!.id;
    await expect(owner(`INSERT INTO finance_fees (tenant_id, name, source, optional) VALUES ($1, 'Opt transport', 'transport', true)`, [A()])).rejects.toMatchObject({ code: "23514" });
    // a transport item carries 0; a fixed or activity item must carry more
    await owner(`INSERT INTO finance_fee_items (tenant_id, term_id, fee_id, name, amount_minor) VALUES ($1, $2, $3, 'Transport', 0)`, [A(), s.t[0], transport]);
    await expect(owner(`INSERT INTO finance_fee_items (tenant_id, term_id, name, amount_minor) VALUES ($1, $2, 'Zero', 0)`, [A(), s.t[0]])).rejects.toMatchObject({ code: "23514" });
    await expect(owner(`UPDATE finance_fee_items SET amount_minor = 0 WHERE fee_id = $1`, [plain])).rejects.toMatchObject({ code: "23514" });
    await expect(owner(`UPDATE finance_fee_items SET amount_minor = -100 WHERE fee_id = $1`, [transport])).rejects.toMatchObject({ code: "23514" });
    await expect(owner(`UPDATE finance_fee_items SET amount_minor = 150 WHERE fee_id = $1`, [transport])).rejects.toMatchObject({ code: "23514" });
    // an item never moves to another fee, a fee's source never changes, the application role cannot write either
    await expect(owner(`UPDATE finance_fee_items SET fee_id = $2 WHERE fee_id = $1`, [plain, transport])).rejects.toMatchObject({ code: "23514" });
    await expect(owner(`UPDATE finance_fees SET source = 'fixed' WHERE id = $1`, [transport])).rejects.toMatchObject({ code: "23514" });
    await expect(asApp(A(), (tx) => tx.query(`UPDATE finance_fee_items SET fee_id = $2 WHERE fee_id = $1`, [plain, transport]))).rejects.toMatchObject({ code: "42501" });
    await expect(asApp(A(), (tx) => tx.query(`UPDATE finance_fees SET source = 'activity' WHERE id = $1`, [plain]))).rejects.toMatchObject({ code: "42501" });
    await expect(asApp(A(), (tx) => tx.query(`DELETE FROM finance_fees WHERE id = $1`, [plain]))).rejects.toMatchObject({ code: "42501" });
    // an activity fee is billed to the members of the activities linked to it (slice 3: finance.activities.test.ts): written by hand with no activity linked it bills nothing, so nothing is priced wrongly
    const activity = (await owner<{ id: string }>(`INSERT INTO finance_fees (tenant_id, name, source) VALUES ($1, 'Activity', 'activity') RETURNING id`, [A()]))[0]!.id;
    await owner(`INSERT INTO finance_fee_items (tenant_id, term_id, fee_id, name, amount_minor) VALUES ($1, $2, $3, 'Activity', 100)`, [A(), s.t[0], activity]);
    await learner(s, "rider");
    await bill(s.t[0]);
    expect(await owner(`SELECT 1 FROM finance_invoice_lines ln JOIN finance_invoices i ON i.id = ln.invoice_id WHERE i.term_id = $1 AND ln.name LIKE 'Activity%'`, [s.t[0]])).toHaveLength(0);
  });

  it("once a year: skipped in a later term, billed in the first term the learner is billed, and billed again after a void", async () => {
    const s = await school(3);
    await fee(s, "School fees", [10_000, 10_000, 10_000]);
    await fee(s, "Maintenance", [500, 500, 500], { frequency: "year" });
    await learner(s, "early");
    const late = await learner(s, "late");
    await bill(s.t[0]); // both billed in term 1 ... then the late learner's invoice is voided
    await owner(`UPDATE finance_invoices SET voided_at = now(), voided_by = $2, void_reason = 'billed in error' WHERE learner_id = $1 AND term_id = $3`, [late, ids.adminA, s.t[0]]);
    expect(await totals(s.t[0])).toEqual({ early: ksh(10_500) });
    expect(await bill(s.t[1])).toMatchObject({ created: 2 });
    // term 2: the learner billed in term 1 skips the yearly fee; the learner whose term 1 invoice was voided is charged it now
    expect(await totals(s.t[1])).toEqual({ early: ksh(10_000), late: ksh(10_500) });
    expect(await bill(s.t[2])).toMatchObject({ created: 2 });
    expect(await totals(s.t[2])).toEqual({ early: ksh(10_000), late: ksh(10_000) });
    // a learner who joined in term 3 is charged the year's fee then
    await learner(s, "joined");
    expect(await bill(s.t[2])).toMatchObject({ created: 1 });
    expect((await totals(s.t[2])).joined).toBe(ksh(10_500));
  });

  it("two terms of one year billed at the same moment charge a yearly fee once", async () => {
    const s = await school(2);
    await fee(s, "School fees", [10_000, 10_000]);
    await fee(s, "Maintenance", [500, 500], { frequency: "year" });
    for (let i = 0; i < 12; i++) await learner(s, `y${i}`);
    const runs = await Promise.all([bill(s.t[0], 3), bill(s.t[1], 2), bill(s.t[0], 5), bill(s.t[1], 1)]);
    expect(runs.reduce((n, r) => n + r.created, 0)).toBe(24); // 12 learners x 2 terms, each exactly once
    const yearly = await owner<{ n: number }>(
      `SELECT count(*)::int AS n FROM finance_invoice_lines ln JOIN finance_invoices i ON i.id = ln.invoice_id
        WHERE i.tenant_id = $1 AND i.voided_at IS NULL AND ln.name = 'Maintenance' AND i.term_id = ANY($2::uuid[]) GROUP BY i.learner_id`,
      [A(), s.t],
    );
    expect(yearly).toHaveLength(12);
    expect(yearly.every((r) => r.n === 1)).toBe(true);
    const per = await owner<{ n: number }>(`SELECT count(*)::int AS n FROM finance_invoices WHERE tenant_id = $1 AND term_id = ANY($2::uuid[]) GROUP BY learner_id`, [A(), s.t]);
    expect(per.every((r) => r.n === 2)).toBe(true);
  });

  it("concurrent runs of one term never double-bill, charge a new comer once and clear the tick once", async () => {
    const s = await school(1);
    await fee(s, "School fees", [10_000]);
    await fee(s, "Admission", [1_000], { new_learners_only: true });
    for (let i = 0; i < 16; i++) await learner(s, `c${i}`, { newAdmission: i % 2 === 0 });
    const runs = await Promise.all([bill(s.t[0], 1), bill(s.t[0], 4), bill(s.t[0], 3)]);
    expect(runs.reduce((n, r) => n + r.created, 0)).toBe(16);
    expect(runs.reduce((n, r) => n + (r.new_admissions_cleared ?? 0), 0)).toBe(8);
    const rows = await totals(s.t[0]);
    expect(Object.keys(rows)).toHaveLength(16);
    for (let i = 0; i < 16; i++) expect(rows[`c${i}`]).toBe(i % 2 === 0 ? ksh(11_000) : ksh(10_000));
    expect((await owner<{ n: number }>(`SELECT count(*)::int AS n FROM learners WHERE tenant_id = $1 AND active AND new_admission`, [A()]))[0]!.n).toBe(0);
  });

  it("lines snapshot the category heading and its order; renaming a category later does not rewrite a bill", async () => {
    const s = await school(1);
    const second = await category("ZZ Second heading", 20);
    const first = await category("ZZ First heading", 10);
    await fee(s, "Tuition", [10_000], { category_id: second });
    await fee(s, "Lunch", [2_000], { category_id: first });
    await fee(s, "Loose fee", [300]); // no category
    await learner(s, "cat");
    await bill(s.t[0]);
    await owner(`UPDATE learners SET active = false, archived_at = now() WHERE tenant_id = $1 AND active`, [A()]);
    const lines = () =>
      owner<{ name: string; category_name: string | null; category_order: number }>(
        `SELECT ln.name, ln.category_name, ln.category_order FROM finance_invoice_lines ln JOIN finance_invoices i ON i.id = ln.invoice_id WHERE i.term_id = $1 ORDER BY ln.category_order, ln.name`, [s.t[0]]);
    const expected = [
      { name: "Loose fee", category_name: null, category_order: 0 },
      { name: "Lunch", category_name: "ZZ First heading", category_order: 10 },
      { name: "Tuition", category_name: "ZZ Second heading", category_order: 20 },
    ];
    expect(await lines()).toEqual(expected);
    await ok("PATCH", `/fee-categories/${first}`, { name: "ZZ Renamed", sort_order: 99 });
    expect(await lines()).toEqual(expected);
    // the preview groups by the same headings, in order, with uncategorised last
    const s2 = await school(1);
    await fee(s2, "Tuition", [10_000], { category_id: second });
    await fee(s2, "Lunch", [2_000], { category_id: first });
    await fee(s2, "Loose fee", [300]);
    await learner(s2, "cat2");
    const prev = (await ok("GET", `/terms/${s2.t[0]}/billing-preview`)).billing_preview;
    expect(prev.by_category.map((c: Json) => [c.category_name, c.total_minor, c.learners])).toEqual([["ZZ Second heading", ksh(10_000), 1], ["ZZ Renamed", ksh(2_000), 1], [null, ksh(300), 1]]);
    expect(prev.by_fee.map((f: Json) => [f.name, f.total_minor]).sort()).toEqual([["Loose fee", ksh(300)], ["Lunch", ksh(2_000)], ["Tuition", ksh(10_000)]]);
  });

  it("the preview writes nothing and says exactly what the run then writes", async () => {
    const s = await school(2);
    const compulsory = await category("Preview compulsory", 5);
    await fee(s, "School fees", [10_000, 10_000], { category_id: compulsory });
    await fee(s, "Admission", [1_000, 1_000], { new_learners_only: true });
    await fee(s, "Optional", [700, 700], { optional: true });
    await fee(s, "Yearly", [200, 200], { frequency: "year" });
    const opt = (await owner<{ id: string }>(`SELECT id FROM finance_fees WHERE name = 'Optional' AND tenant_id = $1 ORDER BY created_at DESC LIMIT 1`, [A()]))[0]!.id;
    const l1 = await learner(s, "p1", { newAdmission: true });
    await learner(s, "p2");
    await learner(s, "p3", { newAdmission: true });
    await ok("PUT", `/fees/${opt}/choices`, { add: [l1] });
    const billedOne = await learner(s, "p4");
    const inv = (await owner<{ id: string }>(`INSERT INTO finance_invoices (tenant_id, learner_id, term_id, due_on) VALUES ($1, $2, $3, '2035-12-31') RETURNING id`, [A(), billedOne, s.t[0]]))[0]!.id;
    await owner(`INSERT INTO finance_invoice_lines (tenant_id, invoice_id, fee_item_id, name, amount_minor) VALUES ($1, $2, (SELECT id FROM finance_fee_items WHERE term_id = $3 AND name = 'School fees'), 'School fees', 1000000)`, [A(), inv, s.t[0]]);
    await learner(s, "p5", { active: false });

    const snapshot = async () => ({
      invoices: (await owner<{ n: number }>(`SELECT count(*)::int AS n FROM finance_invoices WHERE tenant_id = $1`, [A()]))[0]!.n,
      lines: (await owner<{ n: number }>(`SELECT count(*)::int AS n FROM finance_invoice_lines WHERE tenant_id = $1`, [A()]))[0]!.n,
      ticks: (await owner<{ n: number }>(`SELECT count(*)::int AS n FROM learners WHERE tenant_id = $1 AND new_admission`, [A()]))[0]!.n,
      audit: (await owner<{ n: number }>(`SELECT count(*)::int AS n FROM security_audit_events WHERE tenant_id = $1 AND event_type = 'finance.term.billed'`, [A()]))[0]!.n,
    });
    const before = await snapshot();
    const preview = (await ok("GET", `/terms/${s.t[0]}/billing-preview`)).billing_preview;
    expect(await snapshot()).toEqual(before);
    expect(preview).toMatchObject({ term_id: s.t[0], academic_year_id: s.year, would_create: 3, already_billed: 1, nothing_to_bill: 0, new_comers_charged: 2, problems: [] });

    const run = await bill(s.t[0], 2);
    expect(run).toMatchObject({ created: preview.would_create, already_billed: preview.already_billed, nothing_to_bill: preview.nothing_to_bill, total_minor: preview.total_minor });
    expect(run.new_admissions_cleared).toBe(preview.new_comers_charged);
    // per fee and per category, the preview equals what was written
    const written = await owner<{ name: string; n: number; total: number }>(
      `SELECT ln.name, count(*)::int AS n, sum(ln.amount_minor)::int AS total FROM finance_invoice_lines ln JOIN finance_invoices i ON i.id = ln.invoice_id
        WHERE i.term_id = $1 AND i.billing_run_id = $2 GROUP BY ln.name ORDER BY ln.name`, [s.t[0], run.billing_run_id]);
    expect(Object.fromEntries(preview.by_fee.map((f: Json) => [f.name, [f.learners, f.total_minor]]))).toEqual(Object.fromEntries(written.map((w) => [w.name, [w.n, w.total]])));
    expect(preview.by_category.reduce((n: number, c: Json) => n + c.total_minor, 0)).toBe(preview.total_minor);
    // a preview after the run: nobody is left
    expect((await ok("GET", `/terms/${s.t[0]}/billing-preview`)).billing_preview).toMatchObject({ would_create: 0, already_billed: 4, total_minor: 0, new_comers_charged: 0 });
    // a term with no fee items answers like the run does
    const empty = await school(1);
    expect((await api("GET", `/terms/${empty.t[0]}/billing-preview`)).statusCode).toBe(400);
    expect((await api("POST", "/billing-runs", { term_id: empty.t[0], due_on: "2035-12-31" })).statusCode).toBe(400);
    expect((await api("GET", `/terms/${randomUUID()}/billing-preview`)).statusCode).toBe(404);
  });

  it("the live fee-items endpoints keep working and share a fee: a name or scope change goes through the fee, an amount does not", async () => {
    const s = await school(3);
    const post = async (term: string, name: string, amount: number, extra: Json = {}) =>
      (await ok("POST", "/fee-items", { term_id: term, name, amount_minor: ksh(amount), applies_to: "all", ...extra }, 201)).fee_item.id as string;
    const t1 = await post(s.t[0], "Tuition", 10_000);
    const t2 = await post(s.t[1], " tuition", 11_000); // same name (case, spacing): the same fee
    const t3 = await post(s.t[2], "Tuition", 12_000);
    const dup = await post(s.t[0], "Tuition", 500); // a second Tuition in the SAME term: a second fee
    const level = await post(s.t[0], "Tuition", 700, { applies_to: "form_level", form_level: 2 }); // other scope: other fee
    let sharedFee = "";
    const feeOf = async (id: string) => (await owner<{ fee_id: string }>(`SELECT fee_id FROM finance_fee_items WHERE id = $1`, [id]))[0]!.fee_id;
    expect(new Set([await feeOf(t1), await feeOf(t2), await feeOf(t3)]).size).toBe(1);
    sharedFee = await feeOf(t1);
    expect(new Set([await feeOf(t1), await feeOf(dup), await feeOf(level)]).size).toBe(3);
    // an amount change touches only that item
    await ok("PATCH", `/fee-items/${t2}`, { amount_minor: ksh(11_500) });
    expect((await owner<{ amount_minor: string }>(`SELECT amount_minor FROM finance_fee_items WHERE id = $1`, [t1]))[0]!.amount_minor).toBe("1000000");
    // a name change goes through the fee: every active item of the fee, and the fee itself
    await ok("PATCH", `/fee-items/${t1}`, { name: "School fees" });
    expect((await owner<{ name: string }>(`SELECT name FROM finance_fee_items WHERE id = ANY($1::uuid[]) ORDER BY id`, [[t1, t2, t3]])).map((r) => r.name)).toEqual(["School fees", "School fees", "School fees"]);
    expect((await owner<{ name: string }>(`SELECT name FROM finance_fees WHERE id = $1`, [await feeOf(t1)]))[0]!.name).toBe("School fees");
    expect((await owner<{ name: string }>(`SELECT name FROM finance_fee_items WHERE id = $1`, [dup]))[0]!.name).toBe("Tuition"); // another fee: untouched
    expect(await owner(`SELECT 1 FROM security_audit_events WHERE event_type = 'finance.fee.updated' AND detail->>'feeId' = $1 AND detail->>'via' = 'fee_item'`, [await feeOf(t1)])).toHaveLength(1);
    // archiving one item leaves the fee and its other items
    await ok("POST", `/fee-items/${t3}/archive`, {});
    const fees = (await ok("GET", `/fees?academic_year_id=${s.year}`)).fees as Json[];
    const f = fees.find((x) => x.id === sharedFee)!;
    expect(f.items.map((i: Json) => [i.term_id, i.amount_minor])).toEqual([[s.t[0], ksh(10_000)], [s.t[1], ksh(11_500)]]);
    // billing still reads the items
    await learner(s, "live");
    expect(await bill(s.t[0])).toMatchObject({ created: 1, total_minor: ksh(10_000 + 500) });
  });

  it("fees: create with amounts, change an amount, archive a term's amount with null, add a term later, change identity, archive", async () => {
    const s = await school(3);
    const cat = await category("Fee API");
    const created = (await ok("POST", "/fees", { name: "Games", category_id: cat, applies_to: "all", amounts: [{ term_id: s.t[0], amount_minor: ksh(1_000) }, { term_id: s.t[1], amount_minor: ksh(1_000) }] }, 201)).fee;
    expect(created).toMatchObject({ name: "Games", category_id: cat, category_name: "Fee API", frequency: "term", new_learners_only: false, optional: false, source: "fixed", active: true, choices_count: 0 });
    expect(created.items.map((i: Json) => i.term_id)).toEqual([s.t[0], s.t[1]]);
    const id = created.id as string;
    // amounts: set one, archive one (null), add a third
    let fee1 = (await ok("PATCH", `/fees/${id}`, { amounts: [{ term_id: s.t[0], amount_minor: ksh(1_200) }, { term_id: s.t[1], amount_minor: null }, { term_id: s.t[2], amount_minor: ksh(900) }] })).fee;
    expect(fee1.items.map((i: Json) => [i.term_id, i.amount_minor])).toEqual([[s.t[0], ksh(1_200)], [s.t[2], ksh(900)]]);
    expect(await owner(`SELECT 1 FROM finance_fee_items WHERE fee_id = $1 AND term_id = $2 AND NOT active AND archived_at IS NOT NULL`, [id, s.t[1]])).toHaveLength(1);
    // the archived term can get an amount again (a new item; the archived one stays as history)
    fee1 = (await ok("PATCH", `/fees/${id}`, { amounts: [{ term_id: s.t[1], amount_minor: ksh(1_100) }] })).fee;
    expect(fee1.items).toHaveLength(3);
    // identity copies onto the active items; frequency, flags and category change on the fee
    fee1 = (await ok("PATCH", `/fees/${id}`, { name: "Sports", applies_to: "form_level", form_level: 4, frequency: "year", new_learners_only: true, optional: true, category_id: null })).fee;
    expect(fee1).toMatchObject({ name: "Sports", applies_to: "form_level", form_level: 4, frequency: "year", new_learners_only: true, optional: true, category_id: null });
    expect((await owner<{ name: string; applies_to: string; form_level: number }>(`SELECT name, applies_to, form_level FROM finance_fee_items WHERE fee_id = $1 AND active`, [id])).every((r) => r.name === "Sports" && r.applies_to === "form_level" && r.form_level === 4)).toBe(true);
    // refused: bad scope, duplicate term, a term of another school, an inactive or foreign category, no field
    expect((await api("PATCH", `/fees/${id}`, { applies_to: "day" })).statusCode).toBe(400); // form_level 4 would be left behind
    expect((await api("PATCH", `/fees/${id}`, { amounts: [{ term_id: s.t[0], amount_minor: 100 }, { term_id: s.t[0], amount_minor: 200 }] })).statusCode).toBe(400);
    expect((await api("PATCH", `/fees/${id}`, { amounts: [{ term_id: randomUUID(), amount_minor: 100_00 }] })).statusCode).toBe(400);
    expect((await api("PATCH", `/fees/${id}`, { amounts: [{ term_id: s.t[0], amount_minor: 150 }] })).statusCode).toBe(400); // not whole shillings
    expect((await api("PATCH", `/fees/${id}`, { category_id: randomUUID() })).statusCode).toBe(400);
    expect((await api("PATCH", `/fees/${id}`, {})).statusCode).toBe(400);
    const dead = await category("Fee API retired");
    await ok("PATCH", `/fee-categories/${dead}`, { active: false });
    expect((await api("PATCH", `/fees/${id}`, { category_id: dead })).statusCode).toBe(409);
    expect((await api("POST", "/fees", { name: "X", applies_to: "form_level", amounts: [] })).statusCode).toBe(400);
    expect((await api("POST", "/fees", { name: "X", applies_to: "all", source: "bogus", amounts: [] })).statusCode).toBe(400); // an unknown kind of fee is refused; transport and activity are accepted (finance.transport.test.ts, finance.activities.test.ts)
    // archive: the fee and every active item go; archiving again is a no-op; an archived fee cannot change
    const archived = (await ok("POST", `/fees/${id}/archive`, {})).fee;
    expect(archived).toMatchObject({ active: false, items: [] });
    expect((await owner<{ n: number }>(`SELECT count(*)::int AS n FROM finance_fee_items WHERE fee_id = $1 AND active`, [id]))[0]!.n).toBe(0);
    expect((await ok("POST", `/fees/${id}/archive`, {})).fee.active).toBe(false);
    expect((await api("PATCH", `/fees/${id}`, { name: "Again" })).statusCode).toBe(400);
    expect((await ok("GET", `/fees?academic_year_id=${s.year}`)).fees.some((f: Json) => f.id === id)).toBe(false);
    expect((await ok("GET", `/fees?active=false`)).fees.some((f: Json) => f.id === id)).toBe(true);
    // idempotent create: the same key answers the same fee
    const key = randomUUID();
    const body = { name: "Idem", applies_to: "all", amounts: [{ term_id: s.t[0], amount_minor: ksh(100) }] };
    const post = () => ctx.app.inject({ method: "POST", url: `${base()}/fees`, headers: { authorization: `Bearer ${admin}`, "x-tenant-id": A(), "idempotency-key": key }, payload: body });
    const first = await post();
    const again = await post();
    expect([first.statusCode, again.statusCode]).toEqual([201, 201]);
    expect(again.json().fee.id).toBe(first.json().fee.id);
    // audit
    const kinds = (await owner<{ event_type: string }>(`SELECT event_type FROM security_audit_events WHERE tenant_id = $1 AND event_type LIKE 'finance.fee%' AND detail->>'feeId' = $2`, [A(), id])).map((r) => r.event_type);
    expect(new Set(kinds)).toEqual(new Set(["finance.fee.created", "finance.fee.updated", "finance.fee.archived"]));
  });

  it("categories: create (sorted, unique name), update, list with fee counts; a duplicate name is a 409", async () => {
    const a = await category("Cat Alpha", 5);
    const b = (await ok("POST", "/fee-categories", { name: "  Cat Beta  " }, 201)).fee_category;
    expect(b.name).toBe("Cat Beta");
    expect(b.sort_order).toBeGreaterThan(5); // no order given: it goes last
    expect((await api("POST", "/fee-categories", { name: "cat alpha" })).statusCode).toBe(409);
    expect((await api("POST", "/fee-categories", { name: "" })).statusCode).toBe(400);
    expect((await api("POST", "/fee-categories", { name: "x".repeat(81) })).statusCode).toBe(400);
    expect((await api("PATCH", `/fee-categories/${a}`, { name: "Cat Beta" })).statusCode).toBe(409);
    expect((await api("PATCH", `/fee-categories/${a}`, {})).statusCode).toBe(400);
    expect((await api("PATCH", `/fee-categories/${randomUUID()}`, { name: "Nope" })).statusCode).toBe(404);
    const s = await school(1);
    await fee(s, "In alpha", [100], { category_id: a });
    await ok("PATCH", `/fee-categories/${a}`, { sort_order: 500 });
    const list = (await ok("GET", "/fee-categories")).fee_categories as Json[];
    const mine = list.filter((c) => c.name.startsWith("Cat "));
    expect(mine.map((c) => [c.name, c.fee_count])).toEqual([["Cat Beta", 0], ["Cat Alpha", 1]]);
    expect(Object.keys(mine[0]!).sort()).toEqual(["active", "created_at", "fee_count", "id", "name", "sort_order", "updated_at"]);
    expect(await owner(`SELECT 1 FROM security_audit_events WHERE tenant_id = $1 AND event_type IN ('finance.fee_category.created', 'finance.fee_category.updated')`, [A()])).not.toHaveLength(0);
  });

  it("a second school cannot read, change or bill anything of this school's fee structure", async () => {
    const s = await school(1);
    const cat = await category("Iso category");
    const feeId = await fee(s, "Iso optional", [100], { category_id: cat, optional: true });
    const l = await learner(s, "iso");
    await ok("PUT", `/fees/${feeId}/choices`, { add: [l] });
    // through the API as school B's administrator: its own lists show none of it, A's ids are 404, A's tenant is 403
    expect((await ok("GET", "/fee-categories")).fee_categories.some((c: Json) => c.id === cat)).toBe(true);
    const bList = await api("GET", "/fee-categories", undefined, adminB, ids.tenantB);
    expect(bList.statusCode).toBe(200);
    expect(bList.json().fee_categories.some((c: Json) => c.id === cat)).toBe(false);
    expect((await api("GET", "/fees", undefined, adminB, ids.tenantB)).json().fees.some((f: Json) => f.id === feeId)).toBe(false);
    for (const [method, path, payload] of [
      ["PATCH", `/fees/${feeId}`, { name: "Hijack" }],
      ["POST", `/fees/${feeId}/archive`, {}],
      ["GET", `/fees/${feeId}/choices`, undefined],
      ["PUT", `/fees/${feeId}/choices`, { remove: [l] }],
      ["PATCH", `/fee-categories/${cat}`, { name: "Hijack" }],
      ["GET", `/terms/${s.t[0]}/billing-preview`, undefined],
    ] as const) {
      expect((await api(method, path, payload, adminB, ids.tenantB)).statusCode, `${method} ${path}`).toBe(404);
      expect((await api(method, path, payload, adminB, ids.tenantA)).statusCode, `${method} ${path} on school A`).toBe(403);
    }
    // a fee of B cannot point at A's category or use A's term
    expect((await api("POST", "/fees", { name: "X", applies_to: "all", category_id: cat, amounts: [] }, adminB, ids.tenantB)).statusCode).toBe(400);
    expect((await api("POST", "/fees", { name: "X", applies_to: "all", amounts: [{ term_id: s.t[0], amount_minor: 100 }] }, adminB, ids.tenantB)).statusCode).toBe(400);
    // row level security: a session scoped to B sees none of A's rows and cannot write one for A
    const bSees = await asApp(ids.tenantB, async (tx) => (await tx.query<{ n: number }>(`SELECT (SELECT count(*) FROM finance_fees WHERE tenant_id = $1)::int + (SELECT count(*) FROM finance_fee_choices WHERE tenant_id = $1)::int + (SELECT count(*) FROM finance_fee_categories WHERE tenant_id = $1)::int AS n`, [A()])).rows[0]!.n);
    expect(bSees).toBe(0);
    await expect(asApp(ids.tenantB, (tx) => tx.query(`INSERT INTO finance_fees (tenant_id, name) VALUES ($1, 'sneaky')`, [A()]))).rejects.toMatchObject({ code: "42501" });
    await expect(asApp(ids.tenantB, (tx) => tx.query(`INSERT INTO finance_fee_choices (tenant_id, learner_id, fee_id) VALUES ($1, $2, $3)`, [A(), l, feeId]))).rejects.toMatchObject({ code: expect.stringMatching(/^(42501|23514)$/) }); // the choice guard (23514) or row level security (42501), whichever sees it first
    // and billing school A's term from a transaction scoped to B is refused
    await expect(asApp(ids.tenantB, (tx) => billTerm(tx, { tenantId: A(), actorUserId: ids.adminA, term_id: s.t[0], due_on: "2035-12-31" }))).rejects.toBeDefined();
    expect(await owner(`SELECT 1 FROM finance_fees WHERE id = $1 AND name = 'Iso optional' AND active`, [feeId])).toHaveLength(1);
  });

  it("only people with the finance permission may use any of it: a teacher is refused every read and every write", async () => {
    const s = await school(1);
    const feeId = await fee(s, "Perm fee", [100], { optional: true });
    const cat = await category("Perm category");
    for (const [method, path, payload] of [
      ["GET", "/fee-categories", undefined],
      ["POST", "/fee-categories", { name: "Teacher made" }],
      ["PATCH", `/fee-categories/${cat}`, { name: "Teacher renamed" }],
      ["GET", `/fees?academic_year_id=${s.year}`, undefined],
      ["POST", "/fees", { name: "Teacher fee", applies_to: "all", amounts: [] }],
      ["PATCH", `/fees/${feeId}`, { name: "Teacher renamed" }],
      ["POST", `/fees/${feeId}/archive`, {}],
      ["GET", `/fees/${feeId}/choices`, undefined],
      ["PUT", `/fees/${feeId}/choices`, { add: [randomUUID()] }],
      ["GET", `/terms/${s.t[0]}/billing-preview`, undefined],
    ] as const) {
      const res = await api(method, path, payload, teacher);
      expect(res.statusCode, `${method} ${path} ${res.body}`).toBe(403);
    }
    expect((await api("GET", "/fee-categories", undefined, "not-a-token")).statusCode).toBe(401);
    expect(await owner(`SELECT 1 FROM finance_fees WHERE name IN ('Teacher fee', 'Teacher renamed')`)).toHaveLength(0);
    expect(await owner(`SELECT 1 FROM finance_fee_categories WHERE name IN ('Teacher made', 'Teacher renamed')`)).toHaveLength(0);
  });
});
