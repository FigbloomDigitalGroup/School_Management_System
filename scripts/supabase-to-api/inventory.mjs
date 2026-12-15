#!/usr/bin/env node
// Before a real run: how much does each school hold, and what is ready to copy? Counts only, no names.
//
//   SOURCE_DATABASE_URL=postgresql://... node scripts/supabase-to-api/inventory.mjs --out <dir> [--school <slug>]...
//
// READ ONLY: the connection is opened with default_transaction_read_only = on, the work runs in a READ ONLY
// transaction, and every statement is checked to be a plain SELECT before it is sent (lib/inventory.mjs).
// `--out` must be OUTSIDE this repository. The report holds school slugs, school ids and row counts, and nothing
// about a person.
import pg from "pg";
import { runInventory, writeReports } from "./lib/inventory.mjs";
import { assertOutsideRepo } from "./lib/safety.mjs";

function parseArgs(argv) {
  const out = { schools: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--out") out.out = argv[(i += 1)];
    else if (a === "--school") out.schools.push(argv[(i += 1)]);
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

  const host = new URL(url).host.replace(/^[^@]*@/, "");
  const client = new pg.Client({
    connectionString: url,
    application_name: "supabase-to-api-inventory",
    options: "-c default_transaction_read_only=on",
  });
  await client.connect();
  let inventory;
  try {
    inventory = await runInventory(client, { schools: args.schools, sourceHost: host });
  } finally {
    await client.end();
  }

  const files = writeReports(outDir, inventory);
  console.log(`source ${host}: ${inventory.schoolCount} school(s), ${inventory.tables.length} tables with tenant_id`);
  if (inventory.readerBypassesRowLevelSecurity === false) {
    console.log("WARNING: this role does not bypass row-level security; counts may be too low.");
  }
  for (const s of inventory.schools) {
    const r = s.readiness;
    console.log(
      `  ${s.slug.padEnd(22)} learners ${String(r.learners?.total ?? "n/a").padStart(5)}  no gender ${String(r.learners?.no_gender ?? "n/a").padStart(4)}` +
        `  guardians ${String(r.guardians?.total ?? "n/a").padStart(5)}  no e-mail ${String(r.guardians?.no_email ?? "n/a").padStart(4)}` +
        `  staff ${String(r.staff?.total ?? "n/a").padStart(4)}  rows not carried ${s.rowsNotCarried}`,
    );
  }
  console.log(`report: ${files.md}\njson:   ${files.json}`);
}

main().catch((e) => {
  console.error(e.message);
  // Not process.exit(): on Windows it can trip a libuv assertion while sockets are still closing.
  process.exitCode = 1;
});
