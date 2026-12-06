import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";
import { createTestApp, type FixtureIds } from "./support.js";

/**
 * The composer's announcements list leaves out personal notices on request (`exclude_personal`): the admin "Recently sent" list
 * must not be filled by notices to ONE person (leave approvals, behaviour entries, class promotion), which are announcement rows
 * with audience kind `user`. The parameter is optional and additive: without it (or false/0) the list and its cursors are exactly
 * what they were. Rows are inserted directly (owner pool) with chosen times, so the paging test can put ties and a page boundary
 * wherever it wants, and one personal notice is made through the real route as well.
 */
const PASSWORD = "correct-horse-battery";
const PATH = "/v1/tenants/{tenantId}/communications/announcements";

type Ctx = Awaited<ReturnType<typeof createTestApp>>;
type Row = { id: string; subject: string; audience: { kind: string }; published_at: string | null; created_at: string };
type Seeded = { id: string; subject: string; kind: string; at: Date; published: boolean };

const BASE = Date.parse("2026-03-01T08:00:00Z");
const minutes = (m: number) => new Date(BASE + m * 60_000);

describe("announcements list: exclude_personal", () => {
  let ctx: Ctx;
  let ids: FixtureIds;
  let adminToken: string;
  let teacherToken: string;
  const spec = loadSpec();
  /** Every row seeded in school A, newest first by (created_at, id), the order the list returns. */
  let seeded: Seeded[] = [];
  const bySubject = (s: string) => seeded.find((r) => r.subject === s)!;
  const listUrl = (query = "", tenant?: string) => `/v1/tenants/${tenant ?? ids.tenantA}/communications/announcements${query ? `?${query}` : ""}`;
  const inboxUrl = () => `/v1/tenants/${ids.tenantA}/communications/announcements/inbox`;
  const auth = (token: string) => ({ authorization: `Bearer ${token}`, "x-tenant-id": ids.tenantA });
  const newestFirst = (rows: Seeded[]) =>
    [...rows].sort((a, b) => b.at.getTime() - a.at.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));

  async function get(query = "", token = adminToken) {
    return ctx.app.inject({ method: "GET", url: listUrl(query), headers: auth(token) });
  }
  async function subjects(query = ""): Promise<string[]> {
    const r = await get(query);
    expect(r.statusCode, r.body).toBe(200);
    return (r.json().announcements as Row[]).map((a) => a.subject);
  }
  /** Pages through the list with `limit`, returning every page's subjects; fails on a page that is empty or never ends. */
  async function pages(query: string, limit: number): Promise<string[][]> {
    const out: string[][] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 40; i += 1) {
      const q: string = [query, `limit=${limit}`, cursor ? `cursor=${encodeURIComponent(cursor)}` : ""].filter(Boolean).join("&");
      const r = await get(q);
      expect(r.statusCode, r.body).toBe(200);
      const body = r.json() as { announcements: Row[]; page: { limit: number; next_cursor: string | null } };
      out.push(body.announcements.map((a) => a.subject));
      expect(body.announcements.length, "a page is never empty while a cursor is returned").toBeGreaterThan(0);
      cursor = body.page.next_cursor;
      if (!cursor) return out;
    }
    throw new Error("paging did not end");
  }

  async function insert(tenant: string, subject: string, audience: Record<string, unknown>, at: Date, published = true): Promise<Seeded> {
    const res = await ctx.pool.query<{ id: string }>(
      `INSERT INTO communications_announcements (tenant_id, author_id, subject, body, audience, channels, published_at, created_at)
       VALUES ($1, $2, $3, 'Body', $4::jsonb, ARRAY['in_app']::text[], $5, $6) RETURNING id`,
      [tenant, ids.adminA, subject, JSON.stringify(audience), published ? at : null, at],
    );
    return { id: res.rows[0]!.id, subject, kind: String(audience.kind), at, published };
  }

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    const login = async (body: Record<string, unknown>) => {
      const r = await ctx.app.inject({ method: "POST", url: body.email ? "/v1/auth/login/email" : "/v1/auth/login/login-id", payload: body });
      expect(r.statusCode, r.body).toBe(200);
      return r.json().token as string;
    };
    adminToken = await login({ email: "admin-a@example.com", password: PASSWORD });
    teacherToken = await login({ tenantId: ids.tenantA, loginId: "TC-0001", password: PASSWORD });

    const personal = (n: number) => ({ kind: "user", user_id: n === 1 ? ids.teacherA : randomUUID() });
    const people = { kind: "people", profile_ids: [randomUUID()] }; // ONE profile, but a group-style audience: kept
    // Newest first. G = a school announcement (every audience kind but `user`), P = a personal notice (kind `user`).
    // G1/P1 share a created_at and so do G3/G4, so the (created_at, id) tie-break sits on a page boundary at limit 1.
    const plan: Array<[string, Record<string, unknown>, number, boolean?]> = [
      ["G1 whole school", { kind: "whole_school" }, 100],
      ["P1 to the teacher", personal(1), 100],
      ["P2", personal(2), 98],
      ["G2 role", { kind: "role", role: "teacher" }, 97],
      ["P3", personal(3), 96],
      ["G3 roles", { kind: "roles", roles: ["teacher", "parent"] }, 95],
      ["G4 class", { kind: "class", class_id: randomUUID() }, 95],
      ["P4", personal(4), 94],
      ["P5", personal(5), 93],
      ["P6", personal(6), 92],
      ["G5 year group", { kind: "form_level", form_level: 3 }, 91],
      ["P7", personal(7), 90],
      ["G6 one profile", people, 89],
      ["P8", personal(8), 88],
      ["D-G draft", { kind: "whole_school" }, 87, false],
      ["D-P draft", personal(9), 86, false],
    ];
    for (const [subject, audience, m, published] of plan) seeded.push(await insert(ids.tenantA, subject, audience, minutes(m), published ?? true));
    seeded = newestFirst(seeded);
    // Another school's rows, the newest of all: they must never show in school A's list, filtered or not.
    await insert(ids.tenantB, "B-G other school", { kind: "whole_school" }, minutes(101));
    await insert(ids.tenantB, "B-P other school", { kind: "user", user_id: randomUUID() }, minutes(102));
  }, 120_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  const names = (rows: Seeded[]) => rows.map((r) => r.subject);
  const groups = () => seeded.filter((r) => r.kind !== "user");

  it("leaves out personal notices and keeps every other audience kind (all, role, roles, class, year group, people)", async () => {
    const got = await subjects("exclude_personal=true");
    expect(got).toEqual(names(groups()));
    expect(got.some((s) => s.startsWith("P"))).toBe(false);
    for (const kind of ["whole_school", "role", "roles", "class", "form_level", "people"]) {
      expect(groups().some((r) => r.kind === kind), `fixture has a ${kind} row`).toBe(true);
    }
    expect(got).toContain("G6 one profile"); // a one-person `people` audience is a group-style notice, kept
    expect(await subjects("exclude_personal=1")).toEqual(got);
  });

  it("is exactly today's list when the parameter is absent, empty, false or 0 (personal notices are still there)", async () => {
    const all = names(seeded);
    expect(await subjects("")).toEqual(all);
    expect(all.filter((s) => s.startsWith("P") || s.startsWith("D-P")).length).toBeGreaterThan(0);
    for (const q of ["exclude_personal=false", "exclude_personal=0", "exclude_personal="]) expect(await subjects(q), q).toEqual(all);
  });

  it("works with published=true: published school announcements only", async () => {
    expect(await subjects("published=true")).toEqual(names(seeded.filter((r) => r.published)));
    expect(await subjects("published=true&exclude_personal=true")).toEqual(names(groups().filter((r) => r.published)));
    expect(await subjects("published=true&exclude_personal=false")).toEqual(names(seeded.filter((r) => r.published)));
  });

  it("works with since: only what was written or published at or after it, still without the personal ones", async () => {
    const since = bySubject("G3 roles").at.toISOString();
    const after = seeded.filter((r) => r.at.getTime() >= Date.parse(since));
    expect(await subjects(`since=${encodeURIComponent(since)}`)).toEqual(names(after));
    expect(await subjects(`since=${encodeURIComponent(since)}&exclude_personal=true`)).toEqual(names(after.filter((r) => r.kind !== "user")));
    expect(await subjects(`since=${encodeURIComponent(since)}&published=true&exclude_personal=true`)).toEqual(
      names(after.filter((r) => r.kind !== "user" && r.published)),
    );
  });

  it("pages across boundaries with a mix of personal and school rows: no row skipped, none twice, the last page has no cursor", async () => {
    const expected = names(groups());
    for (const limit of [1, 2, 4, 6, 7]) {
      const all = await pages("exclude_personal=true", limit);
      const flat = all.flat();
      expect(flat, `limit ${limit}`).toEqual(expected);
      expect(new Set(flat).size, `limit ${limit}: no duplicate`).toBe(flat.length);
      expect(all.length, `limit ${limit}: page count`).toBe(Math.ceil(expected.length / limit));
      for (const page of all.slice(0, -1)) expect(page.length, `limit ${limit}: full pages`).toBe(limit);
    }
    // The same through published=true (the web's call), and the unfiltered list pages exactly as before.
    expect((await pages("published=true&exclude_personal=true", 2)).flat()).toEqual(names(groups().filter((r) => r.published)));
    expect((await pages("", 3)).flat()).toEqual(names(seeded));
    // limit 2 over the filtered list: the first page's cursor sits after G1 and the tie-mate row, the second continues with the older ones.
    const first = await get("exclude_personal=true&limit=2");
    expect((first.json().announcements as Row[]).map((a) => a.subject)).toEqual(["G1 whole school", "G2 role"]);
    expect(first.json().page.limit).toBe(2);
    expect(typeof first.json().page.next_cursor).toBe("string");
  });

  it("refuses a cursor under another filter: one issued with exclude_personal does not fit a call without it, and the other way round", async () => {
    const filtered = (await get("exclude_personal=true&limit=2")).json().page.next_cursor as string;
    const plain = (await get("limit=2")).json().page.next_cursor as string;
    expect(filtered && plain).toBeTruthy();
    const a = await get(`limit=2&cursor=${encodeURIComponent(filtered)}`);
    expect(a.statusCode, a.body).toBe(400);
    expect(a.json().error.code).toBe("validation_error");
    const b = await get(`exclude_personal=true&limit=2&cursor=${encodeURIComponent(plain)}`);
    expect(b.statusCode, b.body).toBe(400);
    expect(b.json().error.code).toBe("validation_error");
    // And each still works under its own query.
    expect((await get(`exclude_personal=true&limit=2&cursor=${encodeURIComponent(filtered)}`)).statusCode).toBe(200);
    expect((await get(`limit=2&cursor=${encodeURIComponent(plain)}`)).statusCode).toBe(200);
  });

  it("answers 400 validation_error to any value that is not true, false, 1 or 0", async () => {
    for (const bad of ["yes", "2", "TRUE", "True", "null", "maybe", "true%20", "exclude"]) {
      const r = await get(`exclude_personal=${bad}`);
      expect(r.statusCode, bad).toBe(400);
      expect(r.json().error.code, bad).toBe("validation_error");
      expect(r.json().error.message).toMatch(/exclude_personal/);
    }
    const twice = await get("exclude_personal=true&exclude_personal=false");
    expect(twice.statusCode, twice.body).toBe(400);
    const errs = validate(spec, responseSchema(spec, "GET", PATH, 400), twice.json());
    expect(errs, errs.join("; ")).toEqual([]);
  });

  it("is refused to a user without resource.announcement.read, with the parameter or without", async () => {
    for (const q of ["", "exclude_personal=true"]) {
      const r = await get(q, teacherToken);
      expect(r.statusCode, q).toBe(403);
    }
  });

  it("never shows another school's rows, filtered or not, and the school's own list does not change when the other school writes", async () => {
    for (const q of ["", "exclude_personal=true", "published=true&exclude_personal=true"]) {
      const got = await subjects(q);
      expect(got.some((s) => s.startsWith("B-")), q).toBe(false);
    }
    const other = await ctx.app.inject({ method: "GET", url: listUrl("exclude_personal=true", ids.tenantB), headers: auth(adminToken) });
    expect(other.statusCode).toBe(403); // the admin of A is not a member of B
  });

  it("leaves out a personal notice made through the real route, which still reaches the recipient's inbox and is still found by id", async () => {
    const created = await ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${ids.tenantA}/communications/announcements`,
      headers: auth(adminToken),
      payload: {
        subject: "Real personal notice",
        body: "Your leave is approved.",
        audience: { kind: "user", user_id: ids.teacherA },
        channels: ["in_app"],
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().announcement.id as string;
    const pub = await ctx.app.inject({ method: "POST", url: `/v1/tenants/${ids.tenantA}/communications/announcements/${id}/publish`, headers: auth(adminToken) });
    expect(pub.statusCode, pub.body).toBe(200);

    const filtered = await subjects("published=true&exclude_personal=true&limit=200");
    expect(filtered).not.toContain("Real personal notice");
    expect(await subjects("published=true&limit=200")).toContain("Real personal notice");

    const inbox = await ctx.app.inject({ method: "GET", url: inboxUrl(), headers: auth(teacherToken) });
    expect(inbox.statusCode, inbox.body).toBe(200);
    expect((inbox.json().announcements as Row[]).map((a) => a.subject)).toEqual(
      expect.arrayContaining(["Real personal notice", "P1 to the teacher"]),
    );
    const one = await ctx.app.inject({ method: "GET", url: `/v1/tenants/${ids.tenantA}/communications/announcements/${id}`, headers: auth(adminToken) });
    expect(one.statusCode).toBe(200);
  });

  it("answers in the shape the OpenAPI file promises", async () => {
    const r = await get("published=true&exclude_personal=true&limit=3");
    expect(r.statusCode, r.body).toBe(200);
    const schema = responseSchema(spec, "GET", PATH, 200);
    expect(typeof schema).toBe("object");
    const errs = validate(spec, schema, r.json());
    expect(errs, errs.join("; ")).toEqual([]);
    const param = (spec.paths[PATH].get.parameters as Array<{ name?: string; in?: string; required?: boolean }>).find((p) => p.name === "exclude_personal");
    expect(param).toMatchObject({ in: "query", required: false });
  });
});
