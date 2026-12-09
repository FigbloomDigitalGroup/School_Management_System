import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { createApi } from "./api.mjs";
import { openLedger } from "./ledger.mjs";
import { buildPlan } from "./mapping.mjs";
import { planOpeningBalances } from "./openingBalances.mjs";
import { applySchool } from "./run.mjs";

const T = "11111111-1111-4111-8111-111111111111";
const NOW = new Date("2026-11-23T09:00:00Z");

const snapshot = {
  organizations: [{ id: "org-src", name: "Alliance Group" }],
  tenants: [{ id: T, slug: "alliance", name: "Alliance High School", status: "active", organization_id: "org-src", county: "Kiambu", level: "secondary", institution_type: "k12", timezone: "Africa/Nairobi" }],
  terms: [{ id: "t1", tenant_id: T, name: "Term 1", year: 2026, index: 1, starts_on: "2026-01-05", ends_on: "2026-04-03", is_current: true }],
  classes: [{ id: "c1", tenant_id: T, name: "Form 1", form_level: 1, level: "secondary", class_teacher_id: "p-teacher" }],
  profiles: [
    { id: "p-admin", tenant_id: T, role: "school_admin", full_name: "Amina Principal", email: "head@alliance.test" },
    { id: "p-teacher", tenant_id: T, role: "teacher", full_name: "Tom Teacher" },
    { id: "p-parent", tenant_id: T, role: "parent", full_name: "Mary Parent", email: "mary@example.com" },
  ],
  students: [
    { id: "s1", tenant_id: T, admission_no: "A-001", full_name: "Ann One", gender: "female", boarding: false, active: true, class_id: "c1" },
    { id: "s2", tenant_id: T, admission_no: "A-002", full_name: "Ben Two", gender: "male", boarding: false, active: false, class_id: "c1" },
  ],
  guardians: [
    { id: "g1", tenant_id: T, profile_id: "p-parent", student_id: "s1", relationship: "mother", is_primary_payer: true },
    { id: "g2", tenant_id: T, profile_id: "p-parent", student_id: "s2", relationship: "mother", is_primary_payer: false },
  ],
  subjects: [
    { id: "sub1", tenant_id: T, code: "MAT", name: "Mathematics", is_core: true, level: "secondary", min_form_level: 1, max_form_level: 4 },
    { id: "sub2", tenant_id: T, code: "ENG", name: "English", is_core: true },
  ],
  teaching_assignments: [
    { id: "ta1", tenant_id: T, teacher_id: "p-teacher", class_id: "c1", subject_id: "sub1" },
    { id: "ta2", tenant_id: T, teacher_id: "p-teacher", class_id: "c1", subject_id: "sub2" },
  ],
};
const planFor = (snap: Record<string, unknown> = snapshot) => buildPlan(snap as typeof snapshot, { now: NOW }).schools[0];

type Sent = { method: string; path: string; body: any; headers: Record<string, string> };

/** A stand-in for apps/api: answers each endpoint the loader calls and remembers every request. */
function fakeApi(
  opts: { existing?: Record<string, unknown[]>; failLearner?: string; failSubject?: string; failStaff?: string; assignmentConflict?: boolean; schoolConflict?: boolean } = {},
) {
  const sent: Sent[] = [];
  let n = 0;
  const id = () => `id-${(n += 1)}`;
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = (async (url: string, init: { method: string; body?: string; headers: Record<string, string> }) => {
    const path = new URL(url).pathname.replace(/^\/v1\/tenants\/[^/]+/, "/T");
    const body = init.body ? JSON.parse(init.body) : undefined;
    sent.push({ method: init.method, path, body, headers: init.headers });
    if (path === "/v1/auth/login/email") return reply(200, { token: "tok", user: {} });
    if (path === "/v1/auth/mfa/status") return reply(200, { required: false });
    if (path === "/v1/auth/reauth") return reply(200, { ok: true });
    if (path === "/v1/platform/schools") {
      if (opts.schoolConflict) return reply(409, { error: { code: "conflict", message: "slug taken" } });
      return reply(201, { school: { tenant_id: "tenant-1", organization_id: "org-1" }, invitation: { token: "SECRET-TOKEN", expires_at: "2026-11-26T00:00:00Z" } });
    }
    if (init.method === "GET") {
      const key = Object.keys(opts.existing ?? {}).find((k) => path.endsWith(`/${k}`) || path.endsWith(`/${k.replace("_", "-")}`));
      const rows = key ? opts.existing![key] : [];
      // `items` as well as the named envelope: the API names it `assignments` for teaching assignments.
      return reply(200, { [key ?? "items"]: rows, items: rows, page: { next_cursor: null } });
    }
    if (init.method === "PATCH") return reply(200, {});
    if (path.endsWith("/archive")) return reply(200, {});
    if (path === "/T/academic-years") return reply(201, { academic_year: { id: id() } });
    if (path === "/T/academic-terms") return reply(201, { term: { id: id() } });
    if (path === "/T/staff") {
      if (body.full_name === opts.failStaff) return reply(400, { error: { code: "validation_error", message: "refused" } });
      return reply(201, { staff: { id: id() } });
    }
    if (path === "/T/classes") return reply(201, { school_class: { id: id() } });
    if (path === "/T/subjects") {
      if (body.code === opts.failSubject) return reply(409, { error: { code: "conflict", message: "code taken" } });
      return reply(201, { subject: { id: id() } });
    }
    if (path === "/T/teaching-assignments") {
      if (opts.assignmentConflict) return reply(409, { error: { code: "conflict", message: "already assigned" } });
      return reply(201, { assignment: { id: id() } });
    }
    if (path === "/T/learners") {
      if (body.admission_no === opts.failLearner) return reply(409, { error: { code: "conflict", message: "taken" } });
      return reply(201, { learner: { id: id() } });
    }
    if (path === "/T/class-memberships") return reply(201, { membership: { id: id() } });
    if (path === "/T/finance/opening-balances") return reply(201, { invoice: { id: id() } });
    if (path === "/T/guardians") return reply(201, { guardian: { id: id(), links: [{ id: id() }] } });
    if (/^\/T\/guardians\/[^/]+\/links$/.test(path)) return reply(201, { link: { id: id() } });
    return reply(404, { error: { code: "not_found", message: path } });
  }) as unknown as typeof fetch;
  return { sent, fetchImpl };
}

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "supabase-to-api-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function run(fake: ReturnType<typeof fakeApi>, extra: Record<string, unknown> = {}, snap: Record<string, unknown> = snapshot) {
  const api = createApi({ baseUrl: "http://x", fetchImpl: fake.fetchImpl, sleep: async () => {} });
  await api.signIn({ email: "root@x.co", password: "pw" });
  const ledger = openLedger(join(dir, "ledger.jsonl"));
  const logs: string[] = [];
  const result = await applySchool({ api, ledger, secretsFile: join(dir, "invitations.jsonl"), log: (m: string) => logs.push(m), ...extra }, planFor(snap));
  return { result, ledger, logs };
}

const posts = (fake: ReturnType<typeof fakeApi>) => fake.sent.filter((s) => s.method === "POST" && s.path !== "/v1/auth/login/email" && s.path !== "/v1/auth/reauth");

describe("applySchool", () => {
  it("goes in the order the API needs, archiving only at the very end", async () => {
    const fake = fakeApi();
    const { result } = await run(fake);
    expect(result.failures).toEqual([]);
    const order: string[] = [];
    for (const s of fake.sent) {
      const p = s.path.replace(/\/id-\d+/g, "/:id");
      if (!order.includes(`${s.method} ${p}`) && !p.startsWith("/v1/auth")) order.push(`${s.method} ${p}`);
    }
    const nonGet = order.filter((o) => !o.startsWith("GET "));
    expect(nonGet).toEqual([
      "POST /v1/platform/schools",
      "PATCH /T/school-profile",
      "POST /T/academic-years",
      "POST /T/academic-terms",
      "POST /T/staff",
      "POST /T/classes",
      "PATCH /T/classes/:id",
      "POST /T/subjects",
      "POST /T/teaching-assignments",
      "POST /T/learners",
      "POST /T/class-memberships",
      "POST /T/guardians",
      "POST /T/guardians/:id/links",
      "POST /T/learners/:id/archive",
    ]);
  });

  it("puts the year on the class, and the learner and class on the placement", async () => {
    const fake = fakeApi();
    await run(fake);
    const klass = fake.sent.find((s) => s.method === "POST" && s.path === "/T/classes")!;
    expect(klass.body).toMatchObject({ name: "Form 1", education_level: "secondary" });
    expect(klass.body.class_teacher_staff_id).toBeUndefined();
    expect(klass.body.academic_year_id).toMatch(/^id-/);
    const placement = fake.sent.find((s) => s.method === "POST" && s.path === "/T/class-memberships")!;
    expect(placement.body.learner_id).toMatch(/^id-/);
    expect(placement.body.class_id).toMatch(/^id-/);
  });

  it("sends a deterministic idempotency key with every create", async () => {
    const fake = fakeApi();
    await run(fake);
    const learner = fake.sent.find((s) => s.method === "POST" && s.path === "/T/learners")!;
    expect(learner.headers["idempotency-key"]).toBe("mig:learner:s1");
    for (const s of posts(fake).filter((p) => p.path !== "/v1/platform/schools" && !p.path.endsWith("/archive"))) {
      expect(s.headers["idempotency-key"], s.path).toMatch(/^mig:/);
    }
  });

  it("makes no create at all the second time, because the ledger remembers", async () => {
    const first = fakeApi();
    await run(first);
    const second = fakeApi();
    const { result } = await run(second);
    expect(posts(second)).toEqual([]);
    expect(result.stats.learners).toMatchObject({ created: 0, skipped: 2 });
    expect(result.failures).toEqual([]);
  });

  it("writes the first administrator's invitation token to the secrets file and never to the log", async () => {
    const fake = fakeApi();
    const { logs } = await run(fake);
    const line = JSON.parse(readFileSync(join(dir, "invitations.jsonl"), "utf8").trim());
    expect(line).toMatchObject({ slug: "alliance", email: "head@alliance.test", token: "SECRET-TOKEN" });
    expect(logs.join("\n")).not.toContain("SECRET-TOKEN");
  });

  it("keeps going when one learner is refused, and links only the learners that exist", async () => {
    const fake = fakeApi({ failLearner: "A-002" });
    const { result } = await run(fake);
    expect(result.stats.learners).toMatchObject({ created: 1, failed: 1 });
    expect(result.stats.class_placements).toMatchObject({ created: 1, parentFailed: 1 });
    expect(result.stats.guardians.created).toBe(1);
    expect(result.stats.guardian_links.created).toBe(1);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatchObject({ kind: "learners", status: 409, code: "conflict" });
  });

  it("stops with a way forward when the school is already in the API", async () => {
    const fake = fakeApi({ schoolConflict: true });
    await expect(run(fake)).rejects.toThrow(/--adopt alliance=/);
  });

  it("copies into an adopted school, and matches learners already there instead of creating them again", async () => {
    const fake = fakeApi({ existing: { learners: [{ id: "L1", admission_no: "A-001" }, { id: "L2", admission_no: "a-002 " }] } });
    const { result } = await run(fake, { adopt: { alliance: "tenant-9" } });
    expect(fake.sent.some((s) => s.path === "/v1/platform/schools")).toBe(false);
    expect(fake.sent.some((s) => s.method === "POST" && s.path === "/T/learners")).toBe(false);
    expect(result.stats.learners).toMatchObject({ created: 0, adopted: 2 });
    expect(fake.sent.filter((s) => s.path === "/T/class-memberships").map((s) => s.body.learner_id).sort()).toEqual(["L1", "L2"]);
  });

  it("refuses to run on when the API already holds staff the ledger does not know, rather than copy them", async () => {
    const fake = fakeApi({ existing: { staff: [{ id: "someone" }] } });
    await expect(run(fake, { adopt: { alliance: "tenant-9" } })).rejects.toThrow(/already holds 1 staff/);
    expect(fake.sent.some((s) => s.path === "/T/staff" && s.method === "POST")).toBe(false);
  });

  it("does nothing for a school whose own record is blocked", async () => {
    const blocked = buildPlan({ ...snapshot, profiles: snapshot.profiles.filter((p) => p.role !== "school_admin") }, { now: NOW }).schools[0];
    const fake = fakeApi();
    const api = createApi({ baseUrl: "http://x", fetchImpl: fake.fetchImpl, sleep: async () => {} });
    const out = await applySchool({ api, ledger: openLedger(join(dir, "l2.jsonl")) }, blocked);
    expect(out.stopped).toMatch(/blocked/);
    expect(fake.sent).toEqual([]);
  });
});

const writes = (fake: ReturnType<typeof fakeApi>) => fake.sent.filter((s) => s.method !== "GET" && !s.path.startsWith("/v1/auth"));
const archivedTeacher = {
  ...snapshot,
  profiles: snapshot.profiles.map((p) => (p.id === "p-teacher" ? { ...p, archived_at: "2026-03-01T00:00:00Z" } : p)),
};

describe("applySchool: class teachers, subjects and teaching assignments", () => {
  it("creates the class without a teacher, then sets the class teacher with a PATCH by staff id", async () => {
    const fake = fakeApi();
    const { ledger } = await run(fake);
    const patch = fake.sent.find((s) => s.method === "PATCH" && /^\/T\/classes\/id-/.test(s.path))!;
    expect(patch.body).toEqual({ class_teacher_staff_id: ledger.get("staff:p-teacher") });
    expect(patch.path).toBe(`/T/classes/${ledger.get("class:c1")}`);
    expect(ledger.has("classteacher:class:c1")).toBe(true);
  });

  it("sends each subject with its level and range, and each assignment with the staff, class and subject ids", async () => {
    const fake = fakeApi();
    const { ledger, result } = await run(fake);
    expect(result.failures).toEqual([]);
    const subject = fake.sent.find((s) => s.method === "POST" && s.path === "/T/subjects" && s.body.code === "MAT")!;
    expect(subject.body).toEqual({ code: "MAT", name: "Mathematics", is_core: true, education_level: "secondary", min_form_level: 1, max_form_level: 4 });
    expect(subject.headers["idempotency-key"]).toBe("mig:subject:sub1");
    const assignments = fake.sent.filter((s) => s.method === "POST" && s.path === "/T/teaching-assignments");
    expect(assignments).toHaveLength(2);
    expect(assignments[0]!.body).toEqual({
      staff_member_id: ledger.get("staff:p-teacher"),
      class_id: ledger.get("class:c1"),
      subject_id: ledger.get("subject:sub1"),
    });
    expect(assignments.map((a) => a.headers["idempotency-key"])).toEqual(["mig:assignment:ta1", "mig:assignment:ta2"]);
    expect(result.stats).toMatchObject({ subjects: { created: 2 }, teaching_assignments: { created: 2 }, class_teachers: { created: 1 } });
  });

  it("makes no write at all the second time: no POST and no PATCH", async () => {
    await run(fakeApi());
    const second = fakeApi();
    const { result } = await run(second);
    expect(writes(second)).toEqual([]);
    expect(result.stats).toMatchObject({ subjects: { created: 0, skipped: 2 }, teaching_assignments: { created: 0, skipped: 2 }, class_teachers: { created: 0, skipped: 1 } });
    expect(result.failures).toEqual([]);
  });

  it("adopts subjects the API already holds by code (case and spaces aside) and creates only the rest", async () => {
    const fake = fakeApi({ existing: { subjects: [{ id: "S-MAT", code: " mat " }] } });
    const { ledger, result } = await run(fake);
    expect(fake.sent.filter((s) => s.path === "/T/subjects" && s.method === "POST").map((s) => s.body.code)).toEqual(["ENG"]);
    expect(ledger.get("subject:sub1")).toBe("S-MAT");
    expect(result.stats.subjects).toMatchObject({ adopted: 1, created: 1 });
    const first = fake.sent.find((s) => s.method === "POST" && s.path === "/T/teaching-assignments")!;
    expect(first.body.subject_id).toBe("S-MAT");
  });

  it("after a lost ledger, adopts an assignment with the same class, subject and teacher instead of creating it", async () => {
    const { ledger } = await run(fakeApi());
    const ids = (a: string, c: string, s: string) => ({ id: `A-${a}`, class_id: ledger.get(c), subject_id: ledger.get(s), staff_member_id: ledger.get("staff:p-teacher"), active: true });
    const rows = [ids("1", "class:c1", "subject:sub1"), ids("2", "class:c1", "subject:sub2")];
    const kept = readFileSync(join(dir, "ledger.jsonl"), "utf8").split("\n").filter((l) => l && !l.includes('"assignment:'));
    writeFileSync(join(dir, "ledger.jsonl"), `${kept.join("\n")}\n`);
    const second = fakeApi({ existing: { teaching_assignments: rows } });
    const again = await run(second);
    expect(second.sent.some((s) => s.method === "POST" && s.path === "/T/teaching-assignments")).toBe(false);
    expect(again.result.stats.teaching_assignments).toMatchObject({ adopted: 2, created: 0 });
    expect(again.ledger.get("assignment:ta1")).toBe("A-1");
  });

  it("reports an assignment the API refuses (another teacher already holds that class and subject) and does not adopt it", async () => {
    const { ledger } = await run(fakeApi());
    const other = [{ id: "A-x", class_id: ledger.get("class:c1"), subject_id: ledger.get("subject:sub1"), staff_member_id: "someone-else", active: true }];
    const kept = readFileSync(join(dir, "ledger.jsonl"), "utf8").split("\n").filter((l) => l && !l.includes('"assignment:ta1"'));
    writeFileSync(join(dir, "ledger.jsonl"), `${kept.join("\n")}\n`);
    const second = fakeApi({ existing: { teaching_assignments: other }, assignmentConflict: true });
    const again = await run(second);
    expect(again.result.stats.teaching_assignments).toMatchObject({ failed: 1, adopted: 0, skipped: 1 });
    expect(again.result.failures[0]).toMatchObject({ kind: "teaching_assignments", key: "assignment:ta1", status: 409 });
    expect(again.ledger.has("assignment:ta1")).toBe(false);
  });

  it("does not send an assignment whose subject was refused, and keeps that teacher unarchived so a later run can finish", async () => {
    const first = fakeApi({ failSubject: "ENG" });
    const one = await run(first, {}, archivedTeacher);
    expect(one.result.stats.subjects).toMatchObject({ created: 1, failed: 1 });
    expect(one.result.stats.teaching_assignments).toMatchObject({ created: 1, parentFailed: 1 });
    expect(first.sent.filter((s) => s.method === "POST" && s.path === "/T/teaching-assignments")).toHaveLength(1);
    expect(first.sent.some((s) => s.path.endsWith("/archive") && s.path.includes("/staff/"))).toBe(false);
    expect(one.logs.join("\n")).toMatch(/not archiving staff:p-teacher/);
    // The school fixes the subject; the second run sends only what is missing, then archives the teacher.
    const second = fakeApi();
    const two = await run(second, {}, archivedTeacher);
    expect(two.result.failures).toEqual([]);
    expect(writes(second).map((s) => s.path.replace(/id-\d+/g, ":id"))).toEqual(["/T/subjects", "/T/teaching-assignments", "/T/staff/:id/archive"]);
  });

  it("copies an assignment of a teacher who has left, before archiving them", async () => {
    const fake = fakeApi();
    const { result } = await run(fake, {}, archivedTeacher);
    expect(result.failures).toEqual([]);
    const order = writes(fake).map((s) => s.path.replace(/id-\d+/g, ":id"));
    expect(order.lastIndexOf("/T/teaching-assignments")).toBeLessThan(order.indexOf("/T/staff/:id/archive"));
  });

  it("when the teacher's staff record was refused: sets no class teacher, sends no assignment, counts them as parent-missing", async () => {
    const fake = fakeApi({ failStaff: "Tom Teacher" });
    const { result } = await run(fake, {}, archivedTeacher);
    expect(result.stats.staff).toMatchObject({ failed: 1 });
    expect(fake.sent.some((s) => s.method === "PATCH" && s.path.startsWith("/T/classes"))).toBe(false);
    expect(fake.sent.some((s) => s.method === "POST" && s.path === "/T/teaching-assignments")).toBe(false);
    expect(result.stats.class_teachers).toMatchObject({ created: 0, parentFailed: 1 });
    expect(result.stats.teaching_assignments).toMatchObject({ created: 0, parentFailed: 2 });
    expect(result.failures).toHaveLength(1);
  });
});

/** The plan as load.mjs makes it for a school with fee invoices: the opening-balance plan is attached to it. */
function planWithFees() {
  const plan = planFor() as ReturnType<typeof planFor> & { openingBalances?: unknown };
  plan.openingBalances = planOpeningBalances({
    tenant: snapshot.tenants[0],
    feeInvoices: [{ tenant_id: T, student_id: "s1", total_cents: 150000, paid_cents: 50000 }], // owes 1,000.00
    plannedLearners: plan.learners,
  });
  return plan;
}

async function runPlan(fake: ReturnType<typeof fakeApi>, plan: ReturnType<typeof planWithFees>) {
  const api = createApi({ baseUrl: "http://x", fetchImpl: fake.fetchImpl, sleep: async () => {} });
  await api.signIn({ email: "root@x.co", password: "pw" });
  const ledger = openLedger(join(dir, "ledger.jsonl"));
  const result = await applySchool({ api, ledger, secretsFile: join(dir, "invitations.jsonl"), log: () => {} }, plan);
  return { result, ledger };
}

describe("applySchool: opening fee balances", () => {
  it("makes the prior-year Opening Balances year and term with the fields the API accepts, then one invoice per learner who owes", async () => {
    const fake = fakeApi();
    const { result } = await runPlan(fake, planWithFees());
    expect(result.failures).toEqual([]);
    const year = fake.sent.find((s) => s.method === "POST" && s.path === "/T/academic-years" && s.body.label === "2026 Opening Balances");
    expect(year?.body).toEqual({ label: "2026 Opening Balances", starts_on: "2026-12-01", ends_on: "2026-12-31", is_current: false });
    const term = fake.sent.filter((s) => s.method === "POST" && s.path === "/T/academic-terms").find((s) => s.body.label === "Opening Balances");
    // The API's term body is strict: `label`, never `name` (a `name` answered 400 unrecognized_keys in the first real run).
    expect(Object.keys(term!.body).sort()).toEqual(["academic_year_id", "ends_on", "index", "is_current", "label", "starts_on"]);
    const invoices = fake.sent.filter((s) => s.method === "POST" && s.path === "/T/finance/opening-balances");
    expect(invoices).toHaveLength(1);
    expect(invoices[0]!.body).toMatchObject({ amount_minor: 100000, due_on: "2026-12-31" });
    expect(invoices[0]!.body.term_id).toBeTruthy();
    expect(invoices[0]!.body.learner_id).toBeTruthy();
  });

  it("makes no create the second time, because the ledger remembers", async () => {
    const fake = fakeApi();
    await runPlan(fake, planWithFees());
    const second = fakeApi();
    const { result } = await runPlan(second, planWithFees());
    expect(result.failures).toEqual([]);
    expect(posts(second).filter((s) => s.path !== "/v1/platform/schools")).toEqual([]);
  });
});

// The fake API above answers whatever it is sent, which is how a wrong field name reached a real run. This checks every
// request body the loader sends against the API's own published request schemas, so a field the API does not know, or a
// required one the loader leaves out, fails here.
describe("everything the loader sends fits the API's own request schemas (apps/api/openapi/openapi.yaml)", () => {
  type Schema = { type?: string | string[]; properties?: Record<string, Schema>; required?: string[]; additionalProperties?: unknown; $ref?: string };
  const spec = parseYaml(readFileSync(fileURLToPath(new URL("../../../apps/api/openapi/openapi.yaml", import.meta.url)), "utf8")) as {
    paths: Record<string, Record<string, { requestBody?: { content?: Record<string, { schema?: Schema }> } }>>;
    components: { schemas: Record<string, Schema> };
  };
  const templates = Object.keys(spec.paths);
  const resolve = (s: Schema | undefined): Schema | undefined => (s?.$ref ? spec.components.schemas[s.$ref.replace("#/components/schemas/", "")] : s);
  const operationFor = (method: string, path: string) => {
    const full = path.replace(/^\/T(?=\/|$)/, "/v1/tenants/{tenantId}").split("/");
    const template = templates.find((t) => {
      const parts = t.split("/");
      return parts.length === full.length && parts.every((p, i) => p.startsWith("{") || p === full[i]);
    });
    return template ? spec.paths[template]?.[method.toLowerCase()] : undefined;
  };
  const kind = (v: unknown) => (Array.isArray(v) ? "array" : v === null ? "null" : typeof v === "number" ? (Number.isInteger(v) ? "integer" : "number") : typeof v);
  const problems = (body: Record<string, unknown>, schema: Schema): string[] => {
    const out: string[] = [];
    const props = schema.properties ?? {};
    for (const key of Object.keys(body)) if (schema.additionalProperties === false && !(key in props)) out.push(`unknown field "${key}"`);
    for (const key of schema.required ?? []) if (!(key in body)) out.push(`missing required field "${key}"`);
    for (const [key, value] of Object.entries(body)) {
      const declared = resolve(props[key])?.type;
      if (!declared || value === null || value === undefined) continue;
      const want = Array.isArray(declared) ? declared : [declared];
      const got = kind(value);
      if (!want.some((w) => w === got || (w === "number" && got === "integer"))) out.push(`field "${key}" is ${got}, the API wants ${want.join(" or ")}`);
    }
    return out;
  };

  it("sends no unknown field and leaves out no required one, for the whole load including opening balances", async () => {
    const fake = fakeApi();
    const { result } = await runPlan(fake, planWithFees());
    expect(result.failures).toEqual([]);
    const checked: string[] = [];
    const bad: string[] = [];
    for (const s of fake.sent) {
      if (!["POST", "PATCH", "PUT"].includes(s.method) || s.path.startsWith("/v1/auth/") || !s.body) continue;
      const op = operationFor(s.method, s.path);
      const schema = resolve(op?.requestBody?.content?.["application/json"]?.schema);
      if (!schema) {
        bad.push(`${s.method} ${s.path}: the API publishes no request schema for it`);
        continue;
      }
      checked.push(`${s.method} ${s.path.replace(/\/id-\d+/g, "/:id")}`);
      for (const p of problems(s.body, schema)) bad.push(`${s.method} ${s.path.replace(/\/id-\d+/g, "/:id")}: ${p}`);
    }
    expect(bad).toEqual([]);
    expect(new Set(checked).size).toBeGreaterThanOrEqual(10); // it really looked at the calls (school, years, terms, staff, classes, ...)
    expect(checked).toContain("POST /T/finance/opening-balances");
  });
});
