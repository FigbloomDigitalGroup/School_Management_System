import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp } from "./support.js";
import { MIGRATIONS_DIR } from "./support/migrationTables.js";
import { runMigrations, verifyMigrations } from "../src/db/migrate.js";
import { LOCAL_SESSION_MINT_HMAC_KEY } from "../src/modules/auth/sessionProof.js";

/**
 * Migration 184 (transport fare bands) on a database that already holds fee items, fees, stops and riders (migrated to 183): it adds the
 * price list, a stop's band (null), a rider's trip (two way), a fee's unit (a term, 1), changes no existing row, and is a no-op the second time.
 * Destructive by design: it drops the schema, so it runs only against the verified disposable database.
 */
describe("migration 184 on a database that already has fee items, stops and riders", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  const staging = mkdtempSync(join(tmpdir(), "figbloom-mig-183-"));

  beforeAll(async () => {
    ctx = await createTestApp();
  }, 120_000);
  afterAll(async () => {
    rmSync(staging, { recursive: true, force: true });
    await ctx.app.close();
    await ctx.pool.end();
  });

  it("keeps every fee, item, stop and rider as it was, gives them the defaults, enforces the new rules, and is a no-op the second time", async () => {
    const all = readdirSync(MIGRATIONS_DIR).filter((f) => /^\d+_.*\.sql$/.test(f)).sort();
    const before = all.filter((f) => Number(f.split("_")[0]) <= 183);
    const after = all.filter((f) => Number(f.split("_")[0]) > 183);
    expect(after[0]).toBe("184_transport_fare_bands.sql");
    mkdirSync(join(staging, "m"));
    for (const f of before) copyFileSync(join(MIGRATIONS_DIR, f), join(staging, "m", f));
    await ctx.pool.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public; REVOKE CREATE ON SCHEMA public FROM PUBLIC; GRANT USAGE ON SCHEMA public TO PUBLIC;`);
    const base = await runMigrations(ctx.pool, { migrationsDir: join(staging, "m") });
    expect(base.applied).toEqual(before);
    await ctx.pool.query(`SELECT public.auth_install_session_hmac_secret('local', $1)`, [LOCAL_SESSION_MINT_HMAC_KEY]);

    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const q = (sql: string, p: unknown[] = []) => ctx.pool.query(sql, p);
    const [org, tA, tB, yA, term, yB, termB] = [1, 2, 3, 4, 5, 6, 7].map(id) as [string, string, string, string, string, string, string];
    await q(`INSERT INTO organizations (id, name, slug, kind, status) VALUES ($1, 'Transport Org', 'transport-org', 'group_owner', 'active')`, [org]);
    await q(`INSERT INTO tenants (id, organization_id, name, slug, status) VALUES ($1, $3, 'Transport A', 'transport-a', 'active'), ($2, $3, 'Transport B', 'transport-b', 'active')`, [tA, tB, org]);
    await q(`INSERT INTO academic_years (id, tenant_id, label, starts_on, ends_on) VALUES ($1, $3, 'A 2026', '2026-01-01', '2026-12-31'), ($2, $4, 'B 2026', '2026-01-01', '2026-12-31')`, [yA, yB, tA, tB]);
    await q(`INSERT INTO academic_terms (id, tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $3, $5, 1, 'T1', '2026-01-01', '2026-12-31'), ($2, $4, $6, 1, 'T1', '2026-01-01', '2026-12-31')`, [term, termB, tA, tB, yA, yB]);
    // fee items (migration 183 gave every one a fee), two schools, an archived one
    await q(`INSERT INTO finance_fee_items (tenant_id, term_id, name, amount_minor) VALUES ($1, $2, 'School fees', 1250000), ($1, $2, 'Levy', 50000)`, [tA, term]);
    await q(`INSERT INTO finance_fee_items (tenant_id, term_id, name, amount_minor) VALUES ($1, $2, 'School fees', 800000)`, [tB, termB]);
    await q(`INSERT INTO finance_fee_items (tenant_id, term_id, name, amount_minor, active, archived_at) VALUES ($1, $2, 'Old fee', 10000, false, now())`, [tA, term]);
    // a route with stops, riders with and without a stop, and an invoice with a line
    const route = (await q(`INSERT INTO transport_routes (tenant_id, name) VALUES ($1, 'North') RETURNING id`, [tA])).rows[0].id as string;
    const stops = (await q(`INSERT INTO route_stops (tenant_id, route_id, name, sequence) VALUES ($1, $2, 'Stop 1', 1), ($1, $2, 'Stop 2', 2) RETURNING id`, [tA, route])).rows.map((r) => r.id as string);
    const learner = async (no: string) => (await q(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`, [tA, no, `Learner ${no}`])).rows[0].id as string;
    const [l1, l2, l3] = [await learner("T-1"), await learner("T-2"), await learner("T-3")];
    await q(`INSERT INTO learner_transport (tenant_id, learner_id, route_id, stop_id) VALUES ($1, $2, $5, $6), ($1, $3, $5, $7), ($1, $4, $5, NULL)`, [tA, l1, l2, l3, route, stops[0], stops[1]]);
    const inv = (await q(`INSERT INTO finance_invoices (tenant_id, learner_id, term_id, due_on) VALUES ($1, $2, $3, '2026-12-31') RETURNING id`, [tA, l1, term])).rows[0].id as string;
    const item = (await q(`SELECT id FROM finance_fee_items WHERE tenant_id = $1 AND name = 'School fees'`, [tA])).rows[0].id as string;
    await q(`INSERT INTO finance_invoice_lines (tenant_id, invoice_id, fee_item_id, name, amount_minor) VALUES ($1, $2, $3, 'School fees', 1250000)`, [tA, inv, item]);

    // education_level: added to both fee tables by migration 187 (NULL on every row that existed), which this run also applies;
    // missed_fees_run_id: added to invoice lines by migration 195 (NULL on every line that existed), also applied by this run;
    // anonymized_at: added to learners by migration 194 (NULL on every learner that existed), also applied by this run;
    // learner_id: added to both fee tables by migration 206 (NULL on every fee and item that existed), also applied by this run (left out of
    // the fee tables only: invoices and learner_transport have always had a learner_id of their own)
    const NEW = ["fare_band_id", "trip", "unit_period", "unit_count", "education_level", "missed_fees_run_id", "anonymized_at"];
    const newIn = (table: string) => (table === "finance_fees" || table === "finance_fee_items" ? [...NEW, "learner_id"] : NEW);
    const snapshot = async (table: string) =>
      (await q(`SELECT md5(string_agg((to_jsonb(r) - ${newIn(table).map((c) => `'${c}'`).join(" - ")})::text, '|' ORDER BY r.id)) AS h, count(*)::int AS n FROM ${table} r`)).rows[0] as { h: string; n: number };
    const tables = ["finance_fees", "finance_fee_items", "route_stops", "learner_transport", "finance_invoices", "finance_invoice_lines", "learners"];
    const was: Record<string, { h: string; n: number }> = Object.fromEntries(await Promise.all(tables.map(async (t) => [t, await snapshot(t)] as const)));
    expect(was.route_stops!.n).toBe(2);
    expect(was.learner_transport!.n).toBe(3);
    expect(was.finance_fees!.n).toBe(4);

    // the migration under test, by the real runner
    const run = await runMigrations(ctx.pool);
    expect(run.applied).toEqual(after);
    expect((await verifyMigrations(ctx.pool)).verified).toHaveLength(all.length);
    expect((await runMigrations(ctx.pool)).applied).toEqual([]); // a second run is a no-op

    // nothing that was there changed (only the new columns were added), and the new columns hold the defaults
    for (const t of tables) expect(await snapshot(t), t).toEqual(was[t]);
    expect((await q(`SELECT count(*)::int AS n FROM route_stops WHERE fare_band_id IS NOT NULL`)).rows[0].n).toBe(0);
    expect((await q(`SELECT count(*)::int AS n FROM finance_invoice_lines WHERE missed_fees_run_id IS NOT NULL`)).rows[0].n).toBe(0);
    expect((await q(`SELECT count(*)::int AS n FROM learners WHERE anonymized_at IS NOT NULL`)).rows[0].n).toBe(0);
    expect((await q(`SELECT count(*)::int AS n FROM finance_fees WHERE learner_id IS NOT NULL`)).rows[0].n).toBe(0);
    expect((await q(`SELECT trip, count(*)::int AS n FROM learner_transport GROUP BY trip`)).rows).toEqual([{ trip: "two_way", n: 3 }]);
    expect((await q(`SELECT unit_period, unit_count, source, count(*)::int AS n FROM finance_fees GROUP BY 1, 2, 3`)).rows).toEqual([{ unit_period: "term", unit_count: 1, source: "fixed", n: 4 }]);
    expect((await q(`SELECT count(*)::int AS n FROM transport_fare_bands`)).rows[0].n).toBe(0);
    expect((await q(`SELECT count(*)::int AS n FROM finance_invoice_lines WHERE fee_item_id = $1`, [item])).rows[0].n).toBe(1);

    // the table: forced row level security, no delete for the application role, column-level update only
    expect((await q(`SELECT relrowsecurity AS rls, relforcerowsecurity AS forced FROM pg_class WHERE relname = 'transport_fare_bands'`)).rows[0]).toEqual({ rls: true, forced: true });
    expect((await q(`SELECT has_table_privilege('figbloom_app', 'transport_fare_bands', 'DELETE') AS del, has_table_privilege('figbloom_app', 'transport_fare_bands', 'UPDATE') AS upd, has_table_privilege('figbloom_app', 'transport_fare_bands', 'SELECT') AS sel`)).rows[0]).toEqual({ del: false, upd: false, sel: true });
    expect((await q(`SELECT has_column_privilege('figbloom_app', 'route_stops', 'fare_band_id', 'UPDATE') AS stop, has_column_privilege('figbloom_app', 'learner_transport', 'trip', 'UPDATE') AS trip, has_column_privilege('figbloom_app', 'finance_fees', 'unit_count', 'UPDATE') AS unit, has_column_privilege('figbloom_app', 'transport_fare_bands', 'tenant_id', 'UPDATE') AS tenant`)).rows[0]).toEqual({ stop: true, trip: true, unit: true, tenant: false });

    // the new rules, on top of the old data
    const band = async (tenant: string, name: string, two: number, one: number | null = null) =>
      (await q(`INSERT INTO transport_fare_bands (tenant_id, name, two_way_minor, one_way_minor) VALUES ($1, $2, $3, $4) RETURNING id`, [tenant, name, two, one])).rows[0].id as string;
    const zone = await band(tA, "Zone A", 350000, 200000);
    await expect(band(tA, " zone a ", 100)).rejects.toMatchObject({ code: "23505" }); // one name per school, ignoring case and spacing
    expect(await band(tB, "Zone A", 100)).toBeTruthy(); // the same name in another school is fine
    for (const [two, one] of [[0, null], [150, null], [350000, 0], [350000, 150], [100000000100, null]] as const) {
      await expect(band(tA, `Bad ${two}/${one}`, two, one), `${two}/${one}`).rejects.toMatchObject({ code: "23514" });
    }
    await q(`UPDATE route_stops SET fare_band_id = $2 WHERE id = $1`, [stops[0], zone]);
    await expect(q(`DELETE FROM transport_fare_bands WHERE id = $1`, [zone])).rejects.toMatchObject({ code: "23503" }); // a band a stop uses cannot be removed
    await expect(q(`UPDATE route_stops SET fare_band_id = $2 WHERE id = $1`, [stops[1], await band(tB, "Zone B", 100)])).rejects.toMatchObject({ code: "23503" }); // another school's band
    await expect(q(`UPDATE transport_fare_bands SET tenant_id = $2 WHERE id = $1`, [zone, tB])).rejects.toBeDefined(); // a band never moves
    await expect(q(`UPDATE learner_transport SET trip = 'both' WHERE learner_id = $1`, [l1])).rejects.toMatchObject({ code: "23514" });
    expect((await q(`UPDATE learner_transport SET trip = 'one_way' WHERE learner_id = $1 RETURNING trip`, [l1])).rows[0].trip).toBe("one_way");
    // a fee's unit: only a transport fee has one
    await expect(q(`INSERT INTO finance_fees (tenant_id, name, unit_period) VALUES ($1, 'Fixed monthly', 'month')`, [tA])).rejects.toMatchObject({ code: "23514" });
    await expect(q(`INSERT INTO finance_fees (tenant_id, name, unit_count) VALUES ($1, 'Fixed x3', 3)`, [tA])).rejects.toMatchObject({ code: "23514" });
    await expect(q(`INSERT INTO finance_fees (tenant_id, name, source, unit_count) VALUES ($1, 'Term x3', 'transport', 3)`, [tA])).rejects.toMatchObject({ code: "23514" }); // a per-term fee is one unit
    await expect(q(`INSERT INTO finance_fees (tenant_id, name, source, unit_period, unit_count) VALUES ($1, 'Bad period', 'transport', 'year', 1)`, [tA])).rejects.toMatchObject({ code: "23514" });
    await expect(q(`INSERT INTO finance_fees (tenant_id, name, source, unit_period, unit_count) VALUES ($1, 'Too many', 'transport', 'month', 13)`, [tA])).rejects.toMatchObject({ code: "23514" });
    const transport = (await q(`INSERT INTO finance_fees (tenant_id, name, source, unit_period, unit_count) VALUES ($1, 'Transport', 'transport', 'month', 3) RETURNING id`, [tA])).rows[0].id as string;
    // a transport item carries 0 (migration 183's trigger), a fixed one cannot
    await q(`INSERT INTO finance_fee_items (tenant_id, term_id, fee_id, name, amount_minor) VALUES ($1, $2, $3, 'Transport', 0)`, [tA, term, transport]);
    await expect(q(`INSERT INTO finance_fee_items (tenant_id, term_id, fee_id, name, amount_minor) VALUES ($1, $2, $3, 'Levy again', 0)`, [tA, term, (await q(`SELECT fee_id FROM finance_fee_items WHERE name = 'Levy'`)).rows[0].fee_id])).rejects.toMatchObject({ code: "23514" });
  });
});
