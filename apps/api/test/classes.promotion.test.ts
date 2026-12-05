import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, type FixtureIds } from "./support.js";

/**
 * Class promotion (W2.15, docs/CLASS-PROMOTION.md): `POST /v1/tenants/{tenantId}/classes/{classId}/promotion`, through the
 * real figbloom_app login. Negative cases first: the wrong role, another school, a learner who is not in the class, a
 * target that is not a later year, the size limits; then what a good call changes and what it leaves alone, a retry
 * with the same Idempotency-Key, and that a failure half-way leaves nothing changed.
 */

type Ctx = Awaited<ReturnType<typeof createTestApp>>;
type Json = any;

describe("class promotion", () => {
  let ctx: Ctx;
  let ids: FixtureIds;
  const tok: Record<string, string> = {};
  const id: Record<string, string> = {};
  let n = 0;

  const q = (sql: string, params: unknown[] = []) => ctx.pool.query(sql, params);
  const one = async (sql: string, params: unknown[]) => (await q(sql, params)).rows[0].id as string;
  const post = (who: string, classId: string, payload: unknown, opts: { tenant?: string; key?: string; header?: string } = {}) => {
    const tenant = opts.tenant ?? ids.tenantA;
    return ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${tenant}/classes/${classId}/promotion`,
      headers: { authorization: `Bearer ${tok[who]}`, "x-tenant-id": opts.header ?? tenant, ...(opts.key ? { "idempotency-key": opts.key } : {}) },
      payload: payload as never,
    });
  };

  async function member(name: string, role: string, loginId: string, tenant: string): Promise<string> {
    const userId = randomUUID();
    await q(`INSERT INTO users (id, email, password_hash, full_name, status) SELECT $1, NULL, password_hash, $2, 'active' FROM users WHERE id = $3`, [userId, name, ids.adminA]);
    await q(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, $3, $4)`, [userId, tenant, role, loginId]);
    return userId;
  }
  async function login(tenantId: string, loginId: string): Promise<string> {
    const res = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/login-id", payload: { tenantId, loginId, password: "correct-horse-battery" } });
    expect(res.statusCode, res.body).toBe(200);
    return res.json().token as string;
  }
  const year = (tenant: string, label: string, from: string, to: string, current = false) =>
    one(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on, is_current) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [tenant, label, from, to, current]);
  const klass = (tenant: string, yearId: string, name: string) =>
    one(`INSERT INTO classes (tenant_id, academic_year_id, name) VALUES ($1, $2, $3) RETURNING id`, [tenant, yearId, name]);
  const learner = (tenant: string) => {
    n += 1;
    return one(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`, [tenant, `PR-${n}`, `Pupil ${n}`]);
  };
  const place = async (tenant: string, learnerId: string, classId: string) => {
    const y = await one(`SELECT academic_year_id AS id FROM classes WHERE id = $1`, [classId]);
    return one(`INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id) VALUES ($1, $2, $3, $4) RETURNING id`, [tenant, learnerId, classId, y]);
  };
  /** A fresh class of this year with `count` learners in it. */
  async function roster(count: number, tenant = ids.tenantA, yearId = id.y1A!) {
    n += 1;
    const classId = await klass(tenant, yearId, `Source ${n}`);
    const learners: string[] = [];
    for (let i = 0; i < count; i++) {
      const l = await learner(tenant);
      await place(tenant, l, classId);
      learners.push(l);
    }
    return { classId, learners };
  }
  const memberships = async (learnerId: string) =>
    (await q(`SELECT class_id, academic_year_id, active, archived_at FROM class_memberships WHERE learner_id = $1 ORDER BY created_at, id`, [learnerId])).rows as Json[];
  const open = async (learnerId: string) => (await memberships(learnerId)).filter((m) => m.active);
  const learnerRow = async (learnerId: string) => (await q(`SELECT active, archived_at FROM learners WHERE id = $1`, [learnerId])).rows[0] as Json;
  const events = async (classId: string) => (await q(`SELECT detail, actor_user_id FROM security_audit_events WHERE event_type = 'academics.class.promoted' AND detail->>'classId' = $1`, [classId])).rows as Json[];
  const snapshot = async (learners: string[]) => JSON.stringify([await Promise.all(learners.map(async (l) => [await memberships(l), await learnerRow(l)]))]);

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    const A = ids.tenantA;
    const B = ids.tenantB;
    id.areaOnly = await member("Academics Clerk", "staff", "SF-0010", A); // academics area, no People area
    await q(`INSERT INTO staff_area_grants (tenant_id, user_id, area) VALUES ($1, $2, 'academics')`, [A, id.areaOnly]);
    id.adminB = await member("Admin B", "school_admin", "AD-0002", B);
    id.y1A = await year(A, "PR 2026", "2026-01-01", "2026-12-31", true);
    id.y2A = await year(A, "PR 2027", "2027-01-01", "2027-12-31");
    id.y0A = await year(A, "PR 2025", "2025-01-01", "2025-12-31");
    id.y1B = await year(B, "PR B 2026", "2026-01-01", "2026-12-31", true);
    id.y2B = await year(B, "PR B 2027", "2027-01-01", "2027-12-31");
    id.east = await klass(A, id.y2A!, "Next East");
    id.west = await klass(A, id.y2A!, "Next West");
    id.sameYear = await klass(A, id.y1A!, "Same year class");
    id.earlier = await klass(A, id.y0A!, "Earlier year class");
    id.archived = await klass(A, id.y2A!, "Next Closed");
    await q(`UPDATE classes SET active = false, archived_at = now() WHERE id = $1`, [id.archived!]);
    id.eastB = await klass(B, id.y2B!, "Other school next");

    const admin = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/email", payload: { email: "admin-a@example.com", password: "correct-horse-battery" } });
    expect(admin.statusCode, admin.body).toBe(200);
    tok.admin = admin.json().token as string;
    tok.teacher = await login(A, "TC-0001");
    tok.parent = await login(A, "PT-0001");
    tok.areaOnly = await login(A, "SF-0010");
    tok.adminB = await login(B, "AD-0002");
  }, 120_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  describe("who may promote", () => {
    it("a teacher and a parent are refused and nothing changes", async () => {
      const w = await roster(2);
      const before = await snapshot(w.learners);
      for (const who of ["teacher", "parent"]) {
        const res = await post(who, w.classId, { moves: [{ to_class_id: id.east!, learner_ids: [w.learners[0]!] }], leavers: [w.learners[1]!] });
        expect(res.statusCode, who).toBe(403);
      }
      expect(await snapshot(w.learners)).toBe(before);
      expect(await events(w.classId)).toHaveLength(0);
    });

    it("a refused caller gets 403 before the body is read (an empty body is not a 400)", async () => {
      const w = await roster(1);
      expect((await post("teacher", w.classId, {})).statusCode).toBe(403);
      expect((await post("parent", w.classId, undefined)).statusCode).toBe(403);
    });

    it("an Academics-area holder may move learners but needs the People right to take learners off the roll", async () => {
      const w = await roster(2);
      const refused = await post("areaOnly", w.classId, { leavers: [w.learners[0]!] });
      expect(refused.statusCode, refused.body).toBe(403);
      expect((await learnerRow(w.learners[0]!)).active).toBe(true);
      expect(await open(w.learners[0]!)).toHaveLength(1);
      const ok = await post("areaOnly", w.classId, { moves: [{ to_class_id: id.east!, learner_ids: w.learners }] });
      expect(ok.statusCode, ok.body).toBe(200);
      expect(ok.json().promotion.moved).toBe(2);
    });
  });

  describe("another school", () => {
    it("a school administrator of another school is refused on this school's class", async () => {
      const w = await roster(1);
      const before = await snapshot(w.learners);
      const res = await post("adminB", w.classId, { moves: [{ to_class_id: id.east!, learner_ids: w.learners }] }, { tenant: ids.tenantA });
      expect(res.statusCode).toBe(403);
      // their own school, this school's class id: the same 404 as an id that does not exist
      const own = await post("adminB", w.classId, { moves: [{ to_class_id: id.eastB!, learner_ids: w.learners }] }, { tenant: ids.tenantB });
      const none = await post("adminB", randomUUID(), { moves: [{ to_class_id: id.eastB!, learner_ids: w.learners }] }, { tenant: ids.tenantB });
      expect(own.statusCode).toBe(404);
      expect(none.statusCode).toBe(404);
      expect(own.json().error.message).toBe(none.json().error.message);
      expect(await snapshot(w.learners)).toBe(before);
    });

    it("a class of another school as the target, and a learner of another school in the list, change nothing", async () => {
      const w = await roster(2);
      const foreign = await roster(1, ids.tenantB, id.y1B!);
      const before = await snapshot([...w.learners, ...foreign.learners]);
      const target = await post("admin", w.classId, { moves: [{ to_class_id: id.eastB!, learner_ids: w.learners }] });
      expect(target.statusCode, target.body).toBe(400);
      const unknownTarget = await post("admin", w.classId, { moves: [{ to_class_id: randomUUID(), learner_ids: w.learners }] });
      expect(unknownTarget.statusCode).toBe(400);
      expect(target.json().error.message).toBe(unknownTarget.json().error.message);
      const mixed = await post("admin", w.classId, { moves: [{ to_class_id: id.east!, learner_ids: [w.learners[0]!, foreign.learners[0]!] }] });
      const unknownLearner = await post("admin", w.classId, { moves: [{ to_class_id: id.east!, learner_ids: [w.learners[0]!, randomUUID()] }] });
      expect(mixed.statusCode, mixed.body).toBe(409);
      expect(unknownLearner.statusCode).toBe(409);
      expect(mixed.json().error.message).toBe(unknownLearner.json().error.message);
      expect(await snapshot([...w.learners, ...foreign.learners])).toBe(before);
    });
  });

  describe("what is refused", () => {
    it("a class that is not in the school is 404, and an archived class has nothing to promote", async () => {
      expect((await post("admin", randomUUID(), { leavers: [randomUUID()] })).statusCode).toBe(404);
      const w = await roster(1);
      await q(`UPDATE class_memberships SET active = false, archived_at = now() WHERE class_id = $1`, [w.classId]);
      await q(`UPDATE classes SET active = false, archived_at = now() WHERE id = $1`, [w.classId]);
      expect((await post("admin", w.classId, { moves: [{ to_class_id: id.east!, learner_ids: w.learners }] })).statusCode).toBe(400);
    });

    it("a target that is not a later year (same year, earlier year, the class itself) or is archived is refused", async () => {
      const w = await roster(2);
      const before = await snapshot(w.learners);
      for (const to of [id.sameYear!, id.earlier!, w.classId, id.archived!]) {
        const res = await post("admin", w.classId, { moves: [{ to_class_id: to, learner_ids: w.learners }] });
        expect(res.statusCode, `${to}: ${res.body}`).toBe(400);
      }
      // one good group does not carry a bad one with it
      const mixed = await post("admin", w.classId, {
        moves: [{ to_class_id: id.east!, learner_ids: [w.learners[0]!] }, { to_class_id: id.sameYear!, learner_ids: [w.learners[1]!] }],
      });
      expect(mixed.statusCode).toBe(400);
      expect(await snapshot(w.learners)).toBe(before);
    });

    it("a learner who is not an active member of the class is refused, with one answer for every reason", async () => {
      const w = await roster(2);
      const other = await roster(1); // an active learner, but in another class
      // a learner archived while still holding an open membership in THIS class (data from before archiving ended memberships)
      const goneLearner = await learner(ids.tenantA);
      await place(ids.tenantA, goneLearner, w.classId);
      await q(`UPDATE learners SET active = false, archived_at = now() WHERE id = $1`, [goneLearner]);
      const gone = { learners: [goneLearner] };
      const ended = await roster(1);
      await q(`UPDATE class_memberships SET active = false, archived_at = now() WHERE learner_id = $1`, [ended.learners[0]!]);
      const before = await snapshot([...w.learners, ...other.learners, ...gone.learners, ...ended.learners]);
      const messages = new Set<string>();
      for (const bad of [other.learners[0]!, gone.learners[0]!, ended.learners[0]!, randomUUID()]) {
        const res = await post("admin", w.classId, { moves: [{ to_class_id: id.east!, learner_ids: [w.learners[0]!, bad] }] });
        expect(res.statusCode, res.body).toBe(409);
        messages.add(res.json().error.message);
        const asLeaver = await post("admin", w.classId, { leavers: [bad] });
        expect(asLeaver.statusCode).toBe(409);
        messages.add(asLeaver.json().error.message);
      }
      expect(messages.size).toBe(1);
      expect(await snapshot([...w.learners, ...other.learners, ...gone.learners, ...ended.learners])).toBe(before);
    });

    it("a learner who was already promoted cannot be promoted again from the same class", async () => {
      const w = await roster(2);
      const first = await post("admin", w.classId, { moves: [{ to_class_id: id.east!, learner_ids: [w.learners[0]!] }] });
      expect(first.statusCode, first.body).toBe(200);
      const after = await snapshot(w.learners);
      const again = await post("admin", w.classId, { moves: [{ to_class_id: id.west!, learner_ids: w.learners }] });
      expect(again.statusCode).toBe(409);
      expect(await snapshot(w.learners)).toBe(after);
      expect(await events(w.classId)).toHaveLength(1);
    });

    it("a learner who already has a class in the year they would move to is refused and nothing changes", async () => {
      const w = await roster(2);
      await place(ids.tenantA, w.learners[1]!, id.west!); // already placed in the next year
      const before = await snapshot(w.learners);
      const res = await post("admin", w.classId, { moves: [{ to_class_id: id.east!, learner_ids: w.learners }] });
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().error.message).toContain("1 of these learners already has a class");
      expect(await snapshot(w.learners)).toBe(before);
    });

    it("an empty class, an empty call and a learner named twice are refused", async () => {
      const empty = await roster(0);
      expect((await post("admin", empty.classId, {})).statusCode).toBe(400);
      expect((await post("admin", empty.classId, { moves: [], leavers: [] })).statusCode).toBe(400);
      expect((await post("admin", empty.classId, { leavers: [randomUUID()] })).statusCode).toBe(409);
      const w = await roster(2);
      const both = await post("admin", w.classId, { moves: [{ to_class_id: id.east!, learner_ids: [w.learners[0]!] }], leavers: [w.learners[0]!] });
      expect(both.statusCode).toBe(400);
      const twice = await post("admin", w.classId, { moves: [{ to_class_id: id.east!, learner_ids: [w.learners[0]!, w.learners[0]!.toUpperCase()] }] });
      expect(twice.statusCode).toBe(400);
      const twoGroups = await post("admin", w.classId, { moves: [{ to_class_id: id.east!, learner_ids: [w.learners[0]!] }, { to_class_id: id.east!, learner_ids: [w.learners[1]!] }] });
      expect(twoGroups.statusCode).toBe(400);
      expect((await open(w.learners[0]!))[0]!.class_id).toBe(w.classId);
    });

    it("more than 500 learners, more than 50 target classes, unknown fields and bad ids are refused", async () => {
      const w = await roster(1);
      const many = (k: number) => Array.from({ length: k }, () => randomUUID());
      expect((await post("admin", w.classId, { leavers: many(501) })).statusCode).toBe(400);
      expect((await post("admin", w.classId, { moves: [{ to_class_id: id.east!, learner_ids: many(501) }] })).statusCode).toBe(400);
      expect((await post("admin", w.classId, { moves: [{ to_class_id: id.east!, learner_ids: many(300) }], leavers: many(201) })).statusCode).toBe(400); // 501 together
      expect((await post("admin", w.classId, { moves: many(51).map((c) => ({ to_class_id: c, learner_ids: [randomUUID()] })) })).statusCode).toBe(400);
      expect((await post("admin", w.classId, { leavers: [w.learners[0]!], note: "x" })).statusCode).toBe(400);
      expect((await post("admin", w.classId, { leavers: ["not-an-id"] })).statusCode).toBe(400);
      expect((await post("admin", w.classId, { moves: [{ to_class_id: id.east!, learner_ids: [] }] })).statusCode).toBe(400);
      expect((await open(w.learners[0]!))[0]!.class_id).toBe(w.classId);
    });

    it("exactly 500 learners are accepted in one call", async () => {
      const w = await roster(0);
      n += 1;
      const target = await klass(ids.tenantA, id.y2A!, `Big ${n}`);
      const rows = await q(
        `INSERT INTO learners (tenant_id, admission_no, full_name, gender)
         SELECT $1, 'BIG-' || $2::text || '-' || g, 'Big pupil ' || g, 'male' FROM generate_series(1, 500) g RETURNING id`,
        [ids.tenantA, String(n)],
      );
      const all = rows.rows.map((r) => r.id as string);
      await q(`INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id) SELECT $1, x, $2, $3 FROM unnest($4::uuid[]) x`, [ids.tenantA, w.classId, id.y1A!, all]);
      const res = await post("admin", w.classId, { moves: [{ to_class_id: target, learner_ids: all.slice(0, 400) }], leavers: all.slice(400) });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().promotion).toMatchObject({ moved: 400, left: 100 });
      expect(Number((await q(`SELECT count(*) AS c FROM class_memberships WHERE class_id = $1 AND active`, [target])).rows[0].c)).toBe(400);
    }, 60_000);
  });

  describe("a good call", () => {
    it("moves some learners, takes others off the roll, and ends the old membership of both", async () => {
      const w = await roster(5);
      const [a, b, c, d, e] = w.learners as [string, string, string, string, string];
      const res = await post("admin", w.classId, { moves: [{ to_class_id: id.east!, learner_ids: [a, b] }, { to_class_id: id.west!, learner_ids: [c] }], leavers: [d] });
      expect(res.statusCode, res.body).toBe(200);
      const p = res.json().promotion;
      expect(p).toMatchObject({ class_id: w.classId, moved: 3, left: 1, destinations: [{ class_id: id.east!, count: 2 }, { class_id: id.west!, count: 1 }] });
      expect(p.promotion_id).toMatch(/^[0-9a-f-]{36}$/);
      for (const [l, to] of [[a, id.east!], [b, id.east!], [c, id.west!]] as const) {
        const ms = await memberships(l);
        expect(ms).toHaveLength(2);
        expect(ms[0]).toMatchObject({ class_id: w.classId, active: false });
        expect(ms[0].archived_at).not.toBeNull();
        expect(ms[1]).toMatchObject({ class_id: to, academic_year_id: id.y2A!, active: true, archived_at: null });
        expect((await learnerRow(l)).active).toBe(true);
      }
      // the leaver is off the roll and in no class; the learner not named has not moved
      expect(await open(d)).toHaveLength(0);
      expect(await learnerRow(d)).toMatchObject({ active: false });
      expect((await learnerRow(d)).archived_at).not.toBeNull();
      expect(await memberships(e)).toMatchObject([{ class_id: w.classId, active: true }]);
      // the same answer through the API's own read
      const list = await ctx.app.inject({ method: "GET", url: `/v1/tenants/${ids.tenantA}/class-memberships?classId=${id.east!}&active=true`, headers: { authorization: `Bearer ${tok.admin}`, "x-tenant-id": ids.tenantA } });
      expect((list.json().memberships as Json[]).map((m) => m.learner_id)).toEqual(expect.arrayContaining([a, b]));
    });

    it("a partial list moves only the learners named", async () => {
      const w = await roster(4);
      const res = await post("admin", w.classId, { moves: [{ to_class_id: id.east!, learner_ids: [w.learners[0]!, w.learners[1]!] }] });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().promotion).toMatchObject({ moved: 2, left: 0 });
      for (const l of w.learners.slice(2)) expect(await memberships(l)).toMatchObject([{ class_id: w.classId, active: true }]);
    });

    it("leavers only: archived, with every membership open ended, even one in another year", async () => {
      const w = await roster(2);
      const preplaced = await place(ids.tenantA, w.learners[0]!, id.west!); // an open membership next year
      expect(preplaced).toBeTruthy();
      const res = await post("admin", w.classId, { leavers: w.learners });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().promotion).toMatchObject({ moved: 0, left: 2, destinations: [] });
      for (const l of w.learners) {
        expect(await open(l)).toHaveLength(0);
        expect((await learnerRow(l)).active).toBe(false);
      }
    });

    it("leaves the class, the current year, the class teacher and teaching assignments as they were", async () => {
      const w = await roster(2);
      n += 1;
      const subject = await one(`INSERT INTO subjects (tenant_id, code, name) VALUES ($1, $2, 'Maths') RETURNING id`, [ids.tenantA, `PRS${n}`]);
      const staffId = await one(`INSERT INTO staff_members (tenant_id, full_name, classification) VALUES ($1, $2, 'teacher') RETURNING id`, [ids.tenantA, `Teacher ${n}`]);
      await q(`INSERT INTO teaching_assignments (tenant_id, staff_member_id, class_id, subject_id) VALUES ($1, $2, $3, $4)`, [ids.tenantA, staffId, w.classId, subject]);
      const res = await post("admin", w.classId, { moves: [{ to_class_id: id.east!, learner_ids: w.learners }] });
      expect(res.statusCode, res.body).toBe(200);
      expect((await q(`SELECT active FROM classes WHERE id = $1`, [w.classId])).rows[0].active).toBe(true);
      expect((await q(`SELECT count(*)::int AS c FROM teaching_assignments WHERE class_id = $1 AND active`, [w.classId])).rows[0].c).toBe(1);
      expect((await q(`SELECT id FROM academic_years WHERE tenant_id = $1 AND is_current`, [ids.tenantA])).rows[0].id).toBe(id.y1A!);
    });

    it("writes one audit event with counts and class ids only, never a learner's name or id", async () => {
      const w = await roster(3);
      const res = await post("admin", w.classId, { moves: [{ to_class_id: id.east!, learner_ids: [w.learners[0]!] }], leavers: [w.learners[1]!] });
      expect(res.statusCode, res.body).toBe(200);
      const ev = await events(w.classId);
      expect(ev).toHaveLength(1);
      expect(ev[0]!.actor_user_id).toBe(ids.adminA);
      expect(ev[0]!.detail).toEqual({
        promotionId: res.json().promotion.promotion_id,
        classId: w.classId,
        moved: 1,
        left: 1,
        destinations: [{ classId: id.east!, count: 1 }],
      });
      const text = JSON.stringify(ev[0]!.detail);
      for (const l of w.learners) expect(text).not.toContain(l);
      expect(text).not.toMatch(/Pupil/);
      // and no event of any kind names a learner of this call
      for (const l of w.learners) {
        const named = await q(`SELECT event_type FROM security_audit_events WHERE detail::text LIKE '%' || $1 || '%'`, [l]);
        expect(named.rows).toEqual([]);
      }
    });
  });

  describe("a retry with the same Idempotency-Key", () => {
    it("gives the first answer, flagged as a replay, and changes nothing a second time", async () => {
      const w = await roster(3);
      const key = `promo-${randomUUID()}`;
      const body = { moves: [{ to_class_id: id.east!, learner_ids: [w.learners[0]!, w.learners[1]!] }], leavers: [w.learners[2]!] };
      const first = await post("admin", w.classId, body, { key });
      expect(first.statusCode, first.body).toBe(200);
      expect(first.headers["idempotent-replayed"]).toBeUndefined();
      const after = await snapshot(w.learners);
      const again = await post("admin", w.classId, body, { key });
      expect(again.statusCode, again.body).toBe(200);
      expect(again.headers["idempotent-replayed"]).toBe("true");
      expect(again.json()).toEqual(first.json());
      expect(await snapshot(w.learners)).toBe(after);
      expect(await events(w.classId)).toHaveLength(1);
      // the same key with another body is not a retry
      const other = await post("admin", w.classId, { leavers: [w.learners[2]!] }, { key });
      expect(other.statusCode).toBe(422);
      // without a key the same call is a new call: the learners have moved, so it is refused
      expect((await post("admin", w.classId, body)).statusCode).toBe(409);
    });

    it("a replay is answered even when the ids are written in another case", async () => {
      const w = await roster(1);
      const key = `promo-${randomUUID()}`;
      const first = await post("admin", w.classId, { leavers: w.learners }, { key });
      const again = await post("admin", w.classId, { leavers: w.learners.map((l) => l.toUpperCase()) }, { key });
      expect(again.statusCode, again.body).toBe(200);
      expect(again.json()).toEqual(first.json());
    });
  });

  describe("a failure half-way", () => {
    it("rolls back the memberships already ended and added, and writes no audit event", async () => {
      const w = await roster(3);
      const before = await snapshot(w.learners);
      await q(`CREATE FUNCTION public.zz_promotion_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected failure'; END $$`);
      await q(`CREATE TRIGGER zz_promotion_fail_bu BEFORE UPDATE OF archived_at ON public.learners FOR EACH ROW WHEN (OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL) EXECUTE FUNCTION public.zz_promotion_fail()`);
      try {
        // the memberships are ended and the movers placed before the leaver is archived, so the failure comes last
        const res = await post("admin", w.classId, { moves: [{ to_class_id: id.east!, learner_ids: [w.learners[0]!, w.learners[1]!] }], leavers: [w.learners[2]!] });
        expect(res.statusCode, res.body).toBe(500);
      } finally {
        await q(`DROP TRIGGER zz_promotion_fail_bu ON public.learners`);
        await q(`DROP FUNCTION public.zz_promotion_fail()`);
      }
      expect(await snapshot(w.learners)).toBe(before);
      expect(await events(w.classId)).toHaveLength(0);
      // and the call works once the cause is gone
      const ok = await post("admin", w.classId, { moves: [{ to_class_id: id.east!, learner_ids: [w.learners[0]!, w.learners[1]!] }], leavers: [w.learners[2]!] });
      expect(ok.statusCode, ok.body).toBe(200);
    });
  });
});
