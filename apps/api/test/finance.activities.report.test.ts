import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Tx } from "../src/db/sql.js";
import { withSystemTenantTransaction } from "../src/db/systemTenantTransaction.js";
import { hashPassword } from "../src/modules/identity/password.js";
import { billTerm } from "../src/modules/finance/invoices.js";
import { activityOfLine, NOT_BILLED_LIST_LIMIT } from "../src/modules/finance/activityReport.js";
import { createTestApp, type FixtureIds } from "./support.js";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";

/**
 * Fee structure, slice 3b (docs/handoffs/FEE-STRUCTURE-DESIGN.md): GET /finance/reports/activities?term_id=. Per activity: patrons, members,
 * price, learners billed and the billed total (from the live invoice lines of the term), the whole-invoice status of those learners, and the
 * members who were NOT billed (a late joiner is not billed automatically: the report names them).
 */

type Json = Record<string, any>;
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
const PASSWORD = "correct-horse-battery";
const ksh = (n: number) => n * 100;

describe("activities report", () => {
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
  const req = (method: Method, path: string, payload?: unknown, token = admin, tenant = A()) =>
    ctx.app.inject({ method, url: `/v1/tenants/${tenant}${path}`, headers: { authorization: `Bearer ${token}`, "x-tenant-id": tenant }, ...(payload === undefined ? {} : { payload: payload as Json }) });
  const ok = async (method: Method, path: string, payload?: unknown, status = 200) => {
    const res = await req(method, path, payload);
    expect(res.statusCode, `${method} ${path} ${res.body}`).toBe(status);
    return (res.body ? res.json() : {}) as Json;
  };
  const bill = (termId: string) => asApp(A(), (tx) => billTerm(tx, { tenantId: A(), actorUserId: ids.adminA, term_id: termId, due_on: "2035-12-31" }));
  const report = async (termId: string) => (await ok("GET", `/finance/reports/activities?term_id=${termId}`)).activity_report as Json;
  const row = (r: Json, name: string) => {
    const found = (r.activities as Json[]).find((a) => a.name === name);
    expect(found, `activity ${name} in the report`).toBeDefined();
    return found!;
  };
  const names = (list: Json[]) => list.map((m) => m.full_name);
  /** Activity names are unique per school and the school is shared by every test: each test's names carry its own tag. */
  const tagged = (s: { tag: string }, ...base: string[]) => base.map((b) => `${b} ${s.tag}`);

  async function school(terms = 2) {
    seq++;
    const tag = `${seq}${randomUUID().slice(0, 4)}`;
    const year = (await owner<{ id: string }>(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, $2, '2020-01-01', '2035-12-31') RETURNING id`, [A(), `AR${tag}`]))[0]!.id;
    const t: string[] = [];
    for (let i = 1; i <= terms; i++) {
      t.push((await owner<{ id: string }>(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, $3, $4, '2020-01-01', '2035-12-31') RETURNING id`, [A(), year, i, `AR${tag} T${i}`]))[0]!.id);
    }
    return { year, t: t as [string, string, string], tag };
  }
  async function learner(s: { tag: string }, no: string) {
    return (await owner<{ id: string }>(
      `INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`,
      [A(), `${s.tag}-${no}`, `Learner ${no}`],
    ))[0]!.id;
  }
  async function fee(s: { t: string[] }, name: string, amounts: Array<number | null>, o: Json = {}) {
    const body = { name, applies_to: "all", amounts: amounts.flatMap((a, i) => (a === null ? [] : [{ term_id: s.t[i], amount_minor: ksh(a) }])), ...o };
    return (await ok("POST", "/finance/fees", body, 201)).fee.id as string;
  }
  async function activity(name: string, o: Json = {}) {
    return (await ok("POST", "/activities", { name, category: "sport", ...o }, 201)).activity.id as string;
  }
  const join = async (activityId: string, learnerId: string, extra: Json = {}) => {
    const res = await req("POST", `/activities/${activityId}/members`, { learner_id: learnerId, ...extra });
    expect(res.statusCode, res.body).toBe(204);
  };
  const invoiceOf = async (termId: string, learnerId: string) =>
    (await owner<{ id: string }>(`SELECT id FROM finance_invoices WHERE tenant_id = $1 AND term_id = $2 AND learner_id = $3 AND voided_at IS NULL`, [A(), termId, learnerId]))[0]!.id;
  const pay = (invoiceId: string, minor: number) => ok("POST", "/finance/payments", { invoice_id: invoiceId, amount_minor: minor, method: "cash", reference: `R-${randomUUID().slice(0, 8)}` }, 201);
  const conforms = (body: unknown) => {
    const schema = responseSchema(spec, "GET", "/v1/tenants/{tenantId}/finance/reports/activities", 200);
    expect(typeof schema).toBe("object");
    const errs = validate(spec, schema, body);
    expect(errs, errs.join("; ")).toEqual([]);
  };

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
    const email = `ar-admin-b-${randomUUID().slice(0, 6)}@example.com`;
    const uid = (await owner<{ id: string }>(`INSERT INTO users (email, password_hash, full_name, status) VALUES ($1, $2, 'AR Admin B', 'active') RETURNING id`, [email, await hashPassword(PASSWORD)]))[0]!.id;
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

  it("per activity: patrons, members, price, billed learners and total, invoice status, and the members not billed (late joiner, voided invoice, no fee)", async () => {
    const s = await school(2);
    await fee(s, "School fees", [10_000, 10_000]);
    const activityFee = await fee(s, "Activity fee", [1_500, 1_800], { source: "activity" });
    const [Karate, Ballet, Skating, Chess] = tagged(s, "Karate", "Ballet", "Skating", "Chess") as [string, string, string, string];
    const karate = await activity(Karate, { fee_id: activityFee }); // no price of its own: the fee item's 1,500
    const ballet = await activity(Ballet, { fee_id: activityFee, price_minor: ksh(2_000) });
    const skating = await activity(Skating, { fee_id: activityFee });
    const chess = await activity(Chess, { category: "club" }); // no fee: never billed
    await ok("POST", `/activities/${karate}/patrons`, { teacher_user_id: ids.teacherA }, 204);

    const [k1, k2, k3, b1, s1, c1] = [await learner(s, "k1"), await learner(s, "k2"), await learner(s, "k3"), await learner(s, "b1"), await learner(s, "s1"), await learner(s, "c1")];
    await learner(s, "plain");
    for (const [act, l] of [[karate, k1], [karate, k2], [ballet, b1], [skating, s1], [chess, c1]] as const) await join(act, l);

    // nothing billed yet: every member is named, none has an invoice
    const before = await report(s.t[0]);
    expect(row(before, Karate)).toMatchObject({ members: 2, learners_billed: 0, billed_minor: 0, members_not_billed_count: 2 });
    expect(row(before, Karate).members_not_billed.map((m: Json) => m.reason)).toEqual(["no_invoice", "no_invoice"]);

    expect(await bill(s.t[0])).toMatchObject({ created: 7 });
    await join(karate, k3); // k3 was billed the school fee only: joins AFTER the term was billed
    expect(await bill(s.t[0])).toMatchObject({ created: 0, already_billed: 7 }); // and is not billed automatically, however often the term is billed

    await pay(await invoiceOf(s.t[0], k1), ksh(11_500)); // school fees 10,000 + Karate 1,500: paid in full
    await owner(`UPDATE finance_invoices SET due_on = '2020-01-31' WHERE tenant_id = $1 AND id = $2`, [A(), await invoiceOf(s.t[0], b1)]); // Ballet's learner: overdue
    await ok("POST", `/finance/invoices/${await invoiceOf(s.t[0], s1)}/void`, { reason: "Billed in error" }); // Skating's only invoice is voided

    const r = await report(s.t[0]);
    conforms({ activity_report: r });
    expect(r).toMatchObject({ term_id: s.t[0], academic_year_id: s.year, not_billed_list_limit: NOT_BILLED_LIST_LIMIT, unattributed: { lines: 0, learners: 0, billed_minor: 0 } });
    expect((r.activities as Json[]).filter((a) => a.name.endsWith(s.tag)).map((a) => a.name)).toEqual([Ballet, Chess, Karate, Skating]); // by activity name

    // Karate: 3 members, 2 billed (k3 joined after billing and is named); one invoice paid, one unpaid
    const kr = row(r, Karate);
    expect(kr).toMatchObject({
      activity_id: karate, category: "sport", active: true, archived: false, fee_id: activityFee, fee_name: "Activity fee", billable: true,
      members: 3, price_minor: ksh(1_500), price_source: "fee", learners_billed: 2, billed_minor: ksh(3_000),
      invoice_status: { paid: 1, part_paid: 0, unpaid: 1, overdue: 0 }, members_not_billed_count: 1,
    });
    expect(kr.patrons).toEqual([{ teacher_user_id: ids.teacherA, full_name: expect.any(String) }]);
    expect(kr.members_not_billed).toEqual([{ learner_id: k3, admission_no: `${s.tag}-k3`, full_name: "Learner k3", joined_on: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), reason: "joined_after_billing" }]);

    // Ballet: the activity's own price; its one invoice is overdue
    expect(row(r, Ballet)).toMatchObject({
      members: 1, price_minor: ksh(2_000), price_source: "activity", learners_billed: 1, billed_minor: ksh(2_000),
      invoice_status: { paid: 0, part_paid: 0, unpaid: 0, overdue: 1 }, members_not_billed_count: 0, members_not_billed: [], patrons: [],
    });
    // Skating: its only invoice was voided, so nothing is billed and the member has no live invoice
    const sk = row(r, Skating);
    expect(sk).toMatchObject({ members: 1, price_minor: ksh(1_500), learners_billed: 0, billed_minor: 0, invoice_status: { paid: 0, part_paid: 0, unpaid: 0, overdue: 0 }, members_not_billed_count: 1 });
    expect(sk.members_not_billed.map((m: Json) => [m.learner_id, m.reason])).toEqual([[s1, "no_invoice"]]);
    // Chess: an activity without a fee is never billed and never lists anyone as not billed
    expect(row(r, Chess)).toMatchObject({ fee_id: null, fee_name: null, billable: false, members: 1, price_minor: null, price_source: null, learners_billed: 0, billed_minor: 0, members_not_billed_count: 0, members_not_billed: [] });

    // the numbers agree with the fee structure report: every activity fee line of the term is either in an activity or unattributed
    const fsr = (await ok("GET", `/finance/reports/fee-structure?term_id=${s.t[0]}`)).fee_structure_report as Json;
    expect((fsr.by_fee as Json[]).find((f) => f.fee_id === activityFee)).toMatchObject({ learners: 3, total_minor: ksh(1_500 + 1_500 + 2_000) });
    expect(r.activities.reduce((n: number, a: Json) => n + a.billed_minor, 0)).toBe(ksh(5_000));

    // Term 2: not billed yet; the price is the term's own and every member is named as not billed
    const t2 = await report(s.t[1]);
    expect(row(t2, Karate)).toMatchObject({ price_minor: ksh(1_800), price_source: "fee", members: 3, learners_billed: 0, members_not_billed_count: 3 });
    expect(row(t2, Ballet)).toMatchObject({ price_minor: ksh(2_000), price_source: "activity", learners_billed: 0, members_not_billed_count: 1 });
    // a term the fee has no item for has no fee price (an activity's own price still stands)
    const s3 = await school(1);
    const noItem = await report(s3.t[0]);
    expect(row(noItem, Karate)).toMatchObject({ price_minor: null, price_source: null });
    expect(row(noItem, Ballet)).toMatchObject({ price_minor: ksh(2_000), price_source: "activity" });
  });

  it("a learner who moved activity stays billed under the one on the line; a rename after billing is reported, never guessed; archived and withdrawn", async () => {
    const s = await school(2);
    const activityFee = await fee(s, "Activity fee", [1_500, 1_500], { source: "activity" });
    const [Karate, KarateClub, Ballet, Old] = tagged(s, "Karate", "Karate Club", "Ballet", "Old club") as [string, string, string, string];
    const karate = await activity(Karate, { fee_id: activityFee });
    const ballet = await activity(Ballet, { fee_id: activityFee });
    const old = await activity(Old, { fee_id: activityFee });
    const [m1, m2, m3, gone] = [await learner(s, "m1"), await learner(s, "m2"), await learner(s, "m3"), await learner(s, "gone")];
    for (const [act, l] of [[karate, m1], [karate, m2], [ballet, m3], [karate, gone]] as const) await join(act, l);
    await bill(s.t[0]);
    await pay(await invoiceOf(s.t[0], m1), ksh(500)); // part paid: the due date is in 2035

    // m2 moves from Karate to Ballet after billing: still billed Karate on the invoice, and a late joiner of Ballet
    await join(ballet, m2, { replace: true });
    // a learner who left the school is neither a member nor named
    await owner(`UPDATE learners SET active = false, archived_at = now() WHERE tenant_id = $1 AND id = $2`, [A(), gone]);
    let r = await report(s.t[0]);
    conforms({ activity_report: r });
    expect(row(r, Karate)).toMatchObject({ members: 1, learners_billed: 3, billed_minor: ksh(4_500), invoice_status: { paid: 0, part_paid: 1, unpaid: 2, overdue: 0 }, members_not_billed_count: 0 });
    expect(row(r, Ballet)).toMatchObject({ members: 2, learners_billed: 1, billed_minor: ksh(1_500), members_not_billed_count: 1 });
    expect(row(r, Ballet).members_not_billed.map((m: Json) => [m.learner_id, m.reason])).toEqual([[m2, "joined_after_billing"]]);
    expect((r.activities as Json[]).some((a) => a.name === Old)).toBe(true); // not archived: listed with no members

    // the fee item renamed after billing: the line still ties to its activity by the activity's name
    await ok("PATCH", `/finance/fees/${activityFee}`, { name: "Sports fee" });
    r = await report(s.t[0]);
    expect(row(r, Ballet)).toMatchObject({ learners_billed: 1, billed_minor: ksh(1_500), fee_name: "Sports fee" });
    expect(row(r, Karate)).toMatchObject({ learners_billed: 3, billed_minor: ksh(4_500) });
    expect(r.unattributed).toEqual({ lines: 0, learners: 0, billed_minor: 0 });

    // Karate renamed after billing: its three lines fit no activity any more: reported as unattributed, not guessed
    await ok("PATCH", `/activities/${karate}`, { name: KarateClub });
    r = await report(s.t[0]);
    conforms({ activity_report: r });
    expect(r.unattributed).toEqual({ lines: 3, learners: 3, billed_minor: ksh(4_500) });
    expect(row(r, KarateClub)).toMatchObject({ learners_billed: 0, billed_minor: 0 });
    expect(row(r, Ballet)).toMatchObject({ learners_billed: 1, billed_minor: ksh(1_500) });

    // an archived activity is reported only for a term it billed; Ballet billed, "Old club" never did
    await ok("DELETE", `/activities/${old}`, undefined, 204);
    await ok("DELETE", `/activities/${ballet}`, undefined, 204);
    r = await report(s.t[0]);
    expect((r.activities as Json[]).some((a) => a.name === Old)).toBe(false);
    expect(row(r, Ballet)).toMatchObject({ archived: true, active: false, billable: false, learners_billed: 1, billed_minor: ksh(1_500), members_not_billed_count: 0, members_not_billed: [] });
    const t2 = await report(s.t[1]);
    expect((t2.activities as Json[]).some((a) => a.name === Ballet)).toBe(false);
    expect(row(t2, KarateClub)).toMatchObject({ billable: true, members: 1, learners_billed: 0, members_not_billed_count: 1 });
  });

  it("the unbilled list is cut at the limit and counts everyone; members are named by learner name", async () => {
    const s = await school(1);
    const activityFee = await fee(s, "Activity fee", [1_500], { source: "activity" });
    const Big = `Big club ${s.tag}`;
    const club = await activity(Big, { fee_id: activityFee });
    const total = NOT_BILLED_LIST_LIMIT + 7;
    const rows: Array<[string, string]> = Array.from({ length: total }, (_, i) => [`${s.tag}-c${String(i).padStart(3, "0")}`, `Member ${String(i).padStart(3, "0")}`]);
    const learnerIds = (await owner<{ id: string }>(
      `INSERT INTO learners (tenant_id, admission_no, full_name, gender) SELECT $1, a, n, 'male' FROM unnest($2::text[], $3::text[]) AS u(a, n) RETURNING id`,
      [A(), rows.map((r) => r[0]), rows.map((r) => r[1])],
    )).map((r) => r.id);
    await owner(`INSERT INTO activity_members (activity_id, tenant_id, learner_id) SELECT $1, $2, unnest($3::uuid[])`, [club, A(), learnerIds]);
    const r = await report(s.t[0]);
    const big = row(r, Big);
    expect(big).toMatchObject({ members: total, members_not_billed_count: total });
    expect(big.members_not_billed).toHaveLength(NOT_BILLED_LIST_LIMIT);
    expect(names(big.members_not_billed)).toEqual(rows.slice(0, NOT_BILLED_LIST_LIMIT).map((x) => x[1]));
    conforms({ activity_report: r });
  });

  it("the roster: every member by name with class, role, joined day, and what they were billed and its invoice's status; any activity, billed or not, never cut", async () => {
    const s = await school(2);
    await fee(s, "School fees", [10_000, 10_000]);
    const activityFee = await fee(s, "Activity fee", [1_500, 1_800], { source: "activity" });
    const [Karate, Ballet, Chess, Empty] = tagged(s, "Karate", "Ballet", "Chess", "Empty club") as [string, string, string, string];
    const karate = await activity(Karate, { fee_id: activityFee });
    const ballet = await activity(Ballet, { fee_id: activityFee, price_minor: ksh(2_000) });
    const chess = await activity(Chess, { category: "club" }); // no fee
    await activity(Empty, { fee_id: activityFee });

    // classes for the term's academic year; a learner of another year's class and a learner with no class
    const g4 = (await owner<{ id: string }>(`INSERT INTO classes (tenant_id, academic_year_id, name) VALUES ($1, $2, $3) RETURNING id`, [A(), s.year, `Grade 4 ${s.tag}`]))[0]!.id;
    const otherYear = (await owner<{ id: string }>(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, $2, '2010-01-01', '2010-12-31') RETURNING id`, [A(), `OY${s.tag}`]))[0]!.id;
    const old = (await owner<{ id: string }>(`INSERT INTO classes (tenant_id, academic_year_id, name) VALUES ($1, $2, $3) RETURNING id`, [A(), otherYear, `Old class ${s.tag}`]))[0]!.id;
    const [k1, k2, k3, b1, c1] = [await learner(s, "k1"), await learner(s, "k2"), await learner(s, "k3"), await learner(s, "b1"), await learner(s, "c1")];
    await owner(`INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id) VALUES ($1, $2, $3, $4)`, [A(), k1, g4, s.year]);
    await owner(`INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id) VALUES ($1, $2, $3, $4)`, [A(), k2, old, otherYear]); // a class of another year: not this term's class
    await owner(`INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id, active, archived_at) VALUES ($1, $2, $3, $4, false, now())`, [A(), b1, g4, s.year]); // an inactive membership: no class
    await join(karate, k1, { role: "Captain" });
    await join(karate, k2);
    await join(ballet, b1);
    await join(chess, c1);

    // before billing: everyone is on the roster, nobody is billed; a member of a billable activity says why, one of an unbilled activity does not
    const before = await report(s.t[0]);
    conforms({ activity_report: before });
    expect(row(before, Karate).participants).toEqual([
      { learner_id: k1, admission_no: `${s.tag}-k1`, full_name: "Learner k1", class_name: `Grade 4 ${s.tag}`, role: "Captain", joined_on: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), billed: false, amount_minor: null, invoice_status: null, not_billed_reason: "no_invoice" },
      { learner_id: k2, admission_no: `${s.tag}-k2`, full_name: "Learner k2", class_name: null, role: null, joined_on: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), billed: false, amount_minor: null, invoice_status: null, not_billed_reason: "no_invoice" },
    ]);
    expect(row(before, Chess).participants).toEqual([expect.objectContaining({ learner_id: c1, billed: false, amount_minor: null, invoice_status: null, not_billed_reason: null })]);
    expect(row(before, Empty).participants).toEqual([]);

    // billed: each member's own amount (the activity's own price for Ballet) and the status of their whole invoice
    await bill(s.t[0]);
    await join(karate, k3); // a late joiner: on the roster, not billed, and named for the reason
    await pay(await invoiceOf(s.t[0], k1), ksh(11_500)); // school fee 10,000 + Karate 1,500: paid in full
    await owner(`UPDATE finance_invoices SET due_on = '2020-01-31' WHERE tenant_id = $1 AND id = $2`, [A(), await invoiceOf(s.t[0], b1)]);
    const r = await report(s.t[0]);
    conforms({ activity_report: r });
    const karateRoster = row(r, Karate).participants as Json[];
    expect(karateRoster.map((p) => [p.learner_id, p.billed, p.amount_minor, p.invoice_status, p.not_billed_reason])).toEqual([
      [k1, true, ksh(1_500), "paid", null],
      [k2, true, ksh(1_500), "unpaid", null],
      [k3, false, null, null, "joined_after_billing"],
    ]);
    expect(row(r, Ballet).participants).toEqual([expect.objectContaining({ learner_id: b1, billed: true, amount_minor: ksh(2_000), invoice_status: "overdue", not_billed_reason: null })]);
    // the roster agrees with the figures beside it
    for (const a of r.activities as Json[]) {
      expect(a.participants, a.name).toHaveLength(a.members);
      expect(a.participants.filter((p: Json) => p.billed), a.name).toHaveLength(a.learners_billed);
      expect(a.participants.reduce((n: number, p: Json) => n + (p.amount_minor ?? 0), 0), a.name).toBe(a.billed_minor);
      expect(a.participants.filter((p: Json) => p.not_billed_reason !== null), a.name).toHaveLength(a.members_not_billed_count);
    }

    // a learner who left the school is not on the roster, and a member moved to another activity of the fee appears only under the new one
    await owner(`UPDATE learners SET active = false, archived_at = now() WHERE tenant_id = $1 AND id = $2`, [A(), k3]);
    await join(ballet, k2, { replace: true });
    const after = await report(s.t[0]);
    expect((row(after, Karate).participants as Json[]).map((p) => p.learner_id)).toEqual([k1]);
    expect(row(after, Ballet).participants.find((p: Json) => p.learner_id === k2)).toMatchObject({ billed: false, not_billed_reason: "joined_after_billing" }); // billed Karate, so a late joiner of Ballet
  });

  it("the roster is not cut at the unbilled-list limit", async () => {
    const s = await school(1);
    const activityFee = await fee(s, "Activity fee", [1_500], { source: "activity" });
    const Big = `Big roster ${s.tag}`;
    const club = await activity(Big, { fee_id: activityFee });
    const total = NOT_BILLED_LIST_LIMIT + 7;
    const rows: Array<[string, string]> = Array.from({ length: total }, (_, i) => [`${s.tag}-r${String(i).padStart(3, "0")}`, `Roster ${String(i).padStart(3, "0")}`]);
    const learnerIds = (await owner<{ id: string }>(
      `INSERT INTO learners (tenant_id, admission_no, full_name, gender) SELECT $1, a, n, 'male' FROM unnest($2::text[], $3::text[]) AS u(a, n) RETURNING id`,
      [A(), rows.map((r) => r[0]), rows.map((r) => r[1])],
    )).map((r) => r.id);
    await owner(`INSERT INTO activity_members (activity_id, tenant_id, learner_id) SELECT $1, $2, unnest($3::uuid[])`, [club, A(), learnerIds]);
    const big = row(await report(s.t[0]), Big);
    expect(big.members_not_billed).toHaveLength(NOT_BILLED_LIST_LIMIT);
    expect(big.participants).toHaveLength(total);
    expect(names(big.participants)).toEqual(rows.map((x) => x[1]));
  });

  it("activityOfLine: the exact name wins, a renamed fee item falls back to the longest matching activity name, anything else is no activity", () => {
    const cands = [{ id: "a", name: "Draughts" }, { id: "b", name: "Chess, Draughts" }, { id: "c", name: "Karate" }];
    expect(activityOfLine({ item_name: "Activity fee", line_name: "Activity fee, Karate" }, cands)).toBe("c");
    expect(activityOfLine({ item_name: "Activity fee", line_name: "Activity fee, Chess, Draughts" }, cands)).toBe("b");
    expect(activityOfLine({ item_name: "Activity fee", line_name: "Activity fee, Draughts" }, cands)).toBe("a");
    expect(activityOfLine({ item_name: "Sports fee", line_name: "Activity fee, Chess, Draughts" }, cands)).toBe("b"); // item renamed: the longest suffix
    expect(activityOfLine({ item_name: "Sports fee", line_name: "Activity fee, Karate" }, cands)).toBe("c");
    expect(activityOfLine({ item_name: "Activity fee", line_name: "Activity fee, Judo" }, cands)).toBeNull();
    expect(activityOfLine({ item_name: "Activity fee", line_name: "Activity fee, Karate" }, [])).toBeNull();
  });

  it("term_id is required and must be a term of this school; a teacher is refused; a second school sees neither the term nor the numbers", async () => {
    const s = await school(1);
    const activityFee = await fee(s, "Activity fee", [1_500], { source: "activity" });
    const Karate = `Karate ${s.tag}`;
    const karate = await activity(Karate, { fee_id: activityFee });
    const l = await learner(s, "iso");
    await join(karate, l);
    await bill(s.t[0]);

    expect((await req("GET", "/finance/reports/activities")).statusCode).toBe(400);
    expect((await req("GET", "/finance/reports/activities?term_id=not-a-uuid")).statusCode).toBe(400);
    expect((await req("GET", `/finance/reports/activities?term_id=${randomUUID()}`)).statusCode).toBe(404);

    const grants = (...areas: string[]) =>
      owner(`DELETE FROM staff_area_grants WHERE tenant_id = $1 AND user_id = $2`, [A(), ids.teacherA]).then(() =>
        Promise.all(areas.map((a) => owner(`INSERT INTO staff_area_grants (tenant_id, user_id, area) VALUES ($1, $2, $3)`, [A(), ids.teacherA, a]))));
    try {
      await grants();
      const denied = await req("GET", `/finance/reports/activities?term_id=${s.t[0]}`, undefined, teacher);
      expect(denied.statusCode, denied.body).toBe(403);
      expect(denied.body).not.toContain(Karate);
      await grants("fees"); // finance.read is what the report needs
      const allowed = await req("GET", `/finance/reports/activities?term_id=${s.t[0]}`, undefined, teacher);
      expect(allowed.statusCode, allowed.body).toBe(200);
      expect(row(allowed.json().activity_report, Karate)).toMatchObject({ learners_billed: 1, billed_minor: ksh(1_500) });
    } finally {
      await owner(`DELETE FROM staff_area_grants WHERE tenant_id = $1 AND user_id = $2`, [A(), ids.teacherA]);
    }

    // school B: not a member of school A, cannot read A's term, and its own report holds none of A's activities or learners
    expect((await req("GET", `/finance/reports/activities?term_id=${s.t[0]}`, undefined, adminB, A())).statusCode).toBe(403);
    expect((await req("GET", `/finance/reports/activities?term_id=${s.t[0]}`, undefined, adminB, ids.tenantB)).statusCode).toBe(404);
    const yearB = (await owner<{ id: string }>(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, $2, '2020-01-01', '2035-12-31') RETURNING id`, [ids.tenantB, `ARB${s.tag}`]))[0]!.id;
    const termB = (await owner<{ id: string }>(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, 1, $3, '2020-01-01', '2035-12-31') RETURNING id`, [ids.tenantB, yearB, `ARB${s.tag} T1`]))[0]!.id;
    const bFee = await req("POST", "/finance/fees", { name: `B fee ${s.tag}`, applies_to: "all", source: "activity", amounts: [{ term_id: termB, amount_minor: ksh(900) }] }, adminB, ids.tenantB);
    expect(bFee.statusCode, bFee.body).toBe(201);
    const bAct = await req("POST", "/activities", { name: `B club ${s.tag}`, category: "club", fee_id: bFee.json().fee.id }, adminB, ids.tenantB);
    expect(bAct.statusCode, bAct.body).toBe(201);
    const own = await req("GET", `/finance/reports/activities?term_id=${termB}`, undefined, adminB, ids.tenantB);
    expect(own.statusCode, own.body).toBe(200);
    const bRows = own.json().activity_report.activities as Json[];
    expect(bRows.some((a) => a.name === Karate)).toBe(false); // none of school A's activities
    expect(bRows.find((a) => a.name === `B club ${s.tag}`)).toMatchObject({ price_minor: ksh(900), price_source: "fee", members: 0, learners_billed: 0 });
    expect(own.body).not.toContain(Karate);
    // and school A's report never lists school B's activity
    expect((await report(s.t[0]) as Json).activities.some((a: Json) => a.name === `B club ${s.tag}`)).toBe(false);
  });
});
