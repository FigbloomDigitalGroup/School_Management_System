import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertReadOnlySql, carriedFor, guardClient, renderMarkdown, runInventory, writeReports } from "./inventory.mjs";

const T1 = "11111111-1111-4111-8111-111111111111";
const T2 = "22222222-2222-4222-8222-222222222222";
const SESSION = ["SET default_transaction_read_only = on", "BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ", "SET LOCAL statement_timeout = '60s'", "ROLLBACK"];

type Col = [string, string, string];
const baseColumns: Col[] = [
  ["students", "tenant_id", "uuid"], ["students", "active", "boolean"], ["students", "archived_at", "timestamp with time zone"],
  ["students", "gender", "text"], ["students", "date_of_birth", "date"],
  ["guardians", "tenant_id", "uuid"], ["guardians", "profile_id", "uuid"],
  ["profiles", "id", "uuid"], ["profiles", "tenant_id", "uuid"], ["profiles", "role", "USER-DEFINED"], ["profiles", "email", "text"], ["profiles", "phone", "text"], ["profiles", "archived_at", "timestamp with time zone"],
  ["terms", "tenant_id", "uuid"], ["terms", "year", "integer"],
  ["classes", "tenant_id", "uuid"],
  ["school_roles", "tenant_id", "uuid"],
  ["staff_role_assignments", "tenant_id", "uuid"], ["staff_role_assignments", "profile_id", "uuid"],
  ["fee_items", "tenant_id", "uuid"],
  ["tenants", "id", "uuid"], // no tenant_id: not counted per school
];

/** A stand-in for the Supabase database: answers each query the inventory sends, and remembers every statement. */
function fakeDb(opts: { columns?: Col[]; tenants?: unknown[]; bypass?: boolean } = {}) {
  const seen: string[] = [];
  const params: unknown[][] = [];
  const tenants = opts.tenants ?? [
    // `name` is here on purpose: the report must never carry it.
    { id: T1, slug: "alpha", status: "active", name: "Springfield High School" },
    { id: T2, slug: "beta", status: "trial", name: "Shelbyville Academy" },
  ];
  const counts: Record<string, Array<{ tenant_id: string; n: number }>> = {
    classes: [{ tenant_id: T1, n: 4 }],
    school_roles: [{ tenant_id: T1, n: 2 }],
    fee_items: [{ tenant_id: T1, n: 9 }, { tenant_id: T2, n: 1 }],
  };
  const client = {
    async query(sql: string, p?: unknown[]) {
      seen.push(sql.trim());
      params.push(p ?? []);
      if (SESSION.includes(sql.trim())) return { rows: [] };
      if (/from public\.tenants/.test(sql)) {
        const only = p?.[0] as string[] | null;
        return { rows: (tenants as any[]).filter((t) => !only || only.includes(t.slug)) };
      }
      if (/information_schema\.columns/.test(sql)) {
        return { rows: (opts.columns ?? baseColumns).map(([table_name, column_name, data_type]) => ({ table_name, column_name, data_type })) };
      }
      if (/pg_roles/.test(sql)) return { rows: [{ bypass: opts.bypass ?? true }] };
      if (/^select 1$/.test(sql.trim())) return { rows: [{ "?column?": 1 }] };
      if (/from public\.students/.test(sql)) {
        // When the query was built without the gender column it asks for `null::int as no_gender`.
        const noGender = /null::int as no_gender,/.test(sql) ? null : 3;
        return { rows: [{ tenant_id: T1, total: 10, archived: 2, no_gender: noGender, no_gender_active: noGender === null ? null : 1, no_dob: 4 }] };
      }
      if (/from public\.guardians/.test(sql)) return { rows: [{ tenant_id: T1, total: 6, no_email: 2, no_phone: 1, no_email_no_phone: 1 }] };
      if (/from public\.profiles/.test(sql)) return { rows: [{ tenant_id: T1, total: 5, archived: 1 }] };
      if (/from public\.terms/.test(sql)) return { rows: [{ tenant_id: T1, terms: 3, years: 1 }] };
      if (/from public\.staff_role_assignments/.test(sql)) return { rows: [{ tenant_id: T1, n: 3 }] };
      const m = /from public\."([^"]+)"/.exec(sql);
      if (m) return { rows: counts[m[1]!] ?? [] };
      throw new Error(`fake database: no answer for ${sql.slice(0, 60)}`);
    },
  };
  return { client, seen, params };
}

describe("assertReadOnlySql", () => {
  it("lets plain SELECTs and the four session statements through", () => {
    for (const ok of [
      "select 1",
      "  SELECT count(*) from public.students where tenant_id = any($1::uuid[]) group by tenant_id;",
      'select count(*)::int from public."update"', // a quoted table name is not a keyword
      "select * from x",
      ...SESSION,
    ]) {
      expect(() => assertReadOnlySql(ok), ok).not.toThrow();
    }
  });

  it("refuses everything that could change the database", () => {
    for (const bad of [
      "insert into public.students values (1)",
      "update public.students set active = false",
      "delete from public.students",
      "drop table public.students",
      "truncate public.students",
      "alter table public.students add column x int",
      "create table x as select 1",
      "grant select on public.students to public",
      "copy public.students to stdout",
      "select * into new_table from public.students",
      "select 1; drop table public.students",
      "select * from public.students for update",
      "select set_config('default_transaction_read_only', 'off', false)",
      "select nextval('x')",
      "begin",
      "commit",
      "SET default_transaction_read_only = off",
      "with d as (delete from public.students returning 1) select * from d",
      "",
    ]) {
      expect(() => assertReadOnlySql(bad), bad).toThrow(/read-only/);
    }
  });
});

describe("guardClient", () => {
  it("never passes a non-SELECT to the database", async () => {
    const db = fakeDb();
    const guarded = guardClient(db.client);
    await expect(guarded.query("delete from public.students")).rejects.toThrow(/read-only/);
    await expect(guarded.query("select 1; delete from public.students")).rejects.toThrow(/read-only/);
    expect(db.seen).toEqual([]);
    await guarded.query("select 1");
    expect(db.seen).toEqual(["select 1"]);
  });
});

describe("runInventory", () => {
  it("opens a read-only transaction first, closes it last, and sends nothing but SELECTs in between", async () => {
    const db = fakeDb();
    await runInventory(db.client, {});
    expect(db.seen[0]).toBe("SET default_transaction_read_only = on");
    expect(db.seen[1]).toBe("BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ");
    expect(db.seen.at(-1)).toBe("ROLLBACK");
    for (const sql of db.seen.filter((s) => !SESSION.includes(s))) {
      expect(sql, sql).toMatch(/^select\b/i);
      expect(() => assertReadOnlySql(sql)).not.toThrow();
    }
  });

  it("closes the transaction even when a query fails", async () => {
    const db = fakeDb();
    const broken = { query: async (sql: string, p?: unknown[]) => (/from public\.terms/.test(sql) ? Promise.reject(new Error("boom")) : db.client.query(sql, p)) };
    await expect(runInventory(broken, {})).rejects.toThrow("boom");
    expect(db.seen.at(-1)).toBe("ROLLBACK");
  });

  it("selects only counts and the school's slug, id and status: no bare columns, no select *", async () => {
    const db = fakeDb();
    await runInventory(db.client, {});
    for (const sql of db.seen.filter((s) => /^select/i.test(s) && !/information_schema|pg_roles|public\.tenants/.test(s))) {
      expect(sql, sql).not.toMatch(/select\s+\*/i);
      expect(sql, sql).toMatch(/count\(/);
    }
  });

  it("finds the tables from information_schema and counts each school, with zero where a school has no rows", async () => {
    const db = fakeDb();
    const inv = await runInventory(db.client, {});
    expect(inv.tables.map((t: any) => t.table)).toEqual(["classes", "fee_items", "guardians", "profiles", "school_roles", "staff_role_assignments", "students", "terms"]);
    const alpha = inv.schools.find((s: any) => s.slug === "alpha");
    const beta = inv.schools.find((s: any) => s.slug === "beta");
    expect(alpha.tables).toMatchObject({ classes: 4, fee_items: 9, school_roles: 2 });
    expect(beta.tables).toMatchObject({ classes: 0, fee_items: 1, school_roles: 0 });
    expect(inv.totalsByTable.fee_items).toBe(10);
    expect(inv.tables.map((t: any) => t.table)).not.toContain("tenants");
  });

  it("reports the readiness counts per school", async () => {
    const db = fakeDb();
    const inv = await runInventory(db.client, {});
    const alpha = inv.schools.find((s: any) => s.slug === "alpha").readiness;
    expect(alpha.learners).toEqual({ total: 10, active: 8, archived: 2, no_gender: 3, no_gender_active: 1, no_date_of_birth: 4 });
    expect(alpha.guardians).toEqual({ total: 6, no_email: 2, no_phone: 1, no_email_and_no_phone: 1 });
    expect(alpha.staff).toEqual({ total: 5, active: 4, archived: 1 });
    expect(alpha).toMatchObject({ classes: 4, terms: 3, academic_years: 1, custom_roles: 2, staff_with_role_assignments: 3 });
    const beta = inv.schools.find((s: any) => s.slug === "beta").readiness;
    expect(beta.learners).toEqual({ total: 0, active: 0, archived: 0, no_gender: 0, no_gender_active: 0, no_date_of_birth: 0 });
    expect(beta.guardians.total).toBe(0);
  });

  it("marks what the tool carries from the README table, and everything else no", async () => {
    expect(carriedFor("students").carried).toBe("yes");
    expect(carriedFor("guardians").carried).toBe("yes");
    expect(carriedFor("classes").carried).toBe("yes");
    expect(carriedFor("terms").carried).toBe("yes");
    expect(carriedFor("profiles").carried).toBe("partly");
    expect(carriedFor("fee_items").carried).toBe("no");
    expect(carriedFor("attendance").carried).toBe("partly");
    expect(carriedFor("marks").carried).toBe("no");
    const db = fakeDb();
    const inv = await runInventory(db.client, {});
    const alpha = inv.schools.find((s: any) => s.slug === "alpha");
    // fee_items 9 + school_roles 2 + staff_role_assignments 0 are in tables the tool does not copy
    expect(alpha.rowsNotCarried).toBe(11);
  });

  it("passes the --school filter to the query and refuses a slug that does not exist", async () => {
    const db = fakeDb();
    const inv = await runInventory(db.client, { schools: ["beta"] });
    expect(inv.schools.map((s: any) => s.slug)).toEqual(["beta"]);
    expect(db.params.find((p) => Array.isArray(p[0]) && (p[0] as string[]).includes("beta"))).toBeTruthy();
    await expect(runInventory(fakeDb().client, { schools: ["nope"] })).rejects.toThrow(/No school with slug: nope/);
  });

  it("quotes a hostile table name, so it stays one SELECT", async () => {
    const hostile = 'x"; drop table students; --';
    const db = fakeDb({ columns: [...baseColumns, [hostile, "tenant_id", "uuid"]] });
    const inv = await runInventory(db.client, {});
    expect(inv.tables.map((t: any) => t.table)).toContain(hostile);
    const sql = db.seen.find((s) => s.includes("drop table"))!;
    expect(sql).toContain('public."x""; drop table students; --"');
    expect(() => assertReadOnlySql(sql)).not.toThrow();
  });

  it("skips a tenant_id column that is not a uuid, and says so", async () => {
    const db = fakeDb({ columns: [...baseColumns, ["legacy", "tenant_id", "text"]] });
    const inv = await runInventory(db.client, {});
    expect(inv.tables.map((t: any) => t.table)).not.toContain("legacy");
    expect(inv.skippedTables).toEqual([{ table: "legacy", reason: "tenant_id is text, not uuid" }]);
  });

  it("leaves a count out (n/a) instead of failing when this database lacks a column", async () => {
    const db = fakeDb({ columns: baseColumns.filter(([t, c]) => !(t === "students" && c === "gender")) });
    const inv = await runInventory(db.client, {});
    const alpha = inv.schools.find((s: any) => s.slug === "alpha").readiness;
    expect(alpha.learners.no_gender).toBeNull();
    expect(alpha.learners.total).toBe(10);
  });

  it("warns when the reading role does not bypass row-level security", async () => {
    const inv = await runInventory(fakeDb({ bypass: false }).client, {});
    expect(inv.readerBypassesRowLevelSecurity).toBe(false);
    expect(renderMarkdown(inv)).toMatch(/does not bypass row-level security/);
  });
});

describe("the report", () => {
  let dir: string;
  beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "inventory-"))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("holds slugs, ids and counts, and never a school name or anything a table row carried", async () => {
    const inv = await runInventory(fakeDb().client, { sourceHost: "db.example.test:5432" });
    const files = writeReports(dir, inv);
    for (const f of [files.json, files.md]) {
      const text = readFileSync(f, "utf8");
      expect(text).toContain("alpha");
      expect(text).toContain(T1);
      expect(text).not.toContain("Springfield");
      expect(text).not.toContain("Shelbyville");
    }
    const md = readFileSync(files.md, "utf8");
    expect(md).toMatch(/\| alpha \| active \| 8 \/ 2 \| 3 \| 4 \| 6 \| 2 \| 1 \| 1 \| 4 \| 4 \| 3 \/ 1 \| 2 \| 3 \|/);
    expect(md).toContain("| fee_items | 9 | no |");
    expect(files.json).toMatch(/inventory-\d{8}T\d{6}Z\.json$/);
  });
});

describe("inventory.mjs", { timeout: 30000 }, () => {
  const script = resolve(dirname(fileURLToPath(import.meta.url)), "..", "inventory.mjs");
  const run = (args: string[], env: Record<string, string> = {}) =>
    spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env: { ...process.env, SOURCE_DATABASE_URL: "", ...env } });

  it("refuses an output folder inside the repository before it connects", () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
    const inside = join(repoRoot, "scripts", "should-not-exist");
    const r = run(["--out", inside], { SOURCE_DATABASE_URL: "postgresql://nobody@127.0.0.1:1/none" });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/inside the repository/);
    expect(existsSync(inside)).toBe(false);
  });

  it("needs SOURCE_DATABASE_URL and --out", () => {
    expect(run(["--out", join(tmpdir(), "x")]).stderr).toMatch(/SOURCE_DATABASE_URL/);
    expect(run([], { SOURCE_DATABASE_URL: "postgresql://a@127.0.0.1:1/b" }).stderr).toMatch(/--out/);
  });
});
