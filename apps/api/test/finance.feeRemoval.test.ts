import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Tx } from "../src/db/sql.js";
import { withSystemTenantTransaction } from "../src/db/systemTenantTransaction.js";
import { hashPassword } from "../src/modules/identity/password.js";
import { billTerm } from "../src/modules/finance/invoices.js";
import { blockOf } from "../src/modules/finance/feeRemovals.js";
import { buildInvoicePdfForTenant, invoicePdfLines } from "../src/modules/finance/invoicePdf.js";
import { childFees } from "../src/modules/family/fees.js";
import { createTestApp, type FixtureIds } from "./support.js";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";

/**
 * "Take a fee off invoices" (migration 205): a fee that reached a term's invoices by mistake comes off the invoices it should not be on, in
 * one run, as one change of the total per line (`kind = 'fee_removed'`, naming the line). The school's mistake here is the one that asked
 * for it: Swimming was billed to every learner before it was marked optional.
 */

type Json = Record<string, any>;
const PASSWORD = "correct-horse-battery";
const ksh = (n: number) => n * 100;
const FEES = ksh(14_500); // School fees 12,500 + Swimming 2,000
const F = "/v1/tenants/{tenantId}/finance";

describe("take a fee off a term's invoices", () => {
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
  const api = (method: Method, path: string, payload?: unknown, token = admin, tenant = A()) =>
    ctx.app.inject({
      method,
      url: `/v1/tenants/${tenant}/finance${path}`,
      headers: { authorization: `Bearer ${token}`, "x-tenant-id": tenant },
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
  const detail = (invoiceId: string) => ok("GET", `/invoices/${invoiceId}`);
  const total = async (invoiceId: string) => ((await detail(invoiceId)).invoice as Json).total_minor as number;
  const preview = async (termId: string, feeIds?: string[]) =>
    (await ok("GET", `/terms/${termId}/fee-removal-preview${feeIds ? `?fee_ids=${feeIds.join(",")}` : ""}`)).fee_removal_preview as Json;
  const remove = (body: Json, token = admin, tenant = A()) => api("POST", "/fee-removals", body, token, tenant);
  const removals = (invoiceId: string) =>
    owner<{ delta_minor: string; from_total_minor: string; to_total_minor: string; kind: string | null; removed_line_id: string | null; reason: string }>(
      `SELECT delta_minor, from_total_minor, to_total_minor, kind, removed_line_id, reason FROM finance_invoice_adjustments WHERE invoice_id = $1 ORDER BY created_at, from_total_minor DESC, id`,
      [invoiceId],
    );
  const allRemovals = async () => (await owner<{ n: number }>(`SELECT count(*)::int AS n FROM finance_invoice_adjustments WHERE tenant_id = $1 AND kind = 'fee_removed'`, [A()]))[0]!.n;

  type School = Awaited<ReturnType<typeof school>>;
  /** A fresh academic year with two terms (the first is current), a form-4 class, and three fees: School fees, Swimming (both terms) and a Trip (Term 1). */
  async function school() {
    seq++;
    const tag = `${seq}${randomUUID().slice(0, 4)}`;
    const year = (await owner<{ id: string }>(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, $2, '2020-01-01', '2035-12-31') RETURNING id`, [A(), `FR${tag}`]))[0]!.id;
    const t: string[] = [];
    for (let i = 1; i <= 2; i++) {
      t.push((await owner<{ id: string }>(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, $3, $4, '2020-01-01', '2035-12-31') RETURNING id`, [A(), year, i, `FR${tag} T${i}`]))[0]!.id);
    }
    const form4 = (await owner<{ id: string }>(`INSERT INTO classes (tenant_id, academic_year_id, name, form_level) VALUES ($1, $2, $3, 4) RETURNING id`, [A(), year, `FR${tag} G4`]))[0]!.id;
    await owner(`UPDATE academic_terms SET is_current = false WHERE tenant_id = $1 AND is_current`, [A()]);
    await owner(`UPDATE academic_terms SET is_current = true WHERE id = $1`, [t[0]]);
    const fee = async (name: string, amounts: number[]) =>
      (await ok("POST", "/fees", { name: `${name} ${tag}`, applies_to: "all", amounts: amounts.map((a, i) => ({ term_id: t[i], amount_minor: ksh(a) })) }, 201)).fee.id as string;
    const tuition = await fee("School fees", [12_500, 12_500]);
    const swim = await fee("Swimming", [2_000, 2_000]);
    return { year, t: t as [string, string], form4, tag, tuition, swim, fee };
  }
  async function learner(s: School, no: string) {
    const id = (await owner<{ id: string }>(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`, [A(), `${s.tag}-${no}`, `Learner ${no} ${s.tag}`]))[0]!.id;
    await owner(`INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id) VALUES ($1, $2, $3, $4)`, [A(), id, s.form4, s.year]);
    return id;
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
    const email = `fr-admin-b-${randomUUID().slice(0, 6)}@example.com`;
    const uid = (await owner<{ id: string }>(`INSERT INTO users (email, password_hash, full_name, status) VALUES ($1, $2, 'FR Admin B', 'active') RETURNING id`, [email, await hashPassword(PASSWORD)]))[0]!.id;
    await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'school_admin', 'AD-7781')`, [uid, ids.tenantB]);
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

  it("whether a line can come off: never below what is paid or charged, whole shillings only", () => {
    const inv = { total_minor: FEES, paid_minor: 0, charges_minor: 0 };
    expect(blockOf(ksh(2_000), inv)).toBeNull();
    expect(blockOf(ksh(2_000), { ...inv, paid_minor: ksh(12_500) })).toBeNull(); // exactly what is paid is fine
    expect(blockOf(ksh(2_000), { ...inv, paid_minor: ksh(12_501) })).toBe("paid");
    expect(blockOf(ksh(2_000), { ...inv, charges_minor: ksh(12_501) })).toBe("charges");
    expect(blockOf(ksh(2_000) + 50, inv)).toBe("not_whole");
  });

  it("an optional fee billed to everyone: made optional, taken off the learners who did not choose it, and billed next term only to the one who did", async () => {
    const s = await school();
    const [a, b, c] = [await learner(s, "a"), await learner(s, "b"), await learner(s, "c")];
    await bill(s.t[0]);
    const [ia, ib, ic] = [await invoiceOf(s.t[0], a), await invoiceOf(s.t[0], b), await invoiceOf(s.t[0], c)];
    expect(await total(ia)).toBe(FEES);
    // the school marks Swimming optional and ticks the one learner who takes it
    await ok("PATCH", `/fees/${s.swim}`, { optional: true });
    await ok("PUT", `/fees/${s.swim}/choices`, { add: [a] });

    // the preview: every fee billed in the term; Swimming's lines once it is asked for
    const all = await preview(s.t[0]);
    conforms("GET", `${F}/terms/{termId}/fee-removal-preview`, { fee_removal_preview: all });
    expect(all.lines).toEqual([]);
    const swimFee = (all.fees as Json[]).find((f) => f.fee_id === s.swim)!;
    expect(swimFee).toMatchObject({ name: `Swimming ${s.tag}`, optional: true, lines: 3, removed: 0, chose: 1, total_minor: ksh(6_000), applies_to: "all" });
    expect((all.fees as Json[]).find((f) => f.fee_id === s.tuition)).toMatchObject({ lines: 3, chose: 0, optional: false });
    const p = await preview(s.t[0], [s.swim]);
    conforms("GET", `${F}/terms/{termId}/fee-removal-preview`, { fee_removal_preview: p });
    expect(p.lines).toHaveLength(3);
    expect((p.lines as Json[]).map((l) => [l.learner_id, l.chose, l.blocked, l.amount_minor, l.class_name])).toEqual([
      [a, true, null, ksh(2_000), `FR${s.tag} G4`],
      [b, false, null, ksh(2_000), `FR${s.tag} G4`],
      [c, false, null, ksh(2_000), `FR${s.tag} G4`],
    ]);
    expect(p.totals).toEqual({ lines: 3, can_remove: 3, can_remove_minor: ksh(6_000), can_remove_chose: 1, blocked: 0, removed: 0 });
    expect(p.lines_cut).toBe(false);

    // take it off b and c (the office leaves a, who chose it)
    const lb = await lineOf(ib, "Swimming");
    const lc = await lineOf(ic, "Swimming");
    const res = await remove({ term_id: s.t[0], line_ids: [lb, lc], reason: "Swimming is optional" });
    expect(res.statusCode, res.body).toBe(201);
    conforms("POST", `${F}/fee-removals`, res.json(), 201);
    expect(res.json().fee_removal).toEqual({ invoices_changed: 2, lines_removed: 2, total_minor: ksh(4_000), paid_invoices_changed: 0, skipped: [] });
    expect([await total(ia), await total(ib), await total(ic)]).toEqual([FEES, ksh(12_500), ksh(12_500)]);

    // the line stays on the invoice; the change that took it off names it
    const d = await detail(ib);
    expect((d.lines as Json[]).map((l) => l.id)).toContain(lb);
    expect(d.adjustments).toEqual([
      expect.objectContaining({ kind: "fee_removed", removed_line_id: lb, delta_minor: -ksh(2_000), from_total_minor: FEES, to_total_minor: ksh(12_500), reason: "Swimming is optional", discount_percent: null }),
    ]);
    conforms("GET", `${F}/invoices/{invoiceId}`, d);
    // the family's own view (parent and learner Fees screens) no longer lists it; the total it shows is the lowered one
    const family = await asApp(A(), (tx) => childFees(tx, { tenantId: A(), learnerId: b }));
    expect(family[0]!.lines.map((l) => l.name)).toEqual([`School fees ${s.tag}`]);
    expect(family[0]!).toMatchObject({ total_minor: ksh(12_500), lines_minor: FEES, adjustments_minor: -ksh(2_000) });
    expect((await asApp(A(), (tx) => childFees(tx, { tenantId: A(), learnerId: a })))[0]!.lines).toHaveLength(2);

    // one audit event, the reason not copied into it
    const events = await owner<{ detail: Json }>(`SELECT detail FROM security_audit_events WHERE tenant_id = $1 AND event_type = 'finance.term.fees_removed' AND detail->>'termId' = $2`, [A(), s.t[0]]);
    expect(events).toHaveLength(1);
    expect(events[0]!.detail).toMatchObject({ feeIds: [s.swim], invoicesChanged: 2, linesRemoved: 2, totalMinor: ksh(4_000), paidInvoicesChanged: 0, skipped: 0 });
    expect(JSON.stringify(events[0]!.detail)).not.toContain("optional");

    // the preview says which are off, and a second run takes nothing off twice
    const after = await preview(s.t[0], [s.swim]);
    expect((after.lines as Json[]).map((l) => [l.learner_id, l.blocked, l.removed_reason])).toEqual([[a, null, null], [b, "removed", "Swimming is optional"], [c, "removed", "Swimming is optional"]]);
    expect((after.lines as Json[])[1]!.removed_at).toEqual(expect.any(String));
    expect(after.totals).toEqual({ lines: 3, can_remove: 1, can_remove_minor: ksh(2_000), can_remove_chose: 1, blocked: 0, removed: 2 });
    expect((after.fees as Json[]).find((f) => f.fee_id === s.swim)).toMatchObject({ lines: 3, removed: 2, chose: 1, total_minor: ksh(2_000) });
    const again = await remove({ term_id: s.t[0], line_ids: [lb], reason: "Swimming is optional" });
    expect(again.statusCode, again.body).toBe(201);
    expect(again.json().fee_removal).toMatchObject({ invoices_changed: 0, lines_removed: 0, total_minor: 0, skipped: [expect.objectContaining({ line_id: lb, invoice_id: ib, learner_id: b, why: "removed", amount_minor: ksh(2_000) })] });
    expect(await removals(ib)).toHaveLength(1);
    expect(await total(ib)).toBe(ksh(12_500));

    // what the term billed per fee no longer counts the lines taken off
    const report = (await ok("GET", `/reports/fee-structure?term_id=${s.t[0]}`)).fee_structure_report as Json;
    expect((report.by_fee as Json[]).find((f) => f.fee_id === s.swim)).toMatchObject({ learners: 1, total_minor: ksh(2_000) });
    expect(report.total_minor).toBe(ksh(12_500) * 3 + ksh(2_000));

    // Term 2: billed with Swimming optional, so only the learner who chose it pays it
    await bill(s.t[1]);
    expect([await total(await invoiceOf(s.t[1], a)), await total(await invoiceOf(s.t[1], b)), await total(await invoiceOf(s.t[1], c))]).toEqual([FEES, ksh(12_500), ksh(12_500)]);
  });

  it("a paid invoice keeps the fee when taking it off would leave the family overpaid; part paid is fine; charges count too", async () => {
    const s = await school();
    const [paid, part, charged, open] = [await learner(s, "paid"), await learner(s, "part"), await learner(s, "charged"), await learner(s, "open")];
    await bill(s.t[0]);
    const [ip, it2, ich, io] = [await invoiceOf(s.t[0], paid), await invoiceOf(s.t[0], part), await invoiceOf(s.t[0], charged), await invoiceOf(s.t[0], open)];
    await ok("POST", "/payments", { invoice_id: ip, amount_minor: ksh(13_000), method: "cash" }, 201); // 14,500 - 2,000 = 12,500 < 13,000
    await ok("POST", "/payments", { invoice_id: it2, amount_minor: ksh(12_500), method: "cash" }, 201); // exactly 12,500 left: fine
    // a charge of 13,000 on top, then the total lowered to 14,000: taking 2,000 off would leave 12,000 < 13,000 charged
    await ok("POST", `/invoices/${ich}/charges`, { amount_minor: ksh(13_000), reason: "Lost library books" });
    await ok("POST", `/invoices/${ich}/adjustments`, { expected_total_minor: FEES + ksh(13_000), new_total_minor: ksh(14_000), reason: "Bursary" });

    const p = await preview(s.t[0], [s.swim]);
    const blocked = new Map((p.lines as Json[]).map((l) => [l.learner_id as string, l.blocked as string | null]));
    expect([blocked.get(paid), blocked.get(part), blocked.get(charged), blocked.get(open)]).toEqual(["paid", null, "charges", null]);
    expect(p.totals).toMatchObject({ lines: 4, can_remove: 2, blocked: 2, removed: 0 });

    const lines = [await lineOf(ip, "Swimming"), await lineOf(it2, "Swimming"), await lineOf(ich, "Swimming"), await lineOf(io, "Swimming")];
    const res = await remove({ term_id: s.t[0], line_ids: lines, reason: "Swimming is optional" });
    expect(res.statusCode, res.body).toBe(201);
    const run = res.json().fee_removal as Json;
    expect(run).toMatchObject({ invoices_changed: 2, lines_removed: 2, total_minor: ksh(4_000), paid_invoices_changed: 1 });
    expect((run.skipped as Json[]).map((x) => [x.learner_id, x.why]).sort()).toEqual([[charged, "charges"], [paid, "paid"]].sort());
    expect([await total(ip), await total(it2), await total(ich), await total(io)]).toEqual([FEES, ksh(12_500), ksh(14_000), ksh(12_500)]);
    expect(((await detail(it2)).invoice as Json).status).toBe("paid");
  });

  it("two fees off one invoice in one run, one change each, in order; a line on an invoice voided meanwhile is left", async () => {
    const s = await school();
    const trip = await s.fee("Trip", [1_000]);
    const [a, b] = [await learner(s, "a"), await learner(s, "b")];
    await bill(s.t[0]);
    const [ia, ib] = [await invoiceOf(s.t[0], a), await invoiceOf(s.t[0], b)];
    const withTrip = FEES + ksh(1_000);
    expect(await total(ia)).toBe(withTrip);
    const p = await preview(s.t[0], [s.swim, trip]);
    expect(p.totals).toMatchObject({ lines: 4, can_remove: 4, can_remove_minor: ksh(6_000) });

    await ok("POST", `/invoices/${ib}/void`, { reason: "Left the school" });
    expect((await preview(s.t[0], [s.swim, trip])).totals.lines).toBe(2); // a voided invoice is not listed

    const lines = [await lineOf(ia, "Trip"), await lineOf(ia, "Swimming"), await lineOf(ib, "Swimming")];
    const res = await remove({ term_id: s.t[0], line_ids: lines, reason: "Billed by mistake" });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().fee_removal).toMatchObject({ invoices_changed: 1, lines_removed: 2, total_minor: ksh(3_000), skipped: [expect.objectContaining({ invoice_id: ib, why: "voided" })] });
    expect(await total(ia)).toBe(ksh(12_500));
    // one change per line, each from the total the one before left
    const rows = (await removals(ia)).map((r) => [Number(r.from_total_minor), Number(r.to_total_minor), Number(r.delta_minor)]);
    expect(rows).toEqual([[withTrip, withTrip - ksh(2_000), -ksh(2_000)], [withTrip - ksh(2_000), ksh(12_500), -ksh(1_000)]]);
    // both share the run's time; the invoice lists them as that chain, not by chance
    expect(((await detail(ia)).adjustments as Json[]).map((x) => [x.from_total_minor, x.to_total_minor])).toEqual([[withTrip, withTrip - ksh(2_000)], [withTrip - ksh(2_000), ksh(12_500)]]);
    expect(await removals(ib)).toEqual([]);
  });

  it("a discount is a share of the fees left on the invoice, and the invoice PDF says what was taken off", async () => {
    const s = await school();
    const a = await learner(s, "a");
    await bill(s.t[0]);
    const ia = await invoiceOf(s.t[0], a);
    const line = await lineOf(ia, "Swimming");
    expect((await remove({ term_id: s.t[0], line_ids: [line], reason: "Swimming is optional" })).statusCode).toBe(201);
    const disc = await api("POST", `/invoices/${ia}/discounts`, { expected_total_minor: ksh(12_500), percent: 10, reason: "Sibling discount" });
    expect(disc.statusCode, disc.body).toBe(200);
    expect(await total(ia)).toBe(ksh(12_500) - ksh(1_250)); // 10% of 12,500, not of 14,500
    // the discounts can never come to more than the fees left (12,500 - 1,250 already given)
    expect((await api("POST", `/invoices/${ia}/discounts`, { expected_total_minor: ksh(11_250), amount_minor: ksh(11_300), reason: "Too much" })).statusCode).toBe(400);

    const { data } = await asApp(A(), (tx) => buildInvoicePdfForTenant(tx, { tenantId: A(), invoiceId: ia }));
    const text = invoicePdfLines(data).join("\n");
    expect(text).toMatch(new RegExp(`- Swimming ${s.tag}: .*2,000.* \\(taken off\\)`));
    expect(text).toMatch(new RegExp(`\\* Taken off: Swimming ${s.tag} \\(Swimming is optional\\): -.*2,000`));
    expect(text).toMatch(/\* Discount, 10% of fees \(Sibling discount\): -.*1,250/);
  });

  it("refusals: a short reason, no lines, a line that is not a fee line of this term, another school's fees; nothing is written", async () => {
    const s = await school();
    const a = await learner(s, "a");
    await bill(s.t[0]);
    await bill(s.t[1]);
    const line = await lineOf(await invoiceOf(s.t[0], a), "Swimming");
    const term2Line = await lineOf(await invoiceOf(s.t[1], a), "Swimming");
    const before = await allRemovals();
    const refused = async (body: Json, status = 400) => {
      const res = await remove(body);
      expect(res.statusCode, res.body).toBe(status);
    };
    await refused({ term_id: s.t[0], line_ids: [line], reason: "ab" });
    await refused({ term_id: s.t[0], line_ids: [], reason: "Billed by mistake" });
    await refused({ term_id: s.t[0], line_ids: [randomUUID()], reason: "Billed by mistake" });
    await refused({ term_id: s.t[0], line_ids: [line, term2Line], reason: "Billed by mistake" }); // a Term 2 line in a Term 1 run
    await refused({ term_id: s.t[0], line_ids: [line], reason: "Billed by mistake", extra: 1 });
    await refused({ term_id: randomUUID(), line_ids: [line], reason: "Billed by mistake" }, 404);
    expect(await allRemovals()).toBe(before);

    expect((await api("GET", `/terms/${s.t[0]}/fee-removal-preview?fee_ids=${randomUUID()}`)).statusCode).toBe(400);
    expect((await api("GET", `/terms/${s.t[0]}/fee-removal-preview?fee_ids=not-a-uuid`)).statusCode).toBe(400);
    expect((await api("GET", `/terms/${randomUUID()}/fee-removal-preview`)).statusCode).toBe(404);
  });

  describe("permissions, tenant isolation and database guards", () => {
    it("only a school administrator takes a fee off; the bursar (the Fees area) sees the preview but cannot run it; a teacher neither", async () => {
      const s = await school();
      const a = await learner(s, "a");
      await bill(s.t[0]);
      const line = await lineOf(await invoiceOf(s.t[0], a), "Swimming");
      const body = { term_id: s.t[0], line_ids: [line], reason: "Swimming is optional" };
      expect((await remove(body, teacher)).statusCode).toBe(403);
      expect((await api("GET", `/terms/${s.t[0]}/fee-removal-preview`, undefined, teacher)).statusCode).toBe(403);
      expect((await remove(body, "not-a-token")).statusCode).toBe(401);
      await owner(`INSERT INTO staff_area_grants (tenant_id, user_id, area) VALUES ($1, $2, 'fees') ON CONFLICT DO NOTHING`, [A(), ids.teacherA]);
      try {
        expect((await remove(body, teacher)).statusCode).toBe(403);
        const read = await api("GET", `/terms/${s.t[0]}/fee-removal-preview?fee_ids=${s.swim}`, undefined, teacher);
        expect(read.statusCode, read.body).toBe(200);
      } finally {
        await owner(`DELETE FROM staff_area_grants WHERE user_id = $1 AND area = 'fees'`, [ids.teacherA]);
      }
      const inv = await invoiceOf(s.t[0], a);
      expect(await removals(inv)).toEqual([]);
      expect((await remove(body)).statusCode).toBe(201);
    });

    it("a second school can neither see nor take off the first school's fees", async () => {
      const s = await school();
      const a = await learner(s, "a");
      await bill(s.t[0]);
      const inv = await invoiceOf(s.t[0], a);
      const line = await lineOf(inv, "Swimming");
      const body = { term_id: s.t[0], line_ids: [line], reason: "From school B" };
      expect((await remove(body, adminB, ids.tenantB)).statusCode).toBe(404); // the term is not school B's
      expect((await remove(body, adminB, A())).statusCode).toBe(403);
      expect((await api("GET", `/terms/${s.t[0]}/fee-removal-preview`, undefined, adminB, ids.tenantB)).statusCode).toBe(404);
      expect((await api("GET", `/terms/${s.t[0]}/fee-removal-preview`, undefined, adminB, A())).statusCode).toBe(403);
      expect(await removals(inv)).toEqual([]);
    });

    it("the database takes off exactly a line of the invoice, at most once, marked as such, and the record is unchangeable", async () => {
      const s = await school();
      const [a, b] = [await learner(s, "a"), await learner(s, "b")];
      await bill(s.t[0]);
      const [ia, ib] = [await invoiceOf(s.t[0], a), await invoiceOf(s.t[0], b)];
      const line = await lineOf(ia, "Swimming");
      const otherLine = await lineOf(ib, "Swimming");
      const insert = (invoice: string, from: number, delta: number, kind: string | null, lineId: string | null) =>
        asApp(A(), (tx) =>
          tx.query(
            `INSERT INTO finance_invoice_adjustments (tenant_id, invoice_id, from_total_minor, to_total_minor, delta_minor, reason, created_by, kind, removed_line_id)
             VALUES ($1, $2, $3, $4, $5, 'Guard test', $6, $7, $8)`,
            [A(), invoice, from, from + delta, delta, ids.adminA, kind, lineId],
          ));
      await expect(insert(ia, FEES, -ksh(1_000), "fee_removed", line)).rejects.toMatchObject({ code: "23514" }); // not the line's amount
      await expect(insert(ia, FEES, -ksh(2_000), null, line)).rejects.toMatchObject({ code: "23514" }); // a line on a plain change
      await expect(insert(ia, FEES, -ksh(2_000), "fee_removed", null)).rejects.toMatchObject({ code: "23514" }); // a removal naming no line
      await expect(insert(ia, FEES, -ksh(2_000), "fee_removed", otherLine)).rejects.toMatchObject({ code: "23514" }); // another invoice's line
      await expect(insert(ia, FEES, ksh(2_000), "fee_removed", line)).rejects.toMatchObject({ code: "23514" }); // raising the total
      await expect(insert(ia, FEES, -ksh(2_000), "fee_removed", randomUUID())).rejects.toMatchObject({ code: "23514" }); // no such line
      await insert(ia, FEES, -ksh(2_000), "fee_removed", line);
      expect(await total(ia)).toBe(ksh(12_500));
      await expect(insert(ia, ksh(12_500), -ksh(2_000), "fee_removed", line)).rejects.toMatchObject({ code: "23505" }); // the same line twice
      await expect(asApp(A(), (tx) => tx.query(`UPDATE finance_invoice_adjustments SET removed_line_id = NULL WHERE invoice_id = $1`, [ia]))).rejects.toMatchObject({ code: "42501" });
      await expect(asApp(A(), (tx) => tx.query(`DELETE FROM finance_invoice_adjustments WHERE invoice_id = $1`, [ia]))).rejects.toMatchObject({ code: "42501" });
    });
  });
});
