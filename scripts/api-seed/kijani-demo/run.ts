/**
 * Fills the Kijani Ridge Academy demo school, through the school's own API, as its head teacher. Additive and re-runnable:
 * every module reads first and creates only what is missing; nothing is edited or deleted. See README.md in this folder.
 *
 *   # local rehearsal
 *   API_URL=http://127.0.0.1:4371 DEMO_ADMIN_PASSWORD=... DEMO_STEP_CODE=123456 \
 *     npx tsx scripts/api-seed/kijani-demo/run.ts [--only people,fees] [--list]
 *
 *   # a real API (production): needs --allow-remote AND KIJANI_DEMO_CONFIRM=yes
 */
import { DEMO_SCHOOL_NAME, DEMO_SLUG, newGuardState } from "./guard";
import { buildContext, errText, signIn } from "./lib";
import { MODULES } from "./modules/index";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const opt = (name: string): string | null => { const i = args.indexOf(name); return i >= 0 ? (args[i + 1] ?? null) : null; };

if (flag("--list")) {
  for (const m of MODULES) console.log(`${m.name.padEnd(10)} ${m.about}`);
  process.exit(0);
}

const apiUrl = (process.env.API_URL ?? "").replace(/\/+$/, "");
const email = process.env.DEMO_ADMIN_EMAIL ?? "head@kijaniridge.sc.ke";
const password = process.env.DEMO_ADMIN_PASSWORD ?? "";
if (!apiUrl) fail("API_URL is required, e.g. http://127.0.0.1:4371");
if (!password) fail("DEMO_ADMIN_PASSWORD is required (the head teacher's password; it is never printed)");
const stepCode = (process.env.DEMO_STEP_CODE ?? "").trim() || undefined;
if (stepCode && !/^\d{6}$/.test(stepCode)) fail("DEMO_STEP_CODE must be exactly six digits");
const totpSecret = (process.env.DEMO_TOTP_SECRET ?? "").trim() || undefined;

const host = new URL(apiUrl).hostname;
const local = ["127.0.0.1", "localhost", "::1", "[::1]", "host.docker.internal"].includes(host);
if (!local) {
  if (!flag("--allow-remote")) fail(`${host} is not this machine: pass --allow-remote to write to a real API`);
  if (process.env.KIJANI_DEMO_CONFIRM !== "yes") fail("set KIJANI_DEMO_CONFIRM=yes to confirm this is the Kijani Ridge DEMO school");
}

const only = opt("--only")?.split(",").map((s) => s.trim()).filter(Boolean) ?? null;
if (only) for (const n of only) if (!MODULES.some((m) => m.name === n)) fail(`unknown module "${n}"; --list shows them`);

function fail(msg: string): never {
  console.error(`error: ${msg}`);
  process.exit(2);
}

const log = (line: string) => console.log(line);

const guard = newGuardState();
const writes = new Set<string>();
log(`Kijani Ridge demo seeder -> ${host}${local ? " (local)" : " (REMOTE)"} as ${email}`);
let client, tenantId;
try {
  ({ client, tenantId } = await signIn({ apiUrl, email, password, stepCode, totpSecret, guard, writes }));
} catch (e) {
  fail(`sign-in failed: ${errText(e)}`);
}
const { ctx, failures } = await buildContext({ client, tenantId, guard, log });

for (const m of MODULES) {
  if (only && !only.includes(m.name)) continue;
  log(`\n== ${m.name}: ${m.about}`);
  try {
    await m.run(ctx);
  } catch (e) {
    log(`FAIL ${m.name} (module crashed): ${errText(e)}`);
    failures();
    process.exitCode = 1;
  }
  // Later modules read what this one made.
  try { await ctx.refresh(); } catch (e) { log(`FAIL refresh after ${m.name}: ${errText(e)}`); process.exitCode = 1; }
}

log(`\n== write calls used (${writes.size} kinds):`);
for (const w of [...writes].sort()) log(`   ${w}`);
if (guard.refusals.length) {
  log(`\nTHE GUARD REFUSED ${guard.refusals.length} CALL(S) (a module bug):`);
  for (const r of [...new Set(guard.refusals)]) log(`   ${r}`);
  process.exitCode = 1;
}
const bad = failures();
log(bad || process.exitCode ? `\nDONE WITH PROBLEMS: ${bad} failed step(s)/item(s). Fix and run again: it only adds what is missing.` : `\nDONE: no failures. School ${DEMO_SCHOOL_NAME} (${DEMO_SLUG}).`);
if (bad) process.exitCode = 1;
