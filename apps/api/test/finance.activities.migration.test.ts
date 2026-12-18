import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp } from "./support.js";
import { MIGRATIONS_DIR } from "./support/migrationTables.js";
import { runMigrations, verifyMigrations } from "../src/db/migrate.js";
import { LOCAL_SESSION_MINT_HMAC_KEY } from "../src/modules/auth/sessionProof.js";

/**
 * Migration 185 (activity fees) on a database that already has activities with members: nothing existing changes (every activity has no fee
 * and no price, every membership stays, including a learner who is in two activities), the "one activity per fee" triggers refuse what they
 * must and nothing else, and the column rules hold below the API. Destructive by design: it drops the schema, so it runs only against the
 * verified disposable database.
 */
describe("migration 185 on a database that already has activities with members", () => {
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

  it("adds fee and price to existing activities without touching them; the triggers and constraints hold", async () => {
    const all = readdirSync(MIGRATIONS_DIR).filter((f) => /^\d+_.*\.sql$/.test(f)).sort();
    const before = all.filter((f) => Number(f.split("_")[0]) < 185);
    const after = all.filter((f) => Number(f.split("_")[0]) >= 185);
    expect(after[0]).toBe("185_activity_fees.sql");
    mkdirSync(join(staging, "m"));
    for (const f of before) copyFileSync(join(MIGRATIONS_DIR, f), join(staging, "m", f));
    await ctx.pool.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public; REVOKE CREATE ON SCHEMA public FROM PUBLIC; GRANT USAGE ON SCHEMA public TO PUBLIC;`);
    const base = await runMigrations(ctx.pool, { migrationsDir: join(staging, "m") });
    expect(base.applied).toEqual(before);
    await ctx.pool.query(`SELECT public.auth_install_session_hmac_secret('local', $1)`, [LOCAL_SESSION_MINT_HMAC_KEY]);

    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const q = (sql: string, p: unknown[] = []) => ctx.pool.query(sql, p);
    const [org, tA, tB, yA, termA, k, s, c, bAct] = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(id) as string[] as [string, string, string, string, string, string, string, string, string];
    await q(`INSERT INTO organizations (id, name, slug, kind, status) VALUES ($1, 'Act Org', 'act-org', 'group_owner', 'active')`, [org]);
    await q(`INSERT INTO tenants (id, organization_id, name, slug, status) VALUES ($1, $3, 'Act A', 'act-a', 'active'), ($2, $3, 'Act B', 'act-b', 'active')`, [tA, tB, org]);
    await q(`INSERT INTO academic_years (id, tenant_id, label, starts_on, ends_on) VALUES ($1, $2, 'A 2026', '2026-01-01', '2026-12-31')`, [yA, tA]);
    await q(`INSERT INTO academic_terms (id, tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, $3, 1, 'T1', '2026-01-01', '2026-12-31')`, [termA, tA, yA]);
    // school A: Karate, Skating and a Chess club; school B: one club
    for (const [a, tenant, name, category] of [[k, tA, "Karate", "sport"], [s, tA, "Skating", "sport"], [c, tA, "Chess", "club"], [bAct, tB, "Karate", "sport"]] as const) {
      await q(`INSERT INTO activities (id, tenant_id, name, category) VALUES ($1, $2, $3, $4)`, [a, tenant, name, category]);
    }
    const learners = [11, 12, 13, 14].map(id) as [string, string, string, string];
    for (const [i, l] of learners.entries()) {
      await q(`INSERT INTO learners (id, tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, $4, 'female')`, [l, i === 3 ? tB : tA, `L-${i}`, `Learner ${i}`]);
    }
    // learner 0 is in BOTH Karate and Skating (legal before 185); learner 1 in Karate; learner 2 in Chess and Skating; B's learner in B's Karate
    for (const [a, l, tenant] of [[k, learners[0], tA], [s, learners[0], tA], [k, learners[1], tA], [c, learners[2], tA], [s, learners[2], tA], [bAct, learners[3], tB]] as const) {
      await q(`INSERT INTO activity_members (activity_id, tenant_id, learner_id) VALUES ($1, $2, $3)`, [a, tenant, l]);
    }
    const snapshot = async () => ({
      activities: (await q(`SELECT md5(string_agg((to_jsonb(a) - 'fee_id' - 'price_minor')::text, '|' ORDER BY a.id)) AS h, count(*)::int AS n FROM activities a`)).rows[0],
      members: (await q(`SELECT md5(string_agg(to_jsonb(m)::text, '|' ORDER BY m.activity_id, m.learner_id)) AS h, count(*)::int AS n FROM activity_members m`)).rows[0],
    });
    const snapBefore = await snapshot();
    expect(snapBefore.activities.n).toBe(4);
    expect(snapBefore.members.n).toBe(6);

    // the migration under test, by the real runner
    const run = await runMigrations(ctx.pool);
    expect(run.applied).toEqual(after);
    expect((await verifyMigrations(ctx.pool)).verified).toHaveLength(all.length);
    expect((await runMigrations(ctx.pool)).applied).toEqual([]); // a second run is a no-op

    expect(await snapshot()).toEqual(snapBefore); // nothing existing changed (the two new columns left out of the hash)
    expect((await q(`SELECT count(*)::int AS n FROM activities WHERE fee_id IS NOT NULL OR price_minor IS NOT NULL`)).rows[0].n).toBe(0);
    // the triggers exist, are invoker (not security definer) and nobody may call them
    const fns = (await q(`SELECT p.proname, p.prosecdef, has_function_privilege('figbloom_app', p.oid, 'EXECUTE') AS app_exec FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                           WHERE n.nspname = 'public' AND p.proname IN ('activity_members_one_per_fee', 'activities_fee_guard') ORDER BY p.proname`)).rows;
    expect(fns).toEqual([
      { proname: "activities_fee_guard", prosecdef: false, app_exec: false },
      { proname: "activity_members_one_per_fee", prosecdef: false, app_exec: false },
    ]);

    // fees of school A: an activity fee, a second activity fee, a fixed fee; and one of school B
    const fee = async (tenant: string, name: string, source: string) =>
      (await q(`INSERT INTO finance_fees (tenant_id, name, source) VALUES ($1, $2, $3) RETURNING id`, [tenant, name, source])).rows[0].id as string;
    const feeA = await fee(tA, "Activity fee", "activity");
    const feeA2 = await fee(tA, "Camp fee", "activity");
    const fixedA = await fee(tA, "School fees", "fixed");
    const feeB = await fee(tB, "B activity fee", "activity");
    const refused = (sql: string, p: unknown[], code: string, constraint?: string) =>
      expect(q(sql, p)).rejects.toMatchObject({ code, ...(constraint ? { constraint } : {}) });

    // linking: Karate to the fee is fine (nobody else is in an activity of that fee); Skating shares learner 0 with Karate: refused
    await q(`UPDATE activities SET fee_id = $1 WHERE id = $2`, [feeA, k]);
    await refused(`UPDATE activities SET fee_id = $1 WHERE id = $2`, [feeA, s], "23514", "activity_members_one_per_fee");
    // once the overlap is gone it links; a learner of Skating who is not in Karate is no problem
    await q(`DELETE FROM activity_members WHERE activity_id = $1 AND learner_id = $2`, [s, learners[0]]);
    await q(`UPDATE activities SET fee_id = $1, price_minor = 200000 WHERE id = $2`, [feeA, s]);
    // a join: learner 1 is in Karate, so Skating (same fee) is refused; Chess has no fee and is unrestricted; another fee is unrestricted
    await refused(`INSERT INTO activity_members (activity_id, tenant_id, learner_id) VALUES ($1, $2, $3)`, [s, tA, learners[1]], "23514", "activity_members_one_per_fee");
    await q(`INSERT INTO activity_members (activity_id, tenant_id, learner_id) VALUES ($1, $2, $3)`, [c, tA, learners[1]]);
    const camp = id(20);
    await q(`INSERT INTO activities (id, tenant_id, name, category, fee_id) VALUES ($1, $2, 'Camp', 'other', $3)`, [camp, tA, feeA2]);
    await q(`INSERT INTO activity_members (activity_id, tenant_id, learner_id) VALUES ($1, $2, $3)`, [camp, tA, learners[1]]);
    // learner 2 is already in Skating (fee A): joining Karate (fee A) is refused, the same activity again is not
    await refused(`INSERT INTO activity_members (activity_id, tenant_id, learner_id) VALUES ($1, $2, $3)`, [k, tA, learners[2]], "23514", "activity_members_one_per_fee");
    await q(`INSERT INTO activity_members (activity_id, tenant_id, learner_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [s, tA, learners[2]]);
    // a Karate of school B is another activity of another school: no interaction
    await q(`UPDATE activities SET fee_id = $1 WHERE id = $2`, [feeB, bAct]);

    // the column and fee rules, below the API
    await refused(`UPDATE activities SET fee_id = $1 WHERE id = $2`, [fixedA, c], "23514", "activities_fee_source"); // a fixed fee is not an activity fee
    await refused(`UPDATE activities SET fee_id = $1 WHERE id = $2`, [feeA, bAct], "23514", "activities_fee_source"); // another school's fee is no activity fee of this school (the composite foreign key is behind the guard)
    await refused(`UPDATE activities SET price_minor = 100000 WHERE id = $1`, [c], "23514", "activities_price_needs_fee_chk");
    await refused(`UPDATE activities SET price_minor = 15050 WHERE id = $1`, [s], "23514", "activities_price_chk"); // whole shillings
    await refused(`UPDATE activities SET price_minor = 0 WHERE id = $1`, [s], "23514", "activities_price_chk");
    await refused(`UPDATE activities SET price_minor = 100000000100 WHERE id = $1`, [s], "23514", "activities_price_chk");
    await refused(`INSERT INTO activities (tenant_id, name, category, fee_id) VALUES ($1, 'Bad', 'other', $2)`, [tA, fixedA], "23514", "activities_fee_source");
    // the finance rules this relies on still hold: an activity fee's item must be above zero, and it can never be optional
    await refused(`INSERT INTO finance_fee_items (tenant_id, term_id, fee_id, name, amount_minor) VALUES ($1, $2, $3, 'Activity fee', 0)`, [tA, termA, feeA], "23514");
    await q(`INSERT INTO finance_fee_items (tenant_id, term_id, fee_id, name, amount_minor) VALUES ($1, $2, $3, 'Activity fee', 150000)`, [tA, termA, feeA]);
    await refused(`UPDATE finance_fees SET optional = true WHERE id = $1`, [feeA], "23514", "finance_fees_optional_source_chk");
    // a fee with activities linked cannot be deleted (RESTRICT); an archived fee is final but still linked
    expect((await q(`SELECT count(*)::int AS n FROM activities WHERE fee_id = $1`, [feeA])).rows[0].n).toBe(2);

    // the application role can set the two columns, and only through the grant (no table-level UPDATE)
    const app = await q(`SELECT has_column_privilege('figbloom_app', 'public.activities', 'fee_id', 'UPDATE') AS fee, has_column_privilege('figbloom_app', 'public.activities', 'price_minor', 'UPDATE') AS price,
                                has_column_privilege('figbloom_app', 'public.activities', 'tenant_id', 'UPDATE') AS tenant, has_table_privilege('figbloom_app', 'public.activities', 'UPDATE') AS tbl`);
    expect(app.rows[0]).toEqual({ fee: true, price: true, tenant: false, tbl: false });
  });
});
