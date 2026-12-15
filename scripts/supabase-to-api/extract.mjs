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
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { CONTENT_PAGE_SIZE, CONTENT_STREAMS, extractContentCounts, extractContentStream } from "./lib/content-extract.mjs";
import { EXTRACTS, PAGE_SIZE, STREAMED, extractStreamed } from "./lib/extract-queries.mjs";
import { guardClient } from "./lib/inventory.mjs";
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

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const url = process.env.SOURCE_DATABASE_URL;
  if (!url) throw new Error("Set SOURCE_DATABASE_URL (a READ-ONLY role on the Supabase database is best).");
  if (!args.out) throw new Error("Pass --out <directory>, outside this repository.");

  const outDir = assertOutsideRepo(args.out, "--out");
  mkdirSync(outDir, { recursive: true });

  const host = new URL(url).host;
  const raw = new pg.Client({ connectionString: url, application_name: "supabase-to-api-extract" });
  await raw.connect();
  // Every statement goes through the same guard as the inventory: nothing but a plain SELECT (and the four session
  // statements that open and close the read-only transaction) reaches the database.
  const client = guardClient(raw);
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
    // Homework, learning materials and announcements (lib/content-extract.mjs): paged JSON lines, plus counts of what the API cannot take.
    for (const stream of CONTENT_STREAMS) {
      const file = join(outDir, stream.file);
      if (stream.optionalTable && !(await hasTable(stream.optionalTable))) {
        writeFileSync(file, "");
        counts[stream.table] = 0;
        absent.push(stream.optionalTable);
        line(stream.table, 0, "  (this database has no such table yet)");
        continue;
      }
      counts[stream.table] = await extractContentStream(client, stream, ids, file, args.pageSize ?? CONTENT_PAGE_SIZE);
      line(stream.table, counts[stream.table], "  (json lines)");
    }
    const contentCounts = await extractContentCounts(client, ids, hasTable);
    writeFileSync(join(outDir, "content_counts.json"), JSON.stringify(contentCounts, null, 2));
    line("content_counts", Object.keys(contentCounts).length, "  (schools; counts only)");
    await client.query("ROLLBACK");

    writeFileSync(
      join(outDir, "manifest.json"),
      JSON.stringify({ takenAt: new Date().toISOString(), sourceHost: host, schools: tenants, counts, tablesAbsentInSource: absent }, null, 2),
    );
    console.log(`snapshot written to ${outDir}`);
  } finally {
    await raw.end();
  }
}

main().catch((e) => {
  console.error(e.message);
  // Not process.exit(): on Windows it can trip a libuv assertion while sockets are still closing.
  process.exitCode = 1;
});
