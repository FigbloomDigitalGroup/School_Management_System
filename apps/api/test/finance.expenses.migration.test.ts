import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp } from "./support.js";
import { MIGRATIONS_DIR } from "./support/migrationTables.js";
import { runMigrations, verifyMigrations } from "../src/db/migrate.js";
import { LOCAL_SESSION_MINT_HMAC_KEY } from "../src/modules/auth/sessionProof.js";

/**
 * Migration 213 (expenses and other income) on a database that is already in use: it only ADDS three tables, two permissions with their four
 * role rows, and three trigger functions. Every row of every other table is byte for byte what it was. Every school there is, and every one
 * created later, gets the same ready-made categories; the two entry tables start empty; row security is forced; the app holds only the
 * grants the design allows and the worker none. A school that has recorded nothing can still be removed, one that has recorded something
 * cannot. Destructive by design: it drops the schema, so it runs only against the verified disposable database.
 */
describe("migration 213 on a database that is already in use", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  const staging = mkdtempSync(join(tmpdir(), "figbloom-mig-213-"));
  const NEW_TABLES = ["finance_expense_categories", "finance_expenses", "finance_other_income"];

  beforeAll(async () => {
    ctx = await createTestApp();
  }, 120_000);
  afterAll(async () => {
    rmSync(staging, { recursive: true, force: true });
    await ctx.app.close();
    await ctx.pool.end();
  });

  it("adds the expense tables, the permissions and the ready-made categories, and touches nothing that was there; is a no-op the second time", async () => {
    const all = readdirSync(MIGRATIONS_DIR).filter((f) => /^\d+_.*\.sql$/.test(f)).sort();
    const upTo = (n: number) => all.filter((f) => Number(f.split("_")[0]) <= n);
    const NAME = "213_expenses_and_other_income.sql";
    expect(upTo(213).at(-1)).toBe(NAME);
    const dir = join(staging, "m");
    mkdirSync(dir);
    for (const f of upTo(212)) copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
    await ctx.pool.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public; REVOKE CREATE ON SCHEMA public FROM PUBLIC; GRANT USAGE ON SCHEMA public TO PUBLIC;`);
    expect((await runMigrations(ctx.pool, { migrationsDir: dir })).applied).toEqual(upTo(212));
    await ctx.pool.query(`SELECT public.auth_install_session_hmac_secret('local', $1)`, [LOCAL_SESSION_MINT_HMAC_KEY]);

    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const q = (sql: string, p: unknown[] = []) => ctx.pool.query(sql, p);
    const [org, tA, tB, uA, yA, a1, lA] = [1, 2, 3, 4, 5, 6, 7].map(id) as [string, string, string, string, string, string, string];
    await q(`INSERT INTO organizations (id, name, slug, kind, status) VALUES ($1, 'Exp Org', 'exp-org', 'group_owner', 'active')`, [org]);
    await q(`INSERT INTO tenants (id, organization_id, name, slug, status) VALUES ($1, $3, 'Exp A', 'exp-a', 'active'), ($2, $3, 'Exp B', 'exp-b', 'suspended')`, [tA, tB, org]);
    await q(`INSERT INTO users (id, email, password_hash, full_name, status) VALUES ($1, 'exp-admin@example.com', 'x', 'Exp Admin', 'active')`, [uA]);
    await q(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'school_admin', 'AD-0001')`, [uA, tA]);
    await q(`INSERT INTO academic_years (id, tenant_id, label, starts_on, ends_on) VALUES ($1, $2, 'A 2026', '2026-01-01', '2026-12-31')`, [yA, tA]);
    await q(`INSERT INTO academic_terms (id, tenant_id, academic_year_id, index, label, starts_on, ends_on, is_current) VALUES ($1, $2, $3, 1, 'A T1', '2026-01-01', '2026-12-31', true)`, [a1, tA, yA]);
    await q(`INSERT INTO learners (id, tenant_id, admission_no, full_name, gender) VALUES ($1, $2, 'E-1', 'Learner E-1', 'female')`, [lA, tA]);
    const fee = (await q(`INSERT INTO finance_fee_items (tenant_id, term_id, name, amount_minor) VALUES ($1, $2, 'School fees', 1650000) RETURNING id`, [tA, a1])).rows[0].id as string;
    const invoice = (await q(`INSERT INTO finance_invoices (tenant_id, learner_id, term_id, due_on) VALUES ($1, $2, $3, '2026-12-31') RETURNING id`, [tA, lA, a1])).rows[0].id as string;
    await q(`INSERT INTO finance_invoice_lines (tenant_id, invoice_id, fee_item_id, name, amount_minor) VALUES ($1, $2, $3, 'School fees', 1650000)`, [tA, invoice, fee]);
    await q(`INSERT INTO finance_payments (tenant_id, invoice_id, amount_minor, method, status, recorded_by, completed_at) VALUES ($1, $2, 500000, 'cash', 'success', $3, now())`, [tA, invoice, uA]);

    // every row of every table there is, by table
    const tables = async () => (await q(`SELECT c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY c.relname`)).rows.map((r) => r.t as string);
    const contents = async (names: string[]) => {
      const out: Record<string, string> = {};
      for (const t of names) out[t] = (await q(`SELECT count(*)::text || ' ' || coalesce(md5(string_agg(to_jsonb(x)::text, '|' ORDER BY to_jsonb(x)::text)), '') AS h FROM public.${t} x`)).rows[0].h as string;
      return out;
    };
    const GROWS = ["permissions", "role_permissions", "schema_migrations"]; // checked on their own below
    const old = (await tables()).filter((t) => !GROWS.includes(t));
    expect(old.length).toBeGreaterThan(100);
    const before = await contents(old);
    const roleRows = async () => (await q(`SELECT role || ' ' || permission_code AS r FROM role_permissions ORDER BY 1`)).rows.map((r) => r.r as string);
    const codes = async () => (await q(`SELECT code FROM permissions ORDER BY 1`)).rows.map((r) => r.code as string);
    const [rolesBefore, codesBefore] = [await roleRows(), await codes()];

    // the migration under test, on its own, by the real runner
    copyFileSync(join(MIGRATIONS_DIR, NAME), join(dir, NAME));
    expect((await runMigrations(ctx.pool, { migrationsDir: dir })).applied).toEqual([NAME]);
    expect((await runMigrations(ctx.pool, { migrationsDir: dir })).applied).toEqual([]);

    // nothing that was there changed, and only these three tables are new
    expect(await contents(old)).toEqual(before);
    expect((await tables()).filter((t) => !old.includes(t) && !GROWS.includes(t))).toEqual(NEW_TABLES);
    expect((await codes()).filter((c) => !codesBefore.includes(c))).toEqual(["resource.expense.read", "resource.expense.write"]);
    expect(await codes()).toHaveLength(codesBefore.length + 2);
    expect((await roleRows()).filter((r) => !rolesBefore.includes(r))).toEqual(["school_admin resource.expense.read", "school_admin resource.expense.write", "super_admin resource.expense.read", "super_admin resource.expense.write"]);
    expect(await roleRows()).toHaveLength(rolesBefore.length + 4);

    // the ready-made categories: the same for the schools there were (a suspended one too) and for one created now
    const list = async (tenant: string) => (await q(`SELECT name, sort_order, archived_at, created_by FROM finance_expense_categories WHERE tenant_id = $1 ORDER BY sort_order, name`, [tenant])).rows;
    const [tC, tD] = [id(8), id(9)];
    await q(`INSERT INTO tenants (id, organization_id, name, slug, status) VALUES ($1, $3, 'Exp C', 'exp-c', 'active'), ($2, $3, 'Exp D', 'exp-d', 'active')`, [tC, tD, org]);
    const ready = await list(tA);
    expect(ready.map((r) => r.name)).toEqual([
      "Salaries",
      "Food",
      "Transport and fuel",
      "Water, power and internet",
      "Repairs",
      "Teaching materials",
      "Office and printing",
      "Cleaning and security",
      "Exams and activities",
      "Rent",
      "Licences and insurance",
      "Bank charges",
      "Refunds to parents",
      "Other",
    ]);
    expect(ready.every((r) => r.archived_at === null && r.created_by === null)).toBe(true);
    for (const t of [tB, tC, tD]) expect(await list(t)).toEqual(ready);
    for (const t of ["finance_expenses", "finance_other_income"]) expect((await q(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n, t).toBe(0);

    // row security enabled AND forced, a tenant and an owner policy, no worker policy; no privilege beyond the design
    const allowed = async (role: string, t: string, privilege: string) => (await q(`SELECT has_table_privilege($1, $2, $3) AS ok`, [role, `public.${t}`, privilege])).rows[0].ok as boolean;
    for (const t of NEW_TABLES) {
      expect((await q(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = $1::regclass`, [`public.${t}`])).rows[0], t).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      expect((await q(`SELECT policyname FROM pg_policies WHERE tablename = $1 ORDER BY policyname`, [t])).rows.map((r) => r.policyname), t).toEqual([`${t}_owner`, `${t}_tenant`]);
      for (const p of ["SELECT", "INSERT"]) expect(await allowed("figbloom_app", t, p), `${t} ${p}`).toBe(true);
      for (const p of ["UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) expect(await allowed("figbloom_app", t, p), `${t} ${p}`).toBe(false);
      for (const p of ["SELECT", "INSERT", "UPDATE", "DELETE"]) expect(await allowed("figbloom_worker", t, p), `${t} ${p} by the worker`).toBe(false);
    }
    const updatable = async (t: string) =>
      (await q(`SELECT column_name FROM information_schema.column_privileges WHERE grantee = 'figbloom_app' AND table_name = $1 AND privilege_type = 'UPDATE' ORDER BY column_name`, [t])).rows.map((r) => r.column_name);
    expect(await updatable("finance_expense_categories")).toEqual(["archived_at", "name", "sort_order"]);
    expect(await updatable("finance_expenses")).toEqual(["amount_minor", "category_id", "method", "note", "payee", "reference", "spent_on", "updated_by", "void_reason", "voided_at", "voided_by"]);
    expect(await updatable("finance_other_income")).toEqual(["amount_minor", "method", "note", "received_on", "reference", "source", "updated_by", "void_reason", "voided_at", "voided_by"]);
    for (const [fn, definer] of [["finance_expense_categories_guard()", false], ["finance_money_entries_guard()", false], ["finance_expense_categories_seed()", true]] as const) {
      const row = (await q(`SELECT prosecdef, proconfig, has_function_privilege('figbloom_app', oid, 'EXECUTE') AS app, has_function_privilege('figbloom_worker', oid, 'EXECUTE') AS worker FROM pg_proc WHERE oid = $1::regprocedure`, [`public.${fn}`])).rows[0];
      expect(row, fn).toEqual({ prosecdef: definer, proconfig: ["search_path=pg_catalog, pg_temp"], app: false, worker: false });
    }

    // a school with nothing recorded can still be removed, its own categories with it; one with an expense, or other income, cannot
    const food = (await q(`SELECT id FROM finance_expense_categories WHERE tenant_id = $1 AND name = 'Food'`, [tC])).rows[0].id as string;
    await q(`INSERT INTO finance_expenses (tenant_id, spent_on, category_id, amount_minor, payee, method, created_by) VALUES ($1, '2026-02-10', $2, 100, 'Someone', 'cash', $3)`, [tC, food, uA]);
    await expect(q(`DELETE FROM tenants WHERE id = $1`, [tC])).rejects.toMatchObject({ code: "23503" });
    await q(`INSERT INTO finance_other_income (tenant_id, received_on, source, amount_minor, method, created_by) VALUES ($1, '2026-02-10', 'Someone', 100, 'cash', $2)`, [tD, uA]);
    await expect(q(`DELETE FROM tenants WHERE id = $1`, [tD])).rejects.toMatchObject({ code: "23503" });
    await expect(q(`DELETE FROM finance_expense_categories WHERE id = $1`, [food])).rejects.toMatchObject({ code: "23503" });
    await q(`DELETE FROM finance_other_income WHERE tenant_id = $1`, [tD]);
    expect((await q(`DELETE FROM tenants WHERE id = $1`, [tD])).rowCount).toBe(1);
    expect(await list(tD)).toEqual([]);
    expect(await list(tA)).toEqual(ready);

    // whatever migrations come later apply on top of it
    expect((await runMigrations(ctx.pool)).applied).toEqual(all.filter((f) => Number(f.split("_")[0]) > 213));
    expect((await verifyMigrations(ctx.pool)).verified).toHaveLength(all.length);
  });
});
