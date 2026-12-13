// Compares a database restored from a backup with the live one, table by table, so a restore test can say what it found.
//
// Read only on both sides: each side is read in one READ ONLY, REPEATABLE READ transaction, and nothing but counts, table names and the
// newest migration id is ever read or printed: no row, no name, no address. The owner reads every row (the tables' owner policy), so the
// same credentials serve both databases: the restored copy has the live database's passwords.
//
// Run through the ops task (infra/api/entrypoint.mjs `restore-check`, `-c opsRun=restore-check`, infra/README.md "Restore test").
import pg from "pg";

/** An RDS endpoint in eu-west-1 and nothing else: the owner's password is sent to this host, so it must be an RDS one. */
const RDS_ENDPOINT = /^[a-z0-9][a-z0-9-]{0,62}\.[a-z0-9]{8,20}\.eu-west-1\.rds\.amazonaws\.com$/;

export function assertRestoreHost(restoreHost, sourceHost) {
  const host = (restoreHost ?? "").trim().toLowerCase();
  if (!RDS_ENDPOINT.test(host)) throw new Error("RESTORE_CHECK_HOST must be the restored instance's endpoint (<name>.<id>.eu-west-1.rds.amazonaws.com)");
  if (host === (sourceHost ?? "").trim().toLowerCase()) throw new Error("RESTORE_CHECK_HOST is the live database itself: a restore test compares a copy with it");
  return host;
}

/** Reads one database through an already connected client. */
export async function readDatabase(client) {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    const names = (
      await client.query(
        `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition ORDER BY c.relname`,
      )
    ).rows.map((r) => r.relname);
    const counts = {};
    for (const name of names) {
      counts[name] = Number((await client.query(`SELECT count(*)::bigint AS n FROM public.${client.escapeIdentifier(name)}`)).rows[0].n);
    }
    const migrations = (await client.query("SELECT count(*)::int AS n, max(id) AS newest FROM public.schema_migrations")).rows[0];
    const size = Number((await client.query("SELECT pg_database_size(current_database())::bigint AS bytes")).rows[0].bytes);
    return { counts, migrations: { count: migrations.n, newest: migrations.newest }, sizeMiB: Math.round(size / 1048576) };
  } finally {
    await client.query("ROLLBACK");
  }
}

export function compare(source, restored) {
  const missing = Object.keys(source.counts).filter((t) => !(t in restored.counts));
  const extra = Object.keys(restored.counts).filter((t) => !(t in source.counts));
  const different = Object.keys(source.counts)
    .filter((t) => t in restored.counts && source.counts[t] !== restored.counts[t])
    .map((t) => ({ table: t, source: source.counts[t], restored: restored.counts[t] }));
  const emptied = different.filter((d) => d.restored === 0 && d.source > 0).map((d) => d.table);
  const problems = [];
  if (missing.length > 0) problems.push(`${missing.length} table(s) missing from the restored copy: ${missing.join(", ")}`);
  if (extra.length > 0) problems.push(`${extra.length} table(s) only in the restored copy: ${extra.join(", ")}`);
  if (source.migrations.newest !== restored.migrations.newest || source.migrations.count !== restored.migrations.count) {
    problems.push(`migrations differ: live ${source.migrations.count} (newest ${source.migrations.newest}), restored ${restored.migrations.count} (newest ${restored.migrations.newest})`);
  }
  if (emptied.length > 0) problems.push(`table(s) empty in the restored copy but not in the live one: ${emptied.join(", ")}`);
  return { missing, extra, different, problems, pass: problems.length === 0 };
}

export function report(source, restored, result) {
  const total = (db) => Object.values(db.counts).reduce((a, b) => a + b, 0);
  const lines = [
    `restore-check: ${Object.keys(source.counts).length} tables in the live database, ${Object.keys(restored.counts).length} in the restored copy`,
    `restore-check: rows in all tables: live ${total(source)}, restored ${total(restored)} (a copy made a few minutes ago legitimately lacks the newest rows)`,
    `restore-check: migrations: live ${source.migrations.count} (newest ${source.migrations.newest}), restored ${restored.migrations.count} (newest ${restored.migrations.newest})`,
    `restore-check: database size: live ${source.sizeMiB} MiB, restored ${restored.sizeMiB} MiB`,
    `restore-check: ${result.different.length} table(s) with a different row count${result.different.length ? ":" : ""}`,
    ...result.different.map((d) => `  ${d.table}: live ${d.source}, restored ${d.restored} (${d.restored - d.source >= 0 ? "+" : ""}${d.restored - d.source})`),
    ...result.problems.map((p) => `restore-check: PROBLEM: ${p}`),
    `restore-check: ${result.pass ? "PASS: same tables, same migrations, and every difference above is a row count" : "FAIL"}`,
  ];
  return lines;
}

/** Connects to both, reads both, prints the comparison. Resolves true on PASS. */
export async function restoreCheck({ sourceUrl, restoreUrl, log, connect = (url) => new pg.Client({ connectionString: url, application_name: "figbloom-restore-check", statement_timeout: 120000 }) }) {
  const read = async (url) => {
    const client = connect(url);
    await client.connect();
    try {
      return await readDatabase(client);
    } finally {
      await client.end();
    }
  };
  const source = await read(sourceUrl);
  const restored = await read(restoreUrl);
  const result = compare(source, restored);
  for (const line of report(source, restored, result)) log(line);
  return result.pass;
}
