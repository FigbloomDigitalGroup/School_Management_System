import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp } from "./support.js";
import { MIGRATIONS_DIR } from "./support/migrationTables.js";
import { runMigrations, verifyMigrations } from "../src/db/migrate.js";
import { LOCAL_SESSION_MINT_HMAC_KEY } from "../src/modules/auth/sessionProof.js";

/**
 * Migration 191 (uniform orders) on a database that already holds invoices, uniform items and a uniform sale: the migration only ADDS one table and
 * one invoker trigger function. Every existing invoice, line, charge, payment, uniform item and sale is byte for byte what it was, the new table
 * starts empty with row security forced and only the grants the design allows, and it works against the data that was already there (an order
 * for an item that was already on the price list, billed by a sale that already existed). Destructive by design: it drops the schema, so it runs
 * only against the verified disposable database.
 */
describe("migration 191 on a database that already has invoices and uniform sales", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  const staging = mkdtempSync(join(tmpdir(), "figbloom-mig-190-"));

  beforeAll(async () => {
    ctx = await createTestApp();
  }, 120_000);
  afterAll(async () => {
    rmSync(staging, { recursive: true, force: true });
    await ctx.app.close();
    await ctx.pool.end();
  });

  it("adds the orders table next to existing uniform data without touching it; is a no-op the second time", async () => {
    const all = readdirSync(MIGRATIONS_DIR).filter((f) => /^\d+_.*\.sql$/.test(f)).sort();
    const before = all.filter((f) => Number(f.split("_")[0]) <= 190);
    const after = all.filter((f) => Number(f.split("_")[0]) > 190);
    expect(after[0]).toBe("191_uniform_orders.sql");
    mkdirSync(join(staging, "m"));
    for (const f of before) copyFileSync(join(MIGRATIONS_DIR, f), join(staging, "m", f));
    await ctx.pool.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public; REVOKE CREATE ON SCHEMA public FROM PUBLIC; GRANT USAGE ON SCHEMA public TO PUBLIC;`);
    const base = await runMigrations(ctx.pool, { migrationsDir: join(staging, "m") });
    expect(base.applied).toEqual(before);
    await ctx.pool.query(`SELECT public.auth_install_session_hmac_secret('local', $1)`, [LOCAL_SESSION_MINT_HMAC_KEY]);

    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const q = (sql: string, p: unknown[] = []) => ctx.pool.query(sql, p);
    const [org, tA, tB, yA, a1, yB, uA] = [1, 2, 3, 4, 5, 6, 8].map(id) as [string, string, string, string, string, string, string];
    await q(`INSERT INTO organizations (id, name, slug, kind, status) VALUES ($1, 'Ord Org', 'ord-org', 'group_owner', 'active')`, [org]);
    await q(`INSERT INTO tenants (id, organization_id, name, slug, status) VALUES ($1, $3, 'Ord A', 'ord-a', 'active'), ($2, $3, 'Ord B', 'ord-b', 'active')`, [tA, tB, org]);
    await q(`INSERT INTO users (id, email, password_hash, full_name, status) VALUES ($1, 'ord-admin@example.com', 'x', 'Ord Admin', 'active')`, [uA]);
    await q(`INSERT INTO academic_years (id, tenant_id, label, starts_on, ends_on) VALUES ($1, $3, 'A 2026', '2026-01-01', '2026-12-31'), ($2, $4, 'B 2026', '2026-01-01', '2026-12-31')`, [yA, yB, tA, tB]);
    await q(`INSERT INTO academic_terms (id, tenant_id, academic_year_id, index, label, starts_on, ends_on, is_current) VALUES ($1, $2, $3, 1, 'A T1', '2026-01-01', '2026-12-31', true)`, [a1, tA, yA]);
    const learner = async (tenant: string, no: string) => (await q(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`, [tenant, no, `Learner ${no}`])).rows[0].id as string;
    const lA = await learner(tA, "O-1");
    const lA2 = await learner(tA, "O-2");
    const lB = await learner(tB, "O-3");
    const feeItem = (await q(`INSERT INTO finance_fee_items (tenant_id, term_id, name, amount_minor) VALUES ($1, $2, 'School fees', 1650000) RETURNING id`, [tA, a1])).rows[0].id as string;
    const invA = (await q(`INSERT INTO finance_invoices (tenant_id, learner_id, term_id, due_on) VALUES ($1, $2, $3, '2026-12-31') RETURNING id`, [tA, lA, a1])).rows[0].id as string;
    await q(`INSERT INTO finance_invoice_lines (tenant_id, invoice_id, fee_item_id, name, amount_minor) VALUES ($1, $2, $3, 'School fees', 1650000)`, [tA, invA, feeItem]);
    const chargeA = (await q(`INSERT INTO finance_charges (tenant_id, invoice_id, amount_minor, reason, created_by) VALUES ($1, $2, 180000, 'Uniform: Track suit (32-34) x 1', $3) RETURNING id`, [tA, invA, uA])).rows[0].id as string;
    const itemA = (await q(`INSERT INTO finance_uniform_items (tenant_id, name, size_label, price_minor, applies_to, created_by) VALUES ($1, 'Track suit', '32-34', 180000, 'all', $2) RETURNING id`, [tA, uA])).rows[0].id as string;
    const itemB = (await q(`INSERT INTO finance_uniform_items (tenant_id, name, price_minor, applies_to, created_by) VALUES ($1, 'Shirt', 60000, 'all', $2) RETURNING id`, [tB, uA])).rows[0].id as string;
    const saleA = (
      await q(
        `INSERT INTO finance_uniform_sales (tenant_id, batch_id, learner_id, invoice_id, uniform_item_id, item_name, size_label, quantity, unit_minor, total_minor, charge_id, sold_by)
         VALUES ($1, gen_random_uuid(), $2, $3, $4, 'Track suit', '32-34', 1, 180000, 180000, $5, $6) RETURNING id`,
        [tA, lA, invA, itemA, chargeA, uA],
      )
    ).rows[0].id as string;

    const snapshot = async () =>
      (
        await q(
          `SELECT (SELECT md5(string_agg(to_jsonb(x)::text, '|' ORDER BY x.id)) FROM finance_invoices x) AS invoices,
                  (SELECT md5(string_agg((to_jsonb(x) - 'missed_fees_run_id')::text, '|' ORDER BY x.id)) FROM finance_invoice_lines x) AS lines,
                  (SELECT md5(string_agg(to_jsonb(x)::text, '|' ORDER BY x.id)) FROM finance_charges x) AS charges,
                  (SELECT md5(string_agg(to_jsonb(x)::text, '|' ORDER BY x.id)) FROM finance_uniform_items x) AS items,
                  (SELECT md5(string_agg(to_jsonb(x)::text, '|' ORDER BY x.id)) FROM finance_uniform_sales x) AS sales`,
        )
      ).rows[0] as Record<string, string>;
    const dataBefore = await snapshot();

    // the migration under test, by the real runner
    const run = await runMigrations(ctx.pool);
    expect(run.applied).toEqual(after);
    expect((await verifyMigrations(ctx.pool)).verified).toHaveLength(all.length);
    expect((await runMigrations(ctx.pool)).applied).toEqual([]); // a second run is a no-op
    // nothing that was there changed. missed_fees_run_id is a column migration 195 (also applied by this run) adds to invoice lines: NULL on every
    // line that existed, so it is left out of the comparison and checked here
    expect(await snapshot()).toEqual(dataBefore);
    expect((await q(`SELECT count(*)::int AS n FROM finance_invoice_lines WHERE missed_fees_run_id IS NOT NULL`)).rows[0].n).toBe(0);

    // the new table starts empty, with row security enabled AND forced, tenant and owner policies, no worker access, no delete
    const t = "finance_uniform_orders";
    expect((await q(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n).toBe(0);
    expect((await q(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = $1::regclass`, [`public.${t}`])).rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    expect((await q(`SELECT policyname FROM pg_policies WHERE tablename = $1 ORDER BY policyname`, [t])).rows.map((r) => r.policyname)).toEqual([`${t}_owner`, `${t}_tenant`]);
    for (const priv of ["DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) {
      expect((await q(`SELECT has_table_privilege('figbloom_app', $1, $2) AS ok`, [`public.${t}`, priv])).rows[0].ok, priv).toBe(false);
    }
    expect((await q(`SELECT has_table_privilege('figbloom_worker', $1, 'SELECT') AS ok`, [`public.${t}`])).rows[0].ok).toBe(false);
    for (const priv of ["SELECT", "INSERT"]) expect((await q(`SELECT has_table_privilege('figbloom_app', $1, $2) AS ok`, [`public.${t}`, priv])).rows[0].ok, priv).toBe(true);
    const updatable = (await q(`SELECT column_name FROM information_schema.column_privileges WHERE grantee = 'figbloom_app' AND table_name = $1 AND privilege_type = 'UPDATE' ORDER BY column_name`, [t])).rows.map((r) => r.column_name);
    expect(updatable).toEqual(["billed_at", "cancelled_at", "cancelled_by", "quantity", "sale_id", "updated_at"]);
    const fn = (await q(`SELECT prosecdef, has_function_privilege('figbloom_app', $1, 'EXECUTE') AS app FROM pg_proc WHERE oid = $1::regprocedure`, [`public.finance_uniform_orders_guard()`])).rows[0];
    expect(fn).toEqual({ prosecdef: false, app: false });

    // the new table works against the old data: an order for an item already on the price list, billed by a sale that already existed
    const order = `INSERT INTO finance_uniform_orders (tenant_id, learner_id, uniform_item_id, quantity, created_by) VALUES ($1, $2, $3, 1, $4) RETURNING id`;
    const o1 = (await q(order, [tA, lA, itemA, uA])).rows[0].id as string;
    await expect(q(order, [tA, lA, itemA, uA])).rejects.toMatchObject({ code: "23505" }); // one waiting order per learner and item
    await expect(q(order, [tA, lA, itemB, uA])).rejects.toMatchObject({ code: "23503" }); // another school's item
    await expect(q(order, [tA, lB, itemA, uA])).rejects.toMatchObject({ code: "23503" }); // another school's learner
    await expect(q(`UPDATE finance_uniform_orders SET billed_at = now(), sale_id = $2 WHERE id = $1`, [o1, saleA])).resolves.toBeDefined(); // lA bought exactly that item in saleA
    await expect(q(`UPDATE finance_uniform_orders SET quantity = 2 WHERE id = $1`, [o1])).rejects.toMatchObject({ code: "23514" }); // final once billed
    const o2 = (await q(order, [tA, lA2, itemA, uA])).rows[0].id as string;
    await expect(q(`UPDATE finance_uniform_orders SET billed_at = now(), sale_id = $2 WHERE id = $1`, [o2, saleA])).rejects.toMatchObject({ code: expect.stringMatching(/^(23505|23514)$/) }); // that sale is lA's, and already has its order
    // nothing that was there changed
    expect(await snapshot()).toEqual(dataBefore);
  });
});
