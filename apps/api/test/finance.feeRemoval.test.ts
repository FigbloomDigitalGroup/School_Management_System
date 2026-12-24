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
 * one run. Since migration 212 (owner decision, 24 Dec 2026: "Delete it for good") each line is deleted: nothing of the fee stays on the
 * invoice, its total drops by the line's amount, and the fee counts as never billed, so Add missed fees and later billing bill it again where
 * the rules give it. The school's mistake here is the one that asked for it: Swimming was billed to every learner before it was marked optional.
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
  const asApp = <R>(tenant: string, fn: (tx: Tx) => Promise<R>, userId = ids.adminA) => withSystemTenantTransaction(ctx.runtimePool, { tenantId: tenant, userId }, fn);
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
  const lineNames = async (invoiceId: string) => ((await detail(invoiceId)).lines as Json[]).map((l) => l.name as string).sort();
  const preview = async (termId: string, feeIds?: string[]) =>
    (await ok("GET", `/terms/${termId}/fee-removal-preview${feeIds ? `?fee_ids=${feeIds.join(",")}` : ""}`)).fee_removal_preview as Json;
  const remove = (body: Json, token = admin, tenant = A()) => api("POST", "/fee-removals", body, token, tenant);
  const missedPreview = async (termId: string, feeIds: string[]) => (await ok("GET", `/terms/${termId}/missed-fees-preview?fee_ids=${feeIds.join(",")}`)).missed_fees_preview as Json;
  const missedRun = async (termId: string, feeIds: string[]) => (await ok("POST", "/missed-fees-runs", { term_id: termId, fee_ids: feeIds }, 201)).missed_fees_run as Json;
  /** Every change of an invoice's total, of any kind: taking a fee off writes none since migration 212. */
  const changes = (invoiceId: string) => owner<{ kind: string | null }>(`SELECT kind FROM finance_invoice_adjustments WHERE invoice_id = $1`, [invoiceId]);
  const lineExists = async (lineId: string) => (await owner(`SELECT 1 FROM finance_invoice_lines WHERE id = $1`, [lineId])).length === 1;
  const schoolLines = async () => (await owner<{ n: number }>(`SELECT count(*)::int AS n FROM finance_invoice_lines WHERE tenant_id = $1`, [A()]))[0]!.n;
  const stored = async (invoiceId: string) =>
    (await owner<{ lines_minor: string; adjustments_minor: string; total_minor: string; paid_minor: string }>(
      `SELECT lines_minor, adjustments_minor, total_minor, paid_minor FROM finance_invoices WHERE id = $1`,
      [invoiceId],
    ))[0]!;

  type School = Awaited<ReturnType<typeof school>>;
  /** A fresh academic year with two terms (the first is current), a form-4 class, and two fees: School fees and Swimming (both terms). */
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
    const fee = async (name: string, amounts: number[], extra: Json = {}) =>
      (await ok("POST", "/fees", { name: `${name} ${tag}`, applies_to: "all", amounts: amounts.map((a, i) => ({ term_id: t[i], amount_minor: ksh(a) })), ...extra }, 201)).fee.id as string;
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

  it("an optional fee billed to everyone: made optional, taken off for good from the learners who did not choose it, billed again by Add missed fees once one of them chooses it, and next term only to those who chose it", async () => {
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

    // gone for good: not among the invoice's lines, no change of the total about it, nothing left in the database; the totals add up from the lines
    const d = await detail(ib);
    conforms("GET", `${F}/invoices/{invoiceId}`, d);
    expect((d.lines as Json[]).map((l) => l.name)).toEqual([`School fees ${s.tag}`]);
    expect(d.adjustments).toEqual([]);
    expect(d.invoice).toMatchObject({ lines_minor: ksh(12_500), adjustments_minor: 0, total_minor: ksh(12_500) });
    expect([await lineExists(lb), await lineExists(lc)]).toEqual([false, false]);
    expect([await changes(ib), await changes(ic)]).toEqual([[], []]);
    expect(await stored(ib)).toEqual({ lines_minor: String(ksh(12_500)), adjustments_minor: "0", total_minor: String(ksh(12_500)), paid_minor: "0" });
    // the family's own view (parent and learner Fees screens) shows School fees only, and so does the invoice PDF
    const family = await asApp(A(), (tx) => childFees(tx, { tenantId: A(), learnerId: b }));
    expect(family[0]!.lines.map((l) => l.name)).toEqual([`School fees ${s.tag}`]);
    expect(family[0]!).toMatchObject({ total_minor: ksh(12_500), lines_minor: ksh(12_500), adjustments_minor: 0 });
    expect((await asApp(A(), (tx) => childFees(tx, { tenantId: A(), learnerId: a })))[0]!.lines).toHaveLength(2);
    const { data } = await asApp(A(), (tx) => buildInvoicePdfForTenant(tx, { tenantId: A(), invoiceId: ib }));
    const pdf = invoicePdfLines(data).join("\n");
    expect(pdf).toContain(`School fees ${s.tag}`);
    expect(pdf).not.toContain("Swimming");
    expect(pdf).not.toMatch(/taken off/i);

    // one audit event: who took which fee off how many invoices; no amount and no reason in it
    const events = await owner<{ detail: Json }>(`SELECT detail FROM security_audit_events WHERE tenant_id = $1 AND event_type = 'finance.term.fees_removed' AND detail->>'termId' = $2`, [A(), s.t[0]]);
    expect(events).toHaveLength(1);
    expect(events[0]!.detail).toMatchObject({ feeIds: [s.swim], invoicesChanged: 2, linesRemoved: 2, paidInvoicesChanged: 0, skipped: 0 });
    expect(events[0]!.detail).not.toHaveProperty("totalMinor");
    expect(JSON.stringify(events[0]!.detail)).not.toContain("optional");

    // the preview lists only the line left; a line taken off is not a line of the term any more, so a second run of it is refused
    const after = await preview(s.t[0], [s.swim]);
    expect((after.lines as Json[]).map((l) => [l.learner_id, l.blocked, l.removed_reason])).toEqual([[a, null, null]]);
    expect(after.totals).toEqual({ lines: 1, can_remove: 1, can_remove_minor: ksh(2_000), can_remove_chose: 1, blocked: 0, removed: 0 });
    expect((after.fees as Json[]).find((f) => f.fee_id === s.swim)).toMatchObject({ lines: 1, removed: 0, chose: 1, total_minor: ksh(2_000) });
    const again = await remove({ term_id: s.t[0], line_ids: [lb], reason: "Swimming is optional" });
    expect(again.statusCode, again.body).toBe(400);
    expect(await total(ib)).toBe(ksh(12_500));

    // what the term billed per fee counts only the line left
    const report = (await ok("GET", `/reports/fee-structure?term_id=${s.t[0]}`)).fee_structure_report as Json;
    expect((report.by_fee as Json[]).find((f) => f.fee_id === s.swim)).toMatchObject({ learners: 1, total_minor: ksh(2_000) });
    expect(report.total_minor).toBe(ksh(12_500) * 3 + ksh(2_000));

    // billed again: c takes Swimming after all. Add missed fees offers it to c only (b did not choose it) and puts it on c's invoice
    await ok("PUT", `/fees/${s.swim}/choices`, { add: [c] });
    const missed = await missedPreview(s.t[0], [s.swim]);
    expect(missed).toMatchObject({ invoices: 1, lines: 1, total_minor: ksh(2_000) });
    expect((missed.learners as Json[]).map((l) => l.learner_id)).toEqual([c]);
    expect(await missedRun(s.t[0], [s.swim])).toMatchObject({ invoices_changed: 1, lines_added: 1, total_minor: ksh(2_000) });
    expect([await total(ia), await total(ib), await total(ic)]).toEqual([FEES, ksh(12_500), FEES]);
    expect(await lineNames(ic)).toEqual([`School fees ${s.tag}`, `Swimming ${s.tag}`]);
    expect(await changes(ic)).toEqual([]);

    // Term 2: billed with Swimming optional, so only the learners who chose it pay it
    await bill(s.t[1]);
    expect([await total(await invoiceOf(s.t[1], a)), await total(await invoiceOf(s.t[1], b)), await total(await invoiceOf(s.t[1], c))]).toEqual([FEES, ksh(12_500), FEES]);
  });

  it("a fee every learner pays, taken off one, counts as never billed: Add missed fees offers it again, and a yearly fee is billed again next term", async () => {
    const s = await school();
    const diary = await s.fee("Diary", [500, 500], { frequency: "year" });
    const [a, b] = [await learner(s, "a"), await learner(s, "b")];
    await bill(s.t[0]);
    const [ia, ib] = [await invoiceOf(s.t[0], a), await invoiceOf(s.t[0], b)];
    const withDiary = FEES + ksh(500);
    expect([await total(ia), await total(ib)]).toEqual([withDiary, withDiary]);
    // School fees and the diary come off a's invoice (a bursary pupil, say)
    const res = await remove({ term_id: s.t[0], line_ids: [await lineOf(ia, "School fees"), await lineOf(ia, "Diary")], reason: "Bursary" });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().fee_removal).toMatchObject({ invoices_changed: 1, lines_removed: 2, total_minor: ksh(13_000), skipped: [] });
    expect(await lineNames(ia)).toEqual([`Swimming ${s.tag}`]);
    expect(await total(ia)).toBe(ksh(2_000));

    // the office can bill them again: Add missed fees finds both missing on a's invoice, and on nobody else's
    const missed = await missedPreview(s.t[0], [s.tuition, diary]);
    expect(missed).toMatchObject({ invoices: 1, lines: 2, total_minor: ksh(13_000) });
    expect((missed.learners as Json[]).map((l) => l.learner_id)).toEqual([a]);

    // left as they are, Term 2 bills a the diary again (billed once a year, and a has no diary on any invoice of the year now) and b not
    await bill(s.t[1]);
    expect(await lineNames(await invoiceOf(s.t[1], a))).toEqual([`Diary ${s.tag}`, `School fees ${s.tag}`, `Swimming ${s.tag}`]);
    expect(await lineNames(await invoiceOf(s.t[1], b))).toEqual([`School fees ${s.tag}`, `Swimming ${s.tag}`]);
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
    // the lines left on are still there; the two taken off are gone
    expect(await Promise.all(lines.map(lineExists))).toEqual([true, false, true, false]);
  });

  it("two fees off one invoice in one run; a line on an invoice voided meanwhile is left", async () => {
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
    expect(await lineNames(ia)).toEqual([`School fees ${s.tag}`]);
    expect(await changes(ia)).toEqual([]);
    // the voided invoice is final: its lines are all still there
    expect(await lineExists(lines[2]!)).toBe(true);
    expect((await owner<{ n: number }>(`SELECT count(*)::int AS n FROM finance_invoice_lines WHERE invoice_id = $1`, [ib]))[0]!.n).toBe(3);
  });

  it("a discount is a share of the fees left on the invoice, and the invoice PDF does not mention the fee taken off", async () => {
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
    expect(text).not.toContain(`Swimming ${s.tag}`);
    expect(text).not.toMatch(/taken off/i);
    expect(text).toMatch(/\* Discount, 10% of fees \(Sibling discount\): -.*1,250/);
  });

  it("refusals: a short reason, no lines, a line that is not a fee line of this term, another school's fees; nothing is changed", async () => {
    const s = await school();
    const a = await learner(s, "a");
    await bill(s.t[0]);
    await bill(s.t[1]);
    const line = await lineOf(await invoiceOf(s.t[0], a), "Swimming");
    const term2Line = await lineOf(await invoiceOf(s.t[1], a), "Swimming");
    const before = await schoolLines();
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
    expect(await schoolLines()).toBe(before);
    expect([await lineExists(line), await lineExists(term2Line)]).toEqual([true, true]);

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
      expect(await lineExists(line)).toBe(true);
      expect((await remove(body)).statusCode).toBe(201);
      expect(await lineExists(line)).toBe(false);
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
      expect(await lineExists(line)).toBe(true);
      // and in the database, as the application inside school B, the line is out of reach
      const res = await asApp(ids.tenantB, (tx) => tx.query(`DELETE FROM finance_invoice_lines WHERE id = $1`, [line]), ids.teacherB);
      expect(res.rowCount).toBe(0);
      expect(await lineExists(line)).toBe(true);
      expect(await total(inv)).toBe(FEES);
    });

    it("the database deletes a line only from a live invoice and never below what is paid or charged, checked line by line within one statement", async () => {
      const s = await school();
      await s.fee("Trip", [1_000]);
      const [a, b, c] = [await learner(s, "a"), await learner(s, "b"), await learner(s, "c")];
      await bill(s.t[0]);
      const [ia, ib, ic] = [await invoiceOf(s.t[0], a), await invoiceOf(s.t[0], b), await invoiceOf(s.t[0], c)];
      const withTrip = FEES + ksh(1_000); // 15,500
      const run = (sql: string, params: unknown[]) => asApp(A(), (tx) => tx.query(sql, params));
      const del = (lineIds: string[]) => run(`DELETE FROM finance_invoice_lines WHERE id = ANY($1::uuid[])`, [lineIds]);

      // a line deleted by the application: the invoice's totals follow at once
      expect((await del([await lineOf(ia, "Swimming")])).rowCount).toBe(1);
      expect(await stored(ia)).toEqual({ lines_minor: String(ksh(13_500)), adjustments_minor: "0", total_minor: String(ksh(13_500)), paid_minor: "0" });

      // 13,000 paid of 15,500: Swimming alone (13,500 left) or the Trip alone (14,500) may come off, both together (12,500) may not, even in
      // one statement, and then neither comes off
      await ok("POST", "/payments", { invoice_id: ib, amount_minor: ksh(13_000), method: "cash" }, 201);
      const [swimB, tripB] = [await lineOf(ib, "Swimming"), await lineOf(ib, "Trip")];
      await expect(del([swimB, tripB])).rejects.toMatchObject({ code: "23514" });
      expect([await lineExists(swimB), await lineExists(tripB), await total(ib)]).toEqual([true, true, withTrip]);
      await expect(del([await lineOf(ib, "School fees")])).rejects.toMatchObject({ code: "23514" }); // 3,000 left against 13,000 paid
      expect((await del([swimB])).rowCount).toBe(1);
      expect(await total(ib)).toBe(ksh(13_500));
      await expect(del([tripB])).rejects.toMatchObject({ code: "23514" }); // 12,500 < 13,000

      // a live charge is a floor too: an invoice never comes to less than its charges
      await ok("POST", `/invoices/${ic}/charges`, { amount_minor: ksh(15_000), reason: "Lost library books" }); // 30,500
      await ok("POST", `/invoices/${ic}/adjustments`, { expected_total_minor: withTrip + ksh(15_000), new_total_minor: ksh(16_000), reason: "Bursary" });
      await expect(del([await lineOf(ic, "Swimming")])).rejects.toMatchObject({ code: "23514" }); // 14,000 < 15,000 charged
      expect((await del([await lineOf(ic, "Trip")])).rowCount).toBe(1); // 15,000: exactly the charges
      expect(await total(ic)).toBe(ksh(15_000));

      // a voided invoice is final
      const d = await learner(s, "d");
      await bill(s.t[0]); // bills only d: the others have the term's invoice
      const id = await invoiceOf(s.t[0], d);
      await ok("POST", `/invoices/${id}/void`, { reason: "Billed in error" });
      await expect(del([await lineOf(id, "Swimming")])).rejects.toMatchObject({ code: "23514" });

      // the application can no longer take a fee off the old way (a change of the total naming the line); only the owner can write one
      const e = await learner(s, "e");
      await bill(s.t[0]);
      const ie = await invoiceOf(s.t[0], e);
      const swimE = await lineOf(ie, "Swimming");
      const oldWay = `INSERT INTO finance_invoice_adjustments (tenant_id, invoice_id, from_total_minor, to_total_minor, delta_minor, reason, created_by, kind, removed_line_id)
                      VALUES ($1, $2, $3, $4, $5, 'The old way', $6, 'fee_removed', $7)`;
      const oldWayParams = [A(), ie, withTrip, withTrip - ksh(2_000), -ksh(2_000), ids.adminA, swimE];
      await expect(run(oldWay, oldWayParams)).rejects.toMatchObject({ code: "23514" });
      expect(await total(ie)).toBe(withTrip);
      // a line such a change still names (a fee taken off the old way, before migration 212) cannot be deleted: the run leaves it
      await owner(oldWay, oldWayParams);
      await expect(del([swimE])).rejects.toMatchObject({ code: "23503" });
      const res = await remove({ term_id: s.t[0], line_ids: [swimE], reason: "Swimming is optional" });
      expect(res.statusCode, res.body).toBe(201);
      expect(res.json().fee_removal).toMatchObject({ lines_removed: 0, skipped: [expect.objectContaining({ line_id: swimE, why: "removed" })] });
      expect(await total(ie)).toBe(withTrip - ksh(2_000));

      // the application still can neither change nor delete a change of the total, nor rename a line
      await expect(run(`DELETE FROM finance_invoice_adjustments WHERE invoice_id = $1`, [ie])).rejects.toMatchObject({ code: "42501" });
      await expect(run(`UPDATE finance_invoice_adjustments SET removed_line_id = NULL WHERE invoice_id = $1`, [ie])).rejects.toMatchObject({ code: "42501" });
      await expect(run(`UPDATE finance_invoice_lines SET name = 'x' WHERE invoice_id = $1`, [ie])).rejects.toMatchObject({ code: "42501" });
    });
  });
});
