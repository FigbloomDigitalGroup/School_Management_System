import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Tx } from "../src/db/sql.js";
import { withSystemTenantTransaction } from "../src/db/systemTenantTransaction.js";
import { billTerm } from "../src/modules/finance/invoices.js";
import { feeApplies, toMinor, type FeeScope } from "../src/modules/finance/money.js";
import { createTestApp, type FixtureIds } from "./support.js";

/**
 * Billing a term (POST /finance/billing-runs, module finance/invoices.ts billTerm). The run used to write one invoice and then one
 * line per fee item with a round trip each (47 s for 1,200 learners); it now writes a batch of invoices and their lines per
 * statement. These tests pin that the result did not change: every case the one-by-one loop handled, run across several batches
 * (the module's test-only `batchSize`), checked against an independent model and against the old loop itself (`legacyBillTerm`,
 * copied from before the change), plus atomicity, concurrency and tenant scope.
 */

type Json = Record<string, any>;
type Run = { billing_run_id: string; created: number; already_billed: number; nothing_to_bill: number; total_minor: number };
type Item = { id: string; name: string; amount_minor: string; applies_to: FeeScope; form_level: number | null };
const PASSWORD = "correct-horse-battery";

/** The loop billTerm ran before it was batched, unchanged apart from taking the items and learners as arguments. */
async function legacyBillTerm(tx: Tx, input: { tenantId: string; actorUserId: string; term_id: string; due_on: string }): Promise<Run> {
  const term = await tx.query<{ academic_year_id: string }>(`SELECT academic_year_id FROM academic_terms WHERE tenant_id = $1 AND id = $2`, [input.tenantId, input.term_id]);
  const items = await tx.query<Item>(
    `SELECT id, name, amount_minor, applies_to, form_level FROM finance_fee_items WHERE tenant_id = $1 AND term_id = $2 AND active ORDER BY lower(name), id`,
    [input.tenantId, input.term_id],
  );
  const learners = await tx.query<{ id: string; boarding: boolean; form_level: number | null; billed: boolean }>(
    `SELECT l.id, l.boarding,
            (SELECT c.form_level FROM class_memberships cm JOIN classes c ON c.tenant_id = cm.tenant_id AND c.id = cm.class_id
              WHERE cm.tenant_id = l.tenant_id AND cm.learner_id = l.id AND cm.active AND cm.academic_year_id = $2 LIMIT 1) AS form_level,
            EXISTS (SELECT 1 FROM finance_invoices i WHERE i.tenant_id = l.tenant_id AND i.learner_id = l.id AND i.term_id = $3 AND i.voided_at IS NULL) AS billed
       FROM learners l WHERE l.tenant_id = $1 AND l.active ORDER BY l.id`,
    [input.tenantId, term.rows[0]!.academic_year_id, input.term_id],
  );
  const runId = randomUUID();
  let created = 0, already = 0, nothing = 0, totalMinor = 0;
  for (const learner of learners.rows) {
    if (learner.billed) { already++; continue; }
    const applicable = items.rows.filter((it) => feeApplies(it, learner));
    const sum = applicable.reduce((acc, it) => acc + toMinor(it.amount_minor), 0);
    if (sum === 0) { nothing++; continue; }
    const inv = await tx.query<{ id: string }>(
      `INSERT INTO finance_invoices (tenant_id, learner_id, term_id, due_on, billing_run_id, created_by) VALUES ($1, $2, $3, $4::date, $5, $6)
       ON CONFLICT (tenant_id, learner_id, term_id) WHERE voided_at IS NULL DO NOTHING RETURNING id`,
      [input.tenantId, learner.id, input.term_id, input.due_on, runId, input.actorUserId],
    );
    const invoiceId = inv.rows[0]?.id;
    if (!invoiceId) { already++; continue; }
    for (const it of applicable) {
      await tx.query(`INSERT INTO finance_invoice_lines (tenant_id, invoice_id, fee_item_id, name, amount_minor) VALUES ($1, $2, $3, $4, $5)`, [input.tenantId, invoiceId, it.id, it.name, toMinor(it.amount_minor)]);
    }
    created++;
    totalMinor += sum;
  }
  return { billing_run_id: runId, created, already_billed: already, nothing_to_bill: nothing, total_minor: totalMinor };
}

describe("billing a term", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: FixtureIds;
  let admin: string;
  let seq = 0;
  const A = () => ids.tenantA;
  const owner = async <T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = []) => (await ctx.pool.query<T>(sql, params)).rows;
  const asApp = <T>(tenant: string, fn: (tx: Tx) => Promise<T>) => withSystemTenantTransaction(ctx.runtimePool, { tenantId: tenant, userId: ids.adminA }, fn);
  const bill = (termId: string, batchSize?: number, tenant = A()) =>
    asApp(tenant, (tx) => billTerm(tx, { tenantId: A(), actorUserId: ids.adminA, term_id: termId, due_on: "2035-12-31", ...(batchSize ? { batchSize } : {}) }));

  /** A fresh academic year and term with classes for forms 1 to 3. */
  async function school() {
    seq++;
    const tag = `${seq}${randomUUID().slice(0, 4)}`;
    const year = (await owner<{ id: string }>(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, $2, '2020-01-01', '2035-12-31') RETURNING id`, [A(), `BR${tag}`]))[0]!.id;
    const term = (await owner<{ id: string }>(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, 1, $3, '2020-01-01', '2035-12-31') RETURNING id`, [A(), year, `BT${tag}`]))[0]!.id;
    const forms: Record<number, string> = {};
    for (const f of [1, 2, 3]) {
      const res = await ctx.app.inject({ method: "POST", url: `/v1/tenants/${A()}/classes`, headers: { authorization: `Bearer ${admin}`, "x-tenant-id": A() }, payload: { academic_year_id: year, name: `BR${tag} F${f}`, form_level: f } });
      expect(res.statusCode, res.body).toBe(201);
      forms[f] = res.json().school_class.id;
    }
    return { year, term, forms, tag };
  }
  async function learner(s: Awaited<ReturnType<typeof school>>, no: string, o: { form?: number; boarding?: boolean; active?: boolean } = {}) {
    const id = (await owner<{ id: string }>(
      `INSERT INTO learners (tenant_id, admission_no, full_name, gender, boarding) VALUES ($1, $2, $3, 'female', $4) RETURNING id`, [A(), `${s.tag}-${no}`, `Learner ${no}`, o.boarding ?? false],
    ))[0]!.id;
    if (o.form) await owner(`INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id) VALUES ($1, $2, $3, $4)`, [A(), id, s.forms[o.form], s.year]);
    if (o.active === false) await owner(`UPDATE learners SET active = false, archived_at = now() WHERE id = $1`, [id]);
    return id;
  }
  async function item(s: { term: string }, name: string, amount: number, applies_to: FeeScope, form_level: number | null = null, active = true) {
    return (await owner<{ id: string }>(
      `INSERT INTO finance_fee_items (tenant_id, term_id, name, amount_minor, applies_to, form_level, active, archived_at) VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $7 THEN NULL ELSE now() END) RETURNING id`, [A(), s.term, name, amount, applies_to, form_level, active],
    ))[0]!.id;
  }
  /** Everything an invoice of the term carries, per learner (ids and timestamps left out). */
  async function invoices(termId: string) {
    const rows = await owner<Json>(
      `SELECT l.admission_no, i.id, i.due_on::text AS due_on, i.total_minor::int AS total, i.lines_minor::int AS lines_minor, i.paid_minor::int AS paid, i.billing_run_id, i.created_by, i.voided_at IS NOT NULL AS voided,
              COALESCE((SELECT array_agg(ln.name || ':' || ln.amount_minor || ':' || ln.fee_item_id ORDER BY ln.name, ln.fee_item_id) FROM finance_invoice_lines ln WHERE ln.invoice_id = i.id), '{}') AS lines
         FROM finance_invoices i JOIN learners l ON l.id = i.learner_id WHERE i.tenant_id = $1 AND i.term_id = $2 ORDER BY l.admission_no, i.created_at`, [A(), termId]);
    return rows;
  }
  const shape = (rows: Json[]) => rows.map((r) => ({ no: String(r.admission_no).replace(/^[^-]*-/, ""), due: r.due_on, total: r.total, lines: (r.lines as string[]).map((l) => l.split(":").slice(0, 2).join(":")), voided: r.voided }));

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    const login = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/email", payload: { email: "admin-a@example.com", password: PASSWORD } });
    expect(login.statusCode).toBe(200);
    admin = login.json().token;
  }, 180_000);
  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });
  // each test bills the whole school: only its own learners may be active
  beforeEach(async () => {
    await owner(`UPDATE learners SET active = false, archived_at = now() WHERE tenant_id = $1 AND active`, [A()]);
  });

  it("bills boarders, day learners, form levels, learners with no class and skips inactive ones: totals and lines as the rules say, across batches", async () => {
    const s = await school();
    const tuition = await item(s, "Tuition", 5_000_000, "all");
    const boarding = await item(s, "Boarding", 2_000_000, "boarders");
    const lunch = await item(s, "Day lunch", 450_000, "day");
    const f1 = await item(s, "Form 1 levy", 300_000, "form_level", 1);
    const f2 = await item(s, "Form 2 levy", 700_000, "form_level", 2);
    await item(s, "Old levy", 9_900_000, "all", null, false); // archived: never billed
    const want = new Map<string, { total: number; lines: string[] }>();
    const add = async (no: string, o: { form?: number; boarding?: boolean; active?: boolean }, lines: Array<[string, number]>) => {
      await learner(s, no, o);
      if (o.active !== false) want.set(no, { total: lines.reduce((a, [, n]) => a + n, 0), lines: lines.map(([n, a]) => `${n}:${a}`).sort() });
    };
    for (let i = 0; i < 7; i++) await add(`f1-${i}`, { form: 1, boarding: i < 3 }, i < 3 ? [["Tuition", 5_000_000], ["Boarding", 2_000_000], ["Form 1 levy", 300_000]] : [["Tuition", 5_000_000], ["Day lunch", 450_000], ["Form 1 levy", 300_000]]);
    for (let i = 0; i < 6; i++) await add(`f2-${i}`, { form: 2, boarding: i < 2 }, i < 2 ? [["Tuition", 5_000_000], ["Boarding", 2_000_000], ["Form 2 levy", 700_000]] : [["Tuition", 5_000_000], ["Day lunch", 450_000], ["Form 2 levy", 700_000]]);
    for (let i = 0; i < 5; i++) await add(`f3-${i}`, { form: 3 }, [["Tuition", 5_000_000], ["Day lunch", 450_000]]); // no Form 3 levy exists
    for (let i = 0; i < 4; i++) await add(`none-${i}`, { boarding: i < 2 }, i < 2 ? [["Tuition", 5_000_000], ["Boarding", 2_000_000]] : [["Tuition", 5_000_000], ["Day lunch", 450_000]]);
    for (let i = 0; i < 3; i++) await add(`gone-${i}`, { form: 1, active: false }, []);

    const run = await bill(s.term, 4); // 22 learners, 6 batches of 4
    expect(run).toMatchObject({ created: 22, already_billed: 0, nothing_to_bill: 0 });
    expect(run.total_minor).toBe([...want.values()].reduce((a, w) => a + w.total, 0));
    const rows = await invoices(s.term);
    expect(rows).toHaveLength(22);
    for (const r of rows) {
      const no = String(r.admission_no).replace(/^[^-]*-/, "");
      const w = want.get(no)!;
      expect(w, `unexpected invoice for ${no}`).toBeDefined();
      expect(r).toMatchObject({ total: w.total, lines_minor: w.total, paid: 0, due_on: "2035-12-31", billing_run_id: run.billing_run_id, created_by: ids.adminA, voided: false });
      expect((r.lines as string[]).map((l) => l.split(":").slice(0, 2).join(":")).sort()).toEqual(w.lines);
    }
    expect(new Set(rows.flatMap((r) => (r.lines as string[]).map((l) => l.split(":")[2]))).size).toBe(5); // only the five live items; the archived one never appears
    expect([tuition, boarding, lunch, f1, f2].every((id) => rows.some((r) => (r.lines as string[]).some((l) => l.endsWith(id))))).toBe(true);
    const audit = await owner<Json>(`SELECT detail, actor_user_id FROM security_audit_events WHERE event_type = 'finance.term.billed' AND detail->>'billingRunId' = $1`, [run.billing_run_id]);
    expect(audit).toHaveLength(1);
    expect(audit[0]!.actor_user_id).toBe(ids.adminA);
    expect(audit[0]!.detail).toMatchObject({ termId: s.term, created: 22, alreadyBilled: 0, nothingToBill: 0, totalMinor: run.total_minor });
  });

  it("gives the same invoices as the one-by-one loop it replaced, case for case (the old loop is kept here as the oracle)", async () => {
    const a = await school();
    const b = await school();
    for (const s of [a, b]) {
      await item(s, "Tuition", 5_000_000, "boarders");
      await item(s, "Day fee", 3_100_000, "form_level", 2); // so day learners outside Form 2 have nothing to bill
      await item(s, "Form 3 levy", 250_000, "form_level", 3);
      await item(s, "Retired", 1_000_000, "all", null, false);
    }
    // learners are shared by both terms; a batch size that does not divide the count; with and without a class, boarders and day, inactive
    for (let i = 0; i < 13; i++) await learner(a, `x${i}`, { form: (i % 3) + 1, boarding: i % 4 === 0 });
    for (let i = 0; i < 5; i++) await learner(a, `n${i}`, { boarding: i % 2 === 0 });
    await learner(a, "off", { form: 3, active: false });
    // pre-billed learners in both terms (different invoice ids, same rule), one voided
    const pre = await owner<{ id: string }>(`SELECT id FROM learners WHERE tenant_id = $1 AND active ORDER BY admission_no LIMIT 3`, [A()]);
    for (const s of [a, b]) {
      for (const [i, l] of pre.entries()) {
        const inv = (await owner<{ id: string }>(`INSERT INTO finance_invoices (tenant_id, learner_id, term_id, due_on) VALUES ($1, $2, $3, '2035-01-01') RETURNING id`, [A(), l.id, s.term]))[0]!.id;
        const it = (await owner<{ id: string }>(`SELECT id FROM finance_fee_items WHERE term_id = $1 AND name = 'Day fee'`, [s.term]))[0]!.id;
        await owner(`INSERT INTO finance_invoice_lines (tenant_id, invoice_id, fee_item_id, name, amount_minor) VALUES ($1, $2, $3, 'Day fee', 3100000)`, [A(), inv, it]);
        if (i === 2) await owner(`UPDATE finance_invoices SET voided_at = now(), voided_by = $2, void_reason = 'fixture' WHERE id = $1`, [inv, ids.adminA]);
      }
    }
    // the learners moved into the second school's academic year too: copy the memberships
    await owner(`INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id)
                 SELECT cm.tenant_id, cm.learner_id, (SELECT c2.id FROM classes c2 WHERE c2.academic_year_id = $2 AND c2.form_level = c.form_level), $2
                   FROM class_memberships cm JOIN classes c ON c.id = cm.class_id JOIN learners l ON l.id = cm.learner_id WHERE cm.academic_year_id = $1 AND cm.active AND l.active`, [a.year, b.year]);
    const oldRun = await asApp(A(), (tx) => legacyBillTerm(tx, { tenantId: A(), actorUserId: ids.adminA, term_id: a.term, due_on: "2035-12-31" }));
    const newRun = await bill(b.term, 4);
    expect({ ...newRun, billing_run_id: "-" }).toEqual({ ...oldRun, billing_run_id: "-" });
    expect(oldRun.nothing_to_bill).toBeGreaterThan(0);
    expect(oldRun.already_billed).toBe(2);
    expect(oldRun.created).toBeGreaterThan(10);
    expect(shape(await invoices(b.term))).toEqual(shape(await invoices(a.term)));
  });

  it("learners with nothing to bill get no invoice; a term where nobody qualifies still answers and is audited", async () => {
    const s = await school();
    await item(s, "Form 3 levy", 500_000, "form_level", 3);
    await learner(s, "a", { form: 1 });
    await learner(s, "b", { form: 2, boarding: true });
    await learner(s, "c"); // no class
    const run = await bill(s.term, 2);
    expect(run).toMatchObject({ created: 0, already_billed: 0, nothing_to_bill: 3, total_minor: 0 });
    expect(await invoices(s.term)).toHaveLength(0);
    expect(await owner(`SELECT 1 FROM security_audit_events WHERE event_type = 'finance.term.billed' AND detail->>'billingRunId' = $1`, [run.billing_run_id])).toHaveLength(1);
    await learner(s, "d", { form: 3 });
    expect(await bill(s.term, 2)).toMatchObject({ created: 1, nothing_to_bill: 3, total_minor: 500_000 });
  });

  it("a rerun bills nobody twice, changes no invoice or line, and bills only the learner added since", async () => {
    const s = await school();
    await item(s, "Tuition", 4_000_000, "all");
    await item(s, "Lunch", 600_000, "day");
    for (let i = 0; i < 9; i++) await learner(s, `r${i}`, { form: 1, boarding: i === 0 });
    const first = await bill(s.term, 4);
    expect(first).toMatchObject({ created: 9, already_billed: 0 });
    const before = await invoices(s.term);
    const second = await bill(s.term, 4);
    expect(second).toMatchObject({ created: 0, already_billed: 9, nothing_to_bill: 0, total_minor: 0 });
    expect(await invoices(s.term)).toEqual(before); // same invoice ids, same lines, same run id on every row
    await learner(s, "late", { form: 1 });
    expect(await bill(s.term, 4)).toMatchObject({ created: 1, already_billed: 9, total_minor: 4_600_000 });
    const after = await invoices(s.term);
    expect(after).toHaveLength(10);
    expect(after.filter((r) => before.some((b) => b.id === r.id))).toEqual(before);
    expect((await owner<{ n: number }>(`SELECT count(*)::int AS n FROM finance_invoice_lines ln JOIN finance_invoices i ON i.id = ln.invoice_id WHERE i.term_id = $1`, [s.term]))[0]!.n).toBe(9 * 2 - 1 + 2);
  });

  it("a voided invoice is billed again and the voided record is kept", async () => {
    const s = await school();
    await item(s, "Tuition", 4_000_000, "all");
    const l1 = await learner(s, "v1", { form: 1 });
    await learner(s, "v2", { form: 1 });
    await bill(s.term, 1);
    const inv = (await owner<{ id: string }>(`SELECT id FROM finance_invoices WHERE term_id = $1 AND learner_id = $2`, [s.term, l1]))[0]!.id;
    await owner(`UPDATE finance_invoices SET voided_at = now(), voided_by = $2, void_reason = 'billed in error' WHERE id = $1`, [inv, ids.adminA]);
    expect(await bill(s.term, 1)).toMatchObject({ created: 1, already_billed: 1, total_minor: 4_000_000 });
    const rows = (await invoices(s.term)).filter((r) => r.admission_no.endsWith("v1"));
    expect(rows.map((r) => [r.voided, r.total])).toEqual([[true, 4_000_000], [false, 4_000_000]]);
  });

  it("fee names with commas, quotes, braces, backslashes and non-Latin letters reach the lines exactly as stored", async () => {
    const s = await school();
    const names = ['Lab, "advanced" {kit}', "Back\\slash fee", "NULL", "Ada's ✓ 学费 Élève", "  padded  "];
    for (const [i, n] of names.entries()) await item(s, n, 100_000 * (i + 1), "all");
    await learner(s, "q1", { form: 1 });
    await learner(s, "q2", { form: 2 });
    await bill(s.term, 1);
    for (const r of await invoices(s.term)) {
      const lines = await owner<{ name: string; amount_minor: string }>(`SELECT name, amount_minor FROM finance_invoice_lines WHERE invoice_id = $1`, [r.id]);
      expect(lines.map((l) => [l.name, Number(l.amount_minor)]).sort()).toEqual(names.map((n, i) => [n, 100_000 * (i + 1)]).sort());
      expect(r.total).toBe(1_500_000);
    }
  });

  it("a failure in a later batch rolls back every earlier batch, all lines and the audit record", async () => {
    const s = await school();
    await item(s, "Tuition", 4_000_000, "all");
    await item(s, "Poison", 100_000, "form_level", 3);
    const learners: string[] = [];
    for (let i = 0; i < 6; i++) learners.push(await learner(s, `p${i}`, { form: 1 }));
    const last = [...learners].sort().at(-1)!; // learners are billed in id order, so this one is in the last batch
    await owner(`UPDATE class_memberships SET class_id = $2 WHERE learner_id = $1 AND academic_year_id = $3`, [last, s.forms[3], s.year]);
    await owner(`ALTER TABLE finance_invoice_lines ADD CONSTRAINT zz_billing_poison CHECK (name <> 'Poison')`);
    try {
      await expect(asApp(A(), (tx) => billTerm(tx, { tenantId: A(), actorUserId: ids.adminA, term_id: s.term, due_on: "2035-12-31", batchSize: 2 }))).rejects.toMatchObject({ code: "23514" });
    } finally {
      await owner(`ALTER TABLE finance_invoice_lines DROP CONSTRAINT zz_billing_poison`);
    }
    expect(await invoices(s.term)).toHaveLength(0);
    expect((await owner<{ n: number }>(`SELECT count(*)::int AS n FROM finance_invoice_lines WHERE fee_item_id IN (SELECT id FROM finance_fee_items WHERE term_id = $1)`, [s.term]))[0]!.n).toBe(0);
    expect(await owner(`SELECT 1 FROM security_audit_events WHERE event_type = 'finance.term.billed' AND detail->>'termId' = $1`, [s.term])).toHaveLength(0);
    // and the term can still be billed once the cause is gone
    expect(await bill(s.term, 2)).toMatchObject({ created: 6 });
  });

  it("runs started together never double-bill or deadlock, even with one invoice per batch", async () => {
    const s = await school();
    await item(s, "Tuition", 1_000_000, "all");
    await item(s, "Boarding", 300_000, "boarders");
    const boarders = new Set<string>();
    for (let i = 0; i < 30; i++) {
      await learner(s, `c${i}`, { form: (i % 3) + 1, boarding: i % 5 === 0 });
      if (i % 5 === 0) boarders.add(`${s.tag}-c${i}`);
    }
    const runs = await Promise.all([bill(s.term, 1), bill(s.term, 3), bill(s.term, 2)]);
    expect(runs.reduce((n, r) => n + r.created, 0)).toBe(30);
    expect(runs.reduce((n, r) => n + r.already_billed, 0)).toBe(60);
    const rows = await invoices(s.term);
    expect(rows).toHaveLength(30);
    expect(new Set(rows.map((r) => r.admission_no)).size).toBe(30);
    for (const r of rows) expect(r.total).toBe(boarders.has(r.admission_no) ? 1_300_000 : 1_000_000);
    expect(runs.reduce((n, r) => n + r.total_minor, 0)).toBe(rows.reduce((n, r) => n + r.total, 0));
  });

  it("stays inside the school: another school's learners are never billed and a run scoped to another school cannot write here", async () => {
    const s = await school();
    await item(s, "Tuition", 1_000_000, "all");
    await learner(s, "t1", { form: 1 });
    const otherLearner = (await owner<{ id: string }>(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, 'Other school', 'male') RETURNING id`, [ids.tenantB, `B${s.tag}`]))[0]!.id;
    const count = async (t: string) => (await owner<{ n: number }>(`SELECT count(*)::int AS n FROM finance_invoices WHERE tenant_id = $1`, [t]))[0]!.n;
    const bBefore = await count(ids.tenantB);
    expect(await bill(s.term, 1)).toMatchObject({ created: 1 });
    expect(await count(ids.tenantB)).toBe(bBefore);
    expect(await owner(`SELECT 1 FROM finance_invoices WHERE learner_id = $1`, [otherLearner])).toHaveLength(0);
    // a transaction scoped to school B asked to bill school A's term: refused by row-level security before anything is written
    const aBefore = await count(A());
    await expect(bill(s.term, 1, ids.tenantB)).rejects.toBeDefined();
    expect(await count(A())).toBe(aBefore);
  });

  it("through the HTTP route: 201 with the same body shape, 400 with no fee items, 404 for another school's term, and the rerun is a no-op", async () => {
    const s = await school();
    const url = `/v1/tenants/${A()}/finance/billing-runs`;
    const post = (payload: unknown) => ctx.app.inject({ method: "POST", url, headers: { authorization: `Bearer ${admin}`, "x-tenant-id": A() }, payload: payload as Json });
    await learner(s, "h1", { form: 1 });
    await learner(s, "h2", { form: 1, boarding: true });
    expect((await post({ term_id: s.term, due_on: "2035-12-31" })).statusCode).toBe(400);
    await item(s, "Tuition", 1_000_000, "all");
    await item(s, "Boarding", 500_000, "boarders");
    const res = await post({ term_id: s.term, due_on: "2035-12-31" });
    expect(res.statusCode).toBe(201);
    expect(Object.keys(res.json())).toEqual(["billing_run"]);
    expect(res.json().billing_run).toEqual({ billing_run_id: expect.any(String), created: 2, already_billed: 0, nothing_to_bill: 0, total_minor: 2_500_000 });
    expect((await post({ term_id: s.term, due_on: "2035-12-31" })).json().billing_run).toMatchObject({ created: 0, already_billed: 2, total_minor: 0 });
    expect((await post({ term_id: randomUUID(), due_on: "2035-12-31" })).statusCode).toBe(404);
    expect((await post({ term_id: s.term })).statusCode).toBe(400);
  });
});
