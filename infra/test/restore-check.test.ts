// The restore test's comparison (infra/api/ops/restoreCheck.mjs): what it may read, where it may send the owner's password,
// and when it says PASS. Run: npm test (in infra/).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { opsRunFromContext } from "../lib/ops-run.js";
import { assertRestoreHost, compare, readDatabase, report, restoreCheck, type Database } from "../api/ops/restoreCheck.mjs";

const SOURCE_HOST = "figbloom-schools-api-prod.abcdefghijkl.eu-west-1.rds.amazonaws.com";
const RESTORE_HOST = "figbloom-schools-api-restore-test-20261213.abcdefghijkl.eu-west-1.rds.amazonaws.com";

test("the owner's password goes only to a different RDS endpoint in eu-west-1", () => {
  assert.equal(assertRestoreHost(` ${RESTORE_HOST.toUpperCase()} `, SOURCE_HOST), RESTORE_HOST);
  for (const bad of [
    undefined,
    "",
    "example.org",
    "10.20.1.5",
    `${RESTORE_HOST}.evil.example.org`,
    `evil.example.org/${RESTORE_HOST}`,
    `user@${RESTORE_HOST}`,
    `${RESTORE_HOST}:5432`,
    "restore.abcdefghijkl.us-east-1.rds.amazonaws.com",
    "restore.abcdefghijkl.eu-west-1.rds.amazonaws.com.cn",
  ]) {
    assert.throws(() => assertRestoreHost(bad, SOURCE_HOST), /RESTORE_CHECK_HOST/, String(bad));
  }
  assert.throws(() => assertRestoreHost(SOURCE_HOST, SOURCE_HOST), /live database itself/);
});

const db = (counts: Record<string, number>, newest = "175_x.sql", count = 175): Database => ({ counts, migrations: { count, newest }, sizeMiB: 1800 });

test("a copy that is a few rows behind passes; the differences are listed", () => {
  const live = db({ tenants: 3, learners: 410, audit_events: 5200 });
  const copy = db({ tenants: 3, learners: 410, audit_events: 5190 });
  const result = compare(live, copy);
  assert.equal(result.pass, true);
  assert.deepEqual(result.different, [{ table: "audit_events", source: 5200, restored: 5190 }]);
  const text = report(live, copy, result).join("\n");
  assert.match(text, /audit_events: live 5200, restored 5190 \(-10\)/);
  assert.match(text, /PASS/);
});

test("a copy with another set of tables, another newest migration or an emptied table fails", () => {
  const live = db({ tenants: 3, learners: 410 });
  assert.equal(compare(live, db({ tenants: 3 })).pass, false);
  assert.equal(compare(live, db({ tenants: 3, learners: 410, extra_table: 0 })).pass, false);
  assert.equal(compare(live, db({ tenants: 3, learners: 410 }, "174_x.sql", 174)).pass, false);
  const emptied = compare(live, db({ tenants: 3, learners: 0 }));
  assert.equal(emptied.pass, false);
  assert.match(emptied.problems.join(" "), /learners/);
  assert.match(report(live, db({ tenants: 3, learners: 0 }), emptied).join("\n"), /FAIL/);
});

function fakeClient(rowsBySql: (sql: string) => Record<string, unknown>[]) {
  const sent: string[] = [];
  return {
    sent,
    client: {
      async query(sql: string) {
        sent.push(sql.replace(/\s+/g, " ").trim());
        return { rows: rowsBySql(sql) };
      },
      escapeIdentifier: (name: string) => `"${name.replace(/"/g, '""')}"`,
    },
  };
}
const answer = (sql: string): Record<string, unknown>[] => {
  if (sql.includes("FROM pg_class")) return [{ relname: "learners" }, { relname: 'odd"name' }];
  if (sql.includes("schema_migrations")) return [{ n: 175, newest: "175_x.sql" }];
  if (sql.includes("pg_database_size")) return [{ bytes: 1887436800 }];
  return [{ n: "42" }];
};

test("it reads in one read-only transaction and sends nothing but counting selects", async () => {
  const { client, sent } = fakeClient(answer);
  const result = await readDatabase(client);
  assert.deepEqual(result.counts, { learners: 42, 'odd"name': 42 });
  assert.equal(sent[0], "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  assert.equal(sent.at(-1), "ROLLBACK");
  for (const sql of sent.slice(1, -1)) assert.match(sql, /^SELECT /, sql);
  assert.ok(sent.includes('SELECT count(*)::bigint AS n FROM public."odd""name"'));
  assert.doesNotMatch(sent.join("\n"), /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|GRANT|TRUNCATE|COPY)\b/i);
  assert.equal(result.sizeMiB, 1800);
});

test("it rolls back and closes the connection when a read fails", async () => {
  const { client, sent } = fakeClient((sql) => {
    if (sql.includes("FROM pg_class")) throw new Error("boom");
    return [];
  });
  await assert.rejects(readDatabase(client), /boom/);
  assert.equal(sent.at(-1), "ROLLBACK");
});

test("restoreCheck reads the live database first, then the copy, prints the comparison and closes both", async () => {
  const events: string[] = [];
  const log: string[] = [];
  const connect = (url: string) => {
    const { client } = fakeClient(answer);
    return {
      ...client,
      connect: async () => void events.push(`connect ${url}`),
      end: async () => void events.push(`end ${url}`),
    };
  };
  const pass = await restoreCheck({ sourceUrl: "live", restoreUrl: "copy", log: (l) => log.push(l), connect });
  assert.equal(pass, true);
  assert.deepEqual(events, ["connect live", "end live", "connect copy", "end copy"]);
  assert.match(log.join("\n"), /restore-check: PASS/);
  // Nothing a person could be identified by: counts, table names, the newest migration.
  assert.doesNotMatch(log.join("\n"), /password|@|postgresql:/i);
});

test("restore-check is an operator command that passes only the restored endpoint", () => {
  const run = opsRunFromContext("restore-check", { RESTORE_CHECK_HOST: RESTORE_HOST, OWNER_DB_PASSWORD: "secret" });
  assert.deepEqual(run?.command, ["restore-check"]);
  assert.deepEqual(run?.environment, { RESTORE_CHECK_HOST: RESTORE_HOST });
  const entry = readFileSync(fileURLToPath(new URL("../api/entrypoint.mjs", import.meta.url)), "utf8");
  assert.ok(entry.includes('case "restore-check"'));
  // The host is validated before any connection string is built, so the password cannot go anywhere else.
  assert.ok(entry.indexOf("assertRestoreHost(process.env.RESTORE_CHECK_HOST") < entry.indexOf("dbUrl(user, password, restoreHost)"));
  const ops = readFileSync(fileURLToPath(new URL("../scripts/ops.sh", import.meta.url)), "utf8");
  assert.ok(ops.includes('"RESTORE_CHECK_HOST"'));
});
