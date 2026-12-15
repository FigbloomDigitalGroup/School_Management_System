/**
 * GET /v1/org/organizations/{organizationId}/schools/{schoolId}/admins (`org.admins.read`).
 * The boundary is the point: an organisation administrator sees the school administrators of a school that belongs to an
 * organisation they administer, and nobody else's. A school of another organisation, an organisation the caller does not
 * administer, and every caller without `org.admins.read` are refused.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/modules/identity/password.js";
import { createTestApp, type FixtureIds } from "./support.js";

const PASSWORD = "correct-horse-battery";
type Ctx = Awaited<ReturnType<typeof createTestApp>>;

describe("school administrators of one school, for an organisation administrator", () => {
  let ctx: Ctx;
  let ids: FixtureIds;
  const tok: Record<string, string> = {};
  /** A second administrator of School A, one whose seat was archived, and an administrator of Org B's school. */
  const x = { coAdminA: randomUUID(), formerAdminA: randomUUID(), adminB: randomUUID(), orgAdminB: randomUUID() };

  const url = (organizationId: string, schoolId: string) => `/v1/org/organizations/${organizationId}/schools/${schoolId}/admins`;
  const get = (who: string, path: string, headers: Record<string, string> = {}) =>
    ctx.app.inject({ method: "GET", url: path, headers: { authorization: `Bearer ${tok[who]}`, ...headers } });
  const login = async (body: Record<string, unknown>) => {
    const r = await ctx.app.inject({ method: "POST", url: body.email ? "/v1/auth/login/email" : "/v1/auth/login/login-id", payload: body });
    expect(r.statusCode, r.body).toBe(200);
    return r.json().token as string;
  };

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    const hash = await hashPassword(PASSWORD);
    for (const [id, email, name] of [
      [x.coAdminA, "coadmin-a@example.com", "Co Admin A"],
      [x.formerAdminA, "former-admin-a@example.com", "Former Admin A"],
      [x.adminB, "admin-b@example.com", "Admin B"],
      [x.orgAdminB, "orgadmin-b@example.com", "Org B Admin"],
    ] as const) {
      await ctx.pool.query(`INSERT INTO users (id, email, password_hash, full_name, status) VALUES ($1, $2, $3, $4, 'active')`, [id, email, hash, name]);
    }
    await ctx.pool.query(
      `INSERT INTO school_memberships (user_id, tenant_id, role, login_id, archived_at) VALUES
        ($1, $4, 'school_admin', 'AD-0002', NULL),
        ($2, $4, 'school_admin', 'AD-0003', now()),
        ($3, $5, 'school_admin', 'AD-0001', NULL)`,
      [x.coAdminA, x.formerAdminA, x.adminB, ids.tenantA, ids.tenantB],
    );
    await ctx.pool.query(`INSERT INTO organization_memberships (user_id, organization_id, role) VALUES ($1, $2, 'org_admin')`, [x.orgAdminB, ids.orgB]);

    tok.org = await login({ email: "orgadmin@example.com", password: PASSWORD });
    tok.orgB = await login({ email: "orgadmin-b@example.com", password: PASSWORD });
    tok.schoolAdmin = await login({ email: "admin-a@example.com", password: PASSWORD });
    tok.teacher = await login({ tenantId: ids.tenantA, loginId: "TC-0001", password: PASSWORD });
    tok.parent = await login({ tenantId: ids.tenantA, loginId: "PT-0001", password: PASSWORD });
    tok.superAdmin = await login({ email: "super@example.com", password: PASSWORD });
  }, 180_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  it("lists the live school administrators of a school in the caller's organisation: name, e-mail, status, since", async () => {
    const r = await get("org", url(ids.orgA, ids.tenantA));
    expect(r.statusCode, r.body).toBe(200);
    const body = r.json();
    expect(body.organizationId).toBe(ids.orgA);
    expect(body.schoolId).toBe(ids.tenantA);
    const items = body.items as Array<Record<string, unknown>>;
    expect(items.map((a) => [a.fullName, a.email, a.status])).toEqual([
      ["Admin A", "admin-a@example.com", "active"],
      ["Co Admin A", "coadmin-a@example.com", "active"],
    ]);
    expect(Object.keys(items[0]!).sort()).toEqual(["email", "fullName", "since", "status", "userId"]);
    expect(items[0]!.since).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    // an archived seat, a teacher, a parent and another organisation's administrator are not listed
    expect(r.body).not.toContain("Former Admin A");
    expect(r.body).not.toContain("Teacher A");
    expect(r.body).not.toContain("Parent A");
    expect(r.body).not.toContain("Admin B");
  });

  it("refuses a school of another organisation (the caller administers Org A, the school is Org B's)", async () => {
    const r = await get("org", url(ids.orgA, ids.tenantB));
    expect(r.statusCode, r.body).toBe(403);
    expect(r.json().error.code).toBe("forbidden");
    expect(r.body).not.toContain("Admin B");
  });

  it("refuses an organisation the caller does not administer, even with the school's own id", async () => {
    for (const path of [url(ids.orgB, ids.tenantB), url(ids.orgB, ids.tenantA)]) {
      const r = await get("org", path);
      expect(r.statusCode, `${path} ${r.body}`).toBe(403);
      expect(r.body).not.toContain("Admin B");
    }
    // and the other organisation's administrator cannot read School A through Org A
    const r = await get("orgB", url(ids.orgA, ids.tenantA));
    expect(r.statusCode, r.body).toBe(403);
    expect(r.body).not.toContain("Admin A");
  });

  it("an unknown school is refused like a school of another organisation, and a malformed id is a 400", async () => {
    expect((await get("org", url(ids.orgA, randomUUID()))).statusCode).toBe(403);
    expect((await get("org", url(ids.orgA, "not-a-uuid"))).statusCode).toBe(400);
  });

  it.each(["schoolAdmin", "teacher", "parent", "superAdmin"])("%s (no org.admins.read) gets 403", async (who) => {
    const r = await get(who, url(ids.orgA, ids.tenantA), { "x-tenant-id": ids.tenantA });
    expect(r.statusCode, r.body).toBe(403);
    expect(r.body).not.toContain("Co Admin A");
  });

  it("anonymous callers get 401", async () => {
    expect((await ctx.app.inject({ method: "GET", url: url(ids.orgA, ids.tenantA) })).statusCode).toBe(401);
  });
});
