import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/modules/identity/password.js";
import { createTestApp } from "./support.js";

/**
 * A subject's link to its KICD learning area (`subjects.learning_area_id`, migration 160) is returned on every subject
 * read: the list, the create answer and the update answer. Before this the column was written by
 * `PUT .../subjects/{subjectId}/learning-area` but no read returned it, so the phone's CBE gradebook could not turn a
 * subject into its learning area. No migration: the column and the table-level SELECT already exist. Additive: the
 * field is new on the response and nothing was removed or renamed.
 */
const PASSWORD = "correct-horse-battery";
type Method = "GET" | "POST" | "PATCH" | "PUT";

describe("a subject read says which learning area it is linked to", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  const A = () => ctx.ids.tenantA;
  const B = () => ctx.ids.tenantB;
  let adminA = "";
  let adminB = "";
  let areaOne = "";
  let areaTwo = "";
  let areaOfB = "";

  async function req(method: Method, path: string, token: string, body?: unknown, tenant = A()) {
    const res = await ctx.app.inject({
      method,
      url: `/v1/tenants/${tenant}${path}`,
      headers: { authorization: `Bearer ${token}`, "x-tenant-id": tenant },
      ...(body === undefined ? {} : { payload: body as never }),
    });
    return { status: res.statusCode, json: () => res.json() };
  }
  const admin = (method: Method, path: string, body?: unknown) => req(method, path, adminA, body);

  async function login(body: Record<string, string>): Promise<string> {
    const r = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/email", payload: body });
    expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
    return r.json().token as string;
  }
  async function schoolBAdmin(): Promise<string> {
    const id = randomUUID();
    await ctx.pool.query(`INSERT INTO users (id, email, password_hash, full_name, status) VALUES ($1, $2, $3, $2, 'active')`, [
      id,
      "subject-la-admin-b@example.com",
      await hashPassword(PASSWORD),
    ]);
    await ctx.pool.query(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'school_admin', 'AD-0501')`, [id, B()]);
    return login({ email: "subject-la-admin-b@example.com", password: PASSWORD });
  }
  async function newArea(token: string, tenant: string, code: string): Promise<string> {
    const prov = await req("POST", "/curriculum-provenance", token, { source_kind: "school_configured", source_label: `Pack ${code}` }, tenant);
    expect(prov.status, JSON.stringify(prov.json())).toBe(201);
    const area = await req("POST", "/learning-areas", token, { provenance_id: prov.json().provenance.id, code, name: `Area ${code}` }, tenant);
    expect(area.status, JSON.stringify(area.json())).toBe(201);
    return area.json().learning_area.id as string;
  }
  async function newSubject(code: string): Promise<string> {
    const r = await admin("POST", "/subjects", { code, name: `Subject ${code}` });
    expect(r.status, JSON.stringify(r.json())).toBe(201);
    return r.json().subject.id as string;
  }
  async function listed(id: string): Promise<{ learning_area_id?: string | null } | undefined> {
    const r = await admin("GET", "/subjects?limit=200");
    expect(r.status).toBe(200);
    return r.json().subjects.find((s: { id: string }) => s.id === id);
  }

  beforeAll(async () => {
    ctx = await createTestApp();
    adminA = await login({ email: "admin-a@example.com", password: PASSWORD });
    adminB = await schoolBAdmin();
    areaOne = await newArea(adminA, A(), "SLA1");
    areaTwo = await newArea(adminA, A(), "SLA2");
    areaOfB = await newArea(adminB, B(), "SLAB");
  }, 180_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  it("is null on the create answer and in the list for a subject nobody linked", async () => {
    const made = await admin("POST", "/subjects", { code: "SLA-NEW", name: "Never linked" });
    expect(made.status).toBe(201);
    expect(made.json().subject).toMatchObject({ code: "SLA-NEW", learning_area_id: null });
    expect(await listed(made.json().subject.id)).toMatchObject({ learning_area_id: null });
  });

  it("returns the linked learning area on the list and keeps it when the subject is updated", async () => {
    const id = await newSubject("SLA-LINK");
    const linked = await admin("PUT", `/subjects/${id}/learning-area`, { learning_area_id: areaOne });
    expect(linked.status, JSON.stringify(linked.json())).toBe(200);
    expect(await listed(id)).toMatchObject({ learning_area_id: areaOne });

    // An update of something else answers the link too and does not clear it.
    const patched = await admin("PATCH", `/subjects/${id}`, { name: "Renamed", is_core: false });
    expect(patched.status, JSON.stringify(patched.json())).toBe(200);
    expect(patched.json().subject).toMatchObject({ name: "Renamed", is_core: false, learning_area_id: areaOne });
    expect(await listed(id)).toMatchObject({ learning_area_id: areaOne });

    // Linking again moves it; null unlinks it.
    expect((await admin("PUT", `/subjects/${id}/learning-area`, { learning_area_id: areaTwo })).status).toBe(200);
    expect(await listed(id)).toMatchObject({ learning_area_id: areaTwo });
    expect((await admin("PUT", `/subjects/${id}/learning-area`, { learning_area_id: null })).status).toBe(200);
    expect(await listed(id)).toMatchObject({ learning_area_id: null });
  });

  it("carries the field on every page of a paged list", async () => {
    const ids = [await newSubject("SLA-P1"), await newSubject("SLA-P2"), await newSubject("SLA-P3")];
    for (const id of ids.slice(0, 2)) expect((await admin("PUT", `/subjects/${id}/learning-area`, { learning_area_id: areaOne })).status).toBe(200);
    const seen = new Map<string, string | null>();
    let cursor: string | null = null;
    for (let pages = 0; pages < 40; pages += 1) {
      const r = await admin("GET", `/subjects?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      expect(r.status, JSON.stringify(r.json())).toBe(200);
      for (const s of r.json().subjects as Array<{ id: string; learning_area_id: string | null }>) {
        expect(s, "every row carries the key").toHaveProperty("learning_area_id");
        seen.set(s.id, s.learning_area_id);
      }
      cursor = r.json().page.next_cursor as string | null;
      if (!cursor) break;
    }
    expect(cursor).toBeNull();
    expect([...ids.map((id) => seen.get(id))]).toEqual([areaOne, areaOne, null]);
  });

  it("never shows another school's learning area: it cannot be linked, and the subject keeps what it had", async () => {
    const id = await newSubject("SLA-X");
    expect((await admin("PUT", `/subjects/${id}/learning-area`, { learning_area_id: areaOne })).status).toBe(200);
    const cross = await admin("PUT", `/subjects/${id}/learning-area`, { learning_area_id: areaOfB });
    expect(cross.status).toBe(400);
    expect(await listed(id)).toMatchObject({ learning_area_id: areaOne });
    // School B's own list does not hold school A's subject at all.
    const theirs = await req("GET", "/subjects?limit=200", adminB, undefined, B());
    expect(theirs.status).toBe(200);
    expect((theirs.json().subjects as Array<{ id: string }>).some((s) => s.id === id)).toBe(false);
  });
});
