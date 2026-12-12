/**
 * Read-only: counts what the demo school holds in each area, as the head teacher (GETs only; the guard would refuse a write anyway).
 * Same environment variables as run.ts. Use it before and after a run, and to compare the rehearsal copy with production.
 *
 *   API_URL=http://127.0.0.1:4371 DEMO_ADMIN_PASSWORD=... DEMO_STEP_CODE=123456 npx tsx scripts/api-seed/kijani-demo/verify.ts
 */
import { newGuardState } from "./guard";
import { buildContext, errText, signIn } from "./lib";

const apiUrl = (process.env.API_URL ?? "").replace(/\/+$/, "");
const password = process.env.DEMO_ADMIN_PASSWORD ?? "";
if (!apiUrl || !password) { console.error("error: API_URL and DEMO_ADMIN_PASSWORD are required"); process.exit(2); }
const stepCode = (process.env.DEMO_STEP_CODE ?? "").trim() || undefined;
const totpSecret = (process.env.DEMO_TOTP_SECRET ?? "").trim() || undefined;
const email = process.env.DEMO_ADMIN_EMAIL ?? "head@kijaniridge.sc.ke";

const guard = newGuardState();
const { client, tenantId } = await signIn({ apiUrl, email, password, stepCode, totpSecret, guard, writes: new Set() });
const { ctx } = await buildContext({ client, tenantId, guard, log: () => {} });

/** [label, path, list key, query]. Paths are tenant-relative OpenAPI templates. */
const AREAS: Array<[string, string, string, Record<string, unknown>?]> = [
  ["staff", "/staff", "staff"],
  ["subjects", "/subjects", "subjects"],
  ["teaching assignments", "/teaching-assignments", "assignments", { active: true }],
  ["guardians", "/guardians", "guardians"],
  ["fee items", "/finance/fee-items", "fee_items"],
  ["invoices", "/finance/invoices", "invoices"],
  ["payments", "/finance/payments", "payments"],
  ["timetable publications", "/timetable-publications", "publications"],
  ["grading schemes", "/grading-schemes", "schemes"],
  ["assessments", "/assessments", "assessments"],
  ["report cards", "/report-cards", "report_cards"],
  ["homework", "/homework-items", "homework"],
  ["learning materials", "/learning-materials", "materials"],
  ["announcements", "/communications/announcements", "announcements"],
  ["activities", "/activities", "activities"],
  ["behaviour entries", "/behaviour/entries", "entries"],
  ["sick-bay visits", "/health/sick-bay/visits", "visits", { from: ctx.term.starts_on, to: ctx.term.ends_on }],
  ["leave requests", "/leave-requests", "leave_requests"],
  ["gate visits", "/gate-visits", "visits"],
  ["vehicles", "/vehicles", "vehicles"],
  ["transport routes", "/transport-routes", "routes"],
  ["inventory items", "/inventory/items", "items"],
  ["inventory movements", "/inventory/movements", "movements"],
];

console.log(`\n${ctx.term.label}: ${ctx.classes.length} classes, ${ctx.learners.length} learners\n`);
for (const [label, path, key, query] of AREAS) {
  try {
    const rows = await ctx.list(`/v1/tenants/{tenantId}${path}`, key, query);
    console.log(`${label.padEnd(24)} ${String(rows.length).padStart(6)}`);
  } catch (e) {
    console.log(`${label.padEnd(24)} (read failed: ${errText(e).slice(0, 100)})`);
  }
}
