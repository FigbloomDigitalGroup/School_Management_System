import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApi } from "./api.mjs";
import { forTenant, readJsonl, registerBatches, summariseAttendance } from "./attendance.mjs";
import { openLedger } from "./ledger.mjs";
import { buildPlan, summarisePlan } from "./mapping.mjs";
import { applySchool } from "./run.mjs";

const T = "11111111-1111-4111-8111-111111111111";
const NOW = new Date("2026-11-23T09:00:00Z"); // 12:00 on 2026-11-23 in Nairobi
const TODAY = "2026-11-23";
const C1 = "c1";
const C2 = "c2";

const base = {
  organizations: [{ id: "org-src", name: "Alliance Group" }],
  tenants: [{ id: T, slug: "alliance", name: "Alliance High School", status: "active", organization_id: "org-src", timezone: "Africa/Nairobi" }],
  terms: [
    { id: "t0", tenant_id: T, name: "Term 3", year: 2025, index: 3, starts_on: "2025-09-01", ends_on: "2025-11-28", is_current: false },
    { id: "t1", tenant_id: T, name: "Term 1", year: 2026, index: 1, starts_on: "2026-01-05", ends_on: "2026-04-03", is_current: false },
    { id: "t3", tenant_id: T, name: "Term 3", year: 2026, index: 3, starts_on: "2026-09-01", ends_on: "2026-12-04", is_current: true },
  ],
  classes: [
    { id: C1, tenant_id: T, name: "Form 1", form_level: 1, level: "secondary" },
    { id: C2, tenant_id: T, name: "Form 2", form_level: 2, level: "secondary" },
  ],
  profiles: [{ id: "p-admin", tenant_id: T, role: "school_admin", full_name: "Amina Principal", email: "head@alliance.test" }],
  students: [
    { id: "s1", tenant_id: T, admission_no: "A-001", full_name: "Ann One", gender: "female", active: true, class_id: C1 },
    { id: "s2", tenant_id: T, admission_no: "A-002", full_name: "Ben Two", gender: "male", active: false, class_id: C1 },
    { id: "s3", tenant_id: T, admission_no: "A-003", full_name: "Cy Three", gender: null, active: true, class_id: C1 },
    { id: "s4", tenant_id: T, admission_no: "A-004", full_name: "Di Four", gender: "female", active: true, class_id: C2 },
  ],
  guardians: [],
  attendance_settings: [{ tenant_id: T, afternoon_enabled: true, percentage_mode: "day" }],
  early_sign_outs: [] as Record<string, unknown>[],
  early_sign_out_collectors: [] as Record<string, unknown>[],
};

let n = 0;
const row = (student: string, day: string, mark: string, extra: Record<string, unknown> = {}) => ({
  id: `r${(n += 1)}`,
  tenant_id: T,
  student_id: student,
  class_id: extra.class_id ?? (student === "s4" ? C2 : C1),
  term_id: extra.term_id ?? "t3",
  taken_by: "p-admin",
  taken_on: day,
  mark,
  note: null,
  marked_at: `${day}T07:30:00.000Z`,
  ...extra,
});

async function* gen<R>(rows: R[]) {
  for (const r of rows) yield r;
}

const planFor = (snap: Record<string, unknown> = base, overrides = {}) => buildPlan(snap as typeof base, { now: NOW, overrides }).schools[0];

/** Runs the plan's register walk over rows; returns the batches and what was blocked or warned. */
async function walk(rows: Record<string, unknown>[], session = "morning", snap: Record<string, unknown> = base) {
  const plan = planFor(snap);
  const blocked: Array<{ id: string; reason: string }> = [];
  const warned: string[] = [];
  const batches = [];
  for await (const b of registerBatches(gen(rows), plan.attendance.ctx, session, { blocked: (id: string, reason: string) => blocked.push({ id, reason }), warned: (w: string) => warned.push(w) })) batches.push(b);
  return { batches, blocked, warned, plan };
}

describe("attendance register mapping", () => {
  it("carries the day, the mark, the note and the time it was marked, grouped by class and day", async () => {
    const { batches, blocked } = await walk([
      row("s1", "2026-10-05", "present"),
      row("s2", "2026-10-05", "late", { note: "  bus broke down " }),
      row("s1", "2026-10-06", "absent"),
      row("s4", "2026-10-06", "excused", { class_id: C2 }),
    ].sort((a, b) => `${a.class_id}|${a.taken_on}`.localeCompare(`${b.class_id}|${b.taken_on}`)));
    expect(blocked).toEqual([]);
    expect(batches.map((b) => `${b.classSourceId}:${b.takenOn}:${b.items.length}`)).toEqual(["c1:2026-10-05:2", "c1:2026-10-06:1", "c2:2026-10-06:1"]);
    const late = batches[0].items.find((i) => i.mark === "late")!;
    expect(late).toMatchObject({ note: "bus broke down", markedAt: "2026-10-05T07:30:00.000Z", takenOn: "2026-10-05" });
  });

  it("blocks what the API would refuse, by source id and reason, and says why", async () => {
    const rows = [
      row("s3", "2026-10-05", "present"), // learner has no gender: not copied
      row("s1", "2026-10-05", "present", { class_id: C2 }), // learner is placed in c1, register says c2
      row("s1", "2026-03-02", "present", { term_id: "t1" }), // another term of the current year: copied
      row("s1", "2025-10-06", "present", { term_id: "t0" }), // an earlier year's term
      row("s1", "2026-08-20", "present"), // before its term (t3) starts
      row("s1", "2026-11-24", "present"), // after today
      row("s1", "2026-10-07", "sick"),
      row("s1", "2026-10-08", "present", { class_id: "gone" }),
    ];
    const ids = rows.map((r) => r.id);
    const { blocked, batches } = await walk([...rows].sort((a, b) => `${a.class_id}|${a.taken_on}`.localeCompare(`${b.class_id}|${b.taken_on}`)));
    const reasonOf = (id: string) => blocked.find((b) => b.id === id)?.reason ?? "";
    expect(reasonOf(ids[0])).toMatch(/learner not copied/);
    expect(reasonOf(ids[1])).toMatch(/not placed in this class/);
    expect(reasonOf(ids[3])).toMatch(/earlier year/);
    expect(reasonOf(ids[4])).toMatch(/outside its term/);
    expect(reasonOf(ids[5])).toMatch(/after today/);
    expect(reasonOf(ids[6])).toMatch(/mark is not present/);
    expect(reasonOf(ids[7])).toMatch(/class not copied/);
    expect(JSON.stringify(blocked)).not.toMatch(/Ann|Ben|Cy|Di /);
    expect(batches.flatMap((b) => b.items).map((i) => i.takenOn)).toContain("2026-03-02");
  });

  it("copies an afternoon register only when the school's own setting takes one", async () => {
    const rows = [row("s1", "2026-10-05", "absent")];
    const on = await walk(rows, "afternoon");
    expect(on.batches[0].items).toHaveLength(1);
    const off = await walk(rows, "afternoon", { ...base, attendance_settings: [{ tenant_id: T, afternoon_enabled: false, percentage_mode: "session" }] });
    expect(off.batches.flatMap((b) => b.items)).toHaveLength(0);
    expect(off.blocked[0].reason).toMatch(/does not take one/);
    const none = await walk(rows, "afternoon", { ...base, attendance_settings: [] });
    expect(none.blocked).toHaveLength(1);
  });

  it("leaves a note over 500 characters out and a missing marked-at time to the API, and counts both as warnings", async () => {
    const { batches, warned } = await walk([row("s1", "2026-10-05", "present", { note: "x".repeat(501), marked_at: null })]);
    expect(batches[0].items[0]).toMatchObject({ note: null, markedAt: null });
    expect(warned).toHaveLength(2);
  });

  it("refuses a file that is not sorted by class and day instead of splitting a class-day in two", async () => {
    await expect(walk([row("s1", "2026-10-06", "present"), row("s2", "2026-10-05", "present")])).rejects.toThrow(/not sorted/);
  });

  it("reads a JSON-lines file one row at a time, and a missing file as no rows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "att-"));
    try {
      const file = join(dir, "attendance.jsonl");
      writeFileSync(file, `${JSON.stringify(row("s1", "2026-10-05", "present"))}\n\n${JSON.stringify(row("s4", "2026-10-05", "absent"))}\n`);
      const seen = [];
      for await (const r of forTenant(readJsonl(file), T)) seen.push(r.student_id);
      expect(seen).toEqual(["s1", "s4"]);
      const none = [];
      for await (const r of readJsonl(join(dir, "absent.jsonl"))) none.push(r);
      expect(none).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("summarises counts per session for the plan report without any name", async () => {
    const plan = planFor();
    const rows = [row("s1", "2026-10-05", "present"), row("s2", "2026-10-05", "absent"), row("s3", "2026-10-05", "present")];
    const out = await summariseAttendance(plan.attendance, { readRows: (s: string) => (s === "morning" ? gen(rows) : gen([])), tenantId: T });
    expect(out.morning).toMatchObject({ rows: 3, toCopy: 2, blocked: 1, byMark: { present: 1, absent: 1 }, classes: 1, days: 1 });
    expect(out.afternoon).toMatchObject({ rows: 0 });
    expect(JSON.stringify(out)).not.toMatch(/Ann|Ben|Cy/);
  });
});

describe("attendance settings and early sign-outs in the plan", () => {
  const collector = (signOut: string, extra: Record<string, unknown> = {}) => ({ sign_out_id: signOut, tenant_id: T, id_number: "12345678", phone: "+254 700 000 000", authorised_by: "Office", note: null, ...extra });
  const signOut = (id: string, extra: Record<string, unknown> = {}) => ({
    id, tenant_id: T, student_id: "s1", taken_on: TODAY, signed_out_local: "10:15:00", reason: "Clinic", collected_by_name: "Collector", collected_by_relationship: "Aunt", voided_at: null, ...extra,
  });

  it("plans the settings as the API's own two fields", () => {
    expect(planFor().attendance.settings).toEqual({ key: `attsettings:${T}`, body: { afternoon_enabled: true, percentage_mode: "day" } });
    const bad = planFor({ ...base, attendance_settings: [{ tenant_id: T, afternoon_enabled: "yes", percentage_mode: "day" }] });
    expect(bad.attendance.settings).toBeNull();
    expect(bad.blocked.some((b: { kind: string }) => b.kind === "attendance_settings")).toBe(true);
  });

  it("copies a sign-out from today with its time, and blocks one from an earlier day, a voided one and one without collector details", () => {
    const snap = {
      ...base,
      early_sign_outs: [signOut("so1"), signOut("so2", { taken_on: "2026-10-01" }), signOut("so3", { voided_at: "2026-11-23T08:00:00Z" }), signOut("so4"), signOut("so5", { student_id: "s3" })],
      early_sign_out_collectors: [collector("so1"), collector("so2"), collector("so3"), collector("so5")],
    };
    const plan = planFor(snap);
    expect(plan.attendance.signOuts).toHaveLength(1);
    expect(plan.attendance.signOuts[0]).toMatchObject({ key: "signout:so1", takenOn: TODAY, body: { signed_out_time: "10:15:00", id_number: "12345678", authorised_by: "Office" } });
    const why = Object.fromEntries(plan.blocked.filter((b: { kind: string }) => b.kind === "early_sign_out").map((b: { sourceId: string; reason: string }) => [b.sourceId, b.reason]));
    expect(why.so2).toMatch(/dates a sign-out to the day it is recorded/);
    expect(why.so3).toMatch(/voided/);
    expect(why.so4).toMatch(/no collector details/);
    expect(why.so5).toMatch(/learner not copied/);
    expect(summarisePlan({ schools: [plan] })[0].toCreate).toMatchObject({ early_sign_outs: 1, attendance_settings: 1 });
  });

  it("blocks a collector phone or ID number the API would refuse", () => {
    const plan = planFor({ ...base, early_sign_outs: [signOut("so1")], early_sign_out_collectors: [collector("so1", { phone: "call me" })] });
    expect(plan.attendance.signOuts).toHaveLength(0);
    expect(plan.blocked.find((b: { sourceId: string }) => b.sourceId === "so1").reason).toMatch(/phone/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Applying: a stand-in for apps/api that answers the endpoints the loader calls and remembers every request.
type Sent = { method: string; path: string; body: any; headers: Record<string, string> };

function fakeApi(opts: { replayed?: boolean; outcome?: (body: any) => string; rate429Once?: boolean; failRegisterFor?: string /* an admission number */; failSettings?: boolean; failSignOut?: boolean } = {}) {
  const sent: Sent[] = [];
  let id = 0;
  let limited = false;
  const learnerIds = new Map<string, string>(); // API learner id -> admission number
  const reply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const fetchImpl = (async (url: string, init: { method: string; body?: string; headers: Record<string, string> }) => {
    const path = new URL(url).pathname.replace(/^\/v1\/tenants\/[^/]+/, "/T");
    const body = init.body ? JSON.parse(init.body) : undefined;
    sent.push({ method: init.method, path, body, headers: init.headers });
    if (path === "/v1/auth/login/email") return reply(200, { token: "tok", user: {} });
    if (path === "/v1/auth/mfa/status") return reply(200, { required: false });
    if (path === "/v1/auth/reauth") return reply(200, {});
    if (path === "/v1/platform/schools") return reply(201, { school: { tenant_id: "tenant-1", organization_id: "org-1" }, invitation: null });
    if (init.method === "GET") return reply(200, { items: [], page: { next_cursor: null } });
    if (init.method === "PATCH" || path.endsWith("/archive")) return reply(200, {});
    if (init.method === "PUT" && path === "/T/attendance-settings") return opts.failSettings ? reply(500, { error: { code: "boom", message: "x" } }) : reply(200, { settings: {} });
    if (path === "/T/attendance-registers") {
      if (opts.rate429Once && !limited) {
        limited = true;
        return reply(429, { error: { code: "rate_limited", message: "slow down" } }, { "retry-after": "7" });
      }
      if (opts.failRegisterFor && learnerIds.get(body.learner_id) === opts.failRegisterFor) return reply(400, { error: { code: "validation_error", message: "refused" } });
      return reply(200, { register: { id: `reg-${(id += 1)}` }, outcome: opts.outcome ? opts.outcome(body) : "applied" }, opts.replayed ? { "idempotent-replayed": "true" } : {});
    }
    if (path === "/T/early-sign-outs") return opts.failSignOut ? reply(400, { error: { code: "validation_error", message: "no" } }) : reply(201, { sign_out: { id: `so-${(id += 1)}` } });
    const key: Record<string, [string, string]> = {
      "/T/academic-years": ["academic_year", "y"], "/T/academic-terms": ["term", "t"], "/T/staff": ["staff", "st"], "/T/classes": ["school_class", "c"],
      "/T/subjects": ["subject", "sub"], "/T/learners": ["learner", "l"], "/T/class-memberships": ["membership", "m"],
    };
    if (path === "/T/learners") {
      const learnerId = `l-${(id += 1)}`;
      learnerIds.set(learnerId, body.admission_no);
      return reply(201, { learner: { id: learnerId } });
    }
    if (key[path]) return reply(201, { [key[path][0]]: { id: `${key[path][1]}-${(id += 1)}` } });
    return reply(404, { error: { code: "not_found", message: path } });
  }) as unknown as typeof fetch;
  return { sent, fetchImpl };
}

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "supabase-to-api-att-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const sorted = (rows: Record<string, any>[]) => [...rows].sort((a, b) => `${a.class_id}|${a.taken_on}`.localeCompare(`${b.class_id}|${b.taken_on}`));
const REGISTERS = {
  morning: sorted([row("s1", "2026-10-05", "present"), row("s2", "2026-10-05", "absent", { note: "away" }), row("s1", "2026-10-06", "late"), row("s3", "2026-10-05", "present")]),
  afternoon: sorted([row("s1", "2026-10-05", "absent")]),
};

async function run(fake: ReturnType<typeof fakeApi>, extra: Record<string, unknown> = {}, snap: Record<string, unknown> = base, registers: Record<string, Record<string, any>[]> = REGISTERS, sleeps: number[] = []) {
  const api = createApi({ baseUrl: "http://x", fetchImpl: fake.fetchImpl, sleep: async (ms: number) => void sleeps.push(ms) });
  await api.signIn({ email: "root@x.co", password: "pw" });
  const ledger = openLedger(join(dir, "ledger.jsonl"));
  const logs: string[] = [];
  const result = await applySchool(
    { api, ledger, secretsFile: join(dir, "invitations.jsonl"), log: (m: string) => logs.push(m), now: () => NOW, readAttendance: (s: string) => gen(registers[s] ?? []), ...extra },
    planFor(snap),
  );
  return { result, ledger, logs };
}

const registerPosts = (fake: ReturnType<typeof fakeApi>) => fake.sent.filter((s) => s.method === "POST" && s.path === "/T/attendance-registers");

describe("applying attendance", () => {
  it("puts the settings in first, then the morning registers, then the afternoon, and only then archives", async () => {
    const fake = fakeApi();
    const { result } = await run(fake);
    expect(result.failures).toEqual([]);
    const order = fake.sent.filter((s) => s.method !== "GET").map((s) => `${s.method} ${s.path}`.replace(/\/(l|c|y|t|m|st)-\d+/g, "/:id"));
    const first = (p: string) => order.findIndex((o) => o === p);
    const lastIdx = (p: string) => order.map((o, i) => (o === p ? i : -1)).filter((i) => i >= 0).at(-1)!;
    expect(first("PUT /T/attendance-settings")).toBeGreaterThan(first("POST /T/class-memberships"));
    expect(first("POST /T/attendance-registers")).toBeGreaterThan(first("PUT /T/attendance-settings"));
    expect(first("POST /T/learners/:id/archive")).toBeGreaterThan(lastIdx("POST /T/attendance-registers"));
    expect(registerPosts(fake).map((s) => s.body.session)).toEqual(["morning", "morning", "morning", "afternoon"]);
    expect(fake.sent.find((s) => s.path === "/T/attendance-settings")!.body).toEqual({ afternoon_enabled: true, percentage_mode: "day" });
  });

  it("sends each register with its own day, mark, note, marked-at time and a deterministic idempotency key", async () => {
    const fake = fakeApi();
    await run(fake);
    const posts = registerPosts(fake);
    expect(posts).toHaveLength(4); // the learner without a gender is not copied, so their mark is not sent
    const absent = posts.find((p) => p.body.mark === "absent" && p.body.session === "morning")!;
    expect(absent.body).toMatchObject({ taken_on: "2026-10-05", note: "away", marked_at: "2026-10-05T07:30:00.000Z" });
    expect(absent.body.learner_id).toMatch(/^l-/);
    for (const p of posts) expect(p.headers["idempotency-key"]).toMatch(/^mig:attendance:(morning|afternoon):r\d+:[0-9a-f]{8}$/);
    const again = fakeApi();
    await run(again, {}, base, REGISTERS);
    expect(registerPosts(again)).toEqual([]);
  });

  it("keeps the ledger per class and day, not per mark, and does nothing the second time", async () => {
    const first = fakeApi();
    const { ledger, result } = await run(first);
    expect(result.stats.attendance_morning).toMatchObject({ created: 3, failed: 0 });
    const lines = readFileSync(join(dir, "ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).key);
    expect(lines.filter((k: string) => k.startsWith("attendance:"))).toEqual([
      `attendance:morning:${C1}:2026-10-05`,
      `attendance:morning:${C1}:2026-10-06`,
      `attendance:afternoon:${C1}:2026-10-05`,
    ]);
    expect(ledger.has(`attendance:morning:${C1}:2026-10-05`)).toBe(true);
    const second = fakeApi();
    const out = await run(second);
    expect(registerPosts(second)).toEqual([]);
    expect(out.result.stats.attendance_morning).toMatchObject({ created: 0, skipped: 3 });
  });

  it("sends a class-day again when a row in it changed since the last run", async () => {
    await run(fakeApi());
    const changed = { ...REGISTERS, morning: REGISTERS.morning.map((r) => (r.student_id === "s1" && r.taken_on === "2026-10-06" ? { ...r, mark: "absent" } : r)) };
    const fake = fakeApi();
    await run(fake, {}, base, changed);
    const posts = registerPosts(fake);
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toMatchObject({ mark: "absent", taken_on: "2026-10-06" });
  });

  it("counts what the API says it did: already there, and newer on the API", async () => {
    const fake = fakeApi({ outcome: (b) => (b.mark === "late" ? "stale_ignored" : b.mark === "absent" ? "unchanged" : "applied") });
    const { result } = await run(fake);
    expect(result.stats.attendance_morning).toMatchObject({ created: 1, adopted: 1 });
    expect(result.stats.attendance_newer_on_api).toMatchObject({ skipped: 1 });
  });

  it("counts a register the API replays from an earlier request as already there, not as new", async () => {
    const { result } = await run(fakeApi({ replayed: true }));
    expect(result.stats.attendance_morning).toMatchObject({ created: 0, adopted: 3 });
  });

  it("waits as Retry-After asks when the API says 429, and repeats the same register with the same idempotency key", async () => {
    const fake = fakeApi({ rate429Once: true });
    const sleeps: number[] = [];
    const { result } = await run(fake, { concurrency: 1 }, base, REGISTERS, sleeps);
    expect(sleeps).toContain(7000);
    const posts = registerPosts(fake);
    expect(posts.length).toBe(5); // 4 registers, the first sent twice
    expect(posts[0].headers["idempotency-key"]).toBe(posts[1].headers["idempotency-key"]);
    expect(posts[0].body).toEqual(posts[1].body);
    expect(result.failures).toEqual([]);
    expect(result.stats.attendance_morning).toMatchObject({ created: 3, failed: 0 });
  });

  it("keeps going when one register is refused, leaves that class-day open and does not archive that learner yet", async () => {
    const fake = fakeApi({ failRegisterFor: "A-002" });
    const { result, ledger } = await run(fake);
    expect(result.stats.attendance_morning).toMatchObject({ failed: 1, created: 2 });
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatchObject({ kind: "attendance_morning", status: 400 });
    expect(ledger.has(`attendance:morning:${C1}:2026-10-05`)).toBe(false);
    expect(ledger.has(`attendance:morning:${C1}:2026-10-06`)).toBe(true);
    // A-002 is the learner Supabase has archived: it stays active until their attendance is all in.
    expect(fake.sent.some((s) => s.path.endsWith("/archive"))).toBe(false);
    expect(result.stats.archived_learners).toMatchObject({ parentFailed: 1 });
  });

  it("does not send an afternoon register while the school's settings did not go in", async () => {
    const fake = fakeApi({ failSettings: true });
    const { result } = await run(fake);
    expect(registerPosts(fake).every((p) => p.body.session === "morning")).toBe(true);
    expect(result.stats.attendance_afternoon).toMatchObject({ parentFailed: 1, created: 0 });
    expect(result.stats.attendance_settings).toMatchObject({ failed: 1 });
  });

  it("sends an early sign-out from today with its time, and not one whose day has passed since the plan", async () => {
    const snap = {
      ...base,
      early_sign_outs: [{ id: "so1", tenant_id: T, student_id: "s1", taken_on: TODAY, signed_out_local: "10:15:00", reason: "Clinic", collected_by_name: "Collector", collected_by_relationship: "Aunt", voided_at: null }],
      early_sign_out_collectors: [{ sign_out_id: "so1", tenant_id: T, id_number: "12345678", phone: "+254 700 000 000", authorised_by: "Office", note: null }],
    };
    const fake = fakeApi();
    const { result } = await run(fake, {}, snap);
    const so = fake.sent.find((s) => s.path === "/T/early-sign-outs")!;
    expect(so.body).toMatchObject({ signed_out_time: "10:15:00", id_number: "12345678" });
    expect(so.headers["idempotency-key"]).toBe("mig:signout:so1");
    expect(result.stats.early_sign_outs).toMatchObject({ created: 1 });

    dir = mkdtempSync(join(tmpdir(), "supabase-to-api-att-"));
    const late = fakeApi();
    const out = await run(late, { now: () => new Date("2026-11-24T09:00:00Z") }, snap);
    expect(late.sent.some((s) => s.path === "/T/early-sign-outs")).toBe(false);
    expect(out.result.stats.early_sign_outs).toMatchObject({ parentFailed: 1 });
  });
});
