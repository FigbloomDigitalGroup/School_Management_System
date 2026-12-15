/**
 * The smallest school a billing run needs, at school size, made THROUGH THE API on a local throwaway stack
 * (scripts/load/stack.mjs): run `npm run api:seed` first (school, principal), then
 *
 *   npx tsx scripts/load/seed-billing.ts [--learners 1200] [--concurrency 8]
 *
 * Makes 32 classes (Form 1 to 4, 8 streams), ~1,200 learners (every fourth a boarder) by the CSV import, one active class
 * membership each, and two fee structures: the current term gets Tuition (all), Activity fee (all), Boarding (boarders),
 * Day lunch (day), Form 1 levy and Form 4 exam fee (form_level) and one archived item; a second term ("Billing special")
 * gets only Boarding and a Form 3 levy, so most learners have nothing to bill there. It does NOT run a billing run: the
 * run is what is being measured. Writes test-results/load/billing-school.json (tenant, term ids, token-free). Refuses any
 * host that is not 127.0.0.1 / localhost.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createApiClient, createMemoryTokenStore, isApiError, listAllPages } from "../../packages/shared/src/api/index";
import { computeTotpCode } from "../api-seed/totp";
import { assertLoopback } from "./util";

const arg = (name: string, def: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? def) : def;
};
const STATE_DIR = resolve(process.cwd(), "test-results/load");
const stack = existsSync(resolve(STATE_DIR, "stack.json")) ? JSON.parse(readFileSync(resolve(STATE_DIR, "stack.json"), "utf8")) : {};
const API_URL = (process.env.API_URL ?? stack.apiUrl ?? "http://127.0.0.1:4353").replace(/\/+$/, "");
assertLoopback(API_URL);
const SEED = JSON.parse(readFileSync(resolve(process.cwd(), process.env.API_SEED_OUTPUT ?? "test-results/api-seed.json"), "utf8"));
const OUT = resolve(STATE_DIR, "billing-school.json");
const N_LEARNERS = Number(arg("learners", "1200"));
const N_CLASSES = 32;
const CONC = Number(arg("concurrency", "8"));
const log = (m: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function pool<T>(items: T[], size: number, fn: (x: T) => Promise<void>, label: string): Promise<void> {
  let i = 0;
  const t0 = Date.now();
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]!);
  }));
  log(`${label}: ${items.length} in ${Math.round((Date.now() - t0) / 1000)}s`);
}

async function signIn(client: any, email: string, password: string, secret: string): Promise<void> {
  const login = await client.post("/v1/auth/login/email", { body: { email, password }, auth: false, tenantId: null });
  client.store.set({ token: login.token, expiresAt: login.expiresAt, userId: login.user.id });
  const st = await client.get("/v1/auth/mfa/status", { tenantId: null });
  if (st.next !== "challenge") throw new Error(`expected a two-step challenge, got ${st.next}`);
  for (let attempt = 0; ; attempt++) {
    try {
      await client.post("/v1/auth/mfa/challenge", { body: { code: computeTotpCode(secret, Date.now(), 0) }, tenantId: null, keepSessionOn401: true });
      return;
    } catch (e) {
      if (attempt === 0 && isApiError(e) && (e as any).code === "unauthorized") { await sleep(30_000 - (Date.now() % 30_000) + 750); continue; }
      throw e;
    }
  }
}

const FIRST = ["Amina", "Brian", "Cynthia", "Dennis", "Esther", "Felix", "Gladys", "Hassan", "Irene", "James", "Kevin", "Lucy", "Mercy", "Nelson", "Purity", "Ryan"];
const LAST = ["Ochieng", "Kamau", "Njeri", "Kiplagat", "Wanjiru", "Omondi", "Chebet", "Abdi", "Mutua", "Karanja", "Odhiambo", "Nyambura"];
const name = (n: number) => `${FIRST[n % FIRST.length]} ${LAST[Math.floor(n / FIRST.length) % LAST.length]} ${n}`;

async function main() {
  const admin = createApiClient({ baseUrl: API_URL, store: createMemoryTokenStore() }) as any;
  await signIn(admin, SEED.admin.email, SEED.admin.password, SEED.admin.totpSecret);
  const tenantId: string = SEED.tenantId;
  admin.setActiveTenant(tenantId);
  const t = { path: { tenantId }, tenantId };
  const all = (path: string, key: string, query: Record<string, unknown> = {}): Promise<any[]> =>
    listAllPages(async (cursor: string | undefined) => {
      const r = await admin.get(path, { ...t, query: { ...query, limit: 100, cursor } });
      return { items: r[key], page: r.page };
    });
  const years = await all("/v1/tenants/{tenantId}/academic-years", "academic_years");
  const year = years.find((y) => y.is_current)!;
  const term = (await all("/v1/tenants/{tenantId}/academic-terms", "terms", { academicYearId: year.id })).find((x) => x.is_current)!;
  log(`school ${SEED.schoolName}: ${year.label}, ${term.label}`);

  // classes
  const have = new Map<string, string>((await all("/v1/tenants/{tenantId}/classes", "classes", { academicYearId: year.id })).map((c) => [c.name, c.id]));
  const streams = ["East", "West", "North", "South", "Central", "A", "B", "C"];
  const classList: Array<{ id: string; name: string; form: number }> = [];
  for (let form = 1; form <= 4; form++) {
    for (const stream of streams) {
      const nm = `Form ${form} ${stream}`;
      let id = have.get(nm);
      if (!id) id = (await admin.post("/v1/tenants/{tenantId}/classes", { ...t, body: { academic_year_id: year.id, name: nm, education_level: "secondary", form_level: form, pathway: null, stream } })).school_class.id;
      classList.push({ id: id!, name: nm, form });
    }
  }
  log(`classes: ${classList.length}`);

  // learners by CSV import (300 rows a call), then one membership each
  const haveAdm = new Set((await all("/v1/tenants/{tenantId}/learners", "learners")).map((l) => l.admission_no));
  const rows: string[] = [];
  for (let n = 0; n < N_LEARNERS; n++) {
    const adm = `ADM-${2001 + n}`;
    if (haveAdm.has(adm)) continue;
    rows.push(`${adm},${name(n * 3 + 1)},${n % 2 === 0 ? "female" : "male"},${2012 - Math.floor((n % N_CLASSES) / 8)}-${String(1 + (n % 12)).padStart(2, "0")}-${String(1 + (n % 27)).padStart(2, "0")},${n % 4 === 0}`);
  }
  for (let i = 0; i < rows.length; i += 300) {
    const csv = ["admission_no,full_name,gender,date_of_birth,boarding", ...rows.slice(i, i + 300)].join("\n");
    const pv = await admin.post("/v1/tenants/{tenantId}/imports/learners/preview", { ...t, body: { csv } });
    const ap = await admin.post("/v1/tenants/{tenantId}/imports/learners/apply", { ...t, body: { import_id: pv.preview.import_id ?? pv.preview.id } });
    log(`learner import ${i / 300 + 1}: created ${ap.result.created_count}`);
  }
  const learners = (await all("/v1/tenants/{tenantId}/learners", "learners")).sort((a, b) => a.admission_no.localeCompare(b.admission_no));
  const placed = new Set((await all("/v1/tenants/{tenantId}/class-memberships", "memberships", { active: true })).map((m) => m.learner_id));
  await pool(learners.map((l, i) => ({ l, i })).filter(({ l }) => !placed.has(l.id)), CONC, async ({ l, i }) => {
    await admin.post("/v1/tenants/{tenantId}/class-memberships", { ...t, body: { learner_id: l.id, class_id: classList[i % classList.length]!.id } });
  }, "class memberships");
  log(`learners: ${learners.length}`);

  // fee structures
  const item = async (term_id: string, f: { name: string; amount_minor: number; applies_to: string; form_level?: number }) =>
    (await admin.post("/v1/tenants/{tenantId}/finance/fee-items", { ...t, body: { term_id, form_level: null, ...f } })).fee_item;
  const have1 = new Set((await all("/v1/tenants/{tenantId}/finance/fee-items", "fee_items", { termId: term.id })).map((f) => f.name));
  const want: Array<{ name: string; amount_minor: number; applies_to: string; form_level?: number; archive?: boolean }> = [
    { name: "Tuition", amount_minor: 2_500_000, applies_to: "all" },
    { name: "Activity fee", amount_minor: 150_000, applies_to: "all" },
    { name: "Boarding", amount_minor: 1_800_000, applies_to: "boarders" },
    { name: "Day lunch", amount_minor: 450_000, applies_to: "day" },
    { name: "Form 1 levy", amount_minor: 300_000, applies_to: "form_level", form_level: 1 },
    { name: "Form 4 exam fee", amount_minor: 600_000, applies_to: "form_level", form_level: 4 },
    { name: "Old levy (archived)", amount_minor: 9_990_000, applies_to: "all", archive: true },
  ];
  for (const { archive, ...f } of want) {
    if (have1.has(f.name)) continue;
    const made = await item(term.id, f);
    if (archive) await admin.post("/v1/tenants/{tenantId}/finance/fee-items/{feeItemId}/archive", { path: { tenantId, feeItemId: made.id }, tenantId });
  }
  const terms = await all("/v1/tenants/{tenantId}/academic-terms", "terms", { academicYearId: year.id });
  let special = terms.find((x) => x.label === "Billing special");
  if (!special) {
    special = (await admin.post("/v1/tenants/{tenantId}/academic-terms", { ...t, body: { academic_year_id: year.id, index: 3, label: "Billing special", starts_on: "2020-01-01", ends_on: "2035-12-31" } })).term;
    await item(special.id, { name: "Boarding", amount_minor: 1_800_000, applies_to: "boarders" });
    await item(special.id, { name: "Form 3 levy", amount_minor: 500_000, applies_to: "form_level", form_level: 3 });
  }
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify({ apiUrl: API_URL, tenantId, termId: term.id, specialTermId: special.id, learners: learners.length }, null, 2) + "\n", { mode: 0o600 });
  log(`wrote ${OUT}`);
}

main().catch((e) => { console.error("seed failed:", isApiError(e) ? `${(e as any).code}: ${(e as any).message}` : e); process.exit(1); });
