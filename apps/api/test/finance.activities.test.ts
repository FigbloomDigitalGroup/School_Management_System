import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Tx } from "../src/db/sql.js";
import { withSystemTenantTransaction } from "../src/db/systemTenantTransaction.js";
import { hashPassword } from "../src/modules/identity/password.js";
import { billTerm } from "../src/modules/finance/invoices.js";
import { createTestApp, type FixtureIds } from "./support.js";

/**
 * Fee structure, slice 3 (docs/handoffs/FEE-STRUCTURE-DESIGN.md): activity fees. A fee with source 'activity' is billed to the members of
 * an activity linked to it (activities.fee_id), at the activity's own price (price_minor) or else the fee item's amount, one activity per
 * fee. Lite View numbers: 16,500 / 18,000 / 15,000 in Term 2, and 18,000 + Karate 1,500 + optional Remedial 1,000 = 20,500 (the 24,000 of
 * the sheet adds transport 3,500, slice 2).
 */

type Json = Record<string, any>;
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
const PASSWORD = "correct-horse-battery";
const ksh = (n: number) => n * 100;

describe("activity fees", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: FixtureIds;
  let admin: string;
  let teacher: string;
  let adminB: string;
  let seq = 0;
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

  async function school(terms = 2) {
    seq++;
    const tag = `${seq}${randomUUID().slice(0, 4)}`;
    const year = (await owner<{ id: string }>(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, $2, '2020-01-01', '2035-12-31') RETURNING id`, [A(), `AF${tag}`]))[0]!.id;
    const t: string[] = [];
    for (let i = 1; i <= terms; i++) {
      t.push((await owner<{ id: string }>(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, $3, $4, '2020-01-01', '2035-12-31') RETURNING id`, [A(), year, i, `AF${tag} T${i}`]))[0]!.id);
    }
    return { year, t: t as [string, string, string], tag };
  }
  async function learner(s: { tag: string }, no: string, o: { boarding?: boolean; newAdmission?: boolean } = {}) {
    return (await owner<{ id: string }>(
      `INSERT INTO learners (tenant_id, admission_no, full_name, gender, boarding, new_admission) VALUES ($1, $2, $3, 'female', $4, $5) RETURNING id`,
      [A(), `${s.tag}-${no}`, `Learner ${no}`, o.boarding ?? false, o.newAdmission ?? false],
    ))[0]!.id;
  }
  async function fee(s: { t: string[] }, name: string, amounts: Array<number | null>, o: Json = {}) {
    const body = { name, applies_to: "all", amounts: amounts.flatMap((a, i) => (a === null ? [] : [{ term_id: s.t[i], amount_minor: ksh(a) }])), ...o };
    return (await ok("POST", "/finance/fees", body, 201)).fee.id as string;
  }
  async function activity(name: string, o: Json = {}) {
    return (await ok("POST", "/activities", { name, category: "sport", ...o }, 201)).activity as Json;
  }
  const join = (activityId: string, learnerId: string, extra: Json = {}, token = admin) => req("POST", `/activities/${activityId}/members`, { learner_id: learnerId, ...extra }, token);
  const membersOf = async (activityId: string) => (await ok("GET", `/activities/${activityId}/members`)).members.map((m: Json) => m.learner_id as string);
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
  const preview = async (termId: string) => (await ok("GET", `/finance/terms/${termId}/billing-preview`)).billing_preview as Json;
  const audit = (type: string, key: string, value: string) =>
    owner<{ detail: Json }>(`SELECT detail FROM security_audit_events WHERE event_type = $1 AND detail->>$2 = $3 ORDER BY occurred_at`, [type, key, value]);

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
    const email = `af-admin-b-${randomUUID().slice(0, 6)}@example.com`;
    const uid = (await owner<{ id: string }>(`INSERT INTO users (email, password_hash, full_name, status) VALUES ($1, $2, 'AF Admin B', 'active') RETURNING id`, [email, await hashPassword(PASSWORD)]))[0]!.id;
    await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'school_admin', 'AD-8888')`, [uid, ids.tenantB]);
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

  it("the Lite View sheet with a real activity: 16,500 / 18,000 / 20,500 in Term 1 and 15,000 in Term 2; a late joiner is not billed automatically", async () => {
    const s = await school();
    const compulsory = (await ok("POST", "/finance/fee-categories", { name: "Compulsory", sort_order: 10 }, 201)).fee_category.id as string;
    const optional = (await ok("POST", "/finance/fee-categories", { name: "Optional", sort_order: 20 }, 201)).fee_category.id as string;
    await fee(s, "School fees", [12_500, 12_500], { category_id: compulsory });
    await fee(s, "Maintenance", [500, 500], { category_id: compulsory, frequency: "year" });
    await fee(s, "Assessment book", [500, 500], { category_id: compulsory, frequency: "year" });
    await fee(s, "Coding and robotics", [1_500, 1_500], { category_id: compulsory });
    await fee(s, "Diary", [500, 500], { category_id: compulsory, frequency: "year" });
    await fee(s, "French", [500, 500], { category_id: compulsory });
    await fee(s, "Exam", [500, 500], { category_id: compulsory });
    await fee(s, "Admission", [1_000, 1_000], { category_id: compulsory, new_learners_only: true });
    await fee(s, "Interview", [500, 500], { category_id: compulsory, new_learners_only: true });
    const remedial = await fee(s, "Remedial", [1_000, 1_000], { category_id: optional, optional: true });
    const activityFee = await fee(s, "Activity fee", [1_500, 1_500], { category_id: optional, source: "activity" });

    const karate = (await activity("Karate", { fee_id: activityFee })).id as string;
    const skating = (await activity("Skating", { fee_id: activityFee, price_minor: ksh(2_000) })).id as string;
    await activity("Ballet", { fee_id: activityFee });
    const chess = (await activity("Chess", { category: "club" })).id as string; // no fee: never billed

    await learner(s, "continuing");
    await learner(s, "newcomer", { newAdmission: true });
    const kara = await learner(s, "kara", { newAdmission: true });
    const skater = await learner(s, "skater");
    const chessy = await learner(s, "chessy");
    const late = await learner(s, "late");
    await ok("PUT", `/finance/fees/${remedial}/choices`, { add: [kara] });
    for (const [act, l] of [[karate, kara], [skating, skater], [chess, chessy]] as const) {
      const joined = await join(act, l);
      expect(joined.statusCode, joined.body).toBe(204);
    }

    const p1 = await preview(s.t[0]);
    expect(p1).toMatchObject({ would_create: 6, new_comers_charged: 2, problems: [] });
    // the preview names the FEE ("Activity fee"), not a line ("Activity fee, Karate"), and counts the two members
    expect(p1.by_fee.find((f: Json) => f.name === "Activity fee")).toMatchObject({ fee_id: activityFee, learners: 2, total_minor: ksh(1_500 + 2_000) });
    expect(p1.by_fee.some((f: Json) => String(f.name).includes(","))).toBe(false);
    const run = (await ok("POST", "/finance/billing-runs", { term_id: s.t[0], due_on: "2035-12-31" }, 201)).billing_run;
    expect(run).toMatchObject({ created: 6, total_minor: p1.total_minor });
    expect(await totals(s.t[0])).toEqual({
      continuing: ksh(16_500),
      newcomer: ksh(18_000),
      kara: ksh(20_500), // new comer 18,000 + Karate 1,500 (the fee item's amount) + Remedial 1,000
      skater: ksh(18_500), // 16,500 + Skating at the activity's own price, 2,000
      chessy: ksh(16_500), // an activity without a fee costs nothing
      late: ksh(16_500),
    });
    expect(await lineNames(s.t[0], "kara")).toEqual(expect.arrayContaining(["Activity fee, Karate", "Remedial"]));
    expect(await lineNames(s.t[0], "skater")).toContain("Activity fee, Skating");
    expect((await lineNames(s.t[0], "chessy")).some((n) => n.startsWith("Activity fee"))).toBe(false);
    // the line sits under the fee's heading and carries the item it was billed from
    const line = (await owner<Json>(
      `SELECT ln.category_name, ln.amount_minor::int AS amount, f.id AS fee_id FROM finance_invoice_lines ln JOIN finance_fee_items i ON i.id = ln.fee_item_id JOIN finance_fees f ON f.id = i.fee_id
        WHERE ln.name = 'Activity fee, Karate' AND ln.invoice_id IN (SELECT id FROM finance_invoices WHERE term_id = $1)`, [s.t[0]]))[0]!;
    expect(line).toMatchObject({ category_name: "Optional", amount: ksh(1_500), fee_id: activityFee });
    // the report names the fee as the fee, with its two learners
    const report = (await ok("GET", `/finance/reports/fee-structure?term_id=${s.t[0]}`)).fee_structure_report as Json;
    const reportFee = (report.by_fee as Json[]).find((f) => f.fee_id === activityFee)!;
    expect(reportFee).toMatchObject({ name: "Activity fee", learners: 2, total_minor: ksh(3_500) });

    // a rerun bills nobody again
    expect(await bill(s.t[0])).toMatchObject({ created: 0, already_billed: 6 });
    // a learner who joins AFTER the term was billed is not billed automatically, however often the term is billed
    expect((await join(karate, late)).statusCode).toBe(204);
    expect(await bill(s.t[0])).toMatchObject({ created: 0, already_billed: 6 });
    expect((await totals(s.t[0])).late).toBe(ksh(16_500));
    expect(await lineNames(s.t[0], "late")).not.toContain("Activity fee, Karate");

    // Term 2: yearly fees and the new comers' one-off fees are not billed again; the activity fee is billed every term to its members
    const p2 = await preview(s.t[1]);
    const run2 = (await ok("POST", "/finance/billing-runs", { term_id: s.t[1], due_on: "2035-12-31" }, 201)).billing_run;
    expect(run2).toMatchObject({ created: 6, total_minor: p2.total_minor });
    expect(await totals(s.t[1])).toEqual({
      continuing: ksh(15_000), // coding 1,500 + French 500 + exam 500 + school fees 12,500
      newcomer: ksh(15_000),
      kara: ksh(17_500), // 15,000 + Karate 1,500 + Remedial 1,000
      skater: ksh(17_000),
      chessy: ksh(15_000),
      late: ksh(16_500), // 15,000 + Karate 1,500: they are a member now, so this term's run bills it
    });
    expect(await lineNames(s.t[1], "continuing")).toEqual(["Coding and robotics", "Exam", "French", "School fees"]);
  });

  it("the price: the activity's own, else the fee item's; the fee's audience; closed and archived activities do not bill", async () => {
    const s = await school(1);
    await fee(s, "School fees", [10_000]);
    const club = await fee(s, `Club fee ${s.tag}`, [1_500], { source: "activity", applies_to: "boarders" });
    const a1 = (await activity(`A1-${s.tag}`, { fee_id: club })).id as string; // no price of its own
    const a2 = (await activity(`A2-${s.tag}`, { fee_id: club, price_minor: ksh(2_500) })).id as string;
    const a3 = (await activity(`A3-${s.tag}`, { fee_id: club })).id as string;
    const b1 = await learner(s, "b1", { boarding: true });
    const b2 = await learner(s, "b2", { boarding: true });
    const b3 = await learner(s, "b3", { boarding: true });
    const day = await learner(s, "day"); // a day learner: the fee is for boarders, so their membership is never billed
    for (const [act, l] of [[a1, b1], [a2, b2], [a3, b3], [a1, day]] as const) expect((await join(act, l)).statusCode).toBe(204);

    const feeOf = async (p: Json) => (p.by_fee as Json[]).find((f) => f.fee_id === club);
    expect(await feeOf(await preview(s.t[0]))).toMatchObject({ learners: 3, total_minor: ksh(1_500 + 2_500 + 1_500) });
    // the price is edited: a price of its own replaces the item's amount; clearing it falls back to the item's amount
    expect((await ok("PATCH", `/activities/${a2}`, { price_minor: null })).activity).toMatchObject({ fee_id: club, price_minor: null });
    expect(await feeOf(await preview(s.t[0]))).toMatchObject({ learners: 3, total_minor: ksh(4_500) });
    expect((await ok("PATCH", `/activities/${a2}`, { price_minor: ksh(2_500) })).activity.price_minor).toBe(ksh(2_500));
    // closing an activity stops it billing; reopening starts it again; archiving stops it for good
    await ok("PATCH", `/activities/${a1}`, { active: false });
    expect(await feeOf(await preview(s.t[0]))).toMatchObject({ learners: 2, total_minor: ksh(2_500 + 1_500) });
    await ok("PATCH", `/activities/${a1}`, { active: true });
    expect(await feeOf(await preview(s.t[0]))).toMatchObject({ learners: 3 });
    expect((await req("DELETE", `/activities/${a3}`)).statusCode).toBe(204);
    const before = await preview(s.t[0]);
    expect(await feeOf(before)).toMatchObject({ learners: 2, total_minor: ksh(1_500 + 2_500) });

    const run = (await ok("POST", "/finance/billing-runs", { term_id: s.t[0], due_on: "2035-12-31" }, 201)).billing_run;
    expect(run.total_minor).toBe(before.total_minor); // the preview and the run share the planner
    expect(await totals(s.t[0])).toEqual({ b1: ksh(11_500), b2: ksh(12_500), b3: ksh(10_000), day: ksh(10_000) });
    expect(await lineNames(s.t[0], "b2")).toEqual([`Club fee ${s.tag}, A2-${s.tag}`, "School fees"]);
  });

  it("one activity per fee: a clear 409, replace: true moves the learner, other fees and fee-less activities are unrestricted", async () => {
    const s = await school(1);
    const fee1 = await fee(s, `Activity fee ${s.tag}`, [1_500], { source: "activity" });
    const fee2 = await fee(s, `Camp fee ${s.tag}`, [800], { source: "activity" });
    const ballet = (await activity(`Ballet ${s.tag}`, { fee_id: fee1 })).id as string;
    const karate = (await activity(`Karate ${s.tag}`, { fee_id: fee1 })).id as string;
    const club = (await activity(`Club ${s.tag}`, { category: "club" })).id as string;
    const camp = (await activity(`Camp ${s.tag}`, { fee_id: fee2 })).id as string;
    const l = await learner(s, "l");

    expect((await join(ballet, l)).statusCode).toBe(204);
    expect((await join(ballet, l)).statusCode).toBe(204); // the same activity again is a no-op, not a clash
    const clash = await join(karate, l);
    expect(clash.statusCode, clash.body).toBe(409);
    expect(clash.json().error.message).toMatch(/already in Ballet/);
    expect(clash.json().error.message).toMatch(/Move them instead/);
    expect(clash.json().error.code).toBe("conflict");
    expect(await membersOf(karate)).toEqual([]);
    expect(await membersOf(ballet)).toEqual([l]);
    // a fee-less activity and an activity of ANOTHER fee are unrestricted
    expect((await join(club, l)).statusCode).toBe(204);
    expect((await join(camp, l)).statusCode).toBe(204);
    // replace: true takes them out of the other activity of the same fee in the same transaction
    expect((await join(karate, l, { replace: false })).statusCode).toBe(409);
    const moved = await join(karate, l, { replace: true });
    expect(moved.statusCode, moved.body).toBe(204);
    expect(await membersOf(ballet)).toEqual([]);
    expect(await membersOf(karate)).toEqual([l]);
    expect(await membersOf(club)).toEqual([l]); // their other memberships are untouched
    expect(await membersOf(camp)).toEqual([l]);
    // replace on a learner with nothing to replace is just an add
    const m = await learner(s, "m");
    expect((await join(ballet, m, { replace: true })).statusCode).toBe(204);
    expect(await membersOf(ballet)).toEqual([m]);
    // the move is in the audit trail: the removal names where the learner went
    const removed = (await audit("activities.member.removed", "activityId", ballet)).filter((e) => e.detail.learnerId === l);
    expect(removed).toHaveLength(1);
    expect(removed[0]!.detail).toMatchObject({ movedTo: karate });
    expect((await audit("activities.member.added", "activityId", karate)).some((e) => e.detail.learnerId === l)).toBe(true);

    // two requests racing to put one learner into two activities of one fee: exactly one wins (the database trigger is the final word)
    const racer = await learner(s, "racer");
    const [r1, r2] = await Promise.all([join(ballet, racer), join(karate, racer)]);
    expect([r1.statusCode, r2.statusCode].sort()).toEqual([204, 409]);
    const racerIn = (await owner<{ n: number }>(`SELECT count(*)::int AS n FROM activity_members m JOIN activities a ON a.id = m.activity_id WHERE m.learner_id = $1 AND a.fee_id = $2`, [racer, fee1]))[0]!.n;
    expect(racerIn).toBe(1);

    // linking activities that already share a learner: refused (409), allowed once the overlap is gone; unlinking clears the price
    const x = (await activity(`X ${s.tag}`)).id as string;
    const y = (await activity(`Y ${s.tag}`)).id as string;
    const shared = await learner(s, "shared");
    expect((await join(x, shared)).statusCode).toBe(204);
    expect((await join(y, shared)).statusCode).toBe(204);
    const fee3 = await fee(s, `Third fee ${s.tag}`, [500], { source: "activity" });
    expect((await ok("PATCH", `/activities/${x}`, { fee_id: fee3, price_minor: ksh(700) })).activity).toMatchObject({ fee_id: fee3, price_minor: ksh(700) });
    const linkY = await req("PATCH", `/activities/${y}`, { fee_id: fee3 });
    expect(linkY.statusCode, linkY.body).toBe(409);
    expect((await ok("GET", "/activities")).activities.find((a: Json) => a.id === y)).toMatchObject({ fee_id: null });
    await ok("DELETE", `/activities/${y}/members/${shared}`, undefined, 204);
    expect((await ok("PATCH", `/activities/${y}`, { fee_id: fee3 })).activity.fee_id).toBe(fee3);
    expect((await ok("PATCH", `/activities/${x}`, { fee_id: null })).activity).toMatchObject({ fee_id: null, price_minor: null });
    // naming the fee and price it already has changes nothing and records nothing
    const again = await ok("PATCH", `/activities/${y}`, { fee_id: fee3 });
    expect(again.activity.fee_id).toBe(fee3);

    // the fee change is audited, with what it was and what it became
    const events = await audit("activities.activity.fee_changed", "activityId", x);
    expect(events.map((e) => e.detail)).toEqual([
      { activityId: x, from: { feeId: null, priceMinor: null }, to: { feeId: fee3, priceMinor: ksh(700) } },
      { activityId: x, from: { feeId: fee3, priceMinor: ksh(700) }, to: { feeId: null, priceMinor: null } },
    ]);
    expect(await audit("activities.activity.fee_changed", "activityId", y)).toHaveLength(1);
  });

  it("what a fee link may point at, and what a price may be", async () => {
    const s = await school(1);
    const fixed = await fee(s, `Fixed ${s.tag}`, [1_000]);
    const activityFee = await fee(s, `Activity ${s.tag}`, [1_500], { source: "activity" });
    const bad = async (payload: Json, status: number) => {
      const res = await req("POST", "/activities", { category: "club", ...payload });
      expect(res.statusCode, `${JSON.stringify(payload)} ${res.body}`).toBe(status);
    };
    await bad({ name: `F1 ${s.tag}`, fee_id: fixed }, 400); // a fixed fee is not an activity fee
    await bad({ name: `F2 ${s.tag}`, fee_id: randomUUID() }, 400); // no such fee
    await bad({ name: `F3 ${s.tag}`, price_minor: ksh(1_000) }, 400); // a price needs a fee
    await bad({ name: `F4 ${s.tag}`, fee_id: activityFee, price_minor: 150_050 }, 400); // whole shillings
    await bad({ name: `F5 ${s.tag}`, fee_id: activityFee, price_minor: 0 }, 400);
    await bad({ name: `F6 ${s.tag}`, fee_id: activityFee, price_minor: -100 }, 400);
    await bad({ name: `F7 ${s.tag}`, fee_id: "not-a-uuid" }, 400);
    await bad({ name: `F8 ${s.tag}`, fee_id: null, price_minor: ksh(100) }, 400);
    const good = await activity(`Good ${s.tag}`, { fee_id: activityFee, price_minor: ksh(1_250) });
    expect(good).toMatchObject({ fee_id: activityFee, price_minor: ksh(1_250) });
    // an activity without them still reads as before, with the two new fields null
    const plain = await activity(`Plain ${s.tag}`);
    expect(plain).toMatchObject({ fee_id: null, price_minor: null });
    expect((await ok("GET", "/activities")).activities.find((a: Json) => a.id === good.id)).toMatchObject({ fee_id: activityFee, price_minor: ksh(1_250) });
    // linking to a fixed fee, an unknown fee, or a price with no fee in an update
    expect((await req("PATCH", `/activities/${plain.id}`, { fee_id: fixed })).statusCode).toBe(400);
    expect((await req("PATCH", `/activities/${plain.id}`, { price_minor: ksh(100) })).statusCode).toBe(400);
    expect((await req("PATCH", `/activities/${plain.id}`, { fee_id: randomUUID() })).statusCode).toBe(400);
    // an archived fee cannot be linked
    const gone = await fee(s, `Gone ${s.tag}`, [900], { source: "activity" });
    await ok("POST", `/finance/fees/${gone}/archive`, undefined, 200);
    expect((await req("PATCH", `/activities/${plain.id}`, { fee_id: gone })).statusCode).toBe(409);
  });

  it("POST and PATCH /fees: source 'activity' is accepted at creation and never changes; an activity fee cannot be optional", async () => {
    const s = await school(1);
    const make = (extra: Json) => req("POST", "/finance/fees", { name: `Src ${s.tag}`, applies_to: "all", amounts: [{ term_id: s.t[0], amount_minor: ksh(1_500) }], ...extra });
    const plain = await make({});
    expect(plain.statusCode, plain.body).toBe(201);
    expect(plain.json().fee.source).toBe("fixed");
    const created = await make({ source: "activity" });
    expect(created.statusCode, created.body).toBe(201);
    const f = created.json().fee as Json;
    expect(f).toMatchObject({ source: "activity", optional: false, items: [{ term_id: s.t[0], amount_minor: ksh(1_500) }] });
    expect((await make({ source: "activity", optional: true })).statusCode).toBe(400); // riding / joining is the opt-in
    expect((await make({ source: "nonsense" })).statusCode).toBe(400);
    expect((await ok("GET", "/finance/fees")).fees.find((x: Json) => x.id === f.id)).toMatchObject({ source: "activity" });
    // PATCH: the fee's own source is accepted (a client may send back what it read); another one is refused
    expect((await ok("PATCH", `/finance/fees/${f.id}`, { source: "activity", name: `Renamed ${s.tag}` })).fee).toMatchObject({ source: "activity", name: `Renamed ${s.tag}` });
    const change = await req("PATCH", `/finance/fees/${f.id}`, { source: "fixed" });
    expect(change.statusCode, change.body).toBe(400);
    expect((await req("PATCH", `/finance/fees/${f.id}`, { optional: true })).statusCode).toBe(400);
    expect((await req("PATCH", `/finance/fees/${plain.json().fee.id}`, { source: "activity" })).statusCode).toBe(400);
    // the item amount of an activity fee must be above zero (the price comes from the activity, or this default)
    expect((await req("PATCH", `/finance/fees/${f.id}`, { amounts: [{ term_id: s.t[0], amount_minor: 0 }] })).statusCode).toBe(400);
    const created2 = (await audit("finance.fee.created", "feeId", f.id as string))[0]!;
    expect(created2.detail).toMatchObject({ source: "activity", name: `Src ${s.tag}` });
  });

  it("permissions: the activities area may run clubs but not touch money; a fee or price needs resource.finance.write; tenant isolation", async () => {
    const s = await school(1);
    const activityFee = await fee(s, `Perm fee ${s.tag}`, [1_500], { source: "activity" });
    const grants = (...areas: string[]) =>
      owner(`DELETE FROM staff_area_grants WHERE tenant_id = $1 AND user_id = $2`, [A(), ids.teacherA]).then(() =>
        Promise.all(areas.map((a) => owner(`INSERT INTO staff_area_grants (tenant_id, user_id, area) VALUES ($1, $2, $3)`, [A(), ids.teacherA, a]))));
    const denied = async () =>
      Number((await owner<{ n: string }>(`SELECT count(*) AS n FROM security_audit_events WHERE event_type = 'rbac.permission.denied' AND actor_user_id = $1 AND detail->>'permission' = 'resource.finance.write'`, [ids.teacherA]))[0]!.n);
    try {
      await grants();
      // a teacher with no admin area: no activities and no fees
      expect((await req("POST", "/activities", { name: `T0 ${s.tag}`, category: "club" }, teacher)).statusCode).toBe(403);
      expect((await req("POST", "/finance/fees", { name: `T0 ${s.tag}`, applies_to: "all", source: "activity", amounts: [] }, teacher)).statusCode).toBe(403);

      await grants("activities");
      const before = await denied();
      const own = await req("POST", "/activities", { name: `T1 ${s.tag}`, category: "club" }, teacher);
      expect(own.statusCode, own.body).toBe(201);
      const id = own.json().activity.id as string;
      expect((await req("POST", "/activities", { name: `T2 ${s.tag}`, category: "club", fee_id: activityFee }, teacher)).statusCode).toBe(403);
      expect((await req("PATCH", `/activities/${id}`, { fee_id: activityFee }, teacher)).statusCode).toBe(403);
      expect((await req("PATCH", `/activities/${id}`, { fee_id: activityFee, price_minor: ksh(900) }, teacher)).statusCode).toBe(403);
      // ordinary edits, and a fee-less "change" that changes nothing, are not money
      expect((await req("PATCH", `/activities/${id}`, { name: `T1b ${s.tag}`, fee_id: null }, teacher)).statusCode).toBe(200);
      expect((await ok("GET", "/activities")).activities.find((a: Json) => a.id === id)).toMatchObject({ name: `T1b ${s.tag}`, fee_id: null });
      expect(await denied()).toBe(before + 3); // each refusal is audited
      // members, with replace: the same permission as any member change
      const l = await learner(s, "tl");
      expect((await join(id, l, { replace: true }, teacher)).statusCode).toBe(204);
      expect((await req("POST", "/finance/fees", { name: `T3 ${s.tag}`, applies_to: "all", source: "activity", amounts: [] }, teacher)).statusCode).toBe(403);

      await grants("activities", "fees");
      const linked = await req("PATCH", `/activities/${id}`, { fee_id: activityFee, price_minor: ksh(900) }, teacher);
      expect(linked.statusCode, linked.body).toBe(200);
      expect(linked.json().activity).toMatchObject({ fee_id: activityFee, price_minor: ksh(900) });
      // a fees administrator who has no activities area cannot run activities
      await grants("fees");
      expect((await req("PATCH", `/activities/${id}`, { name: `T4 ${s.tag}` }, teacher)).statusCode).toBe(403);
    } finally {
      await owner(`DELETE FROM staff_area_grants WHERE tenant_id = $1 AND user_id = $2`, [A(), ids.teacherA]);
    }

    // school B: cannot link to, see or change school A's activities and fees
    const aAct = await activity(`Iso ${s.tag}`, { fee_id: activityFee });
    const aLearner = await learner(s, "iso");
    const bFee = (await req("POST", "/finance/fees", { name: `B fee ${s.tag}`, applies_to: "all", source: "activity", amounts: [] }, adminB, ids.tenantB));
    expect(bFee.statusCode, bFee.body).toBe(201);
    const bAct = await req("POST", "/activities", { name: `B act ${s.tag}`, category: "club", fee_id: bFee.json().fee.id, price_minor: ksh(500) }, adminB, ids.tenantB);
    expect(bAct.statusCode, bAct.body).toBe(201);
    expect((await req("POST", "/activities", { name: `B bad ${s.tag}`, category: "club", fee_id: activityFee }, adminB, ids.tenantB)).statusCode).toBe(400); // another school's fee is "no such fee"
    expect((await req("PATCH", `/activities/${bAct.json().activity.id}`, { fee_id: activityFee }, adminB, ids.tenantB)).statusCode).toBe(400);
    expect((await req("PATCH", `/activities/${aAct.id}`, { name: "stolen" }, adminB, ids.tenantB)).statusCode).toBe(404);
    expect((await req("POST", `/activities/${aAct.id}/members`, { learner_id: aLearner }, adminB, ids.tenantB)).statusCode).toBe(404);
    expect((await req("POST", `/activities/${bAct.json().activity.id}/members`, { learner_id: aLearner }, adminB, ids.tenantB)).statusCode).toBe(400); // A's learner is not B's
    const listB = (await req("GET", "/activities", undefined, adminB, ids.tenantB)).json().activities as Json[];
    expect(listB.map((a) => a.id)).toContain(bAct.json().activity.id);
    expect(listB.map((a) => a.id)).not.toContain(aAct.id);
    // and below the API: another school's fee is refused outright (the guard trigger, then the composite foreign key behind it)
    await expect(owner(`UPDATE activities SET fee_id = $1 WHERE id = $2`, [activityFee, bAct.json().activity.id])).rejects.toMatchObject({ code: "23514", constraint: "activities_fee_source" });
    // billing in school B never sees school A's activity members
    expect(listB.every((a) => a.tenant_id === ids.tenantB)).toBe(true);
  });
});
