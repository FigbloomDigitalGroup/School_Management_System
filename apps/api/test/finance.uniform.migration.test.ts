import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp } from "./support.js";
import { MIGRATIONS_DIR } from "./support/migrationTables.js";
import { runMigrations, verifyMigrations } from "../src/db/migrate.js";
import { LOCAL_SESSION_MINT_HMAC_KEY } from "../src/modules/auth/sessionProof.js";

/**
 * Migration 186 (uniform) on a database that already holds invoices and charges: the migration only ADDS two tables and two invoker
 * trigger functions. Every existing invoice, line, charge and payment row is byte for byte what it was, an existing charge still works
 * (it has no sale and needs none), the new tables start empty with row security forced and only the grants the design allows, and the
 * new objects work against the data that was already there. Destructive by design: it drops the schema, so it runs only against the
 * verified disposable database.
 */
describe("migration 186 on a database that already has invoices and charges", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  const staging = mkdtempSync(join(tmpdir(), "figbloom-mig-185-"));

  beforeAll(async () => {
    ctx = await createTestApp();
  }, 120_000);
  afterAll(async () => {
    rmSync(staging, { recursive: true, force: true });
    await ctx.app.close();
    await ctx.pool.end();
  });

  it("adds the price list and sales next to existing charges without touching them; is a no-op the second time", async () => {
    const all = readdirSync(MIGRATIONS_DIR).filter((f) => /^\d+_.*\.sql$/.test(f)).sort();
    const before = all.filter((f) => Number(f.split("_")[0]) <= 185);
    const after = all.filter((f) => Number(f.split("_")[0]) > 185);
    expect(after[0]).toBe("186_uniform.sql");
    mkdirSync(join(staging, "m"));
    for (const f of before) copyFileSync(join(MIGRATIONS_DIR, f), join(staging, "m", f));
    await ctx.pool.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public; REVOKE CREATE ON SCHEMA public FROM PUBLIC; GRANT USAGE ON SCHEMA public TO PUBLIC;`);
    const base = await runMigrations(ctx.pool, { migrationsDir: join(staging, "m") });
    expect(base.applied).toEqual(before);
    await ctx.pool.query(`SELECT public.auth_install_session_hmac_secret('local', $1)`, [LOCAL_SESSION_MINT_HMAC_KEY]);

    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const q = (sql: string, p: unknown[] = []) => ctx.pool.query(sql, p);
    const [org, tA, tB, yA, a1, yB, b1, uA] = [1, 2, 3, 4, 5, 6, 7, 8].map(id) as [string, string, string, string, string, string, string, string];
    await q(`INSERT INTO organizations (id, name, slug, kind, status) VALUES ($1, 'Uni Org', 'uni-org', 'group_owner', 'active')`, [org]);
    await q(`INSERT INTO tenants (id, organization_id, name, slug, status) VALUES ($1, $3, 'Uni A', 'uni-a', 'active'), ($2, $3, 'Uni B', 'uni-b', 'active')`, [tA, tB, org]);
    await q(`INSERT INTO users (id, email, password_hash, full_name, status) VALUES ($1, 'uni-admin@example.com', 'x', 'Uni Admin', 'active')`, [uA]);
    await q(`INSERT INTO academic_years (id, tenant_id, label, starts_on, ends_on) VALUES ($1, $3, 'A 2026', '2026-01-01', '2026-12-31'), ($2, $4, 'B 2026', '2026-01-01', '2026-12-31')`, [yA, yB, tA, tB]);
    await q(`INSERT INTO academic_terms (id, tenant_id, academic_year_id, index, label, starts_on, ends_on, is_current) VALUES ($1, $3, $5, 1, 'A T1', '2026-01-01', '2026-12-31', true), ($2, $4, $6, 1, 'B T1', '2026-01-01', '2026-12-31', true)`, [a1, b1, tA, tB, yA, yB]);
    const learner = async (tenant: string, no: string) => (await q(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`, [tenant, no, `Learner ${no}`])).rows[0].id as string;
    const lA = await learner(tA, "U-1");
    const lB = await learner(tB, "U-2");
    const item = async (tenant: string, term: string, name: string, amount: number) =>
      (await q(`INSERT INTO finance_fee_items (tenant_id, term_id, name, amount_minor) VALUES ($1, $2, $3, $4) RETURNING id`, [tenant, term, name, amount])).rows[0].id as string;
    const feeA = await item(tA, a1, "School fees", 1_650_000);
    const feeB = await item(tB, b1, "School fees", 800_000);
    const invoice = async (tenant: string, learnerId: string, term: string, feeItem: string, amount: number) => {
      const inv = (await q(`INSERT INTO finance_invoices (tenant_id, learner_id, term_id, due_on) VALUES ($1, $2, $3, '2026-12-31') RETURNING id`, [tenant, learnerId, term])).rows[0].id as string;
      await q(`INSERT INTO finance_invoice_lines (tenant_id, invoice_id, fee_item_id, name, amount_minor) VALUES ($1, $2, $3, 'School fees', $4)`, [tenant, inv, feeItem, amount]);
      return inv;
    };
    const invA = await invoice(tA, lA, a1, feeA, 1_650_000);
    const invB = await invoice(tB, lB, b1, feeB, 800_000);
    const charge = async (tenant: string, inv: string, amount: number, reason: string) =>
      (await q(`INSERT INTO finance_charges (tenant_id, invoice_id, amount_minor, reason, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [tenant, inv, amount, reason, uA])).rows[0].id as string;
    const chargeA = await charge(tA, invA, 280_000, "Lost book");
    const chargeA2 = await charge(tA, invA, 180_000, "Uniform: Track suit (32-34) x 1"); // a hand-typed "uniform" charge from before this release
    const chargeB = await charge(tB, invB, 100_000, "Lost pen");
    await q(`INSERT INTO finance_payments (tenant_id, invoice_id, amount_minor, method, status, recorded_by, completed_at) VALUES ($1, $2, 500000, 'cash', 'success', $3, now())`, [tA, invA, uA]);

    const snapshot = async () =>
      (
        await q(
          `SELECT (SELECT md5(string_agg(to_jsonb(x)::text, '|' ORDER BY x.id)) FROM finance_invoices x) AS invoices,
                  (SELECT md5(string_agg((to_jsonb(x) - 'missed_fees_run_id')::text, '|' ORDER BY x.id)) FROM finance_invoice_lines x) AS lines,
                  (SELECT md5(string_agg(to_jsonb(x)::text, '|' ORDER BY x.id)) FROM finance_charges x) AS charges,
                  (SELECT md5(string_agg(to_jsonb(x)::text, '|' ORDER BY x.id)) FROM finance_payments x) AS payments`,
        )
      ).rows[0] as Record<string, string>;
    const dataBefore = await snapshot();
    expect((await q(`SELECT total_minor, charges_minor, paid_minor FROM finance_invoices WHERE id = $1`, [invA])).rows[0]).toEqual({ total_minor: "2110000", charges_minor: "460000", paid_minor: "500000" });

    // the migration under test, by the real runner
    const run = await runMigrations(ctx.pool);
    expect(run.applied).toEqual(after);
    expect((await verifyMigrations(ctx.pool)).verified).toHaveLength(all.length);
    expect((await runMigrations(ctx.pool)).applied).toEqual([]); // a second run is a no-op

    // nothing that was there changed: not an invoice, a line, a charge or a payment (missed_fees_run_id is a column migration 195, also
    // applied by this run, adds to invoice lines: NULL on every line that existed, so it is left out of the comparison and checked here)
    expect(await snapshot()).toEqual(dataBefore);
    expect((await q(`SELECT count(*)::int AS n FROM finance_invoice_lines WHERE missed_fees_run_id IS NOT NULL`)).rows[0].n).toBe(0);
    // the new tables start empty, with row security enabled AND forced, tenant and owner policies, and no worker policy
    for (const t of ["finance_uniform_items", "finance_uniform_sales"]) {
      expect((await q(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n, t).toBe(0);
      expect((await q(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = $1::regclass`, [`public.${t}`])).rows[0], t).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      expect((await q(`SELECT policyname FROM pg_policies WHERE tablename = $1 ORDER BY policyname`, [t])).rows.map((r) => r.policyname), t).toEqual([`${t}_owner`, `${t}_tenant`]);
      for (const priv of ["DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) {
        expect((await q(`SELECT has_table_privilege('figbloom_app', $1, $2) AS ok`, [`public.${t}`, priv])).rows[0].ok, `${t} ${priv}`).toBe(false);
      }
      expect((await q(`SELECT has_table_privilege('figbloom_worker', $1, 'SELECT') AS ok`, [`public.${t}`])).rows[0].ok, `${t} worker`).toBe(false);
      for (const priv of ["SELECT", "INSERT"]) expect((await q(`SELECT has_table_privilege('figbloom_app', $1, $2) AS ok`, [`public.${t}`, priv])).rows[0].ok, `${t} ${priv}`).toBe(true);
    }
    const updatable = async (t: string) =>
      (await q(`SELECT column_name FROM information_schema.column_privileges WHERE grantee = 'figbloom_app' AND table_name = $1 AND privilege_type = 'UPDATE' ORDER BY column_name`, [t])).rows.map((r) => r.column_name);
    // 186 granted seven columns; migration 189 (the level of a year group, later in the same run) adds `education_level`
    expect(await updatable("finance_uniform_items")).toEqual(["active", "applies_to", "education_level", "form_level", "name", "price_minor", "size_label", "updated_at"]);
    expect(await updatable("finance_uniform_sales")).toEqual(["void_reason", "voided_at", "voided_by"]);
    // the two trigger functions are invoker functions nobody may call
    for (const fn of ["finance_uniform_items_guard()", "finance_uniform_sales_guard()"]) {
      const row = (await q(`SELECT prosecdef, has_function_privilege('figbloom_app', $1, 'EXECUTE') AS app FROM pg_proc WHERE oid = $1::regprocedure`, [`public.${fn}`])).rows[0];
      expect(row, fn).toEqual({ prosecdef: false, app: false });
    }

    // the new objects work against the old data: a sale links to a charge that already existed; the old charge without a sale is untouched
    const itemId = (await q(`INSERT INTO finance_uniform_items (tenant_id, name, size_label, price_minor, applies_to, created_by) VALUES ($1, 'Track suit', '32-34', 180000, 'all', $2) RETURNING id`, [tA, uA])).rows[0].id as string;
    const sale = `INSERT INTO finance_uniform_sales (tenant_id, batch_id, learner_id, invoice_id, uniform_item_id, item_name, size_label, quantity, unit_minor, total_minor, charge_id, sold_by)
                  VALUES ($1, gen_random_uuid(), $2, $3, $4, 'Track suit', '32-34', 1, 180000, 180000, $5, $6)`;
    await q(sale, [tA, lA, invA, itemId, chargeA2, uA]);
    await expect(q(sale, [tA, lA, invA, itemId, chargeA2, uA])).rejects.toMatchObject({ code: "23505" }); // one sale per charge
    await expect(q(sale, [tA, lA, invA, itemId, chargeA, uA])).rejects.toMatchObject({ code: "23514" }); // the charge is for another amount
    await expect(q(sale, [tB, lB, invB, itemId, chargeB, uA])).rejects.toMatchObject({ code: expect.stringMatching(/^(23503|23514)$/) }); // another school's item (the charge guard or the composite foreign key, whichever sees it first)
    // existing charge rules are unchanged: voiding the old charge refuses what it always refused (paid 5,000 of 21,100; 2,800 charge leaves 18,300: allowed)
    await q(`UPDATE finance_charges SET voided_at = now(), voided_by = $2, void_reason = 'Book found' WHERE id = $1`, [chargeA, uA]);
    expect((await q(`SELECT total_minor FROM finance_invoices WHERE id = $1`, [invA])).rows[0].total_minor).toBe("1830000");
    // the name, size and audience key is unique per school, ignoring case and spacing
    await expect(q(`INSERT INTO finance_uniform_items (tenant_id, name, size_label, price_minor, applies_to) VALUES ($1, ' TRACK SUIT', '32-34 ', 150, 'all')`, [tA])).rejects.toMatchObject({ code: "23514" }); // 150 cents is not whole shillings
    await expect(q(`INSERT INTO finance_uniform_items (tenant_id, name, size_label, price_minor, applies_to) VALUES ($1, ' TRACK SUIT', '32-34 ', 100000, 'all')`, [tA])).rejects.toMatchObject({ code: "23505" });
    await q(`INSERT INTO finance_uniform_items (tenant_id, name, size_label, price_minor, applies_to) VALUES ($1, 'Track suit', '32-34', 100000, 'all')`, [tB]); // the same key in another school is fine
  });
});
