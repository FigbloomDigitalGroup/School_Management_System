import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp } from "./support.js";
import { MIGRATIONS_DIR } from "./support/migrationTables.js";
import { runMigrations, verifyMigrations } from "../src/db/migrate.js";
import { LOCAL_SESSION_MINT_HMAC_KEY } from "../src/modules/auth/sessionProof.js";

/**
 * Migration 183 (fee structure core) on a database that already holds fee items: the backfill gives every item a fee. One fee per
 * (school, name ignoring case and spacing, scope) over the ACTIVE items, so "School fees" in three terms is one fee; two active items of
 * one name in ONE term must stay two fees; every archived item gets its own archived fee; two schools never share a fee; no item is
 * renamed, re-priced or re-stamped; and an item inserted WITHOUT a fee afterwards (the previous release) still works.
 * Destructive by design: it drops the schema, so it runs only against the verified disposable database.
 */
describe("migration 183 on a database that already has fee items", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  const staging = mkdtempSync(join(tmpdir(), "figbloom-mig-182-"));

  beforeAll(async () => {
    ctx = await createTestApp();
  }, 120_000);
  afterAll(async () => {
    rmSync(staging, { recursive: true, force: true });
    await ctx.app.close();
    await ctx.pool.end();
  });

  it("backfills duplicate names in one term, archived items and two schools; changes no item; is a no-op the second time", async () => {
    const all = readdirSync(MIGRATIONS_DIR).filter((f) => /^\d+_.*\.sql$/.test(f)).sort();
    const before = all.filter((f) => Number(f.split("_")[0]) <= 182);
    const after = all.filter((f) => Number(f.split("_")[0]) > 182);
    expect(after[0]).toBe("183_fee_structure_core.sql");
    mkdirSync(join(staging, "m"));
    for (const f of before) copyFileSync(join(MIGRATIONS_DIR, f), join(staging, "m", f));
    await ctx.pool.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public; REVOKE CREATE ON SCHEMA public FROM PUBLIC; GRANT USAGE ON SCHEMA public TO PUBLIC;`);
    const base = await runMigrations(ctx.pool, { migrationsDir: join(staging, "m") });
    expect(base.applied).toEqual(before);
    await ctx.pool.query(`SELECT public.auth_install_session_hmac_secret('local', $1)`, [LOCAL_SESSION_MINT_HMAC_KEY]);

    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const q = (sql: string, p: unknown[] = []) => ctx.pool.query(sql, p);
    const [org, tA, tB, yA, a1, a2, a3, yB, b1, b2] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(id) as [string, string, string, string, string, string, string, string, string, string];
    await q(`INSERT INTO organizations (id, name, slug, kind, status) VALUES ($1, 'Fee Org', 'fee-org', 'group_owner', 'active')`, [org]);
    await q(`INSERT INTO tenants (id, organization_id, name, slug, status) VALUES ($1, $3, 'Fee A', 'fee-a', 'active'), ($2, $3, 'Fee B', 'fee-b', 'active')`, [tA, tB, org]);
    await q(`INSERT INTO academic_years (id, tenant_id, label, starts_on, ends_on) VALUES ($1, $3, 'A 2026', '2026-01-01', '2026-12-31'), ($2, $4, 'B 2026', '2026-01-01', '2026-12-31')`, [yA, yB, tA, tB]);
    for (const [t, y, tenant, n] of [[a1, yA, tA, 1], [a2, yA, tA, 2], [a3, yA, tA, 3], [b1, yB, tB, 1], [b2, yB, tB, 2]] as const) {
      await q(`INSERT INTO academic_terms (id, tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, $3, $4, $5, '2026-01-01', '2026-12-31')`, [t, tenant, y, n, `T${n}`]);
    }
    // items are inserted one by one so created_at increases (the order decides which duplicate is "the first" of its term)
    let seqNo = 0;
    const item = async (key: string, tenant: string, term: string, name: string, amount: number, scope = "all", level: number | null = null, active = true) => {
      const r = await q(
        `INSERT INTO finance_fee_items (tenant_id, term_id, name, amount_minor, applies_to, form_level, active, archived_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $7 THEN NULL ELSE '2026-02-01T00:00:00Z'::timestamptz END, '2026-01-01T00:00:00Z'::timestamptz + $8 * interval '1 minute', '2026-03-03T03:03:03Z') RETURNING id`,
        [tenant, term, name, amount, scope, level, active, ++seqNo],
      );
      return [key, r.rows[0].id as string] as const;
    };
    const items = new Map<string, string>();
    const add = async (...args: Parameters<typeof item>) => {
      const [k, v] = await item(...args);
      items.set(k, v);
    };
    // school A: "School fees" in all three terms (one fee), a second active "school fees " in term 1 only (a second fee: the same name twice in one term),
    // a levy of form 4 in two terms (one fee) and of form 5 (another), "Levy" for all and for day learners (two fees), archived items (each its own fee)
    await add("sf1", tA, a1, "School fees", 1_250_000);
    await add("sf1b", tA, a1, "school fees ", 300_000);
    await add("sf2", tA, a2, "School fees", 1_250_000);
    await add("sf3", tA, a3, "SCHOOL FEES", 1_300_000);
    await add("l4a", tA, a1, "Levy", 100_000, "form_level", 4);
    await add("l4b", tA, a2, "Levy", 100_000, "form_level", 4);
    await add("l5", tA, a1, "Levy", 100_000, "form_level", 5);
    await add("lall", tA, a1, "Levy", 50_000, "all");
    await add("lday", tA, a1, "Levy", 50_000, "day");
    await add("old1", tA, a1, "Old fee", 10_000, "all", null, false);
    await add("old2", tA, a1, "Old fee", 20_000, "all", null, false);
    await add("sfold", tA, a2, "School fees", 999_900, "all", null, false); // an archived version of an active fee: not folded into it
    // school B: the same names, its own terms: never shares a fee with school A
    await add("bsf1", tB, b1, "School fees", 800_000);
    await add("bsf2", tB, b2, "School fees", 800_000);
    await add("bold", tB, b1, "Old fee", 10_000, "all", null, false);
    const snapshot = async () =>
      (await q(`SELECT md5(string_agg((to_jsonb(i) - 'fee_id' - 'education_level' - 'learner_id')::text, '|' ORDER BY i.id)) AS h, count(*)::int AS n FROM finance_fee_items i`)).rows[0] as { h: string; n: number };
    const itemsBefore = await snapshot();
    expect(itemsBefore.n).toBe(15);

    // an existing invoice line must still hang off its item
    const learner = (await q(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, 'F-1', 'Fee Learner', 'female') RETURNING id`, [tA])).rows[0].id as string;
    const inv = (await q(`INSERT INTO finance_invoices (tenant_id, learner_id, term_id, due_on) VALUES ($1, $2, $3, '2026-12-31') RETURNING id`, [tA, learner, a1])).rows[0].id as string;
    await q(`INSERT INTO finance_invoice_lines (tenant_id, invoice_id, fee_item_id, name, amount_minor) VALUES ($1, $2, $3, 'School fees', 1250000)`, [tA, inv, items.get("sf1")]);

    // 3. the migration under test, by the real runner
    const run = await runMigrations(ctx.pool);
    expect(run.applied).toEqual(after);
    expect((await verifyMigrations(ctx.pool)).verified).toHaveLength(all.length);
    expect((await runMigrations(ctx.pool)).applied).toEqual([]); // a second run is a no-op

    const feeOf = async (k: string) => (await q(`SELECT fee_id FROM finance_fee_items WHERE id = $1`, [items.get(k)])).rows[0].fee_id as string;
    expect((await q(`SELECT count(*)::int AS n FROM finance_fee_items WHERE fee_id IS NULL`)).rows[0].n).toBe(0);
    // one fee across terms
    expect(new Set([await feeOf("sf1"), await feeOf("sf2"), await feeOf("sf3")]).size).toBe(1);
    expect(new Set([await feeOf("l4a"), await feeOf("l4b")]).size).toBe(1);
    // the same name twice in ONE term: two fees (and the second one is not the first's term 2 or 3 item)
    expect(await feeOf("sf1b")).not.toBe(await feeOf("sf1"));
    // other scope, other fee
    expect(new Set([await feeOf("l4a"), await feeOf("l5"), await feeOf("lall"), await feeOf("lday")]).size).toBe(4);
    // archived: each item its own archived fee, never folded into the active fee of the same name
    const archived = [await feeOf("old1"), await feeOf("old2"), await feeOf("sfold"), await feeOf("bold")];
    expect(new Set(archived).size).toBe(4);
    expect(new Set([...archived, await feeOf("sf1")]).size).toBe(5);
    const arch = (await q(`SELECT active, archived_at FROM finance_fees WHERE id = ANY($1::uuid[])`, [archived])).rows;
    expect(arch.every((r) => r.active === false && r.archived_at !== null)).toBe(true);
    // two schools never share a fee, and a fee's school is its items' school
    expect(new Set([await feeOf("sf1"), await feeOf("bsf1")]).size).toBe(2);
    expect(await feeOf("bsf1")).toBe(await feeOf("bsf2"));
    expect((await q(`SELECT count(*)::int AS n FROM finance_fee_items i JOIN finance_fees f ON f.id = i.fee_id WHERE f.tenant_id <> i.tenant_id`)).rows[0].n).toBe(0);
    // fee count: A has sf, sf1b, levy4, levy5, levy-all, levy-day (6 active) + 3 archived; B has 1 active + 1 archived
    expect((await q(`SELECT count(*) FILTER (WHERE active)::int AS a, count(*) FILTER (WHERE NOT active)::int AS d FROM finance_fees WHERE tenant_id = $1`, [tA])).rows[0]).toEqual({ a: 6, d: 3 });
    expect((await q(`SELECT count(*) FILTER (WHERE active)::int AS a, count(*) FILTER (WHERE NOT active)::int AS d FROM finance_fees WHERE tenant_id = $1`, [tB])).rows[0]).toEqual({ a: 1, d: 1 });
    // fee definitions: plain defaults, the newest item's name, the item's scope
    const sf = (await q(`SELECT name, frequency, new_learners_only, optional, source, applies_to, form_level, category_id FROM finance_fees WHERE id = $1`, [await feeOf("sf1")])).rows[0];
    expect(sf).toEqual({ name: "SCHOOL FEES", frequency: "term", new_learners_only: false, optional: false, source: "fixed", applies_to: "all", form_level: null, category_id: null });
    expect((await q(`SELECT applies_to, form_level FROM finance_fees WHERE id = $1`, [await feeOf("l4a")])).rows[0]).toEqual({ applies_to: "form_level", form_level: 4 });
    // no item was renamed, re-priced, re-stamped or archived by the migration (only fee_id and, from migrations 187 and 206, education_level and learner_id were added)
    // migration 187: every fee and item that existed keeps the old number-only meaning (no level)
    expect((await q(`SELECT count(*)::int AS n FROM finance_fee_items WHERE education_level IS NOT NULL`)).rows[0].n).toBe(0);
    expect((await q(`SELECT count(*)::int AS n FROM finance_fees WHERE education_level IS NOT NULL`)).rows[0].n).toBe(0);
    // migration 206: no fee or item that existed is for one learner
    expect((await q(`SELECT count(*)::int AS n FROM finance_fee_items WHERE learner_id IS NOT NULL OR applies_to = 'learner'`)).rows[0].n).toBe(0);
    expect((await q(`SELECT count(*)::int AS n FROM finance_fees WHERE learner_id IS NOT NULL OR applies_to = 'learner'`)).rows[0].n).toBe(0);
    expect(await snapshot()).toEqual(itemsBefore);
    // the invoice line still hangs off its item
    expect((await q(`SELECT count(*)::int AS n FROM finance_invoice_lines WHERE fee_item_id = $1`, [items.get("sf1")])).rows[0].n).toBe(1);
    expect((await q(`SELECT category_name, category_order FROM finance_invoice_lines WHERE invoice_id = $1`, [inv])).rows[0]).toEqual({ category_name: null, category_order: 0 });
    // the unique "one active amount per fee and term" holds
    await expect(q(`INSERT INTO finance_fee_items (tenant_id, term_id, fee_id, name, amount_minor) VALUES ($1, $2, $3, 'School fees', 100)`, [tA, a1, await feeOf("sf1")])).rejects.toMatchObject({ code: "23505" });
    // learners start as continuing
    expect((await q(`SELECT new_admission FROM learners WHERE id = $1`, [learner])).rows[0].new_admission).toBe(false);

    // the previous release (an item with no fee): joins the plain fee of that name that has no item in the term yet, else makes its own
    const legacy = async (tenant: string, term: string, name: string, amount: number, scope = "all", level: number | null = null) =>
      (await q(`INSERT INTO finance_fee_items (tenant_id, term_id, name, amount_minor, applies_to, form_level) VALUES ($1, $2, $3, $4, $5, $6) RETURNING fee_id`, [tenant, term, name, amount, scope, level])).rows[0].fee_id as string;
    expect(await legacy(tA, a3, "school fees", 100_000, "all")).not.toBe(await feeOf("sf1")); // term 3 already has the fee's item: its own fee
    expect(await legacy(tA, a3, "Levy", 100_000, "form_level", 4)).toBe(await feeOf("l4a")); // term 3 has no Levy form 4 yet: joins the fee
    expect(await legacy(tB, b2, "Brand new", 100_000)).toBeTruthy();
    // a fee that is yearly, new-comers-only or optional is never joined by a legacy item
    await q(`UPDATE finance_fees SET frequency = 'year' WHERE id = $1`, [await feeOf("l5")]);
    expect(await legacy(tA, a2, "Levy", 100_000, "form_level", 5)).not.toBe(await feeOf("l5"));
  });
});
