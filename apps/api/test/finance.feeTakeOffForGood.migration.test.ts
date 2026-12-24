import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp } from "./support.js";
import { MIGRATIONS_DIR } from "./support/migrationTables.js";
import { runMigrations, verifyMigrations } from "../src/db/migrate.js";
import { withSystemTenantTransaction } from "../src/db/systemTenantTransaction.js";
import { LOCAL_SESSION_MINT_HMAC_KEY } from "../src/modules/auth/sessionProof.js";

/**
 * Migration 212 ("Take a fee off" removes the fee for good; owner decision 24 Dec 2026) on a database that already holds fees taken off
 * (migration 205) and put back (migration 210). On every live invoice, a line taken off now is deleted together with its removal; a removal
 * and the put-back that reverses it go together and the line stays. No invoice's total or paid figure moves. A voided invoice keeps
 * everything, taken-off line and all. Other changes of the total, charges and payments are untouched. Afterwards the application role may
 * delete a line, under the new guard, and may no longer take a fee off the old way. Destructive by design: it drops the schema, so it runs
 * only against the verified disposable database.
 */
describe("migration 212 on a database that already has fees taken off and put back", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  const staging = mkdtempSync(join(tmpdir(), "figbloom-mig-211-"));

  beforeAll(async () => {
    ctx = await createTestApp();
  }, 120_000);
  afterAll(async () => {
    rmSync(staging, { recursive: true, force: true });
    await ctx.app.close();
    await ctx.pool.end();
  });

  it("deletes the taken-off lines and the take-off and put-back rows of live invoices without moving a total; leaves voided invoices; then guards every delete", async () => {
    const all = readdirSync(MIGRATIONS_DIR).filter((f) => /^\d+_.*\.sql$/.test(f)).sort();
    const before = all.filter((f) => Number(f.split("_")[0]) <= 211);
    const after = all.filter((f) => Number(f.split("_")[0]) > 211);
    expect(after[0]).toBe("212_invoice_fee_take_off_for_good.sql");
    mkdirSync(join(staging, "m"));
    for (const f of before) copyFileSync(join(MIGRATIONS_DIR, f), join(staging, "m", f));
    await ctx.pool.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public; REVOKE CREATE ON SCHEMA public FROM PUBLIC; GRANT USAGE ON SCHEMA public TO PUBLIC;`);
    const base = await runMigrations(ctx.pool, { migrationsDir: join(staging, "m") });
    expect(base.applied).toEqual(before);
    await ctx.pool.query(`SELECT public.auth_install_session_hmac_secret('local', $1)`, [LOCAL_SESSION_MINT_HMAC_KEY]);

    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const q = (sql: string, p: unknown[] = []) => ctx.pool.query(sql, p);
    const ksh = (n: number) => n * 100;
    const [org, tA, tB, yA, a1, yB, b1, uA] = [1, 2, 3, 4, 5, 6, 7, 8].map(id) as [string, string, string, string, string, string, string, string];
    await q(`INSERT INTO organizations (id, name, slug, kind, status) VALUES ($1, 'Off Org', 'off-org', 'group_owner', 'active')`, [org]);
    await q(`INSERT INTO tenants (id, organization_id, name, slug, status) VALUES ($1, $3, 'Off A', 'off-a', 'active'), ($2, $3, 'Off B', 'off-b', 'active')`, [tA, tB, org]);
    await q(`INSERT INTO users (id, email, password_hash, full_name, status) VALUES ($1, 'off-admin@example.com', 'x', 'Off Admin', 'active')`, [uA]);
    await q(`INSERT INTO academic_years (id, tenant_id, label, starts_on, ends_on) VALUES ($1, $3, 'A 2026', '2026-01-01', '2026-12-31'), ($2, $4, 'B 2026', '2026-01-01', '2026-12-31')`, [yA, yB, tA, tB]);
    await q(
      `INSERT INTO academic_terms (id, tenant_id, academic_year_id, index, label, starts_on, ends_on, is_current)
       VALUES ($1, $2, $3, 1, 'A T1', '2026-01-01', '2026-12-31', true), ($4, $5, $6, 1, 'B T1', '2026-01-01', '2026-12-31', true)`,
      [a1, tA, yA, b1, tB, yB],
    );
    const items = async (tenant: string, term: string) => {
      const out: Record<string, string> = {};
      for (const [name, amount] of [["School fees", 16_500], ["Swimming", 2_000], ["Trip", 1_000]] as const) {
        out[name] = (await q(`INSERT INTO finance_fee_items (tenant_id, term_id, name, amount_minor) VALUES ($1, $2, $3, $4) RETURNING id`, [tenant, term, name, ksh(amount)])).rows[0].id as string;
      }
      return out;
    };
    const itemsA = await items(tA, a1);
    const itemsB = await items(tB, b1);
    let n = 0;
    /** A learner and their invoice for the term, billed the given fees. Returns the invoice and its line ids by fee name. */
    const invoice = async (tenant: string, names: Array<"School fees" | "Swimming" | "Trip">) => {
      const [term, feeItems] = tenant === tA ? [a1, itemsA] : [b1, itemsB];
      const learner = (await q(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`, [tenant, `OFF-${++n}`, `Learner ${n}`])).rows[0].id as string;
      const inv = (await q(`INSERT INTO finance_invoices (tenant_id, learner_id, term_id, due_on) VALUES ($1, $2, $3, '2026-12-31') RETURNING id`, [tenant, learner, term])).rows[0].id as string;
      const line: Record<string, string> = {};
      for (const name of names) {
        const amount = (await q(`SELECT amount_minor FROM finance_fee_items WHERE id = $1`, [feeItems[name]])).rows[0].amount_minor as string;
        line[name] = (await q(`INSERT INTO finance_invoice_lines (tenant_id, invoice_id, fee_item_id, name, amount_minor) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [tenant, inv, feeItems[name], name, amount])).rows[0].id as string;
      }
      return { tenant, inv, line };
    };
    type Inv = Awaited<ReturnType<typeof invoice>>;
    const totalOf = async (inv: string) => Number((await q(`SELECT total_minor FROM finance_invoices WHERE id = $1`, [inv])).rows[0].total_minor);
    /** One change of the total, from the invoice's total now (the guard of migration 037 insists on it). */
    const change = async (i: Inv, delta: number, reason: string, kind: string | null = null, removedLine: string | null = null, restores: string | null = null) => {
      const from = await totalOf(i.inv);
      return (
        await q(
          `INSERT INTO finance_invoice_adjustments (tenant_id, invoice_id, from_total_minor, to_total_minor, delta_minor, reason, created_by, kind, removed_line_id, restores_adjustment_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
          [i.tenant, i.inv, from, from + delta, delta, reason, uA, kind, removedLine, restores],
        )
      ).rows[0].id as string;
    };
    const amountOf = async (line: string) => Number((await q(`SELECT amount_minor FROM finance_invoice_lines WHERE id = $1`, [line])).rows[0].amount_minor);
    const takeOff = async (i: Inv, name: string) => change(i, -(await amountOf(i.line[name]!)), "Swimming is optional", "fee_removed", i.line[name]!);
    const putBack = async (i: Inv, removal: string, name: string) => change(i, await amountOf(i.line[name]!), "Billed after all", "fee_restored", null, removal);

    // 1. a fee taken off now
    const off = await invoice(tA, ["School fees", "Swimming"]);
    const offRemoval = await takeOff(off, "Swimming");
    // 2. a fee taken off and put back, then a plain change of the total
    const back = await invoice(tA, ["School fees", "Swimming"]);
    const backRemoval = await takeOff(back, "Swimming");
    const backPutBack = await putBack(back, backRemoval, "Swimming");
    const backBursary = await change(back, -ksh(500), "Bursary");
    // 3. a fee taken off, then the invoice paid in full
    const paid = await invoice(tA, ["School fees", "Swimming"]);
    const paidRemoval = await takeOff(paid, "Swimming");
    await q(
      `INSERT INTO finance_payments (tenant_id, invoice_id, amount_minor, method, status, reference, recorded_by, completed_at) VALUES ($1, $2, $3, 'cash', 'success', 'CASH-212-1', $4, now())`,
      [tA, paid.inv, ksh(16_500), uA],
    );
    // 4. a fee taken off, then the invoice voided
    const voided = await invoice(tA, ["School fees", "Swimming"]);
    const voidedRemoval = await takeOff(voided, "Swimming");
    await q(`UPDATE finance_invoices SET voided_at = now(), voided_by = $2, void_reason = 'Left the school' WHERE id = $1`, [voided.inv, uA]);
    // 5. taken off, put back, taken off again
    const chain = await invoice(tA, ["School fees", "Swimming"]);
    const chainR1 = await takeOff(chain, "Swimming");
    const chainP1 = await putBack(chain, chainR1, "Swimming");
    const chainR2 = await takeOff(chain, "Swimming");
    // 6. two fees taken off one invoice that also has a charge
    const two = await invoice(tA, ["School fees", "Swimming", "Trip"]);
    await q(`INSERT INTO finance_charges (tenant_id, invoice_id, amount_minor, reason, created_by) VALUES ($1, $2, $3, 'Lost library book', $4)`, [tA, two.inv, ksh(1_000), uA]);
    const twoR1 = await takeOff(two, "Swimming");
    const twoR2 = await takeOff(two, "Trip");
    // 7. nothing taken off, only a plain change of the total
    const plain = await invoice(tA, ["School fees", "Swimming"]);
    const plainBursary = await change(plain, -ksh(1_000), "Bursary");
    // 8. another school's fee taken off
    const otherSchool = await invoice(tB, ["School fees", "Swimming"]);
    const otherRemoval = await takeOff(otherSchool, "Swimming");

    const rowsById = async (table: string) =>
      Object.fromEntries((await q(`SELECT id, to_jsonb(x)::text AS j FROM ${table} x ORDER BY id`)).rows.map((r) => [r.id as string, r.j as string]));
    const invoiceRow = async (i: Inv) =>
      (await q(`SELECT lines_minor::int AS lines, charges_minor::int AS charges, adjustments_minor::int AS adjustments, total_minor::int AS total, paid_minor::int AS paid FROM finance_invoices WHERE id = $1`, [i.inv])).rows[0];
    const linesOf = async (i: Inv) => (await q(`SELECT name FROM finance_invoice_lines WHERE invoice_id = $1 ORDER BY name`, [i.inv])).rows.map((r) => r.name as string);
    const invoices = [off, back, paid, voided, chain, two, plain, otherSchool];
    const invoicesBefore = await rowsById("finance_invoices");
    const totalsBefore = await Promise.all(invoices.map(invoiceRow));
    const linesBefore = await rowsById("finance_invoice_lines");
    const adjustmentsBefore = await rowsById("finance_invoice_adjustments");
    const chargesBefore = await rowsById("finance_charges");
    const paymentsBefore = await rowsById("finance_payments");
    expect(totalsBefore.map((t) => t.total)).toEqual([ksh(16_500), ksh(18_000), ksh(16_500), ksh(16_500), ksh(16_500), ksh(17_500), ksh(17_500), ksh(16_500)]);

    // the migration under test, by the real runner
    const run = await runMigrations(ctx.pool);
    expect(run.applied).toEqual(after);
    expect((await verifyMigrations(ctx.pool)).verified).toHaveLength(all.length);
    expect((await runMigrations(ctx.pool)).applied).toEqual([]); // a second run is a no-op

    // no total and no paid figure moved, nor any charge; the lines and changes taken off went from lines_minor and adjustments_minor together
    const totalsAfter = await Promise.all(invoices.map(invoiceRow));
    expect(totalsAfter.map((t) => [t.total, t.paid, t.charges])).toEqual(totalsBefore.map((t) => [t.total, t.paid, t.charges]));
    expect(totalsAfter.map((t) => [t.lines, t.adjustments])).toEqual([
      [ksh(16_500), 0], // the fee taken off is gone, and the change that took it off
      [ksh(18_500), -ksh(500)], // put back: Swimming stays, the bursary stays
      [ksh(16_500), 0],
      [ksh(18_500), -ksh(2_000)], // voided: as it was
      [ksh(16_500), 0],
      [ksh(16_500), 0],
      [ksh(18_500), -ksh(1_000)], // nothing taken off: as it was
      [ksh(16_500), 0],
    ]);
    expect(await Promise.all(invoices.map(linesOf))).toEqual([
      ["School fees"],
      ["School fees", "Swimming"],
      ["School fees"],
      ["School fees", "Swimming"],
      ["School fees"],
      ["School fees"],
      ["School fees", "Swimming"],
      ["School fees"],
    ]);

    // exactly these rows went; every other row of these tables is byte for byte what it was
    const goneLines = [off.line.Swimming, paid.line.Swimming, chain.line.Swimming, two.line.Swimming, two.line.Trip, otherSchool.line.Swimming] as string[];
    const goneChanges = [offRemoval, backRemoval, backPutBack, paidRemoval, chainR1, chainP1, chainR2, twoR1, twoR2, otherRemoval];
    const without = (rows: Record<string, string>, gone: string[]) => Object.fromEntries(Object.entries(rows).filter(([k]) => !gone.includes(k)));
    expect(await rowsById("finance_invoice_lines")).toEqual(without(linesBefore, goneLines));
    expect(await rowsById("finance_invoice_adjustments")).toEqual(without(adjustmentsBefore, goneChanges));
    expect(Object.keys(await rowsById("finance_invoice_adjustments")).sort()).toEqual([backBursary, voidedRemoval, plainBursary].sort());
    expect(await rowsById("finance_charges")).toEqual(chargesBefore);
    expect(await rowsById("finance_payments")).toEqual(paymentsBefore);
    // the invoices with nothing to remove, the voided one included, are byte for byte what they were (not even touched)
    const invoicesAfter = await rowsById("finance_invoices");
    for (const i of [voided, plain]) expect(invoicesAfter[i.inv]).toBe(invoicesBefore[i.inv]);

    // grants: the application role may now delete a line; the worker may not; nothing else changed
    const priv = async (role: string, p: string) => (await q(`SELECT has_table_privilege($1, 'public.finance_invoice_lines', $2) AS ok`, [role, p])).rows[0].ok as boolean;
    expect(await priv("figbloom_app", "DELETE")).toBe(true);
    for (const p of ["TRUNCATE", "REFERENCES", "TRIGGER"]) expect(await priv("figbloom_app", p), p).toBe(false);
    for (const p of ["DELETE", "INSERT", "TRUNCATE"]) expect(await priv("figbloom_worker", p), p).toBe(false);
    for (const fn of ["finance_invoice_line_delete_guard()", "finance_touch_invoice_after_delete()", "finance_adjustments_no_new_fee_removal()"]) {
      const row = (await q(`SELECT prosecdef, has_function_privilege('figbloom_app', $1, 'EXECUTE') AS app FROM pg_proc WHERE oid = $1::regprocedure`, [`public.${fn}`])).rows[0];
      expect(row, fn).toEqual({ prosecdef: false, app: false });
    }
    const triggers = (await q(`SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.finance_invoice_lines'::regclass AND NOT tgisinternal ORDER BY tgname`)).rows.map((r) => r.tgname as string);
    expect(triggers).toEqual(expect.arrayContaining(["finance_invoice_line_delete_guard", "finance_invoice_lines_touch_delete"]));

    // the application can no longer take a fee off the old way (an API task still on the old code while the release goes out)
    const oldWay = withSystemTenantTransaction(ctx.runtimePool, { tenantId: tA, userId: uA }, (tx) =>
      tx.query(
        `INSERT INTO finance_invoice_adjustments (tenant_id, invoice_id, from_total_minor, to_total_minor, delta_minor, reason, created_by, kind, removed_line_id)
         VALUES ($1, $2, $3, $4, $5, 'The old way', $6, 'fee_removed', $7)`,
        [tA, plain.inv, ksh(17_500), ksh(15_500), -ksh(2_000), uA, plain.line.Swimming],
      ));
    await expect(oldWay).rejects.toMatchObject({ code: "23514" });
    expect(await invoiceRow(plain)).toMatchObject({ total: ksh(17_500) });

    // the guard works on the old data: a line comes off a live invoice and its totals follow; never below what is paid; never from a voided invoice
    await q(`DELETE FROM finance_invoice_lines WHERE id = $1`, [plain.line.Swimming]);
    expect(await invoiceRow(plain)).toMatchObject({ lines: ksh(16_500), adjustments: -ksh(1_000), total: ksh(15_500) });
    await expect(q(`DELETE FROM finance_invoice_lines WHERE id = $1`, [paid.line["School fees"]])).rejects.toMatchObject({ code: "23514" });
    await expect(q(`DELETE FROM finance_invoice_lines WHERE id = $1`, [voided.line.Swimming])).rejects.toMatchObject({ code: "23514" });
    expect(await linesOf(paid)).toEqual(["School fees"]);
    expect(await linesOf(voided)).toEqual(["School fees", "Swimming"]);
  });
});
