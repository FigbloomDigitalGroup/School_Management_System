import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp } from "./support.js";
import { MIGRATIONS_DIR } from "./support/migrationTables.js";
import { runMigrations, verifyMigrations } from "../src/db/migrate.js";
import { LOCAL_SESSION_MINT_HMAC_KEY } from "../src/modules/auth/sessionProof.js";

/**
 * Migration 189 (a uniform item names a level) on a database that already holds a price list: the migration only ADDS a nullable column, a CHECK, a
 * column grant, and swaps the unique index for a looser one. Every existing item has no level and means what it meant (every class at that year
 * number), is not changed in any other column, and the old uniqueness still holds for items that name no level. Destructive by design: it drops
 * the schema, so it runs only against the verified disposable database.
 */
describe("migration 189 on a database that already has a uniform price list", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  const staging = mkdtempSync(join(tmpdir(), "figbloom-mig-188-"));

  beforeAll(async () => {
    ctx = await createTestApp();
  }, 120_000);
  afterAll(async () => {
    rmSync(staging, { recursive: true, force: true });
    await ctx.app.close();
    await ctx.pool.end();
  });

  it("leaves every existing item with no level and otherwise as it was; the level then works beside the old key; a second run is a no-op", async () => {
    const all = readdirSync(MIGRATIONS_DIR).filter((f) => /^\d+_.*\.sql$/.test(f)).sort();
    const before = all.filter((f) => Number(f.split("_")[0]) <= 188);
    const after = all.filter((f) => Number(f.split("_")[0]) > 188);
    expect(after[0]).toBe("189_uniform_audience_level.sql");
    mkdirSync(join(staging, "m"));
    for (const f of before) copyFileSync(join(MIGRATIONS_DIR, f), join(staging, "m", f));
    await ctx.pool.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public; REVOKE CREATE ON SCHEMA public FROM PUBLIC; GRANT USAGE ON SCHEMA public TO PUBLIC;`);
    expect((await runMigrations(ctx.pool, { migrationsDir: join(staging, "m") })).applied).toEqual(before);
    await ctx.pool.query(`SELECT public.auth_install_session_hmac_secret('local', $1)`, [LOCAL_SESSION_MINT_HMAC_KEY]);

    const q = (sql: string, p: unknown[] = []) => ctx.pool.query(sql, p);
    const org = (await q(`INSERT INTO organizations (name, slug, kind, status) VALUES ('Uni Org', 'uni-org-189', 'group_owner', 'active') RETURNING id`)).rows[0].id as string;
    const tenant = (await q(`INSERT INTO tenants (organization_id, name, slug, status) VALUES ($1, 'Uni 189', 'uni-189', 'active') RETURNING id`, [org])).rows[0].id as string;
    const insert = (name: string, size: string | null, applies: string, level: number | null) =>
      q(`INSERT INTO finance_uniform_items (tenant_id, name, size_label, price_minor, applies_to, form_level) VALUES ($1, $2, $3, 90000, $4, $5)`, [tenant, name, size, applies, level]);
    await insert("Jersey", "M", "all", null);
    await insert("Jersey", "M", "form_level", 1);
    await insert("Jersey", "M", "form_level", 4);
    await insert("Tie", null, "all", null);

    const snapshot = async () =>
      (await q(`SELECT id, name, size_label, price_minor::text, applies_to, form_level, active, created_at FROM finance_uniform_items WHERE tenant_id = $1 ORDER BY id`, [tenant])).rows;
    const dataBefore = await snapshot();
    expect(dataBefore).toHaveLength(4);

    expect((await runMigrations(ctx.pool)).applied).toEqual(after);
    expect((await verifyMigrations(ctx.pool)).verified).toHaveLength(all.length);
    expect((await runMigrations(ctx.pool)).applied).toEqual([]); // a second run is a no-op

    // nothing that was there changed, and none of it names a level (NULL: every class at that year number)
    expect(await snapshot()).toEqual(dataBefore);
    expect((await q(`SELECT count(*)::int AS n FROM finance_uniform_items WHERE tenant_id = $1 AND education_level IS NULL`, [tenant])).rows[0].n).toBe(4);

    // the old key still holds for items with no level ...
    await expect(insert(" JERSEY", "m ", "form_level", 1)).rejects.toMatchObject({ code: "23505" });
    // ... and the level is part of it now: the same item, size and year for each level is its own item, a repeat of one is not
    const withLevel = (level: string, year: number) =>
      q(`INSERT INTO finance_uniform_items (tenant_id, name, size_label, price_minor, applies_to, form_level, education_level) VALUES ($1, 'Jersey', 'M', 90000, 'form_level', $2, $3)`, [tenant, year, level]);
    for (const level of ["playgroup", "pre_primary", "primary", "secondary"]) await withLevel(level, 1);
    await expect(withLevel("primary", 1)).rejects.toMatchObject({ code: "23505" });
    // the CHECK: a level only with a year group, and only a year the level takes
    await expect(withLevel("primary", 7)).rejects.toMatchObject({ code: "23514" });
    await expect(withLevel("playgroup", 2)).rejects.toMatchObject({ code: "23514" });
    await expect(q(`INSERT INTO finance_uniform_items (tenant_id, name, price_minor, applies_to, education_level) VALUES ($1, 'Bag', 90000, 'all', 'primary')`, [tenant])).rejects.toMatchObject({ code: "23514" });

    // the application role may change the level (one more updatable column) and still nothing it could not before
    const updatable = (await q(`SELECT column_name FROM information_schema.column_privileges WHERE grantee = 'figbloom_app' AND table_name = 'finance_uniform_items' AND privilege_type = 'UPDATE' ORDER BY column_name`)).rows.map((r) => r.column_name);
    expect(updatable).toEqual(["active", "applies_to", "education_level", "form_level", "name", "price_minor", "size_label", "updated_at"]);
    for (const priv of ["DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) {
      expect((await q(`SELECT has_table_privilege('figbloom_app', 'public.finance_uniform_items', $1) AS ok`, [priv])).rows[0].ok, priv).toBe(false);
    }
  }, 180_000);
});
