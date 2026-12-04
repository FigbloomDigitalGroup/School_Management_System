/**
 * Grows the demo school ("Alliance High School", made by `npm run api:seed`) to the size of a real first school, THROUGH THE
 * API, on a local throwaway stack (scripts/load/stack.mjs): ~1,200 learners in 32 classes, 40 teachers (with logins) and 20
 * other staff, 1,500 guardians (the first PARENT_LOGINS of them with logins), fees with invoices and payments, homework, one
 * published exam, and attendance for a run of school days. Writes test-results/load/users.json (logins for the harness).
 * Run `npm run api:seed` first (it makes the school, the principal and the demo teacher).
 *
 *   npx tsx scripts/load/seed.ts [--parents 500] [--attendance-days 40] [--concurrency 8]
 *
 * Every account made here shares LOAD_PASSWORD, which is local-only. Safe to re-run for the cheap steps; the account steps
 * skip what already exists. Refuses any host that is not 127.0.0.1 / localhost.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createApiClient, createMemoryTokenStore, isApiError, listAllPages } from "../../packages/shared/src/api/index";
import { computeTotpCode } from "../api-seed/totp";
import { assertLoopback, hash01, weekdays } from "./util";

const arg = (name: string, def: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? def) : def;
};
const STATE_DIR = resolve(process.cwd(), "test-results/load");
const stack = existsSync(resolve(STATE_DIR, "stack.json")) ? JSON.parse(readFileSync(resolve(STATE_DIR, "stack.json"), "utf8")) : {};
const API_URL = (process.env.API_URL ?? stack.apiUrl ?? "http://127.0.0.1:4353").replace(/\/+$/, "");
assertLoopback(API_URL);
const SEED = JSON.parse(readFileSync(resolve(process.cwd(), process.env.API_SEED_OUTPUT ?? "test-results/api-seed.json"), "utf8"));
const OUT = resolve(STATE_DIR, "users.json");
const LOAD_PASSWORD = "LoadTest!2026";
const N_TEACHERS = Number(arg("teachers", "40"));
const N_OTHER_STAFF = 20;
const N_CLASSES = Number(arg("classes", "32"));
const N_LEARNERS = Number(arg("learners", "1200"));
const N_GUARDIANS = 1500;
const PARENT_LOGINS = Number(arg("parents", "500"));
const N_ADMINS = Number(arg("admins", "7")); // office users besides the principal
const ATT_DAYS = Number(arg("attendance-days", "40"));
const CONC = Number(arg("concurrency", "8"));
const log = (m: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const mk = () => createApiClient({ baseUrl: API_URL, store: createMemoryTokenStore() }) as any;

async function pool<T>(items: T[], size: number, fn: (x: T, i: number) => Promise<void>, label: string): Promise<void> {
  let i = 0, done = 0, failed = 0, first: unknown = null;
  const t0 = Date.now();
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      try { await fn(items[idx]!, idx); } catch (e) { failed++; first ??= e; }
      if (++done % 1000 === 0) log(`  ${label}: ${done}/${items.length} (${Math.round(done / ((Date.now() - t0) / 1000))}/s)`);
    }
  }));
  const rate = Math.round(items.length / Math.max(1, (Date.now() - t0) / 1000));
  log(`${label}: ${items.length - failed}/${items.length} ok in ${Math.round((Date.now() - t0) / 1000)}s (${rate}/s)${failed ? `; first failure: ${isApiError(first) ? `${(first as any).code} ${(first as any).message}` : String(first)}` : ""}`);
}
const conflict = (e: unknown) => isApiError(e) && (e as any).code === "conflict";

async function signInWithTotp(client: any, email: string, password: string, secret: string | null): Promise<{ userId: string; secret: string | null }> {
  const login = await client.post("/v1/auth/login/email", { body: { email, password }, auth: false, tenantId: null });
  client.store.set({ token: login.token, expiresAt: login.expiresAt, userId: login.user.id });
  const st = await client.get("/v1/auth/mfa/status", { tenantId: null });
  if (st.next === "enroll") {
    let enr: any;
    try { enr = await client.post("/v1/auth/mfa/totp/enroll", { tenantId: null }); } catch (e) {
      if (isApiError(e) && (e as any).code === "reauth_required") {
        await client.post("/v1/auth/reauth", { body: { password }, tenantId: null, keepSessionOn401: true });
        enr = await client.post("/v1/auth/mfa/totp/enroll", { tenantId: null });
      } else throw e;
    }
    await client.post("/v1/auth/mfa/totp/verify", { body: { code: computeTotpCode(enr.secret, Date.now(), -1) }, tenantId: null, keepSessionOn401: true });
    return { userId: login.user.id, secret: enr.secret };
  }
  if (st.next === "challenge") {
    if (!secret) throw new Error(`MFA challenge for ${email} but no secret known`);
    for (let attempt = 0; ; attempt++) {
      try { await client.post("/v1/auth/mfa/challenge", { body: { code: computeTotpCode(secret, Date.now(), 0) }, tenantId: null, keepSessionOn401: true }); break; } catch (e) {
        if (attempt === 0 && isApiError(e) && (e as any).code === "unauthorized") { await sleep(30_000 - (Date.now() % 30_000) + 750); continue; }
        throw e;
      }
    }
  }
  return { userId: login.user.id, secret };
}

const FIRST = ["Amina", "Brian", "Cynthia", "Dennis", "Esther", "Felix", "Gladys", "Hassan", "Irene", "James", "Kevin", "Lucy", "Mercy", "Nelson", "Purity", "Ryan", "Sharon", "Tom", "Vivian", "Winnie", "Yusuf", "Zawadi", "Collins", "Faith", "Isaac", "Joy", "Kelvin", "Linet", "Martin", "Naomi", "Oscar", "Pauline", "Quincy", "Rose", "Samuel", "Tabitha"];
const LAST = ["Ochieng", "Kamau", "Njeri", "Kiplagat", "Wanjiru", "Omondi", "Chebet", "Abdi", "Mutua", "Karanja", "Odhiambo", "Nyambura", "Akinyi", "Kibet", "Wairimu", "Muriuki", "Jepkosgei", "Barasa", "Moraa", "Auma", "Hussein", "Mwende", "Kimani", "Mumbi", "Naliaka", "Wangari", "Rotich", "Cheruiyot", "Waweru", "Atieno", "Wafula", "Njambi", "Macharia", "Otieno", "Mwangi", "Kariuki"];
const name = (n: number) => `${FIRST[n % FIRST.length]} ${LAST[Math.floor(n / FIRST.length) % LAST.length]}${n >= FIRST.length * LAST.length ? ` ${n}` : ""}`;

async function main() {
  // 1. Super admin is not needed; the school admin (principal) does everything.
  const admin = mk();
  await signInWithTotp(admin, SEED.admin.email, SEED.admin.password, SEED.admin.totpSecret);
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
  log(`school ${SEED.schoolName}: ${year.label}, ${term.label} (${term.starts_on} to ${term.ends_on})`);

  // 2. Subjects.
  const subjectDefs: Array<[string, string]> = [["MATH", "Mathematics"], ["ENG", "English"], ["KIS", "Kiswahili"], ["BIO", "Biology"], ["CHEM", "Chemistry"], ["PHY", "Physics"], ["HIST", "History and Government"], ["GEO", "Geography"], ["CRE", "Christian Religious Education"], ["BST", "Business Studies"]];
  const subjects = new Map<string, string>((await all("/v1/tenants/{tenantId}/subjects", "subjects")).map((s) => [s.code, s.id]));
  for (const [code, nm] of subjectDefs) if (!subjects.has(code)) subjects.set(code, (await admin.post("/v1/tenants/{tenantId}/subjects", { ...t, body: { code, name: nm } })).subject.id);

  // 3. Staff: teachers with logins (the original demo teacher is teacher 0), and other staff without.
  const staff = await all("/v1/tenants/{tenantId}/staff", "staff");
  const prev = existsSync(OUT) ? JSON.parse(readFileSync(OUT, "utf8")) : {};
  const teachers: Array<{ email: string; userId: string; staffId: string; classIds: string[]; primaryClassId?: string }> = prev.teachers ?? [];
  if (teachers.length === 0) {
    const emailOf = (i: number) => `teacher${String(i).padStart(2, "0")}@load.example.org`;
    const david = staff.find((s) => s.full_name === "David Kamau" && s.userId);
    if (!david) throw new Error("The demo teacher's staff record is missing: run `npm run api:seed` first.");
    teachers.push({ email: SEED.teacher.email, userId: david.userId, staffId: david.id, classIds: [] });
    // A re-run finds the teachers made before (their staff names end "(teacher N)") and only makes the missing ones.
    for (const s of staff) {
      const m = /\(teacher (\d+)\)$/.exec(s.full_name ?? "");
      if (m && s.userId) teachers.push({ email: emailOf(Number(m[1])), userId: s.userId, staffId: s.id, classIds: [] });
    }
    const have = new Set(teachers.map((x) => x.email));
    const todo = Array.from({ length: N_TEACHERS - 1 }, (_, i) => i + 1).filter((i) => !have.has(emailOf(i)));
    await pool(todo, 4, async (i) => {
      const email = emailOf(i), full = `${name(i * 7 + 3)} (teacher ${i})`;
      const inv = await admin.post("/v1/tenants/{tenantId}/invitations", { ...t, body: { email, role: "teacher", full_name: full } });
      const c = mk();
      await c.post("/v1/invitations/accept", { body: { token: inv.invitation.token, password: LOAD_PASSWORD, full_name: full }, auth: false, tenantId: null });
      const login = await c.post("/v1/auth/login/email", { body: { email, password: LOAD_PASSWORD }, auth: false, tenantId: null });
      const made = await admin.post("/v1/tenants/{tenantId}/staff", { ...t, body: { full_name: full, classification: "teacher", staff_title: `${subjectDefs[i % subjectDefs.length]![1]} teacher`, email, userId: login.user.id } });
      teachers.push({ email, userId: login.user.id, staffId: made.staff.id, classIds: [] });
    }, "teacher accounts");
    const haveOther = staff.filter((s) => /\(support staff \d+\)$/.test(s.full_name ?? "")).length;
    await pool(Array.from({ length: Math.max(0, N_OTHER_STAFF - haveOther) }, (_, i) => i + haveOther), 4, async (i) => {
      await admin.post("/v1/tenants/{tenantId}/staff", { ...t, body: { full_name: `${name(i * 11 + 5)} (support staff ${i})`, classification: "staff", staff_title: ["Bursar", "Secretary", "Librarian", "Lab technician", "Cook", "Driver", "Security"][i % 7] } });
    }, "other staff records");
    teachers.sort((x, y) => x.email.localeCompare(y.email));
    teachers.splice(0, 0, ...teachers.splice(teachers.findIndex((x) => x.email === SEED.teacher.email), 1));
  }

  // 4. Classes (32): Form 1..4, 8 streams each; the demo's "Form 1 East" and "Form 2 West" stay.
  const classes = new Map<string, string>((await all("/v1/tenants/{tenantId}/classes", "classes", { academicYearId: year.id })).map((c) => [c.name, c.id]));
  const streams = ["East", "West", "North", "South", "Central", "A", "B", "C"];
  const classList: Array<{ id: string; name: string }> = [];
  let k = 0;
  for (let form = 1; form <= 4; form++) {
    for (const stream of streams) {
      if (classList.length >= N_CLASSES) break;
      const nm = `Form ${form} ${stream}`;
      let id = classes.get(nm);
      if (!id) {
        const teacher = teachers[k % teachers.length]!;
        id = (await admin.post("/v1/tenants/{tenantId}/classes", { ...t, body: { academic_year_id: year.id, name: nm, education_level: "secondary", form_level: form, pathway: null, stream, class_teacher_staff_id: teacher.staffId } })).school_class.id;
      }
      classList.push({ id: id!, name: nm });
      k++;
    }
  }
  log(`classes: ${classList.length}`);

  // 5. Teaching assignments: teacher i teaches a subject in classes i and i+8 (mod classes). Teacher i's register class is class i mod N.
  const assigned = new Set((await all("/v1/tenants/{tenantId}/teaching-assignments", "assignments", { active: true })).map((a) => `${a.staff_member_id}|${a.class_id}|${a.subject_id}`));
  const subjIds = subjectDefs.map(([c]) => subjects.get(c)!);
  const jobs: Array<{ staffId: string; classId: string; subjectId: string }> = [];
  teachers.forEach((tc, i) => {
    tc.primaryClassId = classList[i % classList.length]!.id;
    for (const ci of [i % classList.length, (i + 8) % classList.length]) {
      tc.classIds.push(classList[ci]!.id);
      const subjectId = subjIds[i % subjIds.length]!;
      if (!assigned.has(`${tc.staffId}|${classList[ci]!.id}|${subjectId}`)) jobs.push({ staffId: tc.staffId, classId: classList[ci]!.id, subjectId });
    }
  });
  await pool(jobs, CONC, async (j) => { try { await admin.post("/v1/tenants/{tenantId}/teaching-assignments", { ...t, body: { staff_member_id: j.staffId, class_id: j.classId, subject_id: j.subjectId } }); } catch (e) { if (!conflict(e)) throw e; } }, "teaching assignments");

  // 6. Learners by CSV import, then class memberships.
  let learners = await all("/v1/tenants/{tenantId}/learners", "learners");
  const haveAdm = new Set(learners.map((l) => l.admission_no));
  const rows: string[] = [];
  for (let n = 0; n < N_LEARNERS; n++) {
    const adm = `ADM-${2001 + n}`;
    if (haveAdm.has(adm)) continue;
    const g = n % 2 === 0 ? "female" : "male";
    const yr = 2012 - Math.floor((n % N_CLASSES) / 8); // form 1 born 2012 ... form 4 born 2009
    rows.push(`${adm},${name(n * 3 + 1)},${g},${yr}-${String(1 + (n % 12)).padStart(2, "0")}-${String(1 + (n % 27)).padStart(2, "0")},${n % 4 === 0}`);
  }
  for (let i = 0; i < rows.length; i += 300) {
    const csv = ["admission_no,full_name,gender,date_of_birth,boarding", ...rows.slice(i, i + 300)].join("\n");
    const pv = await admin.post("/v1/tenants/{tenantId}/imports/learners/preview", { ...t, body: { csv } });
    const id = pv.preview.import_id ?? pv.preview.id;
    if (!id) throw new Error(`no import id in preview: ${JSON.stringify(Object.keys(pv.preview))}`);
    const ap = await admin.post("/v1/tenants/{tenantId}/imports/learners/apply", { ...t, body: { import_id: id } });
    log(`learner import ${i / 300 + 1}: created ${ap.result.created_count}`);
  }
  learners = (await all("/v1/tenants/{tenantId}/learners", "learners")).sort((a, b) => a.admission_no.localeCompare(b.admission_no));
  const placed = new Map<string, string>((await all("/v1/tenants/{tenantId}/class-memberships", "memberships", { active: true })).map((m) => [m.learner_id, m.class_id]));
  const placement = learners.map((l, i) => ({ id: l.id, classId: placed.get(l.id) ?? classList[i % classList.length]!.id }));
  await pool(placement.filter((p) => !placed.has(p.id)), CONC, async (p) => { await admin.post("/v1/tenants/{tenantId}/class-memberships", { ...t, body: { learner_id: p.id, class_id: p.classId } }); }, "class memberships");
  log(`learners: ${learners.length}`);

  // 7. Guardians. Families: the first 300 pairs of learners share a primary guardian; then one each; then secondary guardians.
  const families: string[][] = [];
  for (let i = 0; i < 600; i += 2) families.push([placement[i]!.id, placement[i + 1]!.id]);
  for (let i = 600; i < placement.length; i++) families.push([placement[i]!.id]);
  const haveGuardians = new Map((await all("/v1/tenants/{tenantId}/guardians", "guardians")).map((g) => [g.email ?? g.full_name, g.id as string]));
  const parentOf = new Map<number, string>(); // family index -> guardian id
  await pool(families.map((f, i) => ({ f, i })), CONC, async ({ f, i }) => {
    const email = `parent${String(i).padStart(4, "0")}@load.example.org`;
    const existing = haveGuardians.get(email);
    if (existing) { parentOf.set(i, existing); return; }
    const g = await admin.post("/v1/tenants/{tenantId}/guardians", { ...t, body: { full_name: `${name(i * 5 + 2)} (parent)`, phone: null, alt_phone: null, email, learners: f.map((id) => ({ learner_id: id, relationship: i % 2 === 0 ? "mother" : "father", is_primary_payer: true })) } });
    parentOf.set(i, g.guardian.id);
  }, "primary guardians");
  const extra = N_GUARDIANS - families.length;
  await pool(Array.from({ length: Math.max(0, extra) }, (_, i) => i), CONC, async (i) => {
    const fam = families[i % 600]!; // second parents of the first 600 families' first child
    const full = `${name(i * 13 + 7)} (second parent ${i})`;
    if (haveGuardians.has(full)) return;
    await admin.post("/v1/tenants/{tenantId}/guardians", { ...t, body: { full_name: full, phone: null, alt_phone: null, email: null, learners: [{ learner_id: fam[0]!, relationship: i % 2 === 0 ? "father" : "mother", is_primary_payer: false }] } });
  }, "secondary guardians");

  // 8. Parent logins (the first PARENT_LOGINS primary guardians).
  const parents: Array<{ email: string; learnerIds: string[] }> = prev.parents ?? [];
  const haveParent = new Set(parents.map((p) => p.email));
  await pool(Array.from({ length: PARENT_LOGINS }, (_, i) => i).filter((i) => !haveParent.has(`parent${String(i).padStart(4, "0")}@load.example.org`)), 4, async (i) => {
    const email = `parent${String(i).padStart(4, "0")}@load.example.org`;
    const gid = parentOf.get(i)!;
    let inv: any;
    try { inv = await admin.post("/v1/tenants/{tenantId}/guardians/{guardianId}/invitations", { path: { tenantId, guardianId: gid }, tenantId, body: { learner_id: families[i]![0], method: "email" } }); } catch (e) {
      if (conflict(e)) { parents.push({ email, learnerIds: families[i]! }); return; } // the account was made by an earlier run
      throw e;
    }
    const token = inv.invitation.token;
    if (!token) throw new Error(`no invitation token (delivery ${inv.invitation.delivery})`);
    await mk().post("/v1/guardian-invitations/accept", { body: { token, contact: email, confirm: true, password: LOAD_PASSWORD, full_name: `Parent ${i}` }, auth: false, tenantId: null });
    parents.push({ email, learnerIds: families[i]! });
  }, "parent accounts");

  // 9. Office users: more school administrators (each enrols two-step sign-in), plus the principal.
  const admins: Array<{ email: string; password: string; totpSecret: string }> = prev.admins ?? [{ email: SEED.admin.email, password: SEED.admin.password, totpSecret: SEED.admin.totpSecret }];
  for (let i = admins.length; i <= N_ADMINS; i++) {
    const email = `office${i}@load.example.org`;
    try {
      const inv = await admin.post("/v1/tenants/{tenantId}/invitations", { ...t, body: { email, role: "school_admin", full_name: `Office user ${i}` } });
      await mk().post("/v1/invitations/accept", { body: { token: inv.invitation.token, password: LOAD_PASSWORD, full_name: `Office user ${i}` }, auth: false, tenantId: null });
      const r = await signInWithTotp(mk(), email, LOAD_PASSWORD, null);
      admins.push({ email, password: LOAD_PASSWORD, totpSecret: r.secret! });
    } catch (e) { log(`office user ${i} not created: ${isApiError(e) ? `${(e as any).code} ${(e as any).message}` : String(e)}`); break; }
  }

  // 10. Fees: items, a billing run, payments on ~80% of the invoices.
  const feeItems = new Set((await all("/v1/tenants/{tenantId}/finance/fee-items", "fee_items", { termId: term.id })).map((f) => f.name));
  for (const f of [{ name: "Tuition", amount_minor: 2_500_000, applies_to: "all" }, { name: "Boarding", amount_minor: 1_800_000, applies_to: "boarders" }, { name: "Activity fee", amount_minor: 150_000, applies_to: "all" }]) {
    if (!feeItems.has(f.name)) await admin.post("/v1/tenants/{tenantId}/finance/fee-items", { ...t, body: { term_id: term.id, form_level: null, ...f } });
  }
  const b0 = Date.now();
  const run = await admin.post("/v1/tenants/{tenantId}/finance/billing-runs", { ...t, body: { term_id: term.id, due_on: "2026-03-31" }, timeoutMs: 900_000 });
  log(`billing run took ${Math.round((Date.now() - b0) / 1000)}s: created ${run.billing_run.created} invoices (${run.billing_run.already_billed} already billed)`);
  const invoices = await all("/v1/tenants/{tenantId}/finance/invoices", "invoices", { termId: term.id });
  const toPay = invoices.filter((inv) => inv.paid_minor === 0 && inv.total_minor > 0 && !inv.voided_at && hash01(String(inv.id)) < 0.8);
  const methods = ["mpesa", "bank", "cash", "cheque"];
  await pool(toPay, CONC, async (inv) => {
    const share = hash01(`s|${inv.id}`) < 0.5 ? 1 : 0.5;
    await admin.post("/v1/tenants/{tenantId}/finance/payments", { ...t, body: { invoice_id: inv.id, amount_minor: Math.round((inv.total_minor * share) / 100) * 100, method: methods[Math.floor(hash01(`m|${inv.id}`) * 4)], reference: `LOAD${String(inv.id).replace(/-/g, "").slice(0, 10).toUpperCase()}` } });
  }, "payments");

  // 11. Homework (3 per class), announcements, one published exam in 3 subjects.
  const haveHw = (await all("/v1/tenants/{tenantId}/homework-items", "homework")).length;
  if (haveHw < classList.length) {
    await pool(classList.flatMap((c, ci) => [0, 1, 2].map((n) => ({ c, ci, n }))), CONC, async ({ c, ci, n }) => {
      await admin.post("/v1/tenants/{tenantId}/homework-items", { ...t, body: { class_id: c.id, subject_id: subIdAt(ci + n), term_id: term.id, title: `${subjectDefs[(ci + n) % subjectDefs.length]![1]} homework ${n + 1}`, due_on: `2026-04-0${1 + n}`, body: "Exercise questions 1 to 12. Show all your working and hand in on Monday." } });
    }, "homework items");
  }
  function subIdAt(i: number) { return subjIds[i % subjIds.length]!; }
  for (const [subject, body] of [["Parents' meeting", "Class meetings are on Saturday from 9:00 am in the school hall."], ["Fees reminder", "Term fees are due on 31 March. Pay by M-Pesa, bank or at the bursar's office."]]) {
    const d = await admin.post("/v1/tenants/{tenantId}/communications/announcements", { ...t, body: { subject: `${subject} ${Date.now() % 100000}`, body, audience: { kind: "whole_school" }, channels: ["in_app"] } });
    await admin.post("/v1/tenants/{tenantId}/communications/announcements/{announcementId}/publish", { path: { tenantId, announcementId: d.announcement.id }, tenantId });
  }
  const havePapers = (await all("/v1/tenants/{tenantId}/assessments", "assessments", { termId: term.id })).filter((a) => a.title === "Opening Exam");
  if (havePapers.length < classList.length * 3) {
    const byClass = new Map<string, string[]>();
    for (const p of placement) byClass.set(p.classId, [...(byClass.get(p.classId) ?? []), p.id]);
    for (const c of classList) {
      for (const code of ["MATH", "ENG", "KIS"]) {
        const a = (await admin.post("/v1/tenants/{tenantId}/assessments", { ...t, body: { class_id: c.id, subject_id: subjects.get(code), term_id: term.id, title: "Opening Exam", kind: "exam", max_score: 100 } })).assessment;
        await pool(byClass.get(c.id) ?? [], CONC, async (lid) => {
          await admin.post("/v1/tenants/{tenantId}/assessments/{assessmentId}/marks", { path: { tenantId, assessmentId: a.id }, tenantId, body: { learner_id: lid, score: Math.max(12, Math.min(98, Math.round(30 + hash01(`${lid}|${code}`) * 60))) } });
        }, "marks");
        await admin.post("/v1/tenants/{tenantId}/assessments/{assessmentId}/publish", { path: { tenantId, assessmentId: a.id }, tenantId });
      }
    }
  }

  // 12. Write the logins now, so the harness can start, then fill the attendance history (the slow step).
  const reserved = weekdays("2026-03-30", "2026-04-03");
  const users = {
    apiUrl: API_URL, tenantId, password: LOAD_PASSWORD, yearId: year.id, termId: term.id,
    classes: classList, learnerCount: learners.length, teachers, parents, admins, registerDates: reserved,
    counts: { classes: classList.length, learners: learners.length, teachers: teachers.length, otherStaff: N_OTHER_STAFF, guardians: N_GUARDIANS, parentLogins: parents.length, invoices: invoices.length, attendanceDays: 0 },
  };
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(users, null, 2) + "\n", { mode: 0o600 });
  log(`wrote ${OUT}`);

  const days = weekdays(term.starts_on > "2026-01-12" ? term.starts_on : "2026-01-12", "2026-03-27").slice(0, ATT_DAYS);
  const have = new Set<string>();
  for (const c of classList.slice(0, 1)) for (const r of await all("/v1/tenants/{tenantId}/attendance-registers", "registers", { classId: c.id })) have.add(String(r.taken_on).slice(0, 10));
  for (const day of days) {
    if (have.has(day)) continue;
    await pool(placement, CONC * 2, async (p) => {
      const r = hash01(`${p.id}|${day}`);
      await admin.post("/v1/tenants/{tenantId}/attendance-registers", { ...t, body: { learner_id: p.id, class_id: p.classId, term_id: term.id, taken_on: day, mark: r < 0.06 ? "absent" : r < 0.1 ? "late" : "present", marked_at: `${day}T07:45:00.000Z` } });
    }, `attendance ${day}`);
    users.counts.attendanceDays++;
  }
  writeFileSync(OUT, JSON.stringify(users, null, 2) + "\n", { mode: 0o600 });
  log(`done. ${JSON.stringify(users.counts)}`);
}

main().catch((e) => { console.error("seed failed:", isApiError(e) ? `${(e as any).code}: ${(e as any).message}` : e); process.exit(1); });
