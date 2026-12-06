import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXTRACTS, STREAMED, streamedPageSql } from "./extract-queries.mjs";
import { createApi } from "./api.mjs";
import { CONTENT_COUNTS, CONTENT_STREAMS, contentPageSql, extractContentCounts, extractContentStream } from "./content-extract.mjs";
import { mapAnnouncementRow, mapAudience, mapHomeworkRow, mapMaterialRow, mapParentGuide, summariseContent } from "./content.mjs";
import { assertReadOnlySql, carriedFor, guardClient } from "./inventory.mjs";
import { openLedger } from "./ledger.mjs";
import { buildPlan, summarisePlan } from "./mapping.mjs";
import { applySchool } from "./run.mjs";

const T = "11111111-1111-4111-8111-111111111111";
const NOW = new Date("2026-11-23T09:00:00Z");
const C1 = "c1"; // Form 1, secondary
const C2 = "c2"; // Form 2, secondary
const C3 = "c3"; // Grade 1, primary (the same year number as Form 1)

const base = {
  organizations: [{ id: "org-src", name: "Alliance Group" }],
  tenants: [{ id: T, slug: "alliance", name: "Alliance High School", status: "active", organization_id: "org-src", timezone: "Africa/Nairobi" }],
  terms: [
    { id: "t1", tenant_id: T, name: "Term 1", year: 2026, index: 1, starts_on: "2026-01-05", ends_on: "2026-04-03", is_current: false },
    { id: "t3", tenant_id: T, name: "Term 3", year: 2026, index: 3, starts_on: "2026-09-01", ends_on: "2026-12-04", is_current: true },
  ],
  classes: [
    { id: C1, tenant_id: T, name: "Form 1", form_level: 1, level: "secondary" },
    { id: C2, tenant_id: T, name: "Form 2", form_level: 2, level: "secondary" },
    { id: C3, tenant_id: T, name: "Grade 1", form_level: 1, level: "primary" },
  ],
  subjects: [
    { id: "sub1", tenant_id: T, code: "MAT", name: "Mathematics", is_core: true },
    { id: "sub2", tenant_id: T, code: "ENG", name: "English", is_core: true },
  ],
  profiles: [{ id: "p-admin", tenant_id: T, role: "school_admin", full_name: "Amina Principal", email: "head@alliance.test" }],
  students: [] as Record<string, unknown>[],
  guardians: [],
  content_counts: { [T]: { homework_hand_ins: 40, homework_hand_ins_with_file: 3, announcement_reads: 90, attachments_on_homework: 2, attachments_on_announcements: 5 } },
};

const planFor = (snap: Record<string, unknown> = base) => buildPlan(snap as typeof base, { now: NOW }).schools[0];
const ctxOf = (snap: Record<string, unknown> = base) => planFor(snap).content.ctx;

let n = 0;
const hw = (extra: Record<string, unknown> = {}) => ({
  id: `h${(n += 1)}`, tenant_id: T, class_id: C1, subject_id: "sub1", title: "Fractions sheet", body: "Do questions 1 to 10.", due_on: "2026-10-05", hand_in: "paper", parent_guide: null, created_at: "2026-10-01T07:00:00Z", ...extra,
});
const mat = (extra: Record<string, unknown> = {}) => ({
  id: `m${(n += 1)}`, tenant_id: T, class_id: C1, subject_id: "sub1", title: "Revision video", description: "", kind: "link", url: "https://example.org/watch?v=1", has_file: false, published_at: "2026-10-02T07:00:00Z", created_at: "2026-10-01T07:00:00Z", ...extra,
});
const ann = (extra: Record<string, unknown> = {}) => ({
  id: `a${(n += 1)}`, tenant_id: T, subject: "Open day", body: "Please come on Friday.", audience: { kind: "whole_school" }, channels: ["in_app", "push"], published_at: "2026-10-03T07:00:00Z", created_at: "2026-10-03T06:00:00Z", ...extra,
});
const codeOf = (m: { blocked?: { code: string } }) => m.blocked?.code;

describe("homework mapping", () => {
  it("carries the class, subject, title, instructions, due date and hand-in method, and files it under the term the due date falls in", () => {
    const m = mapHomeworkRow(hw({ title: "  Fractions sheet  ", hand_in: "upload" }), ctxOf());
    expect(m.item).toMatchObject({ key: expect.stringMatching(/^homework:h/), classKey: "class:c1", subjectKey: "subject:sub1", termKey: "term:t3", body: { title: "Fractions sheet", due_on: "2026-10-05", body: "Do questions 1 to 10.", hand_in: "upload" } });
    expect(m.item.body).not.toHaveProperty("parent_guide");
    expect(mapHomeworkRow(hw({ due_on: "2026-02-10" }), ctxOf()).item.termKey).toBe("term:t1");
    expect(mapHomeworkRow(hw({ body: "" }), ctxOf()).item.body.body).toBe(""); // blank instructions are allowed
  });

  it("blocks what the API would refuse, with a reason code and no name", () => {
    const c = ctxOf();
    expect(codeOf(mapHomeworkRow(hw({ title: "x".repeat(161) }), c))).toBe("title_length"); // Supabase allows 200
    expect(codeOf(mapHomeworkRow(hw({ title: "   " }), c))).toBe("title_length");
    expect(codeOf(mapHomeworkRow(hw({ body: "x".repeat(8001) }), c))).toBe("body_too_long");
    expect(codeOf(mapHomeworkRow(hw({ due_on: "2026-02-30" }), c))).toBe("due_date_invalid");
    expect(codeOf(mapHomeworkRow(hw({ hand_in: "email" }), c))).toBe("hand_in_invalid");
    expect(codeOf(mapHomeworkRow(hw({ class_id: "gone" }), c))).toBe("class_not_copied");
    expect(codeOf(mapHomeworkRow(hw({ subject_id: "gone" }), c))).toBe("subject_not_copied");
    expect(codeOf(mapHomeworkRow(hw({ due_on: "2026-06-15" }), c))).toBe("due_date_outside_terms"); // the break between the terms
    const overlapping = { ...c, terms: new Map([["a", { key: "term:a", starts_on: "2026-09-01", ends_on: "2026-12-04" }], ["b", { key: "term:b", starts_on: "2026-10-01", ends_on: "2026-12-20" }]]) };
    expect(codeOf(mapHomeworkRow(hw({ due_on: "2026-10-05" }), overlapping))).toBe("term_ambiguous");
    expect(JSON.stringify(mapHomeworkRow(hw({ title: "x".repeat(161) }), c))).not.toMatch(/xxxx/);
  });

  it("tidies the parent guide as the API does, and leaves out a part the API would refuse, with a warning", () => {
    expect(mapParentGuide(null)).toEqual({ guide: null, warned: [] });
    const ok = mapParentGuide({ about: " Practice ", needs: ["Ruler", "ruler", " Pencil "], help: "", avoid: "Doing it for them", minutes: 20 });
    expect(ok.guide).toEqual({ about: "Practice", needs: ["Ruler", "Pencil"], avoid: "Doing it for them", minutes: 20 });
    const odd = mapParentGuide({ needs: ["y".repeat(81), "Glue"], minutes: 5.5 });
    expect(odd.guide).toEqual({ needs: ["Glue"] });
    expect(odd.warned.join("|")).toMatch(/longer than 80/);
    expect(odd.warned.join("|")).toMatch(/minutes/);
    const many = mapParentGuide({ needs: Array.from({ length: 25 }, (_, i) => `item ${i}`) });
    expect(many.guide!.needs).toHaveLength(20);
    expect(many.warned.join("|")).toMatch(/more than 20/);
    expect(mapParentGuide({ about: "  ", needs: [], minutes: null }).guide).toBeNull();
    const m = mapHomeworkRow(hw({ parent_guide: { about: "Practice" } }), ctxOf());
    expect(m.item.body.parent_guide).toEqual({ about: "Practice" });
  });
});

describe("learning material mapping", () => {
  it("carries a link with its title, description, class and subject; published stays published, a draft stays a draft", () => {
    const pub = mapMaterialRow(mat({ description: "Watch before Monday" }), ctxOf());
    expect(pub.item).toMatchObject({ classKey: "class:c1", subjectKey: "subject:sub1", publish: true, body: { title: "Revision video", description: "Watch before Monday", url: "https://example.org/watch?v=1" } });
    const draft = mapMaterialRow(mat({ published_at: null }), ctxOf());
    expect(draft.item.publish).toBe(false);
    expect(draft.item.body).not.toHaveProperty("description");
  });

  it("blocks an uploaded file (the API holds no file bytes) and anything the API would refuse", () => {
    const c = ctxOf();
    expect(codeOf(mapMaterialRow(mat({ has_file: true, url: null, kind: "document" }), c))).toBe("file_needs_bucket");
    expect(codeOf(mapMaterialRow(mat({ url: "http://example.org/a" }), c))).toBe("link_not_accepted");
    expect(codeOf(mapMaterialRow(mat({ url: "https://user:pw@example.org/a" }), c))).toBe("link_not_accepted");
    expect(codeOf(mapMaterialRow(mat({ url: `https://example.org/${"a".repeat(2000)}` }), c))).toBe("link_not_accepted");
    expect(codeOf(mapMaterialRow(mat({ url: null }), c))).toBe("link_not_accepted");
    expect(codeOf(mapMaterialRow(mat({ title: "x".repeat(161) }), c))).toBe("title_length");
    expect(codeOf(mapMaterialRow(mat({ description: "d".repeat(4001) }), c))).toBe("description_too_long");
    expect(codeOf(mapMaterialRow(mat({ class_id: "gone" }), c))).toBe("class_not_copied");
    expect(codeOf(mapMaterialRow(mat({ subject_id: "gone" }), c))).toBe("subject_not_copied");
  });

  it("says when the kind (video, document, ...) is not kept", () => {
    expect(mapMaterialRow(mat({ kind: "video" }), ctxOf()).warned.join("|")).toMatch(/kind "video" is not kept/);
    expect(mapMaterialRow(mat({ kind: "link" }), ctxOf()).warned).toEqual([]);
  });
});

describe("announcement audiences", () => {
  const c = () => ctxOf();
  it("carries a whole-school, role, roles, class and year notice", () => {
    expect(mapAudience({ kind: "whole_school" }, c()).audience).toEqual({ kind: "whole_school" });
    expect(mapAudience({ kind: "role", role: "parent" }, c()).audience).toEqual({ kind: "role", role: "parent" });
    expect(mapAudience({ kind: "roles", roles: ["teacher", "staff", "teacher"] }, c()).audience).toEqual({ kind: "roles", roles: ["teacher", "staff"] });
    expect(mapAudience({ kind: "class", class_id: C1 }, c())).toMatchObject({ audience: { kind: "class", classKey: "class:c1" } });
    expect(mapAudience({ kind: "form_level", form_level: 2 }, c()).audience).toEqual({ kind: "form_level", form_level: 2 });
    expect(mapAudience({ kind: "class", class_id: C1, recipients: "both" }, c()).audience).toBeTruthy();
  });

  it("says a class or year notice also reaches the teachers on the API", () => {
    expect(mapAudience({ kind: "class", class_id: C1 }, c()).warned.join("|")).toMatch(/teachers/);
    expect(mapAudience({ kind: "form_level", form_level: 2 }, c()).warned.join("|")).toMatch(/teachers/);
  });

  it("blocks what the API cannot say exactly: named people, guardians-only or learners-only, a retired role, a level that is not unique, a class not copied", () => {
    expect(codeOf(mapAudience({ kind: "user", user_id: "u1" }, c()))).toBe("audience_named_people");
    expect(codeOf(mapAudience({ kind: "people", profile_ids: ["u1"] }, c()))).toBe("audience_named_people");
    expect(codeOf(mapAudience({ kind: "class", class_id: C1, recipients: "guardians" }, c()))).toBe("audience_recipients_unsupported");
    expect(codeOf(mapAudience({ kind: "form_level", form_level: 2, recipients: "students" }, c()))).toBe("audience_recipients_unsupported");
    expect(codeOf(mapAudience({ kind: "role", role: "guard" }, c()))).toBe("audience_role_not_in_api");
    expect((mapAudience({ kind: "role", role: "guard" }, c()) as { blocked: { reason: string } }).blocked.reason).toMatch(/copied as staff\), so a notice to them would reach every staff member/);
    expect(codeOf(mapAudience({ kind: "roles", roles: ["teacher", "receptionist"] }, c()))).toBe("audience_role_not_in_api");
    expect(codeOf(mapAudience({ kind: "role", role: "org_admin" }, c()))).toBe("audience_role_not_in_api");
    // year 1 is Form 1 (secondary) and Grade 1 (primary) in this school: the API would reach both
    expect(codeOf(mapAudience({ kind: "form_level", form_level: 1, level: "primary" }, c()))).toBe("audience_level_ambiguous");
    expect(mapAudience({ kind: "form_level", form_level: 2, level: "secondary" }, c()).audience).toBeTruthy(); // only secondary classes at year 2
    expect(codeOf(mapAudience({ kind: "class", class_id: "gone" }, c()))).toBe("audience_class_not_copied");
    expect(codeOf(mapAudience({ kind: "something_new" }, c()))).toBe("audience_unknown_kind");
    expect(codeOf(mapAudience({ kind: "form_level", form_level: 13 }, c()))).toBe("audience_unreadable");
    expect(codeOf(mapAudience(null, c()))).toBe("audience_unreadable");
  });
});

describe("announcement mapping", () => {
  it("copies the subject and text, in-app only, and says the other channels are not repeated", () => {
    const m = mapAnnouncementRow(ann({ subject: " Open day ", body: " Please come. " }), ctxOf());
    expect(m.item).toMatchObject({ publish: true, body: { subject: "Open day", body: "Please come." }, audience: { kind: "whole_school" } });
    expect(m.warned.join("|")).toMatch(/in-app only/);
    expect(mapAnnouncementRow(ann({ channels: ["in_app"] }), ctxOf()).warned).toEqual([]);
  });

  it("keeps a draft a draft, and blocks text the API would refuse", () => {
    const c = ctxOf();
    expect(mapAnnouncementRow(ann({ published_at: null }), c).item.publish).toBe(false);
    expect(codeOf(mapAnnouncementRow(ann({ subject: "s".repeat(201) }), c))).toBe("subject_length");
    expect(codeOf(mapAnnouncementRow(ann({ subject: "  " }), c))).toBe("subject_length");
    expect(codeOf(mapAnnouncementRow(ann({ body: "b".repeat(20001) }), c))).toBe("body_length");
    expect(codeOf(mapAnnouncementRow(ann({ audience: { kind: "user", user_id: "u1" } }), c))).toBe("audience_named_people");
  });
});

describe("the plan", () => {
  async function* gen<R>(rows: R[]) {
    for (const r of rows) yield r;
  }
  it("counts what is copied, published, left as drafts and blocked per reason, and what has nowhere to go, without a name", async () => {
    const files = {
      homework: [hw({ title: "SECRETTITLE one" }), hw({ title: "x".repeat(161) }), hw({ due_on: "2026-06-15" }), hw({ class_id: "gone" })],
      materials: [mat(), mat({ published_at: null }), mat({ has_file: true, url: null }), mat({ url: "ftp://x" })],
      announcements: [ann(), ann({ published_at: null }), ann({ audience: { kind: "user", user_id: "u" } }), ann({ audience: { kind: "class", class_id: C1, recipients: "students" } })],
    } as Record<string, Record<string, unknown>[]>;
    const plan = planFor();
    const reported: unknown[] = [];
    const out = await summariseContent(plan.content, { readRows: (k: string) => gen(files[k]), tenantId: T, onBlockedRow: (b: unknown) => reported.push(b) });
    expect(out.homework).toMatchObject({ rows: 4, toCopy: 1, blocked: 3 });
    expect(Object.keys(out.homework.blockedReasons).sort()).toEqual(["class_not_copied", "due_date_outside_terms", "title_length"]);
    expect(out.materials).toMatchObject({ rows: 4, toCopy: 2, toPublish: 1, drafts: 1, blocked: 2 });
    expect(out.materials.blockedReasons.file_needs_bucket.count).toBe(1);
    expect(out.announcements).toMatchObject({ rows: 4, toCopy: 2, toPublish: 1, drafts: 1, blocked: 2 });
    expect(Object.keys(out.announcements.blockedReasons).sort()).toEqual(["audience_named_people", "audience_recipients_unsupported"]);
    expect(reported).toHaveLength(7);
    expect(JSON.stringify([out, reported])).not.toMatch(/SECRETTITLE|Open day|Fractions/);
    expect(summarisePlan({ schools: [plan] })[0].notCarried).toMatchObject({
      homework_hand_in_marks: 40, homework_hand_in_files: 3, homework_attachments: 2, announcement_read_receipts: 90, announcement_attachments: 5,
    });
  });

  it("ignores another school's rows", async () => {
    const out = await summariseContent(planFor().content, { readRows: () => gen([hw({ tenant_id: "other" })]), tenantId: T });
    expect(out.homework.rows).toBe(0);
  });
});

describe("the inventory's list of what the tool carries", () => {
  it("marks each table of this step yes, partly or no, as the README does", () => {
    expect(["assignments", "learning_materials", "announcements"].map((t) => carriedFor(t).carried)).toEqual(["partly", "partly", "partly"]);
    expect(["assignment_submissions", "announcement_reads", "attachments"].map((t) => carriedFor(t).carried)).toEqual(["no", "no", "no"]);
    for (const t of ["assignments", "learning_materials", "announcements", "assignment_submissions", "announcement_reads", "attachments"]) expect(carriedFor(t).note.length).toBeGreaterThan(20);
  });
});

describe("extracting homework, materials and announcements", () => {
  it("sends only plain SELECTs: every query of extract.mjs and of the content step passes the inventory's read-only guard", () => {
    for (const e of EXTRACTS) expect(() => assertReadOnlySql(e.sql)).not.toThrow();
    for (const s of STREAMED) expect(() => assertReadOnlySql(streamedPageSql(s.table))).not.toThrow();
    for (const s of CONTENT_STREAMS) expect(() => assertReadOnlySql(contentPageSql(s))).not.toThrow();
    for (const c of CONTENT_COUNTS) expect(() => assertReadOnlySql(c.sql)).not.toThrow();
  });

  it("the guard refuses a content query that could write or lock, or that is more than one statement", () => {
    const sql = contentPageSql(CONTENT_STREAMS[0]);
    expect(() => assertReadOnlySql(`${sql} for update`)).toThrow(/read-only/);
    expect(() => assertReadOnlySql(sql.replace("select", "select into stolen"))).toThrow(/read-only/);
    expect(() => assertReadOnlySql(`${sql}; delete from public.assignments`)).toThrow(/read-only/);
    expect(() => assertReadOnlySql("update public.assignments set title = 'x'")).toThrow(/read-only/);
    const seen: string[] = [];
    const guarded = guardClient({ query: async (s: string) => (seen.push(s), { rows: [] }) });
    return expect(guarded.query("delete from public.announcements", [])).rejects.toThrow(/read-only/).then(() => expect(seen).toEqual([]));
  });

  it("does not read who set a homework item, who wrote a notice, or a file's name and path", () => {
    const cols = CONTENT_STREAMS.map((s) => s.columns).join(",");
    for (const banned of ["set_by", "author_id", "file_name", "created_by"]) expect(cols).not.toContain(banned);
    expect(cols.replace(/\(file_path is not null\) as has_file/, "")).not.toContain("file_path");
  });

  it("reads a table a page at a time, from where the last page stopped, and writes JSON lines", async () => {
    const dir = mkdtempSync(join(tmpdir(), "content-extract-"));
    try {
      const all = Array.from({ length: 5 }, (_, i) => ({ id: `id${i}`, tenant_id: T, sort_at: `2026-10-0${i + 1} 07:00:00.12345${i}+00`, title: `t${i}` }));
      const calls: unknown[][] = [];
      const client = {
        async query(_sql: string, params: unknown[]) {
          calls.push(params);
          const start = params[1] === null ? 0 : all.findIndex((r) => r.id === params[3]) + 1;
          return { rows: all.slice(start, start + (params[4] as number)) };
        },
      };
      const file = join(dir, "assignments.jsonl");
      const total = await extractContentStream(client, CONTENT_STREAMS[0], [T], file, 2);
      expect(total).toBe(5);
      expect(readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l).id)).toEqual(["id0", "id1", "id2", "id3", "id4"]);
      expect(calls[1]).toEqual([[T], T, "2026-10-02 07:00:00.123451+00", "id1", 2]); // the sort moment goes back as text: microseconds survive
      expect(calls).toHaveLength(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads the counts per school, and skips a table the database does not have", async () => {
    const asked: string[] = [];
    const client = {
      async query(sql: string) {
        asked.push(sql);
        if (sql.includes("assignment_submissions")) return { rows: [{ tenant_id: T, n: 4, with_file: 1 }] };
        if (sql.includes("announcement_reads")) return { rows: [{ tenant_id: T, n: 9 }] };
        return { rows: [{ tenant_id: T, on_announcements: 2, on_homework: 3 }] };
      },
    };
    expect(await extractContentCounts(client, [T], async () => true)).toEqual({
      [T]: { homework_hand_ins: 4, homework_hand_ins_with_file: 1, announcement_reads: 9, attachments_on_announcements: 2, attachments_on_homework: 3 },
    });
    asked.length = 0;
    expect(await extractContentCounts(client, [T], async () => false)).toEqual({ [T]: { homework_hand_ins: 4, homework_hand_ins_with_file: 1, announcement_reads: 9 } });
    expect(asked.some((s) => s.includes("public.attachments"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Applying: a stand-in for apps/api that answers the endpoints the loader calls and remembers every request and every record.
type Sent = { method: string; path: string; body: any; headers: Record<string, string> };

function fakeApi(opts: { rate429Path?: string; refuse?: (path: string, body: any) => boolean } = {}) {
  const sent: Sent[] = [];
  const hold = { homework: [] as any[], materials: [] as any[], announcements: [] as any[] };
  let id = 0;
  let limited = false;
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
    const page = { next_cursor: null };
    if (init.method === "GET") {
      if (path === "/T/homework-items") return reply(200, { homework: hold.homework, page });
      if (path === "/T/learning-materials") return reply(200, { materials: hold.materials, page });
      if (path === "/T/communications/announcements") return reply(200, { announcements: hold.announcements, page });
      return reply(200, { items: [], page });
    }
    if (init.method === "PATCH" || path.endsWith("/archive")) return reply(200, {});
    if (opts.rate429Path === path && !limited) {
      limited = true;
      return reply(429, { error: { code: "rate_limited", message: "slow down" } }, { "retry-after": "5" });
    }
    if (opts.refuse?.(path, body)) return reply(400, { error: { code: "validation_error", message: "refused" } });
    if (path === "/T/homework-items") {
      const row = { id: `hw-${(id += 1)}`, ...body, archived_at: null };
      hold.homework.push(row);
      return reply(201, { homework: row });
    }
    if (path === "/T/learning-materials") {
      const row = { id: `mat-${(id += 1)}`, description: null, published_at: null, archived_at: null, ...body };
      hold.materials.push(row);
      return reply(201, { material: row });
    }
    if (path === "/T/communications/announcements") {
      const row = { id: `ann-${(id += 1)}`, published_at: null, ...body };
      hold.announcements.push(row);
      return reply(201, { announcement: row });
    }
    const publish = path.match(/^\/T\/(learning-materials|communications\/announcements)\/([^/]+)\/publish$/);
    if (publish) {
      const row = (publish[1] === "learning-materials" ? hold.materials : hold.announcements).find((r) => r.id === publish[2]);
      if (!row) return reply(404, { error: { code: "not_found", message: "no" } });
      row.published_at ??= "2026-12-06T10:00:00.000Z";
      return reply(200, { [publish[1] === "learning-materials" ? "material" : "announcement"]: row });
    }
    const key: Record<string, [string, string]> = {
      "/T/academic-years": ["academic_year", "y"], "/T/academic-terms": ["term", "t"], "/T/staff": ["staff", "st"], "/T/classes": ["school_class", "c"],
      "/T/subjects": ["subject", "sub"], "/T/learners": ["learner", "l"], "/T/class-memberships": ["membership", "m"],
    };
    if (key[path]) return reply(201, { [key[path][0]]: { id: `${key[path][1]}-${(id += 1)}` } });
    return reply(404, { error: { code: "not_found", message: path } });
  }) as unknown as typeof fetch;
  return { sent, hold, fetchImpl };
}

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "supabase-to-api-content-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function* gen<R>(rows: R[]) {
  for (const r of rows) yield r;
}

const ROWS = () => ({
  homework: [hw({ id: "H1", parent_guide: { about: "Practice", minutes: 20 } }), hw({ id: "H2", class_id: C2, subject_id: "sub2", due_on: "2026-02-10", title: "Essay" }), hw({ id: "H3", title: "x".repeat(161) })],
  materials: [mat({ id: "M1" }), mat({ id: "M2", published_at: null, title: "Draft notes" }), mat({ id: "M3", has_file: true, url: null })],
  announcements: [
    ann({ id: "A1" }),
    ann({ id: "A2", published_at: null, subject: "Draft notice", audience: { kind: "class", class_id: C2 } }),
    ann({ id: "A3", audience: { kind: "user", user_id: "u1" } }),
  ],
}) as Record<string, Record<string, unknown>[]>;

async function run(fake: ReturnType<typeof fakeApi>, rows: Record<string, Record<string, unknown>[]> = ROWS(), sleeps: number[] = []) {
  const api = createApi({ baseUrl: "http://x", fetchImpl: fake.fetchImpl, sleep: async (ms: number) => void sleeps.push(ms) });
  await api.signIn({ email: "root@x.co", password: "pw" });
  const ledger = openLedger(join(dir, "ledger.jsonl"));
  const result = await applySchool({ api, ledger, secretsFile: join(dir, "invitations.jsonl"), log: () => {}, now: () => NOW, readContent: (k: string) => gen(rows[k]) }, planFor());
  return { result, ledger };
}

const posts = (fake: ReturnType<typeof fakeApi>, prefix: string) => fake.sent.filter((s) => s.method === "POST" && s.path.startsWith(prefix));
const contentSends = (fake: ReturnType<typeof fakeApi>) => fake.sent.filter((s) => /homework-items|learning-materials|communications/.test(s.path));

describe("applying homework, materials and announcements", () => {
  it("copies each kind after the classes, subjects and terms, and sends nothing the plan blocked", async () => {
    const fake = fakeApi();
    const { result } = await run(fake);
    expect(result.failures).toEqual([]);
    const order = fake.sent.filter((s) => s.method === "POST").map((s) => s.path);
    const firstOf = (p: string) => order.findIndex((o) => o.startsWith(p));
    expect(firstOf("/T/homework-items")).toBeGreaterThan(order.lastIndexOf("/T/classes"));
    expect(firstOf("/T/homework-items")).toBeGreaterThan(order.lastIndexOf("/T/subjects"));
    expect(firstOf("/T/homework-items")).toBeGreaterThan(order.lastIndexOf("/T/academic-terms"));
    const lastOf = (p: string) => order.map((o, i) => (o.startsWith(p) ? i : -1)).filter((i) => i >= 0).at(-1)!;
    expect(firstOf("/T/learning-materials")).toBeGreaterThan(lastOf("/T/homework-items"));
    expect(firstOf("/T/communications")).toBeGreaterThan(lastOf("/T/learning-materials"));
    expect(posts(fake, "/T/homework-items")).toHaveLength(2); // H3's title is too long
    expect(posts(fake, "/T/learning-materials").filter((p) => !p.path.endsWith("/publish"))).toHaveLength(2); // the uploaded file is blocked
    expect(posts(fake, "/T/communications/announcements").filter((p) => !p.path.endsWith("/publish"))).toHaveLength(2); // the notice to a named person is blocked
    expect(result.stats.homework).toMatchObject({ created: 2, failed: 0 });
  });

  it("sends a homework item with its class, subject, term, due date and guide, and an idempotency key per source row", async () => {
    const fake = fakeApi();
    await run(fake);
    const [first, second] = posts(fake, "/T/homework-items");
    expect(first.body).toMatchObject({ title: "Fractions sheet", due_on: "2026-10-05", hand_in: "paper", parent_guide: { about: "Practice", minutes: 20 } });
    expect(first.body.class_id).toMatch(/^c-/);
    expect(first.body.subject_id).toMatch(/^sub-/);
    expect(first.body.term_id).toMatch(/^t-/);
    expect(first.headers["idempotency-key"]).toBe("mig:homework:H1");
    expect(second.headers["idempotency-key"]).toBe("mig:homework:H2");
    expect(second.body.term_id).not.toBe(first.body.term_id); // Feb falls in Term 1, October in Term 3
  });

  it("publishes only what Supabase had published, and leaves drafts as drafts", async () => {
    const fake = fakeApi();
    await run(fake);
    const published = fake.sent.filter((s) => s.path.endsWith("/publish")).map((s) => s.headers["idempotency-key"]);
    expect(published).toEqual(["mig:material-published:M1", "mig:announcement-published:A1"]);
    expect(fake.hold.materials.map((m) => [m.title, Boolean(m.published_at)])).toEqual([["Revision video", true], ["Draft notes", false]]);
    expect(fake.hold.announcements.map((a) => [a.subject, Boolean(a.published_at)])).toEqual([["Open day", true], ["Draft notice", false]]);
  });

  it("sends announcements in-app only, never the default that would also push, and resolves a class audience to the API's class", async () => {
    const fake = fakeApi();
    await run(fake);
    const created = posts(fake, "/T/communications/announcements").filter((p) => !p.path.endsWith("/publish"));
    for (const p of created) expect(p.body.channels).toEqual(["in_app"]);
    expect(created[0].body.audience).toEqual({ kind: "whole_school" });
    expect(created[1].body.audience).toMatchObject({ kind: "class" });
    expect(created[1].body.audience.class_id).toMatch(/^c-/);
    expect(created[1].body.audience).not.toHaveProperty("classKey");
  });

  it("never writes a hand-in mark or a read receipt: there is no such request", async () => {
    const fake = fakeApi();
    await run(fake);
    expect(fake.sent.some((s) => /\/done$|\/read$|\/me\//.test(s.path))).toBe(false);
  });

  it("records every copy in the ledger, and a second run sends nothing (not even a list)", async () => {
    const first = fakeApi();
    const { ledger } = await run(first);
    for (const key of ["homework:H1", "homework:H2", "material:M1", "material:M2", "material-published:M1", "announcement:A1", "announcement:A2", "announcement-published:A1"]) {
      expect(ledger.has(key), key).toBe(true);
    }
    for (const key of ["homework:H3", "material:M3", "announcement:A3", "material-published:M2", "announcement-published:A2"]) expect(ledger.has(key), key).toBe(false);
    const second = fakeApi();
    const out = await run(second);
    expect(contentSends(second)).toEqual([]);
    expect(out.result.stats.homework).toMatchObject({ created: 0, skipped: 2 });
    expect(out.result.stats.announcements).toMatchObject({ created: 0, skipped: 2 });
    expect(second.hold.homework).toHaveLength(0);
  });

  it("survives a lost ledger: records the API already holds are matched by what they say, not copied again", async () => {
    const fake = fakeApi();
    await run(fake);
    const before = JSON.stringify(fake.hold);
    // Lose the lines for homework, materials and announcements; the structure (classes, subjects, terms) is still known.
    const lines = readFileSync(join(dir, "ledger.jsonl"), "utf8").trim().split("\n");
    writeFileSync(join(dir, "ledger.jsonl"), `${lines.filter((l) => !/"key":"(homework|material|material-published|announcement|announcement-published):/.test(l)).join("\n")}\n`);
    const out = await run(fake);
    expect(out.result.failures).toEqual([]);
    expect(posts(fake, "/T/homework-items")).toHaveLength(2); // only the first run's two
    expect(posts(fake, "/T/communications/announcements").filter((p) => !p.path.endsWith("/publish"))).toHaveLength(2);
    expect(fake.sent.filter((s) => s.path.endsWith("/publish"))).toHaveLength(2); // the second run publishes nothing: both show as published
    expect(out.result.stats.homework).toMatchObject({ created: 0, adopted: 2 });
    expect(out.result.stats.materials).toMatchObject({ created: 0, adopted: 2 });
    expect(out.result.stats.announcements).toMatchObject({ created: 0, adopted: 2 });
    expect(JSON.stringify(fake.hold)).toBe(before);
  });

  it("matches one for one: two identical source rows with only one held by the API get one adopted and one created", async () => {
    const fake = fakeApi();
    const twin = (id: string) => hw({ id, title: "Same", due_on: "2026-10-05" });
    await run(fake, { ...ROWS(), homework: [twin("T1")] });
    const out = await run(fake, { ...ROWS(), homework: [twin("T1"), twin("T2")] });
    expect(out.result.stats.homework).toMatchObject({ skipped: 1, created: 1 });
    expect(fake.hold.homework).toHaveLength(2);
  });

  it("waits as Retry-After asks on a 429, and repeats the same request with the same idempotency key", async () => {
    const fake = fakeApi({ rate429Path: "/T/homework-items" });
    const sleeps: number[] = [];
    const { result } = await run(fake, ROWS(), sleeps);
    expect(sleeps).toContain(5000);
    const sent = posts(fake, "/T/homework-items");
    expect(sent).toHaveLength(3); // two items, the first sent twice
    expect(sent[0].headers["idempotency-key"]).toBe(sent[1].headers["idempotency-key"]);
    expect(sent[0].body).toEqual(sent[1].body);
    expect(result.failures).toEqual([]);
    expect(result.stats.homework).toMatchObject({ created: 2, failed: 0 });
  });

  it("reports a refused record, leaves it out of the ledger and does not publish it, and carries on with the rest", async () => {
    const fake = fakeApi({ refuse: (path, body) => path === "/T/communications/announcements" && body.subject === "Open day" });
    const { result, ledger } = await run(fake);
    expect(result.stats.announcements).toMatchObject({ failed: 1, created: 1 });
    expect(result.failures.filter((f: { kind: string }) => f.kind === "announcements")).toHaveLength(1);
    expect(ledger.has("announcement:A1")).toBe(false);
    expect(ledger.has("announcement-published:A1")).toBe(false);
    expect(fake.sent.some((s) => s.path.endsWith("/publish") && s.path.includes("communications"))).toBe(false); // A2 is a draft
    expect(result.stats.homework).toMatchObject({ created: 2 });
  });

  it("does not send a record whose class did not make it into the API, and counts it", async () => {
    const fake = fakeApi({ refuse: (path, body) => path === "/T/classes" && body.name === "Form 2" });
    const { result } = await run(fake);
    expect(result.stats.classes).toMatchObject({ failed: 1 });
    expect(result.stats.homework).toMatchObject({ created: 1, parentFailed: 1 }); // H2 is in Form 2
    expect(result.stats.announcements).toMatchObject({ created: 1, parentFailed: 1 }); // the draft notice to Form 2
    expect(posts(fake, "/T/homework-items").map((p) => p.headers["idempotency-key"])).toEqual(["mig:homework:H1"]);
  });

  it("blocks, in the plan, what is addressed to a class that was never copied", () => {
    const snap = { ...base, classes: base.classes.map((c) => (c.id === C2 ? { ...c, name: "" } : c)) };
    const plan = planFor(snap);
    expect(plan.content.ctx.classKeyBySourceId.has(C2)).toBe(false);
    expect(codeOf(mapHomeworkRow(ROWS().homework[1], plan.content.ctx))).toBe("class_not_copied");
    expect(codeOf(mapAnnouncementRow(ROWS().announcements[1], plan.content.ctx))).toBe("audience_class_not_copied");
  });

  it("does nothing when the snapshot has no content files", async () => {
    const fake = fakeApi();
    const api = createApi({ baseUrl: "http://x", fetchImpl: fake.fetchImpl, sleep: async () => {} });
    await api.signIn({ email: "root@x.co", password: "pw" });
    const result = await applySchool({ api, ledger: openLedger(join(dir, "ledger.jsonl")), secretsFile: join(dir, "inv.jsonl"), log: () => {} }, planFor());
    expect(result.failures).toEqual([]);
    expect(contentSends(fake)).toEqual([]);
  });
});
