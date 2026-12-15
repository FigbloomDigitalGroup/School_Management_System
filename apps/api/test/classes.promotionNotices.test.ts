import { createHash, randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import {
  noticesSentFromResourceType,
  promotionFingerprintBody,
  promotionResourceType,
  type PromotionRequest,
} from "../src/modules/academics/promotion.js";
import { isRepeatMove, promotionNoticeText } from "../src/modules/academics/promotionNotices.js";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";
import { createTestApp, type FixtureIds } from "./support.js";

/**
 * Family notices on class promotion (docs/CLASS-PROMOTION.md, "Family notices"; migration 149): `notify_families` on
 * `POST /v1/tenants/{tenantId}/classes/{classId}/promotion`, through the real figbloom_app login. Negative first: who is NOT told (a
 * revoked or archived link, a suspended account, another family, another school, a learner who stayed), what the definer function
 * `class_promotion_notice_users` refuses when it is asked from any transaction that did not promote the learner, a call that does not ask
 * for notices, a retry, a failure half-way. Then the exact words, the recipients, and what the family reads through the real inbox.
 */

type Ctx = Awaited<ReturnType<typeof createTestApp>>;
type Json = any;
const PASSWORD = "correct-horse-battery";

describe("class promotion: notices to the family", () => {
  let ctx: Ctx;
  let ids: FixtureIds;
  const spec = loadSpec();
  const tok: Record<string, string> = {};
  const id: Record<string, string> = {};
  let n = 0;
  const A = () => ids.tenantA;

  const q = (sql: string, params: unknown[] = []) => ctx.pool.query(sql, params);
  const one = async (sql: string, params: unknown[]) => (await q(sql, params)).rows[0].id as string;
  const post = (who: string, classId: string, payload: unknown, key?: string) =>
    ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${A()}/classes/${classId}/promotion`,
      headers: { authorization: `Bearer ${tok[who]}`, "x-tenant-id": A(), ...(key ? { "idempotency-key": key } : {}) },
      payload: payload as never,
    });
  async function member(name: string, role: string, loginId: string, tenant: string): Promise<string> {
    const userId = randomUUID();
    await q(`INSERT INTO users (id, email, password_hash, full_name, status) SELECT $1, NULL, password_hash, $2, 'active' FROM users WHERE id = $3`, [userId, name, ids.adminA]);
    await q(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, $3, $4)`, [userId, tenant, role, loginId]);
    return userId;
  }
  async function login(tenantId: string, loginId: string): Promise<string> {
    const res = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/login-id", payload: { tenantId, loginId, password: PASSWORD } });
    expect(res.statusCode, res.body).toBe(200);
    return res.json().token as string;
  }
  const klass = (tenant: string, yearId: string, name: string, formLevel: number | null, teacherStaff: string | null = null) =>
    one(`INSERT INTO classes (tenant_id, academic_year_id, name, form_level, class_teacher_staff_id) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [tenant, yearId, name, formLevel, teacherStaff]);
  const learner = async (tenant: string, name: string, classId: string, yearId: string) => {
    n += 1;
    const l = await one(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`, [tenant, `PN-${n}-${randomUUID().slice(0, 6)}`, name]);
    await q(`INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id) VALUES ($1, $2, $3, $4)`, [tenant, l, classId, yearId]);
    return l;
  };
  /** A guardian of `learnerId` with a parent account, as the migrator makes one (the accept flow itself is covered elsewhere). */
  async function parentOf(tenant: string, learnerId: string, name: string): Promise<{ userId: string; guardianId: string; loginId: string; linkId: string }> {
    n += 1;
    const loginId = `PT-${7000 + n}`;
    const g = await one(`INSERT INTO guardians (tenant_id, full_name, phone) VALUES ($1, $2, '0712345678') RETURNING id`, [tenant, name]);
    const linkId = await one(`INSERT INTO guardian_links (tenant_id, guardian_id, learner_id, relationship, is_primary_payer) VALUES ($1, $2, $3, 'mother', true) RETURNING id`, [tenant, g, learnerId]);
    const userId = await member(name, "parent", loginId, tenant);
    const inv = await one(
      `INSERT INTO guardian_invitations (tenant_id, guardian_id, learner_id, contact_method, contact_value, token_hash, status, expires_at, accepted_at, accepted_by, contact_verification, closed_at)
       VALUES ($1, $2, $3, 'sms', '0712345678', $4, 'accepted', now() + interval '1 day', now(), $5, 'token_and_contact_echo', now()) RETURNING id`,
      [tenant, g, learnerId, createHash("sha256").update(randomBytes(16)).digest("hex"), userId],
    );
    await q(`INSERT INTO guardian_accounts (tenant_id, guardian_id, user_id, invitation_id) VALUES ($1, $2, $3, $4)`, [tenant, g, userId, inv]);
    return { userId, guardianId: g, loginId, linkId };
  }
  /** The learner's own login (what student_account_create makes), as the migrator. */
  async function studentOf(tenant: string, learnerId: string, name: string): Promise<{ userId: string; loginId: string }> {
    n += 1;
    const loginId = `ST-${8000 + n}`;
    const userId = await member(name, "student", loginId, tenant);
    await q(`INSERT INTO learner_accounts (tenant_id, learner_id, user_id) VALUES ($1, $2, $3)`, [tenant, learnerId, userId]);
    return { userId, loginId };
  }
  /** A fresh class of 2026 (form level 2) with the learners named. */
  async function source(label: string, names: string[], teacherStaff: string | null = null) {
    n += 1;
    const classId = await klass(A(), id.y1!, `Form 2 ${label}`, 2, teacherStaff);
    const learners: string[] = [];
    for (const nm of names) learners.push(await learner(A(), nm, classId, id.y1!));
    return { classId, name: `Form 2 ${label}`, learners };
  }
  const notices = async (userId: string) =>
    (await q(`SELECT subject, body, channels, published_at, author_id, audience, tenant_id FROM communications_announcements WHERE audience->>'user_id' = $1 ORDER BY created_at, id`, [userId])).rows as Json[];
  const announcementsBy = async (authorId: string, sinceMarker: string) =>
    (await q(`SELECT count(*)::int AS c FROM communications_announcements WHERE author_id = $1 AND audience->>'kind' = 'user' AND created_at >= $2::timestamptz`, [authorId, sinceMarker])).rows[0].c as number;
  const clock = async () => (await q(`SELECT clock_timestamp()::text AS t`)).rows[0].t as string;
  const events = async (classId: string) => (await q(`SELECT detail, actor_user_id FROM security_audit_events WHERE event_type = 'academics.class.promoted' AND detail->>'classId' = $1`, [classId])).rows as Json[];
  const snapshot = async (learners: string[]) =>
    JSON.stringify(await Promise.all(learners.map(async (l) => [
      (await q(`SELECT class_id, active, archived_at FROM class_memberships WHERE learner_id = $1 ORDER BY created_at, id`, [l])).rows,
      (await q(`SELECT active, archived_at, departure_reason FROM learners WHERE id = $1`, [l])).rows,
    ])));
  async function asApp<T>(tenant: string, user: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await ctx.runtimePool.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)`, [tenant, user]);
      return await fn(c);
    } finally {
      await c.query("ROLLBACK").catch(() => undefined);
      c.release();
    }
  }
  const askFn = async (c: pg.PoolClient, classId: string, learners: string[]) =>
    (await c.query(`SELECT learner_id, user_id FROM public.class_promotion_notice_users($1::uuid, $2::uuid[])`, [classId, learners])).rows as Json[];
  const conforms = (body: unknown) => {
    const schema = responseSchema(spec, "post", "/v1/tenants/{tenantId}/classes/{classId}/promotion", 200);
    expect(typeof schema, String(schema)).toBe("object");
    const errs = validate(spec, schema, body);
    expect(errs, errs.join("; ")).toEqual([]);
  };

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    const T = A();
    id.y1 = await one(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on, is_current) VALUES ($1, 'PN 2026', '2026-01-01', '2026-12-31', true) RETURNING id`, [T]);
    id.y2 = await one(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on, is_current) VALUES ($1, 'PN 2027', '2027-01-01', '2027-12-31', false) RETURNING id`, [T]);
    id.y1B = await one(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on, is_current) VALUES ($1, 'PN B 2026', '2026-01-01', '2026-12-31', true) RETURNING id`, [ids.tenantB]);
    id.up = await klass(T, id.y2!, "Form 3 North", 3);
    id.rep = await klass(T, id.y2!, "Form 2 North", 2);
    id.sameYear = await klass(T, id.y1!, "Same year class", 2);
    id.classB = await klass(ids.tenantB, id.y1B!, "Form 2 Bee", 2);
    id.ctUser = await member("Class Teacher", "teacher", "TC-0301", T);
    id.ctStaff = await one(`INSERT INTO staff_members (tenant_id, full_name, classification, user_id) VALUES ($1, 'Class Teacher', 'teacher', $2) RETURNING id`, [T, id.ctUser]);
    const admin = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/email", payload: { email: "admin-a@example.com", password: PASSWORD } });
    expect(admin.statusCode, admin.body).toBe(200);
    tok.admin = admin.json().token as string;
    tok.ct = await login(T, "TC-0301");
  }, 120_000);

  describe("what the migration function refuses (asked from the app role, in a transaction of its own)", () => {
    it("refuses a call with no school or no signed-in person", async () => {
      const w = await source("Fn0", ["Fn Zero"]);
      await expect(asApp("", ids.adminA, (c) => askFn(c, w.classId, w.learners))).rejects.toThrow(/authenticated school context/);
      await expect(asApp(A(), "", (c) => askFn(c, w.classId, w.learners))).rejects.toThrow(/authenticated school context/);
    });

    it("cannot be used to learn a learner's guardians: nothing it was not just told to promote answers", async () => {
      const w = await source("Fn1", ["Fn One", "Fn Two", "Fn Three"]);
      for (const l of w.learners) await parentOf(A(), l, `Parent of ${l.slice(0, 4)}`);
      // never promoted at all: the class's learners, asked about as the school's administrator
      expect(await asApp(A(), ids.adminA, (c) => askFn(c, w.classId, w.learners))).toEqual([]);
      // a learner and a class that are not this school's, an unknown id, no ids at all
      expect(await asApp(ids.tenantB, ids.adminA, (c) => askFn(c, w.classId, w.learners))).toEqual([]);
      expect(await asApp(A(), ids.adminA, (c) => askFn(c, randomUUID(), w.learners))).toEqual([]);
      expect(await asApp(A(), ids.adminA, (c) => askFn(c, w.classId, [randomUUID()]))).toEqual([]);
      expect(await asApp(A(), ids.adminA, (c) => askFn(c, w.classId, []))).toEqual([]);
      // too many at once
      const many = Array.from({ length: 501 }, () => randomUUID());
      await expect(asApp(A(), ids.adminA, (c) => askFn(c, w.classId, many))).rejects.toThrow(/at most 500/);
    });

    it("answers only for what THIS transaction promoted: the bound, case by case", async () => {
      const w = await source("Fn2", ["Bound One", "Bound Two", "Bound Three", "Bound Four", "Bound Five"]);
      const [stay, leaveReason, plainArchive, moveByOther, moveByActor] = w.learners as [string, string, string, string, string];
      for (const l of w.learners) await parentOf(A(), l, `Parent of ${l.slice(0, 4)}`);
      const end = (c: pg.PoolClient, ls: string[]) =>
        c.query(`UPDATE class_memberships SET active = false, archived_at = now(), updated_at = now() WHERE tenant_id = $1 AND class_id = $2 AND active = true AND learner_id = ANY($3::uuid[])`, [A(), w.classId, ls]);
      const archive = (c: pg.PoolClient, l: string, reason: string | null) =>
        c.query(`UPDATE learners SET active = false, archived_at = now(), updated_at = now(), departure_reason = $2 WHERE id = $1`, [l, reason]);
      const place = (c: pg.PoolClient, l: string, classId: string, by: string) =>
        c.query(`INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id, created_by) SELECT $1, $2, c.id, c.academic_year_id, $4 FROM classes c WHERE c.id = $3`, [A(), l, classId, by]);

      // the positive controls first: a departure with a reason, and a move by the caller into a later year
      expect(
        await asApp(A(), ids.adminA, async (c) => {
          await end(c, [leaveReason]);
          await archive(c, leaveReason, "left");
          return (await askFn(c, w.classId, [leaveReason])).map((r) => r.learner_id);
        }),
      ).toEqual([leaveReason]);
      expect(
        await asApp(A(), ids.adminA, async (c) => {
          await end(c, [moveByActor]);
          await place(c, moveByActor, id.up!, ids.adminA);
          return (await askFn(c, w.classId, [moveByActor])).map((r) => r.learner_id);
        }),
      ).toEqual([moveByActor]);

      // and now what looks similar but is not a promotion by this transaction
      const refused = async (fn: (c: pg.PoolClient) => Promise<void>, ask: string[]) =>
        expect(await asApp(A(), ids.adminA, async (c) => { await fn(c); return askFn(c, w.classId, ask); })).toEqual([]);
      await refused(async () => undefined, [stay]); // nobody touched
      await refused(async (c) => { await end(c, [plainArchive]); await archive(c, plainArchive, null); }, [plainArchive]); // an ordinary archive records no reason
      await refused(async (c) => { await end(c, [stay]); }, [stay]); // membership ended, but not moved and not off the roll
      await refused(async (c) => { await end(c, [moveByOther]); await place(c, moveByOther, id.up!, ids.teacherA); }, [moveByOther]); // placed by someone else
      await refused(async (c) => { await end(c, [moveByOther]); await place(c, moveByOther, id.sameYear!, ids.adminA); }, [moveByOther]); // not a later year
      await refused(async (c) => { await archive(c, stay, "graduated"); }, [stay]); // archived with a reason, but never in this class's roll change
      await refused(async (c) => { await place(c, moveByOther, id.up!, ids.adminA); }, [moveByOther]); // placed, but its membership here was not ended (the unique index may refuse: then nothing was asked)
    });

    it("answers nothing, from another transaction, about learners a real promotion has already committed", async () => {
      const w = await source("Fn3", ["Done One", "Done Two"]);
      for (const l of w.learners) await parentOf(A(), l, `Parent of ${l.slice(0, 4)}`);
      const res = await post("admin", w.classId, { moves: [{ to_class_id: id.up!, learner_ids: [w.learners[0]!] }], graduates: [w.learners[1]!], notify_families: true });
      expect(res.statusCode, res.body).toBe(200);
      expect(await asApp(A(), ids.adminA, (c) => askFn(c, w.classId, w.learners))).toEqual([]);
    });
  });

  describe("a call that does not ask for notices behaves exactly as before", () => {
    it("tells nobody, answers no `notices`, audits no `notices`, whether `notify_families` is absent or false", async () => {
      const w = await source("Off", ["Off One", "Off Two", "Off Three"]);
      const p = await parentOf(A(), w.learners[0]!, "Parent Off");
      const s = await studentOf(A(), w.learners[1]!, "Student Off");
      const since = await clock();
      const absent = await post("admin", w.classId, { moves: [{ to_class_id: id.up!, learner_ids: [w.learners[0]!] }], leavers: [w.learners[1]!] });
      expect(absent.statusCode, absent.body).toBe(200);
      expect(Object.keys(absent.json().promotion).sort()).toEqual(["class_id", "departures", "destinations", "left", "moved", "promotion_id"]);
      const falsy = await post("admin", w.classId, { moves: [{ to_class_id: id.up!, learner_ids: [w.learners[2]!] }], notify_families: false });
      expect(falsy.statusCode, falsy.body).toBe(200);
      expect(falsy.json().promotion).not.toHaveProperty("notices");
      expect(await notices(p.userId)).toEqual([]);
      expect(await notices(s.userId)).toEqual([]);
      expect(await announcementsBy(ids.adminA, since)).toBe(0);
      for (const e of await events(w.classId)) expect(e.detail).not.toHaveProperty("notices");
    });

    it("keeps the fingerprint an old-shape body always had", () => {
      const moves = [{ to_class_id: "11111111-1111-4111-8111-111111111111", learner_ids: ["22222222-2222-4222-8222-222222222222"] }];
      const base: PromotionRequest = { moves, leavers: [], graduates: [] };
      expect(promotionFingerprintBody(base)).toEqual({ moves, leavers: [] });
      expect(promotionFingerprintBody({ ...base, notify_families: false })).toEqual({ moves, leavers: [] });
      expect(promotionFingerprintBody({ ...base, graduates: ["x"] })).toEqual({ moves, leavers: [], graduates: ["x"] });
      expect(promotionFingerprintBody({ ...base, notify_families: true })).toEqual({ moves, leavers: [], notify_families: true });
    });

    it("answers the same key with and without `notify_families: false` as one request, and the key with `true` as another (422)", async () => {
      const w = await source("Key", ["Key One", "Key Two"]);
      await parentOf(A(), w.learners[0]!, "Parent Key");
      const key = `pn-key-${randomUUID()}`;
      const body = { moves: [{ to_class_id: id.up!, learner_ids: [w.learners[0]!] }] };
      expect((await post("admin", w.classId, body, key)).statusCode).toBe(200);
      const again = await post("admin", w.classId, { ...body, notify_families: false }, key);
      expect(again.statusCode, again.body).toBe(200);
      expect(again.headers["idempotent-replayed"]).toBe("true");
      const changed = await post("admin", w.classId, { ...body, notify_families: true }, key);
      expect(changed.statusCode, changed.body).toBe(422);
    });
  });

  describe("who is told, and who is not", () => {
    it("tells every live guardian account and the learner's own login, and nobody else", async () => {
      const w = await source("Recip", ["Rita One", "Rita Two", "Rita Three", "Rita Four", "Rita Five", "Rita Six", "Rita Seven"]);
      const [r1, r2, r3, r4, r5, stay, elsewhere] = w.learners as [string, string, string, string, string, string, string];
      // R1: two live guardian accounts and a live learner login: three people
      const p1a = await parentOf(A(), r1, "Parent 1a");
      const p1b = await parentOf(A(), r1, "Parent 1b");
      const s1 = await studentOf(A(), r1, "Student 1");
      // R2: one live guardian, and four who must not be told
      const live = await parentOf(A(), r2, "Parent live");
      const revoked = await parentOf(A(), r2, "Parent revoked");
      await q(`UPDATE guardian_accounts SET revoked_at = now(), revoke_reason = 'test' WHERE user_id = $1`, [revoked.userId]);
      const suspended = await parentOf(A(), r2, "Parent suspended");
      await q(`UPDATE users SET status = 'disabled' WHERE id = $1`, [suspended.userId]);
      const archivedGuardian = await parentOf(A(), r2, "Parent archived guardian");
      await q(`UPDATE guardians SET active = false, archived_at = now() WHERE id = $1`, [archivedGuardian.guardianId]);
      const droppedLink = await parentOf(A(), r2, "Parent dropped link");
      await q(`UPDATE guardian_links SET archived_at = now() WHERE id = $1`, [droppedLink.linkId]);
      const noMembership = await parentOf(A(), r2, "Parent no membership");
      await q(`UPDATE school_memberships SET archived_at = now() WHERE user_id = $1`, [noMembership.userId]);
      // R3, R4, R5: only a learner login that is revoked, suspended, or has no live membership
      const s3 = await studentOf(A(), r3, "Student revoked");
      await q(`UPDATE learner_accounts SET revoked_at = now(), revoke_reason = 'test' WHERE user_id = $1`, [s3.userId]);
      const s4 = await studentOf(A(), r4, "Student suspended");
      await q(`UPDATE users SET status = 'disabled' WHERE id = $1`, [s4.userId]);
      const s5 = await studentOf(A(), r5, "Student no membership");
      await q(`UPDATE school_memberships SET archived_at = now() WHERE user_id = $1`, [s5.userId]);
      // the guardian of a learner who stays in the class, the guardian of a learner of another class, a guardian of another school
      const pStay = await parentOf(A(), stay, "Parent of the one who stays");
      const otherClass = await klass(A(), id.y1!, "Form 2 Elsewhere", 2);
      const other = await learner(A(), "Elsewhere Learner", otherClass, id.y1!);
      await q(`UPDATE class_memberships SET class_id = $2 WHERE learner_id = $1`, [elsewhere, otherClass]);
      const pElsewhere = await parentOf(A(), elsewhere, "Parent elsewhere");
      const pOther = await parentOf(A(), other, "Parent of another learner");
      const bLearner = await learner(ids.tenantB, "Bee Learner", id.classB!, id.y1B!);
      const pB = await parentOf(ids.tenantB, bLearner, "Parent Bee");

      const since = await clock();
      const res = await post("admin", w.classId, {
        moves: [{ to_class_id: id.up!, learner_ids: [r1, r2, r3, r4, r5] }],
        notify_families: true,
      });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().promotion.notices).toEqual({ sent: 4 });
      conforms(res.json());

      for (const who of [p1a, p1b, s1, live]) {
        const got = await notices(who.userId);
        expect(got, who.userId).toHaveLength(1);
        expect(got[0]).toMatchObject({ channels: ["in_app"], author_id: ids.adminA, tenant_id: A(), audience: { kind: "user", user_id: who.userId } });
        expect(got[0].published_at).not.toBeNull();
      }
      for (const who of [revoked, suspended, archivedGuardian, droppedLink, noMembership, s3, s4, s5, pStay, pElsewhere, pOther, pB]) {
        expect(await notices(who.userId), who.userId).toEqual([]);
      }
      expect(await announcementsBy(ids.adminA, since)).toBe(4);
    });

    it("tells a learner who left, or graduated, and a repeater's family, in the exact Supabase words", async () => {
      const w = await source("Words", ["Wanjiku Kamau", "Baraka Otieno", "Cynthia Mutua", "David Njoroge", "Esther Wafula"]);
      const [promoted, repeating, graduate, leaver, silent] = w.learners as [string, string, string, string, string];
      const pPromoted = await parentOf(A(), promoted, "Parent promoted");
      const pRepeating = await parentOf(A(), repeating, "Parent repeating");
      const pGraduate = await parentOf(A(), graduate, "Parent graduate");
      const pLeaver = await parentOf(A(), leaver, "Parent leaver");
      const sLeaver = await studentOf(A(), leaver, "Student leaver");
      const pSilent = await parentOf(A(), silent, "Parent silent");
      const res = await post("admin", w.classId, {
        moves: [
          { to_class_id: id.up!, learner_ids: [promoted] },
          { to_class_id: id.rep!, learner_ids: [repeating] },
        ],
        graduates: [graduate],
        leavers: [leaver],
        notify_families: true,
      });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().promotion.notices).toEqual({ sent: 5 });
      const text = async (userId: string) => (await notices(userId)).map((r) => [r.subject, r.body]);
      const X = w.name;
      expect(await text(pPromoted.userId)).toEqual([[
        "Congratulations, Wanjiku Kamau!",
        `Wanjiku Kamau has been promoted from ${X} to Form 3 North. Well done this year!`,
      ]]);
      expect(await text(pRepeating.userId)).toEqual([[
        `Baraka Otieno will repeat ${X}`,
        `Baraka Otieno will repeat ${X} next term rather than moving up. Reach out to the school office if you'd like to talk it through.`,
      ]]);
      expect(await text(pGraduate.userId)).toEqual([[
        "Congratulations, Cynthia Mutua!",
        `Cynthia Mutua has completed ${X} and graduated. Congratulations on this milestone!`,
      ]]);
      const left = [`David Njoroge has left ${X}`, "David Njoroge is no longer enrolled at the school as of this term's promotion round."];
      expect(await text(pLeaver.userId)).toEqual([left]);
      expect(await text(sLeaver.userId)).toEqual([left]);
      expect(await notices(pSilent.userId)).toEqual([]); // not named: stays in the class, nothing said
      // the departed learners are off the roll when they are told
      expect((await q(`SELECT active, departure_reason FROM learners WHERE id = $1`, [leaver])).rows[0]).toMatchObject({ active: false, departure_reason: "left" });
      expect((await q(`SELECT active, departure_reason FROM learners WHERE id = $1`, [graduate])).rows[0]).toMatchObject({ active: false, departure_reason: "graduated" });
    });

    it("answers 0 and writes nothing when nobody the learners named can be reached", async () => {
      const w = await source("Nobody", ["No Contact"]);
      const since = await clock();
      const res = await post("admin", w.classId, { moves: [{ to_class_id: id.up!, learner_ids: w.learners }], notify_families: true });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().promotion.notices).toEqual({ sent: 0 });
      expect(await announcementsBy(ids.adminA, since)).toBe(0);
    });
  });

  describe("what the family reads", () => {
    it("a parent and a learner read the notice in their own inbox, and another family does not", async () => {
      const w = await source("Inbox", ["Inbox Child", "Other Child"]);
      const p = await parentOf(A(), w.learners[0]!, "Parent Inbox");
      const s = await studentOf(A(), w.learners[0]!, "Student Inbox");
      const pOther = await parentOf(A(), w.learners[1]!, "Parent Other Child");
      tok.pInbox = await login(A(), p.loginId);
      tok.sInbox = await login(A(), s.loginId);
      tok.pOther = await login(A(), pOther.loginId);
      const res = await post("admin", w.classId, { moves: [{ to_class_id: id.up!, learner_ids: [w.learners[0]!] }], notify_families: true });
      expect(res.statusCode, res.body).toBe(200);
      const inbox = async (who: string) => {
        const r = await ctx.app.inject({ method: "GET", url: `/v1/tenants/${A()}/communications/announcements/inbox`, headers: { authorization: `Bearer ${tok[who]}`, "x-tenant-id": A() } });
        expect(r.statusCode, r.body).toBe(200);
        return (r.json().announcements as Json[]).map((a) => a.subject as string);
      };
      expect(await inbox("pInbox")).toContain("Congratulations, Inbox Child!");
      expect(await inbox("sInbox")).toContain("Congratulations, Inbox Child!");
      expect(await inbox("pOther")).not.toContain("Congratulations, Inbox Child!");
    });
  });

  describe("a retry and a failure", () => {
    it("a retry with the same Idempotency-Key answers the same count and tells nobody twice", async () => {
      const w = await source("Retry", ["Retry One", "Retry Two"]);
      const p = await parentOf(A(), w.learners[0]!, "Parent Retry");
      await studentOf(A(), w.learners[1]!, "Student Retry");
      const key = `pn-retry-${randomUUID()}`;
      const body = { moves: [{ to_class_id: id.up!, learner_ids: [w.learners[0]!] }], graduates: [w.learners[1]!], notify_families: true };
      const first = await post("admin", w.classId, body, key);
      expect(first.statusCode, first.body).toBe(200);
      expect(first.json().promotion.notices).toEqual({ sent: 2 });
      const before = (await q(`SELECT count(*)::int AS c FROM communications_announcements`)).rows[0].c as number;
      const again = await post("admin", w.classId, body, key);
      expect(again.statusCode, again.body).toBe(200);
      expect(again.headers["idempotent-replayed"]).toBe("true");
      expect(again.json()).toEqual(first.json());
      expect((await q(`SELECT count(*)::int AS c FROM communications_announcements`)).rows[0].c).toBe(before);
      expect(await notices(p.userId)).toHaveLength(1);
      // the same key without the flag is another request
      const plain = await post("admin", w.classId, { moves: body.moves, graduates: body.graduates }, key);
      expect(plain.statusCode, plain.body).toBe(422);
      // and a retry without a key is refused because the learners have moved: it tells nobody
      const keyless = await post("admin", w.classId, body);
      expect(keyless.statusCode, keyless.body).toBe(409);
      expect((await q(`SELECT count(*)::int AS c FROM communications_announcements`)).rows[0].c).toBe(before);
    });

    it("a notice that cannot be written rolls the whole promotion back, and the retry works", async () => {
      const w = await source("Fail", ["Zed Failing"]);
      const p = await parentOf(A(), w.learners[0]!, "Parent Zed");
      const before = await snapshot(w.learners);
      const key = `pn-fail-${randomUUID()}`;
      const body = { moves: [{ to_class_id: id.up!, learner_ids: w.learners }], notify_families: true };
      await q(`CREATE FUNCTION public.zz_notice_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected notice failure'; END $$`);
      await q(`CREATE TRIGGER zz_notice_fail_bi BEFORE INSERT ON public.communications_announcements FOR EACH ROW WHEN (NEW.subject LIKE 'Congratulations, Zed Failing%') EXECUTE FUNCTION public.zz_notice_fail()`);
      try {
        const res = await post("admin", w.classId, body, key);
        expect(res.statusCode, res.body).toBe(500);
      } finally {
        await q(`DROP TRIGGER zz_notice_fail_bi ON public.communications_announcements`);
        await q(`DROP FUNCTION public.zz_notice_fail()`);
      }
      expect(await snapshot(w.learners)).toBe(before);
      expect(await events(w.classId)).toHaveLength(0);
      expect(await notices(p.userId)).toEqual([]);
      const ok = await post("admin", w.classId, body, key); // the key was not consumed either
      expect(ok.statusCode, ok.body).toBe(200);
      expect(ok.json().promotion.notices).toEqual({ sent: 1 });
      expect(ok.headers["idempotent-replayed"]).toBeUndefined();
    });
  });

  describe("the class teacher", () => {
    it("tells the families of the learners they move, and may not widen what they may do", async () => {
      const w = await source("Led", ["Led One", "Led Two"], id.ctStaff!);
      const p1 = await parentOf(A(), w.learners[0]!, "Parent Led One");
      const p2 = await parentOf(A(), w.learners[1]!, "Parent Led Two");
      // naming a leaver is still refused (they do not hold the People right), and nothing is sent or changed
      const before = await snapshot(w.learners);
      const refused = await post("ct", w.classId, { moves: [{ to_class_id: id.up!, learner_ids: [w.learners[0]!] }], leavers: [w.learners[1]!], notify_families: true });
      expect(refused.statusCode, refused.body).toBe(403);
      expect(await snapshot(w.learners)).toBe(before);
      expect(await notices(p1.userId)).toEqual([]);
      const res = await post("ct", w.classId, { moves: [{ to_class_id: id.up!, learner_ids: [w.learners[0]!] }], notify_families: true });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().promotion.notices).toEqual({ sent: 1 });
      expect((await notices(p1.userId))[0]).toMatchObject({ author_id: id.ctUser });
      expect(await notices(p2.userId)).toEqual([]); // stayed in the class
    });

    it("a teacher who does not lead the class cannot get notices sent by asking", async () => {
      const w = await source("Foreign", ["Foreign One"]);
      const p = await parentOf(A(), w.learners[0]!, "Parent Foreign");
      const res = await post("ct", w.classId, { moves: [{ to_class_id: id.up!, learner_ids: w.learners }], notify_families: true });
      expect(res.statusCode, res.body).toBe(403);
      expect(await notices(p.userId)).toEqual([]);
    });
  });

  describe("what is counted and what is never written down", () => {
    it("the answer and the audit event carry the same counts, and no person", async () => {
      const w = await source("Audit", ["Audit Alpha", "Audit Beta", "Audit Gamma", "Audit Delta"]);
      const [a, b, c, d] = w.learners as [string, string, string, string];
      const pa = await parentOf(A(), a, "Parent Audit A");
      const pb = await parentOf(A(), b, "Parent Audit B");
      const pc = await parentOf(A(), c, "Parent Audit C");
      const sd = await studentOf(A(), d, "Student Audit D");
      const res = await post("admin", w.classId, {
        moves: [{ to_class_id: id.up!, learner_ids: [a] }, { to_class_id: id.rep!, learner_ids: [b] }],
        graduates: [c],
        leavers: [d],
        notify_families: true,
      });
      expect(res.statusCode, res.body).toBe(200);
      const body = res.json();
      expect(body.promotion.notices).toEqual({ sent: 4 });
      const ev = await events(w.classId);
      expect(ev).toHaveLength(1);
      expect(ev[0]!.detail.notices).toEqual({ sent: 4, promoted: 1, repeat: 1, graduated: 1, left: 1 });
      const everything = JSON.stringify([body, ev[0]!.detail]);
      for (const secret of [pa.userId, pb.userId, pc.userId, sd.userId, a, b, c, d, "Audit Alpha", "Audit Beta", "Parent Audit"]) {
        expect(everything.includes(secret), secret).toBe(false);
      }
    });
  });

  describe("the words and the repeat rule, as plain functions", () => {
    it("writes the four notices exactly", () => {
      expect(promotionNoticeText("repeat", "Ann Lee", "Form 2 East", "Form 2 West")).toEqual({
        subject: "Ann Lee will repeat Form 2 East",
        body: "Ann Lee will repeat Form 2 East next term rather than moving up. Reach out to the school office if you'd like to talk it through.",
      });
      expect(promotionNoticeText("left", "Ann Lee", "Form 2 East", "")).toEqual({
        subject: "Ann Lee has left Form 2 East",
        body: "Ann Lee is no longer enrolled at the school as of this term's promotion round.",
      });
      expect(promotionNoticeText("graduated", "Ann Lee", "Form 4 East", "")).toEqual({
        subject: "Congratulations, Ann Lee!",
        body: "Ann Lee has completed Form 4 East and graduated. Congratulations on this milestone!",
      });
      expect(promotionNoticeText("promoted", "Ann Lee", "Form 2 East", "Form 3 East")).toEqual({
        subject: "Congratulations, Ann Lee!",
        body: "Ann Lee has been promoted from Form 2 East to Form 3 East. Well done this year!",
      });
    });

    it("reads a repeat from the two classes: the same form level, or, with none, the same level and name", () => {
      const c = (name: string, form_level: number | null, education_level: string | null = null) => ({ name, form_level, education_level });
      expect(isRepeatMove(c("Form 2 East", 2), c("Form 2 West", 2))).toBe(true);
      expect(isRepeatMove(c("Form 2 East", 2), c("Form 3 East", 3))).toBe(false);
      expect(isRepeatMove(c("Baby", null, "pre_primary"), c(" baby ", null, "pre_primary"))).toBe(true);
      expect(isRepeatMove(c("Baby", null, "pre_primary"), c("Nursery", null, "pre_primary"))).toBe(false);
      expect(isRepeatMove(c("Baby", null, "pre_primary"), c("Baby", null, "primary"))).toBe(false);
      expect(isRepeatMove(c("Form 2 East", 2), c("Form 2 East", null))).toBe(true); // one side has no form level: the names decide
      // form levels repeat across levels: PP1 and Grade 1 are both 1, so moving from one to the other is not a repeat
      expect(isRepeatMove(c("PP1 Red", 1, "pre_primary"), c("Grade 1 Red", 1, "primary"))).toBe(false);
      expect(isRepeatMove(c("Grade 4 A", 4, "primary"), c("Grade 4 B", 4, "primary"))).toBe(true);
    });

    it("treats Playgroup as a level of its own: Playgroup to PP1 is a move up, Playgroup to Playgroup is a repeat", () => {
      const c = (name: string, form_level: number | null, education_level: string | null = null) => ({ name, form_level, education_level });
      // both are year 1, so only the level tells them apart
      expect(isRepeatMove(c("Playgroup Red", 1, "playgroup"), c("PP1 Red", 1, "pre_primary"))).toBe(false);
      expect(isRepeatMove(c("Playgroup Red", 1, "playgroup"), c("Playgroup Blue", 1, "playgroup"))).toBe(true);
      // with no year on either side, the level and the name decide
      expect(isRepeatMove(c("Little Ones", null, "playgroup"), c(" little  ones ", null, "playgroup"))).toBe(true);
      expect(isRepeatMove(c("Little Ones", null, "playgroup"), c("Little Ones", null, "pre_primary"))).toBe(false);
    });

    it("keeps the count with the key, so a replay can answer it", () => {
      expect(promotionResourceType(undefined)).toBe("class_promotion");
      expect(noticesSentFromResourceType(promotionResourceType(12))).toBe(12);
      expect(noticesSentFromResourceType("class_promotion")).toBeUndefined();
      expect(noticesSentFromResourceType("class_promotion:notices=1; DROP")).toBeUndefined();
    });
  });
});
