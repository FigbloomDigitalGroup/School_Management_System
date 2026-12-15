#!/usr/bin/env node
/**
 * Throwaway LOCAL stack for the API load test (docs/handoffs/LOAD-TEST-RESULTS.md). Mirrors the CI job `browser-api`
 * (.github/workflows/ci.yml): a Docker Postgres, the migrations, the app-role password, the session HMAC key, the bootstrap
 * super admin and the API process. Everything is bound to 127.0.0.1; the secrets are generated here, kept only in
 * test-results/load/stack.json (gitignored) and never printed.
 *
 *   node scripts/load/stack.mjs up            build the API, start Postgres, migrate, provision keys, start the API
 *   node scripts/load/stack.mjs api-restart   stop and start only the API (e.g. with other rate limits)
 *   node scripts/load/stack.mjs status
 *   node scripts/load/stack.mjs down          stop the API, remove the container
 *
 * Settings (environment): LOAD_PG_NAME (figbloom-load-pg), LOAD_PG_PORT (59953), LOAD_API_PORT (4353), LOAD_POOL_MAX (10, the
 * production value), LOAD_DB_CPUS (2) and LOAD_DB_MEM (2g, the production database's size), LOAD_RATE_LIMITS=raised|default
 * (raised by default, because every virtual user shares one address; "default" keeps the production limits), LOAD_SKIP_BUILD=1.
 */
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const STATE_DIR = resolve(REPO, process.env.LOAD_STATE_DIR ?? "test-results/load");
const STATE_FILE = resolve(STATE_DIR, "stack.json");
const API_LOG = resolve(STATE_DIR, "api.log");
const PG_NAME = process.env.LOAD_PG_NAME ?? "figbloom-load-pg";
const PG_PORT = Number(process.env.LOAD_PG_PORT ?? 59953);
const API_PORT = Number(process.env.LOAD_API_PORT ?? 4353);
const DB = "figbloom_api";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const secret = (bytes) => randomBytes(bytes).toString("base64url");
const win = process.platform === "win32";

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { cwd: REPO, encoding: "utf8", shell: win && cmd === "npm", stdio: ["ignore", "pipe", "inherit"], ...opts });
}
const readState = () => (existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, "utf8")) : {});
function writeState(s) {
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
}
const psql = (sql) => run("docker", ["exec", PG_NAME, "psql", "-U", "postgres", "-d", DB, "-v", "ON_ERROR_STOP=1", "-c", sql]);

function apiEnv(state) {
  const raised = (process.env.LOAD_RATE_LIMITS ?? "raised") !== "default";
  const env = {
    ...process.env,
    DATABASE_URL: `postgresql://figbloom_app:${state.appPw}@127.0.0.1:${PG_PORT}/${DB}`,
    SESSION_MINT_HMAC_KEY: state.hmacKey,
    API_HOST: "127.0.0.1",
    API_PORT: String(API_PORT),
    CORS_ALLOWED_ORIGINS: "http://localhost:5173",
    MFA_ENFORCEMENT: "enforce",
    POOL_MAX: process.env.LOAD_POOL_MAX ?? "10",
    // Production's keep-alive: the load balancer's idle timeout (120 s) + 5 s (infra/lib/service-stack.ts).
    SERVER_KEEP_ALIVE_TIMEOUT_MS: "125000",
    SERVER_HEADERS_TIMEOUT_MS: "126000",
  };
  if (raised) {
    Object.assign(env, { AUTH_RATE_CAPACITY: "100000", AUTH_RATE_REFILL: "100000", MFA_ATTEMPT_RATE_CAPACITY: "100000", MFA_ATTEMPT_RATE_REFILL: "100000" });
  }
  return env;
}

async function waitFor(url, tries = 80) {
  for (let i = 0; i < tries; i++) {
    try {
      if ((await fetch(url)).status === 200) return true;
    } catch { /* not up yet */ }
    await sleep(500);
  }
  return false;
}

function stopApi() {
  const { apiPid } = readState();
  if (!apiPid) return;
  try {
    if (win) execFileSync("taskkill", ["/F", "/T", "/PID", String(apiPid)], { stdio: "ignore" });
    else process.kill(apiPid);
  } catch { /* already gone */ }
  writeState({ ...readState(), apiPid: null });
}

async function startApi() {
  const state = readState();
  stopApi();
  const out = openSync(API_LOG, "a");
  const child = spawn(process.execPath, ["apps/api/dist/index.js"], { cwd: REPO, env: apiEnv(state), detached: true, stdio: ["ignore", out, out], windowsHide: true });
  child.unref();
  writeState({ ...readState(), apiPid: child.pid, apiUrl: `http://127.0.0.1:${API_PORT}`, rateLimits: process.env.LOAD_RATE_LIMITS ?? "raised" });
  if (!(await waitFor(`http://127.0.0.1:${API_PORT}/readyz`))) throw new Error(`API did not become ready; see ${API_LOG}`);
  console.log(`API up: http://127.0.0.1:${API_PORT} (pid ${child.pid}, rate limits ${process.env.LOAD_RATE_LIMITS ?? "raised"}, POOL_MAX ${process.env.LOAD_POOL_MAX ?? "10"})`);
}

async function up() {
  mkdirSync(STATE_DIR, { recursive: true });
  if (readState().appPw) throw new Error(`${STATE_FILE} exists: run "down" first.`);
  const state = { pgName: PG_NAME, pgPort: PG_PORT, pgPw: secret(18), appPw: secret(18), hmacKey: secret(27), apiPid: null };
  writeState(state);

  if (process.env.LOAD_SKIP_BUILD !== "1") run("npm", ["run", "build", "--workspace", "@figbloom/api"], { stdio: "inherit" });

  // 200 connections and 2 CPU / 2 GiB: the production database (t4g.small, "about 200 connections", infra/lib/settings.ts).
  run("docker", [
    "run", "-d", "--name", PG_NAME, "-p", `127.0.0.1:${PG_PORT}:5432`,
    "--cpus", process.env.LOAD_DB_CPUS ?? "2", "--memory", process.env.LOAD_DB_MEM ?? "2g",
    "-e", `POSTGRES_PASSWORD=${state.pgPw}`, "-e", `POSTGRES_DB=${DB}`,
    "postgres:16",
    "-c", "max_connections=200", "-c", "shared_buffers=512MB", "-c", "track_io_timing=on",
    "-c", "shared_preload_libraries=pg_stat_statements", "-c", "pg_stat_statements.track=all",
  ]);
  for (let i = 0; i < 60; i++) {
    try { run("docker", ["exec", PG_NAME, "pg_isready", "-U", "postgres", "-d", DB]); break; } catch { await sleep(1000); }
  }
  await sleep(2000);

  const migrationUrl = `postgresql://postgres:${state.pgPw}@127.0.0.1:${PG_PORT}/${DB}`;
  const migEnv = { ...process.env, MIGRATION_DATABASE_URL: migrationUrl };
  run("node", ["apps/api/dist/db/migrate.js"], { env: migEnv, stdio: "inherit" });
  run("node", ["apps/api/dist/db/migrate.js", "--verify"], { env: migEnv, stdio: "inherit" });
  psql("CREATE EXTENSION IF NOT EXISTS pg_stat_statements");
  psql(`ALTER ROLE figbloom_app WITH LOGIN PASSWORD '${state.appPw}'`);
  run("node", ["apps/api/scripts/session-hmac.mjs", "provision", "--key-id", "load-test", "--from-env"], { env: { ...migEnv, SESSION_MINT_HMAC_KEY: state.hmacKey }, stdio: "inherit" });
  const boot = run("node", ["apps/api/scripts/bootstrap-admin.mjs"], {
    env: { ...migEnv, BOOTSTRAP_ADMIN_EMAIL: "bootstrap@figbloom.test", BOOTSTRAP_ADMIN_NAME: "Load Test Super Admin", FIGBLOOM_BOOTSTRAP_CONFIRM: "yes" },
  });
  state.setupToken = boot.trim().split(/\r?\n/).pop().trim();
  writeState(state);
  await startApi();
  console.log(`Stack ready. State (secrets) in ${STATE_FILE}. Next: node scripts/load/seed.ts via "npx tsx scripts/load/seed.ts".`);
}

function down() {
  stopApi();
  try { run("docker", ["rm", "-f", PG_NAME]); } catch { /* none */ }
  rmSync(STATE_FILE, { force: true });
  console.log("Stack removed (API stopped, container removed, state file deleted).");
}

const cmd = process.argv[2];
if (cmd === "up") await up();
else if (cmd === "api-restart") await startApi();
else if (cmd === "down") down();
else if (cmd === "status") {
  const s = readState();
  console.log(JSON.stringify({ pgName: s.pgName, pgPort: s.pgPort, apiUrl: s.apiUrl, apiPid: s.apiPid, rateLimits: s.rateLimits }, null, 2));
} else {
  console.log("usage: node scripts/load/stack.mjs up | api-restart | status | down");
  process.exit(1);
}
