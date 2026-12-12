#!/usr/bin/env node
// Step 1 of the Supabase -> apps/api move: copy what the schools have in Supabase into a snapshot on disk.
//
//   SOURCE_DATABASE_URL=postgresql://... node scripts/supabase-to-api/extract.mjs --out <dir> [--school <slug>]...
//
// READ ONLY. The connection is opened in a READ ONLY, REPEATABLE READ transaction, so the snapshot is one
// consistent moment and the script cannot change Supabase even by mistake. It never reads `auth.*`, so no
// password hash leaves the database (people get an invitation or a password reset in the API instead).
//
// The snapshot holds real people, children among them. `--out` must be OUTSIDE this repository, and the log
// prints counts only, never names.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { assertOutsideRepo } from "./lib/safety.mjs";

// A `date` column (term start, date of birth) must stay the text Postgres wrote ("2026-01-05"). By default `pg`
// turns it into a Date at local midnight, which JSON.stringify then shifts a day back east of Greenwich.
pg.types.setTypeParser(1082, (v) => v);

function parseArgs(argv) {
  const out = { schools: [], cutoverKeyData: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--out") out.out = argv[(i += 1)];
    else if (a === "--page-size") out.pageSize = Number(argv[(i += 1)]);
    else if (a === "--school") out.schools.push(argv[(i += 1)]);
    else if (a === "--cutover-key-data") out.cutoverKeyData = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return out;
}

/** The tables, in the order the loader needs them. Each query takes the list of tenant ids as $1. */
export const EXTRACTS = [
  {
    name: "organizations",
    sql: `select * from public.organizations
          where id in (select organization_id from public.tenants where id = any($1))
          order by created_at, id`,
  },
  {
    name: "tenants",
    sql: `select * from public.tenants where id = any($1) order by created_at, id`,
  },
  {
    name: "terms",
    sql: `select * from public.terms where tenant_id = any($1) order by tenant_id, year, index`,
  },
  {
    name: "classes",
    sql: `select * from public.classes where tenant_id = any($1) order by tenant_id, form_level, stream nulls first, name`,
  },
  {
    name: "subjects",
    sql: `select * from public.subjects where tenant_id = any($1) order by tenant_id, code, id`,
  },
  {
    // Staff, parents, students with a login and the drivers/guards: everyone with a profile at the school.
    name: "profiles",
    sql: `select * from public.profiles where tenant_id = any($1) order by tenant_id, role, created_at, id`,
  },
  {
    name: "students",
    sql: `select * from public.students where tenant_id = any($1) order by tenant_id, admission_no, id`,
  },
  {
    name: "guardians",
    sql: `select * from public.guardians where tenant_id = any($1) order by tenant_id, student_id, profile_id`,
  },
  {
    name: "teaching_assignments",
    sql: `select * from public.teaching_assignments where tenant_id = any($1) order by tenant_id, id`,
  },
  // The three below came with the afternoon register and early sign-out migrations (Nov 2026). A database that
  // has not had them yet (an older Supabase) has no such table: it is written as empty, and the manifest says so.
  {
    name: "attendance_settings",
    optionalTable: "attendance_settings",
    sql: `select * from public.attendance_settings where tenant_id = any($1) order by tenant_id`,
  },
  {
    name: "early_sign_outs",
    optionalTable: "early_sign_outs",
    sql: `select * from public.early_sign_outs where tenant_id = any($1) order by tenant_id, taken_on, signed_out_at, id`,
  },
  {
    name: "early_sign_out_collectors",
    optionalTable: "early_sign_out_collectors",
    sql: `select * from public.early_sign_out_collectors where tenant_id = any($1) order by tenant_id, sign_out_id`,
  },
  {
    name: "fee_invoices",
    optionalTable: "fee_invoices",
    sql: `select id, tenant_id, student_id, term_id, total_cents, paid_cents, charges_cents, due_on, status
            from public.fee_invoices
           where tenant_id = any($1)
           order by tenant_id, student_id, term_id`,
  },
];

/**
 * The attendance registers: the biggest tables by rows, so they are read a page at a time (keyset, no OFFSET) and
 * written as JSON lines, never held whole. Sorted by school, class, day, learner: the order the loader walks them in
 * (one class-day at a time). (student_id, taken_on) is unique, so this order is total.
 */
export const STREAMED = [
  { name: "attendance", table: "attendance" },
  { name: "attendance_afternoon", table: "attendance_afternoon", optionalTable: "attendance_afternoon" },
];

export const PAGE_SIZE = 5000;

export function streamedPageSql(table) {
  // `table` comes from STREAMED above, never from input.
  return `select * from public.${table}
          where tenant_id = any($1)
            and ($2::uuid is null or (tenant_id, class_id, taken_on, student_id) > ($2::uuid, $3::uuid, $4::date, $5::uuid))
          order by tenant_id, class_id, taken_on, student_id
          limit $6`;
}

/** Writes every row of one streamed table to `file` as JSON lines, one page at a time. Returns the row count. */
export async function extractStreamed(client, table, ids, file, pageSize = PAGE_SIZE) {
  writeFileSync(file, "");
  let after = [null, null, null, null];
  let total = 0;
  for (;;) {
    const { rows } = await client.query(streamedPageSql(table), [ids, ...after, pageSize]);
    if (rows.length === 0) break;
    appendFileSync(file, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
    total += rows.length;
    const last = rows.at(-1);
    after = [last.tenant_id, last.class_id, last.taken_on, last.student_id];
    if (rows.length < pageSize) break;
  }
  return total;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const url = process.env.SOURCE_DATABASE_URL;
  if (!url) throw new Error("Set SOURCE_DATABASE_URL (a READ-ONLY role on the Supabase database is best).");
  if (!args.out) throw new Error("Pass --out <directory>, outside this repository.");

  const outDir = assertOutsideRepo(args.out, "--out");
  mkdirSync(outDir, { recursive: true });

  const host = new URL(url).host;
  const client = new pg.Client({ connectionString: url, application_name: "supabase-to-api-extract" });
  await client.connect();
  try {
    await client.query("BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ");
    await client.query("SET LOCAL statement_timeout = '60s'");

    const wanted = args.schools;
    const tenants = (
      await client.query(
        `select id, slug, status from public.tenants
         where ($1::text[] is null or slug = any($1::text[])) order by created_at, id`,
        [wanted.length ? wanted : null],
      )
    ).rows;
    if (wanted.length) {
      const missing = wanted.filter((s) => !tenants.some((t) => t.slug === s));
      if (missing.length) throw new Error(`No school with slug: ${missing.join(", ")}`);
    }
    const ids = tenants.map((t) => t.id);
    console.log(`source ${host}: ${tenants.length} school(s)`);

    const counts = {};
    const absent = [];
    const hasTable = async (table) =>
      (await client.query("select to_regclass($1) is not null as there", [`public.${table}`])).rows[0].there;
    const line = (name, n, note = "") => console.log(`  ${name.padEnd(26)} ${String(n).padStart(7)}${note}`);
    const skipAttendanceTables = new Set(["attendance_settings", "early_sign_outs", "early_sign_out_collectors"]);
    for (const { name, sql, optionalTable } of EXTRACTS) {
      if (args.cutoverKeyData && skipAttendanceTables.has(name)) {
        writeFileSync(join(outDir, `${name}.json`), "[]");
        counts[name] = 0;
        line(name, 0, "  (skipped in --cutover-key-data mode)");
        continue;
      }
      if (optionalTable && !(await hasTable(optionalTable))) {
        writeFileSync(join(outDir, `${name}.json`), "[]");
        counts[name] = 0;
        absent.push(optionalTable);
        line(name, 0, "  (this database has no such table yet)");
        continue;
      }
      const { rows } = await client.query(sql, [ids]);
      writeFileSync(join(outDir, `${name}.json`), JSON.stringify(rows, null, 2));
      counts[name] = rows.length;
      line(name, rows.length);
    }
    for (const { name, table, optionalTable } of STREAMED) {
      const file = join(outDir, `${name}.jsonl`);
      if (args.cutoverKeyData) {
        writeFileSync(file, "");
        counts[name] = 0;
        line(name, 0, "  (skipped in --cutover-key-data mode)");
        continue;
      }
      if (optionalTable && !(await hasTable(optionalTable))) {
        writeFileSync(file, "");
        counts[name] = 0;
        absent.push(optionalTable);
        line(name, 0, "  (this database has no such table yet)");
        continue;
      }
      counts[name] = await extractStreamed(client, table, ids, file, args.pageSize ?? PAGE_SIZE);
      line(name, counts[name], "  (json lines)");
    }
    await client.query("ROLLBACK");

    writeFileSync(
      join(outDir, "manifest.json"),
      JSON.stringify({ takenAt: new Date().toISOString(), sourceHost: host, schools: tenants, counts, tablesAbsentInSource: absent }, null, 2),
    );
    console.log(`snapshot written to ${outDir}`);
  } finally {
    await client.end();
  }
}

main().catch((e) => {
  console.error(e.message);
  // Not process.exit(): on Windows it can trip a libuv assertion while sockets are still closing.
  process.exitCode = 1;
});
