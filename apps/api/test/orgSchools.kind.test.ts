/**
 * W1.10a: the school's kind on the organisation school list (migration 133, docs/ORG-CONSOLE.md).
 *   GET /v1/org/schools  ->  each item carries `institutionType` (`k12`, `higher_ed` or `null`).
 * The kind lives in school_profiles (tenant-scoped, forced RLS); an org admin reads it only through the definer
 * `org_school_kinds`, for the schools of active organisations they administer, and nothing else from the profile.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/modules/identity/password.js";
import { createTestApp, type FixtureIds } from "./support.js";

const PASSWORD = "correct-horse-battery";
type Ctx = Awaited<ReturnType<typeof createTestApp>>;
type Item = Record<string, unknown> & { id: string; name: string };

describe("school kind on the organisation school list (W1.10a)", () => {
  let ctx: Ctx;
  let ids: FixtureIds;
  const tok: Record<string, string> = {};
  const x = {
    adminOfB: randomUUID(),
    orgSuspended: randomUUID(),
    tenantA2: randomUUID(), // Org A, higher_ed
    tenantA3: randomUUID(), // Org A, no profile row at all
    tenantSuspended: randomUUID(), // suspended organisation the fixture org admin also runs, higher_ed
  };

  const get = (who: string, url: string) =>
    ctx.app.inject({ method: "GET", url, headers: { authorization: `Bearer ${tok[who]}` } });
  const login = async (body: Record<string, unknown>) => {
    const r = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/email", payload: body });
    expect(r.statusCode, r.body).toBe(200);
    return r.json().token as string;
  };
  /** Every page of the list for one caller, in the order served. */
  const walk = async (who: string, limit?: number): Promise<Item[]> => {
    const out: Item[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 20; i++) {
      const q = [limit ? `limit=${limit}` : "", cursor ? `cursor=${encodeURIComponent(cursor)}` : ""].filter(Boolean).join("&");
      const r = await get(who, `/v1/org/schools${q ? `?${q}` : ""}`);
      expect(r.statusCode, r.body).toBe(200);
      out.push(...(r.json().items as Item[]));
      cursor = r.json().page.next_cursor as string | null;
      if (!cursor) return out;
    }
    throw new Error("too many pages");
  };

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    const hash = await hashPassword(PASSWORD);
    await ctx.pool.query(
      `INSERT INTO users (id, email, password_hash, full_name, phone, status) VALUES ($1, 'orgadmin-b@example.com', $2, 'Org B Admin', '+254700000001', 'active')`,
      [x.adminOfB, hash],
    );
    await ctx.pool.query(`INSERT INTO organizations (id, name, slug, kind, status) VALUES ($1, 'Dormant Org', 'dormant-org', 'group_owner', 'suspended')`, [x.orgSuspended]);
    await ctx.pool.query(
      `INSERT INTO organization_memberships (user_id, organization_id, role) VALUES ($1, $2, 'org_admin'), ($3, $4, 'org_admin')`,
      [x.adminOfB, ids.orgB, ids.orgAdmin, x.orgSuspended],
    );
    await ctx.pool.query(
      `INSERT INTO tenants (id, organization_id, name, slug, status) VALUES
         ($1, $4, 'School A2', 'school-a2', 'active'),
         ($2, $4, 'School A3', 'school-a3', 'active'),
         ($3, $5, 'Dormant School', 'dormant-school', 'active')`,
      [x.tenantA2, x.tenantA3, x.tenantSuspended, ids.orgA, x.orgSuspended],
    );
    // The fixture's School A: k12. School A2: higher_ed. School A3: no profile row. School B (Org B): higher_ed.
    await ctx.pool.query(
      `INSERT INTO school_profiles (tenant_id, institution_type) VALUES ($1, 'k12'), ($2, 'higher_ed'), ($3, 'higher_ed'), ($4, 'higher_ed')`,
      [ids.tenantA, x.tenantA2, ids.tenantB, x.tenantSuspended],
    );

    tok.org = await login({ email: "orgadmin@example.com", password: PASSWORD });
    tok.adminOfB = await login({ email: "orgadmin-b@example.com", password: PASSWORD });
    tok.schoolAdmin = await login({ email: "admin-a@example.com", password: PASSWORD });
  }, 180_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  it("carries institutionType on every school: k12, higher_ed, and null when the school has no profile", async () => {
    const items = await walk("org");
    expect(items.map((s) => [s.name, s.institutionType])).toEqual([
      ["School A", "k12"],
      ["School A2", "higher_ed"],
      ["School A3", null],
    ]);
  });

  it("keeps the existing fields and their order, and adds only institutionType and updatedAt (migration 166)", async () => {
    const r = await get("org", "/v1/org/schools");
    expect(r.statusCode, r.body).toBe(200);
    const items = r.json().items as Item[];
    expect(Object.keys(items[0]!).sort()).toEqual(
      ["id", "institutionType", "name", "organizationId", "organizationName", "organizationSlug", "slug", "status", "updatedAt"],
    );
    expect(items[0]).toMatchObject({ id: ids.tenantA, name: "School A", slug: "school-a", status: "active", organizationId: ids.orgA, organizationName: "Org A", organizationSlug: "org-a" });
    // order is still organisation name, school name, id (COLLATE "C")
    expect(items.map((s) => s.name)).toEqual(["School A", "School A2", "School A3"]);
    expect(Object.keys(r.json()).sort()).toEqual(["items", "page"]);
    // nothing else from the profile leaks
    expect(r.body).not.toMatch(/county|contact_email|contact_phone|moe_registration|logo/);
  });

  it("gives every school its own kind when the list is paged one at a time", async () => {
    const items = await walk("org", 1);
    expect(items.map((s) => [s.id, s.institutionType])).toEqual([
      [ids.tenantA, "k12"],
      [x.tenantA2, "higher_ed"],
      [x.tenantA3, null],
    ]);
  });

  it("an empty page is still an empty list (no kinds call needed)", async () => {
    // An org admin of an organisation with no school: no items, no error.
    const lonely = randomUUID();
    const lonelyUser = randomUUID();
    const hash = await hashPassword(PASSWORD);
    await ctx.pool.query(`INSERT INTO organizations (id, name, slug, kind, status) VALUES ($1, 'Lonely Org', 'lonely-org', 'group_owner', 'active')`, [lonely]);
    await ctx.pool.query(`INSERT INTO users (id, email, password_hash, full_name, status) VALUES ($1, 'lonely@example.com', $2, 'Lonely Admin', 'active')`, [lonelyUser, hash]);
    await ctx.pool.query(`INSERT INTO organization_memberships (user_id, organization_id, role) VALUES ($1, $2, 'org_admin')`, [lonelyUser, lonely]);
    tok.lonely = await login({ email: "lonely@example.com", password: PASSWORD });
    const r = await get("lonely", "/v1/org/schools");
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().items).toEqual([]);
  });

  it("another organisation's admin sees only their own school and its kind; a suspended organisation's schools stay out", async () => {
    const mine = await walk("adminOfB");
    expect(mine.map((s) => [s.id, s.institutionType])).toEqual([[ids.tenantB, "higher_ed"]]);
    const orgAdmin = await walk("org");
    expect(orgAdmin.some((s) => s.id === ids.tenantB)).toBe(false);
    expect(orgAdmin.some((s) => s.id === x.tenantSuspended)).toBe(false);
  });

  it("people without org.tenants.read still get 403", async () => {
    const r = await get("schoolAdmin", "/v1/org/schools");
    expect(r.statusCode, r.body).toBe(403);
  });

  describe("the definer, as the figbloom_app login", () => {
    const asApp = async <T>(userId: string | null, fn: (c: import("pg").PoolClient) => Promise<T>) => {
      const c = await ctx.runtimePool.connect();
      try {
        await c.query("BEGIN");
        if (userId) await c.query(`SELECT set_config('app.user_id', $1, true)`, [userId]);
        return await fn(c);
      } finally {
        await c.query("ROLLBACK").catch(() => undefined);
        c.release();
      }
    };
    const kinds = (userId: string | null, tenantIds: string[]) =>
      asApp(userId, async (c) =>
        (await c.query<{ tenant_id: string; institution_type: string | null }>(`SELECT * FROM public.org_school_kinds($1::uuid[])`, [tenantIds])).rows,
      );

    it("the table itself stays closed: the runtime role cannot read school_profiles without a school", async () => {
      const rows = await asApp(ids.orgAdmin, async (c) => (await c.query(`SELECT 1 FROM school_profiles`)).rows);
      expect(rows).toEqual([]);
    });

    it("answers only the caller's own active organisations' schools, two columns, nothing more", async () => {
      const rows = await kinds(ids.orgAdmin, [ids.tenantA, x.tenantA2, x.tenantA3, ids.tenantB, x.tenantSuspended, randomUUID()]);
      const byId = Object.fromEntries(rows.map((r) => [r.tenant_id, r.institution_type]));
      expect(byId).toEqual({ [ids.tenantA]: "k12", [x.tenantA2]: "higher_ed", [x.tenantA3]: null });
      expect(Object.keys(rows[0]!).sort()).toEqual(["institution_type", "tenant_id"]);
    });

    it("answers nothing for someone who is not an org admin, or for an empty list", async () => {
      expect(await kinds(ids.adminA, [ids.tenantA, x.tenantA2])).toEqual([]);
      expect(await kinds(ids.orgAdmin, [])).toEqual([]);
    });

    it("refuses a missing actor (42501), a null array and more than 500 ids (22023)", async () => {
      await expect(kinds(null, [ids.tenantA])).rejects.toMatchObject({ code: "42501" });
      await expect(
        asApp(ids.orgAdmin, (c) => c.query(`SELECT * FROM public.org_school_kinds(NULL)`)),
      ).rejects.toMatchObject({ code: "22023" });
      await expect(kinds(ids.orgAdmin, Array.from({ length: 501 }, () => randomUUID()))).rejects.toMatchObject({ code: "22023" });
      expect((await kinds(ids.orgAdmin, Array.from({ length: 500 }, () => randomUUID()))).length).toBe(0);
    });
  });
});
