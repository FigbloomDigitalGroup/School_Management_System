import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withIdentityAccess } from "../src/db/identityAccess.js";
import { createTestApp } from "./support.js";

type Ctx = Awaited<ReturnType<typeof createTestApp>>;

const PASSWORD = "correct-horse-battery";

/**
 * W2.8 staff subjects. Migration 165: the runtime role has no DELETE on staff_subjects, so replacing a teacher's subject set
 * archives the subjects left out (archived_at) and clears the stamp on any added back; the reads ignore archived rows.
 */
describe("staff subjects: replace by archiving (migration 165)", () => {
  let ctx: Ctx;
  let staffId: string;
  let maths: string;
  let physics: string;
  let foreignSubject: string;
  const tokens: Record<string, string> = {};

  beforeAll(async () => {
    ctx = await createTestApp();
    const { tenantA, tenantB } = ctx.ids;
    staffId = (await ctx.pool.query<{ id: string }>(
      `INSERT INTO staff_members (tenant_id, full_name, classification) VALUES ($1, 'Subject Teacher', 'teacher') RETURNING id`, [tenantA],
    )).rows[0]!.id;
    maths = (await ctx.pool.query<{ id: string }>(`INSERT INTO subjects (tenant_id, code, name) VALUES ($1, 'SSM', 'SS Maths') RETURNING id`, [tenantA])).rows[0]!.id;
    physics = (await ctx.pool.query<{ id: string }>(`INSERT INTO subjects (tenant_id, code, name) VALUES ($1, 'SSP', 'SS Physics') RETURNING id`, [tenantA])).rows[0]!.id;
    foreignSubject = (await ctx.pool.query<{ id: string }>(`INSERT INTO subjects (tenant_id, code, name) VALUES ($1, 'SSF', 'Other School') RETURNING id`, [tenantB])).rows[0]!.id;
    for (const [name, loginId] of [["admin", "AD-0001"], ["teacher", "TC-0001"], ["parent", "PT-0001"]] as const) {
      const r = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/login-id", payload: { tenantId: tenantA, loginId, password: PASSWORD } });
      expect(r.statusCode, r.body).toBe(200);
      tokens[name] = r.json().token as string;
    }
  }, 120_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  const P = () => `/v1/tenants/${ctx.ids.tenantA}`;
  const call = (who: string, method: "GET" | "PUT", url: string, payload?: unknown) =>
    ctx.app.inject({ method, url, headers: { authorization: `Bearer ${tokens[who]}` }, ...(payload ? { payload } : {}) });
  const rows = async () =>
    (await ctx.pool.query<{ subject_id: string; archived: boolean }>(
      `SELECT subject_id, archived_at IS NOT NULL AS archived FROM staff_subjects WHERE staff_id = $1 ORDER BY subject_id`, [staffId],
    )).rows;

  it("the runtime role cannot DELETE staff_subjects, only archive a row", async () => {
    await expect(
      withIdentityAccess(ctx.runtimePool, (db) => db.query(`DELETE FROM staff_subjects WHERE staff_id = $1`, [staffId])),
    ).rejects.toThrow(/permission denied for table staff_subjects/i);
  });

  it("sets, replaces and restores a teacher's subjects without deleting a row", async () => {
    const set = await call("admin", "PUT", `${P()}/staff/${staffId}/subjects`, { subject_ids: [maths, physics] });
    expect(set.statusCode, set.body).toBe(200);
    expect((await call("admin", "GET", `${P()}/staff/${staffId}/subjects`)).json().subject_ids.sort()).toEqual([maths, physics].sort());

    // Leaving one out archives it: the reads stop showing it, the row stays.
    const dropped = await call("admin", "PUT", `${P()}/staff/${staffId}/subjects`, { subject_ids: [physics] });
    expect(dropped.statusCode, dropped.body).toBe(200);
    expect((await call("admin", "GET", `${P()}/staff/${staffId}/subjects`)).json().subject_ids).toEqual([physics]);
    const school = (await call("admin", "GET", `${P()}/staff-subjects`)).json().items as Array<{ staff_id: string; subject_id: string }>;
    expect(school.filter((r) => r.staff_id === staffId).map((r) => r.subject_id)).toEqual([physics]);
    expect((await rows()).find((r) => r.subject_id === maths)).toMatchObject({ archived: true });

    // Adding it back clears the stamp; no second row.
    const back = await call("admin", "PUT", `${P()}/staff/${staffId}/subjects`, { subject_ids: [maths, physics] });
    expect(back.statusCode, back.body).toBe(200);
    expect(await rows()).toHaveLength(2);
    expect((await rows()).every((r) => !r.archived)).toBe(true);

    // An empty set archives everything.
    expect((await call("admin", "PUT", `${P()}/staff/${staffId}/subjects`, { subject_ids: [] })).statusCode).toBe(200);
    expect((await call("admin", "GET", `${P()}/staff/${staffId}/subjects`)).json().subject_ids).toEqual([]);
    expect((await rows()).every((r) => r.archived)).toBe(true);
  });

  it("refuses a subject of another school and a caller who may not write staff", async () => {
    const foreign = await call("admin", "PUT", `${P()}/staff/${staffId}/subjects`, { subject_ids: [foreignSubject] });
    expect(foreign.statusCode).toBe(400);
    for (const who of ["teacher", "parent"]) {
      const r = await call(who, "PUT", `${P()}/staff/${staffId}/subjects`, { subject_ids: [maths] });
      expect(r.statusCode, `${who}: ${r.body}`).toBe(403);
    }
  });
});
