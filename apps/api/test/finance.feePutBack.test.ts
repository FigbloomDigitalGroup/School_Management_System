import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Tx } from "../src/db/sql.js";
import { withSystemTenantTransaction } from "../src/db/systemTenantTransaction.js";
import { hashPassword } from "../src/modules/identity/password.js";
import { billTerm } from "../src/modules/finance/invoices.js";
import { buildInvoicePdfForTenant, invoicePdfLines } from "../src/modules/finance/invoicePdf.js";
import { childFees } from "../src/modules/family/fees.js";
import { createTestApp, type FixtureIds } from "./support.js";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";

/**
 * "Put a fee back" (migration 210): a fee taken off a term's invoices the old way (migration 205) goes back on, in one run, as one more
 * change of the total per line (`kind = 'fee_restored'`, naming the removal it reverses). The school's case here: Swimming was taken off
 * learners who had not chosen it, and then the school decided it is billed to them after all.
 *
 * Since migration 212 "Take a fee off" deletes the line instead (the owner's decision of 24 December 2026), so the API writes no more
 * removals and the web app no longer offers Put a fee back: the fee is billed again with Add missed fees. Migration 212 removed the
 * removals on live invoices; an invoice voided before it may still have some. The endpoint and the database rules stay, so these tests
 * write the old removals themselves (`remove` below), as the application role, the way the API wrote them.
 */

type Json = Record<string, any>;
const PASSWORD = "correct-horse-battery";
const ksh = (n: number) => n * 100;
const FEES = ksh(14_500); // School fees 12,500 + Swimming 2,000
const F = "/v1/tenants/{tenantId}/finance";

describe("put a fee back on a term's invoices", () => {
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
  /**
   * Takes fee lines off the old way (before migration 212): per invoice, one change of the total per line, each from the total the one
   * before left. Written as the table's owner, in one transaction: since migration 212 the application role may not write one.
   */
  const remove = async (termId: string, lineIds: string[], reason = "Swimming is optional") => {
    const rows = await owner<{ id: string; invoice_id: string; amount_minor: string; total_minor: string }>(
      `SELECT l.id, l.invoice_id, l.amount_minor, i.total_minor FROM finance_invoice_lines l JOIN finance_invoices i ON i.id = l.invoice_id
        WHERE l.id = ANY($1::uuid[]) AND i.term_id = $2 AND i.voided_at IS NULL ORDER BY l.invoice_id, l.category_order, lower(l.name), l.id`,
      [lineIds, termId],
    );
    expect(rows).toHaveLength(new Set(lineIds).size);
    const running = new Map<string, number>();
    let removed = 0;
    const client = await ctx.pool.connect();
    try {
      await client.query("BEGIN");
      for (const r of rows) {
        const from = running.get(r.invoice_id) ?? Number(r.total_minor);
        const amount = Number(r.amount_minor);
        await client.query(
          `INSERT INTO finance_invoice_adjustments (tenant_id, invoice_id, from_total_minor, to_total_minor, delta_minor, reason, created_by, kind, removed_line_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'fee_removed', $8)`,
          [A(), r.invoice_id, from, from - amount, -amount, reason, ids.adminA, r.id],
        );
        running.set(r.invoice_id, from - amount);
        removed += amount;
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
    return { invoices_changed: running.size, lines_removed: rows.length, total_minor: removed } as Json;
  };
  const restore = (body: Json, token = admin, tenant = A()) => api("POST", "/fee-restorations", body, token, tenant);
  const changes = (invoiceId: string) =>
    owner<{ id: string; delta_minor: string; kind: string | null; removed_line_id: string | null; restores_adjustment_id: string | null }>(
      `SELECT id, delta_minor, kind, removed_line_id, restores_adjustment_id FROM finance_invoice_adjustments WHERE invoice_id = $1 ORDER BY created_at, id`,
      [invoiceId],
    );
  const allPutBacks = async () => (await owner<{ n: number }>(`SELECT count(*)::int AS n FROM finance_invoice_adjustments WHERE tenant_id = $1 AND kind = 'fee_restored'`, [A()]))[0]!.n;

  type School = Awaited<ReturnType<typeof school>>;
  /** A fresh academic year with two terms (the first is current), a form-4 class, and two fees: School fees and Swimming (both terms). */
  async function school() {
    seq++;
    const tag = `${seq}${randomUUID().slice(0, 4)}`;
    const year = (await owner<{ id: string }>(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, $2, '2020-01-01', '2035-12-31') RETURNING id`, [A(), `PB${tag}`]))[0]!.id;
    const t: string[] = [];
    for (let i = 1; i <= 2; i++) {
      t.push((await owner<{ id: string }>(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, $3, $4, '2020-01-01', '2035-12-31') RETURNING id`, [A(), year, i, `PB${tag} T${i}`]))[0]!.id);
    }
    const form4 = (await owner<{ id: string }>(`INSERT INTO classes (tenant_id, academic_year_id, name, form_level) VALUES ($1, $2, $3, 4) RETURNING id`, [A(), year, `PB${tag} G4`]))[0]!.id;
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
    const email = `pb-admin-b-${randomUUID().slice(0, 6)}@example.com`;
    const uid = (await owner<{ id: string }>(`INSERT INTO users (email, password_hash, full_name, status) VALUES ($1, $2, 'PB Admin B', 'active') RETURNING id`, [email, await hashPassword(PASSWORD)]))[0]!.id;
    await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'school_admin', 'AD-7782')`, [uid, ids.tenantB]);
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

  it("a fee taken off goes back on: the total, the invoice, the family's view, the reports and the PDF bill it again; once only; and it may come off again", async () => {
    const s = await school();
    const [a, b, c] = [await learner(s, "a"), await learner(s, "b"), await learner(s, "c")];
    await bill(s.t[0]);
    const [ia, ib, ic] = [await invoiceOf(s.t[0], a), await invoiceOf(s.t[0], b), await invoiceOf(s.t[0], c)];
    const [la, lb, lc] = [await lineOf(ia, "Swimming"), await lineOf(ib, "Swimming"), await lineOf(ic, "Swimming")];
    await remove(s.t[0], [lb, lc]);
    expect([await total(ib), await total(ic)]).toEqual([ksh(12_500), ksh(12_500)]);
    const removalB = (await changes(ib))[0]!.id;

    // the school changes its mind for b: Swimming goes back on b's invoice
    const res = await restore({ term_id: s.t[0], line_ids: [lb], reason: "Swimming is billed after all" });
    expect(res.statusCode, res.body).toBe(201);
    conforms("POST", `${F}/fee-restorations`, res.json(), 201);
    expect(res.json().fee_restoration).toEqual({ invoices_changed: 1, lines_restored: 1, total_minor: ksh(2_000), skipped: [] });
    expect([await total(ia), await total(ib), await total(ic)]).toEqual([FEES, FEES, ksh(12_500)]);

    // the invoice shows both changes, in order: taken off, then put back, naming the removal and its line
    const d = await detail(ib);
    conforms("GET", `${F}/invoices/{invoiceId}`, d);
    expect(d.adjustments).toEqual([
      expect.objectContaining({ id: removalB, kind: "fee_removed", removed_line_id: lb, restores_adjustment_id: null, restored_line_id: null, delta_minor: -ksh(2_000) }),
      expect.objectContaining({
        kind: "fee_restored", removed_line_id: null, restores_adjustment_id: removalB, restored_line_id: lb, delta_minor: ksh(2_000),
        from_total_minor: ksh(12_500), to_total_minor: FEES, reason: "Swimming is billed after all", discount_percent: null,
      }),
    ]);

    // the preview: b's line can be taken off again; c's is still off
    const p = await preview(s.t[0], [s.swim]);
    expect((p.lines as Json[]).map((l) => [l.learner_id, l.blocked, l.removed_reason])).toEqual([[a, null, null], [b, null, null], [c, "removed", "Swimming is optional"]]);
    expect(p.totals).toMatchObject({ lines: 3, can_remove: 2, removed: 1 });
    expect((p.fees as Json[]).find((f) => f.fee_id === s.swim)).toMatchObject({ lines: 3, removed: 1, total_minor: ksh(4_000) });

    // the family's Fees screen lists it again; the report of what the term billed counts it again
    const family = await asApp(A(), (tx) => childFees(tx, { tenantId: A(), learnerId: b }));
    expect(family[0]!.lines.map((l) => l.name).sort()).toEqual([`School fees ${s.tag}`, `Swimming ${s.tag}`]);
    expect(family[0]!).toMatchObject({ total_minor: FEES, adjustments_minor: 0 });
    const report = (await ok("GET", `/reports/fee-structure?term_id=${s.t[0]}`)).fee_structure_report as Json;
    expect((report.by_fee as Json[]).find((f) => f.fee_id === s.swim)).toMatchObject({ learners: 2, total_minor: ksh(4_000) });

    // the PDF: b's Swimming is no longer marked taken off; the changes say what happened
    const text = invoicePdfLines((await asApp(A(), (tx) => buildInvoicePdfForTenant(tx, { tenantId: A(), invoiceId: ib }))).data).join("\n");
    expect(text).toMatch(new RegExp(`- Swimming ${s.tag}: [^\\n]*2,000`));
    expect(text).not.toContain("(taken off)");
    expect(text).toMatch(new RegExp(`\\* Taken off: Swimming ${s.tag} \\(Swimming is optional\\): -.*2,000`));
    expect(text).toMatch(new RegExp(`\\* Put back: Swimming ${s.tag} \\(Swimming is billed after all\\): \\+.*2,000`));

    // one audit event, the reason not copied into it
    const events = await owner<{ detail: Json }>(`SELECT detail FROM security_audit_events WHERE tenant_id = $1 AND event_type = 'finance.term.fees_restored' AND detail->>'termId' = $2`, [A(), s.t[0]]);
    expect(events).toHaveLength(1);
    expect(events[0]!.detail).toMatchObject({ feeIds: [s.swim], invoicesChanged: 1, linesRestored: 1, totalMinor: ksh(2_000), skipped: 0 });
    expect(JSON.stringify(events[0]!.detail)).not.toContain("after all");

    // a second run puts nothing back twice, and a line never taken off is left too
    const again = await restore({ term_id: s.t[0], line_ids: [lb, la], reason: "Swimming is billed after all" });
    expect(again.statusCode, again.body).toBe(201);
    expect(again.json().fee_restoration).toMatchObject({ invoices_changed: 0, lines_restored: 0, total_minor: 0 });
    expect((again.json().fee_restoration.skipped as Json[]).map((x) => [x.line_id, x.why, x.amount_minor]).sort()).toEqual([[la, "not_removed", ksh(2_000)], [lb, "not_removed", ksh(2_000)]].sort());
    expect(await changes(ib)).toHaveLength(2);
    expect(await total(ib)).toBe(FEES);

    // it may come off again, and go back on again
    expect(await remove(s.t[0], [lb], "Left the swimming club")).toMatchObject({ lines_removed: 1 });
    expect(await total(ib)).toBe(ksh(12_500));
    expect((await preview(s.t[0], [s.swim])).lines.find((l: Json) => l.learner_id === b)).toMatchObject({ blocked: "removed", removed_reason: "Left the swimming club" });
    expect((await restore({ term_id: s.t[0], line_ids: [lb], reason: "Rejoined the club" })).statusCode).toBe(201);
    expect(await total(ib)).toBe(FEES);
    expect((await changes(ib)).map((x) => [x.kind, Number(x.delta_minor)])).toEqual([["fee_removed", -ksh(2_000)], ["fee_restored", ksh(2_000)], ["fee_removed", -ksh(2_000)], ["fee_restored", ksh(2_000)]]);
  });

  it("since migration 212 a fee taken off with Take a fee off is deleted: Put a fee back finds nothing to put back, and Add missed fees bills it again", async () => {
    const s = await school();
    const a = await learner(s, "a");
    await bill(s.t[0]);
    const ia = await invoiceOf(s.t[0], a);
    const line = await lineOf(ia, "Swimming");
    const off = await api("POST", "/fee-removals", { term_id: s.t[0], line_ids: [line], reason: "Swimming is optional" });
    expect(off.statusCode, off.body).toBe(201);
    expect(off.json().fee_removal).toMatchObject({ invoices_changed: 1, lines_removed: 1, total_minor: ksh(2_000) });
    expect(await total(ia)).toBe(ksh(12_500));
    expect(await changes(ia)).toEqual([]);

    const before = await allPutBacks();
    const back = await restore({ term_id: s.t[0], line_ids: [line], reason: "Billed after all" });
    expect(back.statusCode, back.body).toBe(400); // the line is gone
    expect(await allPutBacks()).toBe(before);
    expect(await total(ia)).toBe(ksh(12_500));

    expect((await ok("POST", "/missed-fees-runs", { term_id: s.t[0], fee_ids: [s.swim] }, 201)).missed_fees_run).toMatchObject({ invoices_changed: 1, lines_added: 1, total_minor: ksh(2_000) });
    expect(await total(ia)).toBe(FEES);
    expect(await changes(ia)).toEqual([]);
  });

  it("two fees back on one invoice in one run, in order; a paid invoice takes them back (its balance goes up); a voided invoice is left", async () => {
    const s = await school();
    await s.fee("Trip", [1_000]);
    const [a, b] = [await learner(s, "a"), await learner(s, "b")];
    await bill(s.t[0]);
    const [ia, ib] = [await invoiceOf(s.t[0], a), await invoiceOf(s.t[0], b)];
    const withTrip = FEES + ksh(1_000);
    const lines = [await lineOf(ia, "Trip"), await lineOf(ia, "Swimming"), await lineOf(ib, "Swimming")];
    await remove(s.t[0], lines, "Billed by mistake");
    expect(await total(ia)).toBe(ksh(12_500));
    await ok("POST", "/payments", { invoice_id: ia, amount_minor: ksh(12_500), method: "cash" }, 201);
    expect(((await detail(ia)).invoice as Json).status).toBe("paid");
    await ok("POST", `/invoices/${ib}/void`, { reason: "Left the school" });

    const res = await restore({ term_id: s.t[0], line_ids: lines, reason: "Billed after all" });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().fee_restoration).toMatchObject({ invoices_changed: 1, lines_restored: 2, total_minor: ksh(3_000), skipped: [expect.objectContaining({ invoice_id: ib, learner_id: b, why: "voided" })] });
    const inv = (await detail(ia)).invoice as Json;
    expect(inv).toMatchObject({ total_minor: withTrip, paid_minor: ksh(12_500), balance_minor: ksh(3_000), status: "part_paid" });
    // one change per line, each from the total the one before left; the invoice lists them as that chain (lowest "from" first)
    const adj = ((await detail(ia)).adjustments as Json[]).filter((x) => x.kind === "fee_restored");
    expect(adj.map((x) => [x.from_total_minor, x.to_total_minor])).toEqual([
      [ksh(12_500), ksh(12_500) + (adj[0]!.delta_minor as number)],
      [ksh(12_500) + (adj[0]!.delta_minor as number), withTrip],
    ]);
  });

  it("a discount given while a fee was off keeps its shillings; the fees a new discount is a share of include the fee put back", async () => {
    const s = await school();
    const a = await learner(s, "a");
    await bill(s.t[0]);
    const ia = await invoiceOf(s.t[0], a);
    const line = await lineOf(ia, "Swimming");
    await remove(s.t[0], [line]);
    expect((await api("POST", `/invoices/${ia}/discounts`, { expected_total_minor: ksh(12_500), percent: 10, reason: "Sibling discount" })).statusCode).toBe(200);
    expect(await total(ia)).toBe(ksh(11_250)); // 10% of 12,500
    expect((await restore({ term_id: s.t[0], line_ids: [line], reason: "Billed after all" })).statusCode).toBe(201);
    expect(await total(ia)).toBe(FEES - ksh(1_250)); // the discount keeps its 1,250
    // the discount report's fees now include Swimming again
    const report = (await ok("GET", `/reports/discounts?term_id=${s.t[0]}`)).discount_report as Json;
    expect((report.discounts as Json[]).map((x) => [x.fees_minor, x.discount_minor])).toEqual([[FEES, ksh(1_250)]]);
    // a second discount is worked out on 14,500, and all of them together can come to the 14,500
    const second = await api("POST", `/invoices/${ia}/discounts`, { expected_total_minor: FEES - ksh(1_250), percent: 10, reason: "Staff child" });
    expect(second.statusCode, second.body).toBe(200);
    expect(await total(ia)).toBe(FEES - ksh(1_250) - ksh(1_450));
  });

  it("two runs at the same moment put a line back once", async () => {
    const s = await school();
    const a = await learner(s, "a");
    await bill(s.t[0]);
    const ia = await invoiceOf(s.t[0], a);
    const line = await lineOf(ia, "Swimming");
    await remove(s.t[0], [line]);
    const body = { term_id: s.t[0], line_ids: [line], reason: "Billed after all" };
    const [r1, r2] = await Promise.all([restore(body), restore(body)]);
    expect([r1.statusCode, r2.statusCode]).toEqual([201, 201]);
    expect([r1.json().fee_restoration.lines_restored, r2.json().fee_restoration.lines_restored].sort()).toEqual([0, 1]);
    expect(await total(ia)).toBe(FEES);
  });

  it("a fee put back can have its amount edited again (migration 209) and comes off again at its new amount; while it is off it cannot change", async () => {
    const s = await school();
    const a = await learner(s, "a");
    await bill(s.t[0]);
    const ia = await invoiceOf(s.t[0], a);
    const line = await lineOf(ia, "Swimming");
    const edit = (expected: number, amount: number) => api("POST", `/invoices/${ia}/lines/${line}/amount`, { expected_amount_minor: expected, amount_minor: amount });
    const directEdit = (amount: number) => asApp(A(), (tx) => tx.query(`UPDATE finance_invoice_lines SET amount_minor = $2 WHERE id = $1`, [line, amount]));

    // taken off now: neither the API nor the database lets its amount change
    await remove(s.t[0], [line]);
    const off = await edit(ksh(2_000), ksh(1_500));
    expect(off.statusCode, off.body).toBe(409);
    expect(off.body).toMatch(/taken off/);
    await expect(directEdit(ksh(1_500))).rejects.toMatchObject({ code: "23514" });
    expect(await total(ia)).toBe(ksh(12_500));

    // put back, it is a fee like any other again
    expect((await restore({ term_id: s.t[0], line_ids: [line], reason: "Billed after all" })).statusCode).toBe(201);
    const res = await edit(ksh(2_000), ksh(1_500));
    expect(res.statusCode, res.body).toBe(200);
    expect(await total(ia)).toBe(ksh(14_000));
    await directEdit(ksh(1_800));
    expect(await total(ia)).toBe(ksh(14_300));

    // taken off again, exactly its new amount comes off; put back, exactly that goes back on
    expect(await remove(s.t[0], [line], "Left the swimming club")).toMatchObject({ lines_removed: 1, total_minor: ksh(1_800) });
    expect(await total(ia)).toBe(ksh(12_500));
    await expect(directEdit(ksh(1_000))).rejects.toMatchObject({ code: "23514" });
    expect((await edit(ksh(1_800), ksh(1_000))).statusCode).toBe(409);
    expect((await restore({ term_id: s.t[0], line_ids: [line], reason: "Rejoined the club" })).statusCode).toBe(201);
    expect(await total(ia)).toBe(ksh(14_300));
    expect((await changes(ia)).map((x) => [x.kind, Number(x.delta_minor)])).toEqual([
      ["fee_removed", -ksh(2_000)], ["fee_restored", ksh(2_000)], ["fee_removed", -ksh(1_800)], ["fee_restored", ksh(1_800)],
    ]);
  });

  it("refusals: a short reason, no lines, a line that is not a fee line of this term, an unknown term; nothing is written", async () => {
    const s = await school();
    const a = await learner(s, "a");
    await bill(s.t[0]);
    await bill(s.t[1]);
    const line = await lineOf(await invoiceOf(s.t[0], a), "Swimming");
    const term2Line = await lineOf(await invoiceOf(s.t[1], a), "Swimming");
    await remove(s.t[0], [line]);
    const before = await allPutBacks();
    const refused = async (body: Json, status = 400) => {
      const res = await restore(body);
      expect(res.statusCode, res.body).toBe(status);
    };
    await refused({ term_id: s.t[0], line_ids: [line], reason: "ab" });
    await refused({ term_id: s.t[0], line_ids: [], reason: "Billed after all" });
    await refused({ term_id: s.t[0], line_ids: [randomUUID()], reason: "Billed after all" });
    await refused({ term_id: s.t[0], line_ids: [line, term2Line], reason: "Billed after all" }); // a Term 2 line in a Term 1 run
    await refused({ term_id: s.t[0], line_ids: [line], reason: "Billed after all", extra: 1 });
    await refused({ term_id: s.t[0], reason: "Billed after all" });
    await refused({ term_id: randomUUID(), line_ids: [line], reason: "Billed after all" }, 404);
    expect(await allPutBacks()).toBe(before);
  });

  describe("permissions, tenant isolation and database guards", () => {
    it("only a school administrator puts a fee back; the bursar (the Fees area) cannot; a teacher neither", async () => {
      const s = await school();
      const a = await learner(s, "a");
      await bill(s.t[0]);
      const inv = await invoiceOf(s.t[0], a);
      const line = await lineOf(inv, "Swimming");
      await remove(s.t[0], [line]);
      const body = { term_id: s.t[0], line_ids: [line], reason: "Billed after all" };
      expect((await restore(body, teacher)).statusCode).toBe(403);
      expect((await restore(body, "not-a-token")).statusCode).toBe(401);
      await owner(`INSERT INTO staff_area_grants (tenant_id, user_id, area) VALUES ($1, $2, 'fees') ON CONFLICT DO NOTHING`, [A(), ids.teacherA]);
      try {
        expect((await restore(body, teacher)).statusCode).toBe(403);
      } finally {
        await owner(`DELETE FROM staff_area_grants WHERE user_id = $1 AND area = 'fees'`, [ids.teacherA]);
      }
      expect(await total(inv)).toBe(ksh(12_500));
      expect((await restore(body)).statusCode).toBe(201);
    });

    it("a second school cannot put back the first school's fees", async () => {
      const s = await school();
      const a = await learner(s, "a");
      await bill(s.t[0]);
      const inv = await invoiceOf(s.t[0], a);
      const line = await lineOf(inv, "Swimming");
      await remove(s.t[0], [line]);
      const body = { term_id: s.t[0], line_ids: [line], reason: "From school B" };
      expect((await restore(body, adminB, ids.tenantB)).statusCode).toBe(404); // the term is not school B's
      expect((await restore(body, adminB, A())).statusCode).toBe(403);
      expect(await total(inv)).toBe(ksh(12_500));
    });

    it("the database puts back exactly what a removal of this invoice took off, at most once; a line comes off once at a time; the record is unchangeable", async () => {
      const s = await school();
      const [a, b] = [await learner(s, "a"), await learner(s, "b")];
      await bill(s.t[0]);
      const [ia, ib] = [await invoiceOf(s.t[0], a), await invoiceOf(s.t[0], b)];
      const [line, otherLine] = [await lineOf(ia, "Swimming"), await lineOf(ib, "Swimming")];
      await remove(s.t[0], [line, otherLine]);
      const removal = (await changes(ia))[0]!.id;
      const otherRemoval = (await changes(ib))[0]!.id;
      const insert = (from: number, delta: number, kind: string | null, restores: string | null, removedLine: string | null = null) =>
        asApp(A(), (tx) =>
          tx.query(
            `INSERT INTO finance_invoice_adjustments (tenant_id, invoice_id, from_total_minor, to_total_minor, delta_minor, reason, created_by, kind, restores_adjustment_id, removed_line_id)
             VALUES ($1, $2, $3, $4, $5, 'Guard test', $6, $7, $8, $9)`,
            [A(), ia, from, from + delta, delta, ids.adminA, kind, restores, removedLine],
          ));
      const now = ksh(12_500);
      await expect(insert(now, ksh(1_000), "fee_restored", removal)).rejects.toMatchObject({ code: "23514" }); // not what came off
      await expect(insert(now, ksh(2_000), null, removal)).rejects.toMatchObject({ code: "23514" }); // a removal named on a plain change
      await expect(insert(now, ksh(2_000), "fee_restored", null)).rejects.toMatchObject({ code: "23514" }); // a put-back naming nothing
      await expect(insert(now, ksh(2_000), "fee_restored", otherRemoval)).rejects.toMatchObject({ code: "23514" }); // another invoice's removal
      await expect(insert(now, -ksh(2_000), "fee_restored", removal)).rejects.toMatchObject({ code: "23514" }); // lowering the total
      await expect(insert(now, ksh(2_000), "fee_restored", randomUUID())).rejects.toMatchObject({ code: "23514" }); // no such removal
      await expect(insert(now, ksh(2_000), "fee_restored", removal, line)).rejects.toMatchObject({ code: "23514" }); // a put-back naming a line to take off
      // a plain change of the total is not a removal a put-back can reverse
      await ok("POST", `/invoices/${ia}/adjustments`, { expected_total_minor: now, new_total_minor: ksh(12_000), reason: "Bursary" });
      const bursary = (await changes(ia)).find((x) => x.kind === null)!.id;
      await expect(insert(ksh(12_000), ksh(500), "fee_restored", bursary)).rejects.toMatchObject({ code: "23514" });
      // the removal of a line taken off now is refused, with the code the old unique index gave
      await expect(insert(ksh(12_000), -ksh(2_000), "fee_removed", null, line)).rejects.toMatchObject({ code: "23505" });

      await insert(ksh(12_000), ksh(2_000), "fee_restored", removal);
      expect(await total(ia)).toBe(ksh(14_000));
      await expect(insert(ksh(14_000), ksh(2_000), "fee_restored", removal)).rejects.toMatchObject({ code: "23505" }); // the same removal twice
      // once put back, the line may come off again (once): the old way only by the table's owner since migration 212 (the application deletes
      // the line instead)
      await expect(insert(ksh(14_000), -ksh(2_000), "fee_removed", null, line)).rejects.toMatchObject({ code: "23514" });
      await owner(
        `INSERT INTO finance_invoice_adjustments (tenant_id, invoice_id, from_total_minor, to_total_minor, delta_minor, reason, created_by, kind, removed_line_id)
         VALUES ($1, $2, $3, $4, $5, 'Guard test', $6, 'fee_removed', $7)`,
        [A(), ia, ksh(14_000), ksh(12_000), -ksh(2_000), ids.adminA, line],
      );
      await expect(insert(ksh(12_000), -ksh(2_000), "fee_removed", null, line)).rejects.toMatchObject({ code: "23505" });
      expect(await total(ia)).toBe(ksh(12_000));
      await expect(asApp(A(), (tx) => tx.query(`UPDATE finance_invoice_adjustments SET restores_adjustment_id = NULL WHERE invoice_id = $1`, [ia]))).rejects.toMatchObject({ code: "42501" });
      await expect(asApp(A(), (tx) => tx.query(`DELETE FROM finance_invoice_adjustments WHERE invoice_id = $1 AND kind = 'fee_restored'`, [ia]))).rejects.toMatchObject({ code: "42501" });
    });
  });
});
