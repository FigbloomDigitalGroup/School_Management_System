import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withIdentityAccess } from "../src/db/identityAccess.js";
import { createTestApp, type FixtureIds } from "./support.js";

type Ctx = Awaited<ReturnType<typeof createTestApp>>;

const PASSWORD = "correct-horse-battery";

/**
 * Migration 162 (restores R-02 after 157): the runtime role holds no UPDATE on users, and a person's own name,
 * phone, second phone and avatar link change only through auth_update_own_profile(session, ...). Everything that
 * touches the function runs as figbloom_app (ctx.runtimePool); the rows are read back as the owner.
 */
describe("own profile write path (migration 162)", () => {
  let ctx: Ctx;
  let ids: FixtureIds;

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
  }, 120_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  async function newSession(userId: string, tenantId: string | null = ids.tenantA): Promise<string> {
    const id = randomUUID();
    await ctx.pool.query(
      `INSERT INTO sessions (id, user_id, token_hash, active_tenant_id, expires_at)
       VALUES ($1, $2, $3, $4, now() + interval '1 hour')`,
      [id, userId, `th-${id}`, tenantId],
    );
    return id;
  }

  interface Patch {
    name?: string;
    phone?: string | null;
    second?: string | null;
    avatar?: string | null;
  }

  async function callWriter(sessionId: string | null, p: Patch, ip: string | null = null): Promise<boolean> {
    const r = await withIdentityAccess(ctx.runtimePool, (db) =>
      db.query<{ ok: boolean }>(
        `SELECT public.auth_update_own_profile($1::uuid, $2::boolean, $3::text, $4::boolean, $5::text,
                                               $6::boolean, $7::text, $8::boolean, $9::uuid, $10::inet) AS ok`,
        [
          sessionId,
          p.name !== undefined, p.name ?? null,
          p.phone !== undefined, p.phone ?? null,
          p.second !== undefined, p.second ?? null,
          p.avatar !== undefined, p.avatar ?? null,
          ip,
        ],
      ),
    );
    return r.rows[0]!.ok;
  }

  async function profileOf(userId: string) {
    const r = await ctx.pool.query<{ full_name: string; phone: string | null; second_phone: string | null; avatar_object_id: string | null }>(
      `SELECT full_name, phone, second_phone, avatar_object_id FROM users WHERE id = $1`,
      [userId],
    );
    return r.rows[0]!;
  }

  async function auditFor(userId: string) {
    const r = await ctx.pool.query<{ detail: { fields: string[] }; tenant_id: string | null; ip: string | null }>(
      `SELECT detail, tenant_id, host(ip) AS ip FROM security_audit_events
        WHERE actor_user_id = $1 AND event_type = 'auth.profile.updated' ORDER BY occurred_at, id`,
      [userId],
    );
    return r.rows;
  }

  it("the runtime role cannot write the profile columns directly, and can read the new ones", async () => {
    for (const sql of [
      `UPDATE users SET full_name = 'Renamed' WHERE id = $1`,
      `UPDATE users SET phone = '+254700000000' WHERE id = $1`,
      `UPDATE users SET second_phone = '+254700000001' WHERE id = $1`,
      `UPDATE users SET avatar_object_id = gen_random_uuid() WHERE id = $1`,
    ]) {
      await expect(withIdentityAccess(ctx.runtimePool, (db) => db.query(sql, [ids.teacherA]))).rejects.toThrow(/permission denied for table users/i);
    }
    const read = await withIdentityAccess(ctx.runtimePool, (db) =>
      db.query(`SELECT full_name, phone, second_phone, avatar_object_id FROM users WHERE id = $1`, [ids.teacherA]),
    );
    expect(read.rowCount).toBe(1);
  });

  it("changes only the fields marked as set, for the session's own user, and audits the field names, not the values", async () => {
    const session = await newSession(ids.teacherA);
    const bystander = await profileOf(ids.parentA);
    const before = await profileOf(ids.teacherA);
    const avatar = randomUUID();
    expect(await callWriter(session, { name: "  Wanjiku Mwangi  ", phone: " +254711111111 " }, "203.0.113.7")).toBe(true);
    expect(await profileOf(ids.teacherA)).toEqual({ ...before, full_name: "Wanjiku Mwangi", phone: "+254711111111" });

    expect(await callWriter(session, { second: "+254722222222", avatar })).toBe(true);
    expect(await profileOf(ids.teacherA)).toEqual({
      full_name: "Wanjiku Mwangi", phone: "+254711111111", second_phone: "+254722222222", avatar_object_id: avatar,
    });

    // An empty phone means none; null clears the avatar; the name stays.
    expect(await callWriter(session, { phone: "   ", avatar: null })).toBe(true);
    expect(await profileOf(ids.teacherA)).toEqual({ full_name: "Wanjiku Mwangi", phone: null, second_phone: "+254722222222", avatar_object_id: null });

    // Nobody else changed.
    expect(await profileOf(ids.parentA)).toEqual(bystander);

    const audit = await auditFor(ids.teacherA);
    expect(audit.map((a) => a.detail.fields)).toEqual([["full_name", "phone"], ["second_phone", "avatar_object_id"], ["phone", "avatar_object_id"]]);
    expect(audit[0]!.tenant_id).toBe(ids.tenantA);
    expect(audit[0]!.ip).toBe("203.0.113.7");
    expect(JSON.stringify(audit)).not.toContain("Wanjiku");
    expect(JSON.stringify(audit)).not.toContain("+2547");
  });

  it("refuses, changes nothing and audits nothing for a missing, unknown, revoked, expired or disabled-user session", async () => {
    const before = await profileOf(ids.adminA);
    const auditBefore = (await auditFor(ids.adminA)).length;

    const revoked = await newSession(ids.adminA);
    await ctx.pool.query(`UPDATE sessions SET revoked_at = now() WHERE id = $1`, [revoked]);
    const expired = await newSession(ids.adminA);
    await ctx.pool.query(`UPDATE sessions SET expires_at = now() - interval '1 second' WHERE id = $1`, [expired]);
    const live = await newSession(ids.adminA);

    expect(await callWriter(null, { name: "Nobody" })).toBe(false);
    expect(await callWriter(randomUUID(), { name: "Nobody" })).toBe(false);
    expect(await callWriter(revoked, { name: "Nobody" })).toBe(false);
    expect(await callWriter(expired, { name: "Nobody" })).toBe(false);

    await ctx.pool.query(`UPDATE users SET status = 'disabled' WHERE id = $1`, [ids.adminA]);
    try {
      expect(await callWriter(live, { name: "Nobody" })).toBe(false);
    } finally {
      await ctx.pool.query(`UPDATE users SET status = 'active' WHERE id = $1`, [ids.adminA]);
    }

    expect(await profileOf(ids.adminA)).toEqual(before);
    expect((await auditFor(ids.adminA)).length).toBe(auditBefore);
  });

  it("refuses values the API would never send, and a call that sets nothing", async () => {
    const session = await newSession(ids.parentA);
    const before = await profileOf(ids.parentA);
    expect(await callWriter(session, {})).toBe(false);
    expect(await callWriter(session, { name: "   " })).toBe(false);
    expect(await callWriter(session, { name: "x".repeat(161) })).toBe(false);
    expect(await callWriter(session, { phone: "9".repeat(41) })).toBe(false);
    expect(await callWriter(session, { second: "9".repeat(41) })).toBe(false);
    // A refused field stops the whole call: the valid name beside it is not written either.
    expect(await callWriter(session, { name: "Valid Name", phone: "9".repeat(41) })).toBe(false);
    expect(await profileOf(ids.parentA)).toEqual(before);
    // The edges are accepted.
    expect(await callWriter(session, { name: "x".repeat(160), phone: "9".repeat(40) })).toBe(true);
    await ctx.pool.query(`UPDATE users SET full_name = $2, phone = $3 WHERE id = $1`, [ids.parentA, before.full_name, before.phone]);
  });

  it("PATCH /v1/auth/me changes the caller's own profile through it and nothing else", async () => {
    const login = await ctx.app.inject({
      method: "POST", url: "/v1/auth/login/login-id", payload: { tenantId: ids.tenantA, loginId: "TC-0001", password: PASSWORD },
    });
    expect(login.statusCode).toBe(200);
    const headers = { authorization: `Bearer ${login.json().token as string}` };
    const bystander = await profileOf(ids.parentA);

    const patch = await ctx.app.inject({
      method: "PATCH", url: "/v1/auth/me", headers, payload: { full_name: "David Kamau", phone: "+254733333333", second_phone: null },
    });
    expect(patch.statusCode, patch.body).toBe(200);
    expect(patch.json().user).toMatchObject({ full_name: "David Kamau", phone: "+254733333333", second_phone: null });
    const me = await ctx.app.inject({ method: "GET", url: "/v1/auth/me", headers });
    expect(me.json().user).toMatchObject({ full_name: "David Kamau" });
    expect(await profileOf(ids.parentA)).toEqual(bystander);

    // The strict body refuses anything else (an id, a status, a password hash).
    for (const payload of [{ id: ids.parentA }, { status: "active" }, { password_hash: "x" }, { full_name: "" }]) {
      const bad = await ctx.app.inject({ method: "PATCH", url: "/v1/auth/me", headers, payload });
      expect(bad.statusCode).toBeGreaterThanOrEqual(400);
      expect(bad.statusCode).toBeLessThan(500);
    }
    expect(await profileOf(ids.parentA)).toEqual(bystander);

    // A driver may not rename themselves (the school office does), but may change a phone number.
    const membership = await ctx.pool.query<{ role: string }>(`SELECT role FROM school_memberships WHERE user_id = $1 AND tenant_id = $2`, [ids.teacherA, ids.tenantA]);
    const originalRole = membership.rows[0]!.role;
    await ctx.pool.query(`UPDATE school_memberships SET role = 'driver' WHERE user_id = $1 AND tenant_id = $2`, [ids.teacherA, ids.tenantA]);
    try {
      const renamed = await ctx.app.inject({ method: "PATCH", url: "/v1/auth/me", headers, payload: { full_name: "Driver Rename" } });
      expect(renamed.statusCode, renamed.body).toBe(403);
      expect((await profileOf(ids.teacherA)).full_name).toBe("David Kamau");
      const rephoned = await ctx.app.inject({ method: "PATCH", url: "/v1/auth/me", headers, payload: { phone: "+254744444444" } });
      expect(rephoned.statusCode, rephoned.body).toBe(200);
    } finally {
      await ctx.pool.query(`UPDATE school_memberships SET role = $3 WHERE user_id = $1 AND tenant_id = $2`, [ids.teacherA, ids.tenantA, originalRole]);
    }

    // A revoked session gets 401 and no write.
    await ctx.pool.query(`UPDATE sessions SET revoked_at = now() WHERE user_id = $1`, [ids.teacherA]);
    const after = await profileOf(ids.teacherA);
    const refused = await ctx.app.inject({ method: "PATCH", url: "/v1/auth/me", headers, payload: { full_name: "Too Late" } });
    expect(refused.statusCode).toBe(401);
    expect(await profileOf(ids.teacherA)).toEqual(after);
  });
});
