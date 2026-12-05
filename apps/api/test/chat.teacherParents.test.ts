import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";
import { createTestApp, type FixtureIds } from "./support.js";

/**
 * A teacher starts a chat with a parent (owner decision of 4 Dec 2026, docs/CHAT-CONTACTS.md): `GET /me/teaching/chat-parents`,
 * the parents `may_talk` allows a teacher to talk with, by the definer function `teacher_chat_parents()` (migration 147).
 * Negative first: every family that must NOT appear, then the exact list; every caller who must not read it; paging; and
 * the equivalence with `may_talk` itself, shown through the real chat routes (the list holds exactly the people a chat can be
 * started with, in both directions, and the parent really receives the first message).
 */

type Ctx = Awaited<ReturnType<typeof createTestApp>>;
const PASSWORD = "correct-horse-battery";

describe("teacher chat parents", () => {
  let ctx: Ctx;
  let ids: FixtureIds;
  const spec = loadSpec();
  const tok: Record<string, string> = {};
  const id: Record<string, string> = {};
  /** Every parent account made here, by name, with the login to sign in as them. */
  const parents = new Map<string, { userId: string; loginId: string; tenant: string }>();

  const q = (sql: string, params: unknown[] = []) => ctx.pool.query(sql, params);
  const one = async (sql: string, params: unknown[]) => (await q(sql, params)).rows[0].id as string;
  const call = (method: "GET" | "POST", who: string, path: string, opts: { tenant?: string; payload?: unknown } = {}) => {
    const tenant = opts.tenant ?? ids.tenantA;
    return ctx.app.inject({
      method,
      url: `/v1/tenants/${tenant}${path}`,
      headers: { authorization: `Bearer ${tok[who]}`, "x-tenant-id": tenant },
      ...(opts.payload === undefined ? {} : { payload: opts.payload as Record<string, unknown> }),
    });
  };
  const list = async (who: string, query = "", tenant?: string) => {
    const res = await call("GET", who, `/me/teaching/chat-parents${query}`, { tenant });
    expect(res.statusCode, `${who} ${res.body}`).toBe(200);
    return res.json() as { parents: Array<{ user_id: string; full_name: string; role: string; reason: string }>; page: { next_cursor: string | null; limit: number } };
  };
  const names = async (who: string, tenant?: string) => (await list(who, "?limit=200", tenant)).parents.map((p) => p.full_name);

  async function member(name: string, role: string, loginId: string, tenant: string, status = "active"): Promise<string> {
    const userId = randomUUID();
    await q(`INSERT INTO users (id, email, password_hash, full_name, status) SELECT $1, NULL, password_hash, $2, $4 FROM users WHERE id = $3`, [userId, name, ids.adminA, status]);
    await q(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, $3, $4)`, [userId, tenant, role, loginId]);
    return userId;
  }
  async function login(tenantId: string, loginId: string): Promise<string> {
    const res = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/login-id", payload: { tenantId, loginId, password: PASSWORD } });
    expect(res.statusCode, res.body).toBe(200);
    return res.json().token as string;
  }
  const staff = (tenant: string, name: string, userId: string | null) =>
    one(`INSERT INTO staff_members (tenant_id, full_name, classification, user_id) VALUES ($1, $2, 'teacher', $3) RETURNING id`, [tenant, name, userId]);
  const klass = (tenant: string, year: string, name: string, classTeacher: string | null = null) =>
    one(`INSERT INTO classes (tenant_id, academic_year_id, name, class_teacher_staff_id) VALUES ($1, $2, $3, $4) RETURNING id`, [tenant, year, name, classTeacher]);
  const assign = (tenant: string, staffId: string, classId: string, subjectId: string) =>
    one(`INSERT INTO teaching_assignments (tenant_id, staff_member_id, class_id, subject_id) VALUES ($1, $2, $3, $4) RETURNING id`, [tenant, staffId, classId, subjectId]);
  async function learnerIn(tenant: string, classId: string, year: string, name: string): Promise<string> {
    const learnerId = await one(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`, [
      tenant,
      `TP-${randomUUID().slice(0, 8)}`,
      name,
    ]);
    await q(`INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id) VALUES ($1, $2, $3, $4)`, [tenant, learnerId, classId, year]);
    return learnerId;
  }
  /** A parent with a login (guardian record, live link to each child, a parent membership and a live account link). */
  async function family(
    tenant: string,
    name: string,
    children: Array<{ learner: string }>,
  ): Promise<{ guardian: string; userId: string; loginId: string; account: string }> {
    const guardian = await one(`INSERT INTO guardians (tenant_id, full_name, email, phone) VALUES ($1, $2, $3, '0712345678') RETURNING id`, [
      tenant,
      name,
      `${randomUUID().slice(0, 8)}@example.test`,
    ]);
    for (const c of children) {
      await q(`INSERT INTO guardian_links (tenant_id, guardian_id, learner_id, relationship) VALUES ($1, $2, $3, 'mother')`, [tenant, guardian, c.learner]);
    }
    const loginId = `PT-${String(2000 + parents.size)}`;
    const userId = await member(name, "parent", loginId, tenant);
    const inv = await one(
      `INSERT INTO guardian_invitations (tenant_id, guardian_id, learner_id, contact_method, contact_value, token_hash, status, expires_at,
                                         accepted_at, accepted_by, contact_verification, closed_at)
       VALUES ($1, $2, $3, 'sms', '0712345678', $4, 'accepted', now() + interval '1 day', now(), $5, 'token_and_contact_echo', now()) RETURNING id`,
      [tenant, guardian, children[0]!.learner, createHash("sha256").update(randomBytes(16)).digest("hex"), userId],
    );
    const account = await one(`INSERT INTO guardian_accounts (tenant_id, guardian_id, user_id, invitation_id) VALUES ($1, $2, $3, $4) RETURNING id`, [tenant, guardian, userId, inv]);
    parents.set(name, { userId, loginId, tenant });
    return { guardian, userId, loginId, account };
  }

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    const A = ids.tenantA;
    const B = ids.tenantB;

    id.teacher2 = await member("Teacher Two", "teacher", "TC-0002", A);
    id.teacher3 = await member("Teacher Three", "teacher", "TC-0003", A);
    id.teacher4 = await member("Teacher Four", "teacher", "TC-0004", A);
    id.office = await member("Office Staff", "staff", "SF-0001", A);
    id.driver = await member("Driver One", "driver", "DR-0001", A);
    id.student = await member("Student One", "student", "ST-0001", A);

    id.y26 = await one(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on, is_current) VALUES ($1, 'TP 2026', '2026-01-01', '2026-12-31', true) RETURNING id`, [A]);
    id.y25 = await one(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, 'TP 2025', '2025-01-01', '2025-12-31') RETURNING id`, [A]);
    id.maths = await one(`INSERT INTO subjects (tenant_id, code, name) VALUES ($1, 'TPM', 'TP Maths') RETURNING id`, [A]);

    id.sA = await staff(A, "Teacher A", ids.teacherA);
    id.s2 = await staff(A, "Teacher Two", id.teacher2);
    await staff(A, "Teacher Three", id.teacher3); // linked, teaches nothing
    id.sOffice = await staff(A, "Office Staff", id.office); // a staff-role member who is a class teacher: may_talk gives them no parents
    await staff(A, "Teacher Four record", null); // Teacher Four's record was never linked

    id.X = await klass(A, id.y26, "Form 1 East"); // Teacher A: Maths assignment
    id.Z = await klass(A, id.y26, "Form 2 West", id.sA); // Teacher A: class teacher
    id.Y = await klass(A, id.y26, "Form 3 North", id.s2); // Teacher Two: class teacher
    id.ARCH = await klass(A, id.y26, "Form 4 Archived", id.sA);
    id.OLD = await klass(A, id.y25, "Form 1 Last Year", id.sA);
    id.ENDED = await klass(A, id.y26, "Form 5 Ended");
    id.O = await klass(A, id.y26, "Office Class", id.sOffice);
    await assign(A, id.sA, id.X, id.maths);
    id.endedAssignment = await assign(A, id.sA, id.ENDED, id.maths);

    // Families that must appear for Teacher A, and who else sees them.
    const amina = await learnerIn(A, id.X, id.y26, "Amina Ochieng");
    await family(A, "Grace Ochieng", [{ learner: amina }]);
    const brian = await learnerIn(A, id.X, id.y26, "Brian Mwangi");
    const cara = await learnerIn(A, id.Z, id.y26, "Cara Mwangi");
    await family(A, "Peter Mwangi", [{ learner: brian }, { learner: cara }]);
    const dan = await learnerIn(A, id.Y, id.y26, "Dan Kamau");
    await family(A, "Joyce Kamau", [{ learner: dan }]); // Teacher Two's only
    const eli = await learnerIn(A, id.X, id.y26, "Eli Njoroge");
    const faith = await learnerIn(A, id.Y, id.y26, "Faith Njoroge");
    await family(A, "Esther Njoroge", [{ learner: eli }, { learner: faith }]); // Eli is Teacher A's, Faith is Teacher Two's
    const many: Array<{ learner: string }> = [];
    for (const n of ["Kid One", "Kid Two", "Kid Three", "Kid Four"]) many.push({ learner: await learnerIn(A, id.X, id.y26, `${n} Many`) });
    await family(A, "Lucy Many", many);

    // Families that must NOT appear for Teacher A, one reason each.
    const solo = await learnerIn(A, id.X, id.y26, "Child NoAccount");
    const gNo = await one(`INSERT INTO guardians (tenant_id, full_name, email, phone) VALUES ($1, 'Absent NoAccount', 'noacct@example.test', '0700000001') RETURNING id`, [A]);
    await q(`INSERT INTO guardian_links (tenant_id, guardian_id, learner_id, relationship) VALUES ($1, $2, $3, 'mother')`, [A, gNo, solo]);

    const disabled = await family(A, "Absent Disabled", [{ learner: await learnerIn(A, id.X, id.y26, "Child Disabled") }]);
    await q(`UPDATE users SET status = 'disabled' WHERE id = $1`, [disabled.userId]);
    const revoked = await family(A, "Absent Revoked", [{ learner: await learnerIn(A, id.X, id.y26, "Child Revoked") }]);
    await q(`UPDATE guardian_accounts SET revoked_at = now(), revoke_reason = 'test' WHERE id = $1`, [revoked.account]);
    const linkEnded = await family(A, "Absent LinkEnded", [{ learner: await learnerIn(A, id.X, id.y26, "Child LinkEnded") }]);
    await q(`UPDATE guardian_links SET archived_at = now() WHERE guardian_id = $1`, [linkEnded.guardian]);
    const guardianOff = await family(A, "Absent GuardianInactive", [{ learner: await learnerIn(A, id.X, id.y26, "Child GuardianInactive") }]);
    await q(`UPDATE guardians SET active = false, archived_at = now() WHERE id = $1`, [guardianOff.guardian]);
    const noMember = await family(A, "Absent MembershipArchived", [{ learner: await learnerIn(A, id.X, id.y26, "Child MembershipArchived") }]);
    await q(`UPDATE school_memberships SET archived_at = now() WHERE user_id = $1`, [noMember.userId]);
    const gone = await learnerIn(A, id.X, id.y26, "Child Archived");
    await family(A, "Absent LearnerArchived", [{ learner: gone }]);
    await q(`UPDATE learners SET active = false, archived_at = now() WHERE id = $1`, [gone]);
    const left = await learnerIn(A, id.X, id.y26, "Child Left");
    await family(A, "Absent MembershipEnded", [{ learner: left }]);
    await q(`UPDATE class_memberships SET active = false, archived_at = now() WHERE learner_id = $1`, [left]);
    await family(A, "Absent ArchivedClass", [{ learner: await learnerIn(A, id.ARCH, id.y26, "Child ArchivedClass") }]);
    await q(`UPDATE classes SET active = false, archived_at = now() WHERE id = $1`, [id.ARCH]);
    await family(A, "Absent PreviousYear", [{ learner: await learnerIn(A, id.OLD, id.y25, "Child PreviousYear") }]);
    await family(A, "Absent EndedAssignment", [{ learner: await learnerIn(A, id.ENDED, id.y26, "Child EndedAssignment") }]);
    await q(`UPDATE teaching_assignments SET active = false, archived_at = now() WHERE id = $1`, [id.endedAssignment]);
    await family(A, "Absent OfficeClass", [{ learner: await learnerIn(A, id.O, id.y26, "Child OfficeClass") }]);

    // School B: Teacher B teaches one class with one parent.
    const yB = await one(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on, is_current) VALUES ($1, 'TPB 2026', '2026-01-01', '2026-12-31', true) RETURNING id`, [B]);
    const sB = await staff(B, "Teacher B", ids.teacherB);
    const CB = await klass(B, yB, "TPB class", sB);
    await family(B, "Bea Bee", [{ learner: await learnerIn(B, CB, yB, "Bella Bee") }]);

    tok.admin = (await ctx.app.inject({ method: "POST", url: "/v1/auth/login/email", payload: { email: "admin-a@example.com", password: PASSWORD } })).json().token;
    tok.teacherA = await login(A, "TC-0001");
    tok.teacher2 = await login(A, "TC-0002");
    tok.teacher3 = await login(A, "TC-0003");
    tok.teacher4 = await login(A, "TC-0004");
    tok.office = await login(A, "SF-0001");
    tok.driver = await login(A, "DR-0001");
    tok.student = await login(A, "ST-0001");
    tok.fixtureParent = await login(A, "PT-0001");
    tok.teacherB = await login(B, "TC-0001");
  }, 240_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  describe("who may read it", () => {
    it("a parent, a learner and a driver get the audited 403, and a visitor without a token 401", async () => {
      for (const who of ["fixtureParent", "student", "driver"]) {
        const res = await call("GET", who, "/me/teaching/chat-parents");
        expect(res.statusCode, `${who} ${res.body}`).toBe(403);
      }
      const audit = await q(
        `SELECT count(*)::int AS n FROM security_audit_events WHERE event_type = 'rbac.permission.denied' AND detail->>'permission' = 'resource.teaching.read'
            AND actor_user_id IN (SELECT id FROM users WHERE full_name IN ('Student One', 'Driver One'))`,
      );
      expect(audit.rows[0].n).toBeGreaterThanOrEqual(2);
      const anon = await ctx.app.inject({ method: "GET", url: `/v1/tenants/${ids.tenantA}/me/teaching/chat-parents`, headers: { "x-tenant-id": ids.tenantA } });
      expect(anon.statusCode).toBe(401);
    });

    it("another school's teacher is refused here and sees only their own school's parent in theirs", async () => {
      expect((await call("GET", "teacherB", "/me/teaching/chat-parents")).statusCode).toBe(403);
      expect(await names("teacherB", ids.tenantB)).toEqual(["Bea Bee"]);
    });

    it("a teacher who teaches nothing, one with no linked staff record, office staff and a school administrator get an empty 200 (no parents are theirs)", async () => {
      for (const who of ["teacher3", "teacher4", "office", "admin"]) expect(await names(who), who).toEqual([]);
      for (const who of ["teacher3", "teacher4", "office", "admin"]) expect((await list(who)).page.next_cursor, who).toBeNull();
    });
  });

  describe("what a teacher gets", () => {
    it("Teacher A gets exactly the parents of learners in the classes they teach now, once each, by name; every excluded family is absent", async () => {
      expect(await names("teacherA")).toEqual(["Esther Njoroge", "Grace Ochieng", "Lucy Many", "Peter Mwangi"]);
      const everyone = JSON.stringify((await list("teacherA", "?limit=200")).parents);
      expect(everyone).not.toContain("Absent");
      expect(everyone).not.toContain("Bea Bee");
      expect(everyone).not.toContain("Joyce Kamau");
    });

    it("the reason names the learner and class that connect them: two children in two classes of the same teacher appear once with both", async () => {
      const byName = new Map((await list("teacherA", "?limit=200")).parents.map((p) => [p.full_name, p]));
      expect(byName.get("Grace Ochieng")?.reason).toBe("Parent of Amina Ochieng (Form 1 East)");
      expect(byName.get("Peter Mwangi")?.reason).toBe("Parent of Brian Mwangi (Form 1 East), Cara Mwangi (Form 2 West)");
      expect(byName.get("Lucy Many")?.reason).toBe("Parent of Kid Four Many (Form 1 East), Kid One Many (Form 1 East), Kid Three Many (Form 1 East) and 1 more");
      for (const p of byName.values()) expect(p.role).toBe("parent");
    });

    it("a child in a class the teacher does not teach is never named: a parent shared by two teachers is named differently to each", async () => {
      const a = (await list("teacherA", "?limit=200")).parents.find((p) => p.full_name === "Esther Njoroge");
      const two = (await list("teacher2", "?limit=200")).parents.find((p) => p.full_name === "Esther Njoroge");
      expect(a?.reason).toBe("Parent of Eli Njoroge (Form 1 East)");
      expect(two?.reason).toBe("Parent of Faith Njoroge (Form 3 North)");
      expect(JSON.stringify(a)).not.toContain("Faith");
      expect(JSON.stringify(two)).not.toContain("Eli");
      expect(await names("teacher2")).toEqual(["Esther Njoroge", "Joyce Kamau"]);
    });

    it("carries user_id, full_name, role and reason and nothing else: no e-mail, phone, address, login id or admission number", async () => {
      const res = await call("GET", "teacherA", "/me/teaching/chat-parents?limit=200");
      for (const p of res.json().parents) expect(Object.keys(p).sort()).toEqual(["full_name", "reason", "role", "user_id"]);
      expect(res.body).not.toMatch(/example\.test|0712345678|0700000001|PT-|TP-/);
      const schema = responseSchema(spec, "GET", "/v1/tenants/{tenantId}/me/teaching/chat-parents", 200);
      expect(validate(spec, schema, res.json())).toEqual([]);
    });

    it("every change that ends the right to chat takes the parent off the list at once, and putting it back restores them", async () => {
      const grace = parents.get("Grace Ochieng")!.userId;
      const changes: Array<[string, string, string]> = [
        ["her account disabled", `UPDATE users SET status = 'disabled' WHERE id = '${grace}'`, `UPDATE users SET status = 'active' WHERE id = '${grace}'`],
        ["her membership archived", `UPDATE school_memberships SET archived_at = now() WHERE user_id = '${grace}'`, `UPDATE school_memberships SET archived_at = NULL WHERE user_id = '${grace}'; UPDATE guardian_accounts SET revoked_at = NULL, revoke_reason = NULL WHERE user_id = '${grace}'`], // archiving a parent membership also revokes their account link (073)
        ["her account link revoked", `UPDATE guardian_accounts SET revoked_at = now(), revoke_reason = 'test' WHERE user_id = '${grace}'`, `UPDATE guardian_accounts SET revoked_at = NULL, revoke_reason = NULL WHERE user_id = '${grace}'`],
        ["the teacher's assignment ended", `UPDATE teaching_assignments SET active = false, archived_at = now() WHERE class_id = '${id.X}'`, `UPDATE teaching_assignments SET active = true, archived_at = NULL WHERE class_id = '${id.X}'`],
        ["the teacher's staff record deactivated", `UPDATE staff_members SET active = false, archived_at = now() WHERE id = '${id.sA}'`, `UPDATE staff_members SET active = true, archived_at = NULL WHERE id = '${id.sA}'`],
        ["the year no longer current", `UPDATE academic_years SET is_current = false WHERE id = '${id.y26}'`, `UPDATE academic_years SET is_current = true WHERE id = '${id.y26}'`],
      ];
      for (const [what, change, undo] of changes) {
        await q(change);
        try {
          expect(await names("teacherA"), what).not.toContain("Grace Ochieng");
        } finally {
          await q(undo);
        }
        expect(await names("teacherA"), `restored after ${what}`).toContain("Grace Ochieng");
      }
    });
  });

  describe("paging", () => {
    it("limit=2 follows next_cursor through the whole list once, in lower(name) order, and a sort or a bad limit is refused", async () => {
      const whole = (await list("teacherA", "?limit=200")).parents;
      const lowered = whole.map((p) => p.full_name.toLowerCase());
      expect(lowered).toEqual([...lowered].sort());
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      for (let i = 0; i < 10; i++) {
        const body = await list("teacherA", `?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
        expect(body.parents.length).toBeLessThanOrEqual(2);
        expect(body.page.limit).toBe(2);
        seen.push(...body.parents.map((p) => p.user_id));
        pages++;
        cursor = body.page.next_cursor;
        if (!cursor) break;
      }
      expect(pages).toBe(2);
      expect(seen).toEqual(whole.map((p) => p.user_id));
      expect((await call("GET", "teacherA", "/me/teaching/chat-parents?sort=full_name")).statusCode).toBe(400);
      expect((await call("GET", "teacherA", "/me/teaching/chat-parents?limit=0")).statusCode).toBe(400);
      expect((await call("GET", "teacherA", "/me/teaching/chat-parents?limit=201")).statusCode).toBe(400);
    });

    it("a cursor of another teacher, or a forged one, is refused", async () => {
      const first = await list("teacherA", "?limit=1");
      expect(first.page.next_cursor).not.toBeNull();
      expect((await call("GET", "teacher2", `/me/teaching/chat-parents?limit=1&cursor=${encodeURIComponent(first.page.next_cursor!)}`)).statusCode).toBe(400);
      expect((await call("GET", "teacherA", "/me/teaching/chat-parents?limit=1&cursor=not-a-cursor")).statusCode).toBe(400);
    });
  });

  describe("the list is exactly who may_talk allows, and the chat works", () => {
    /** Try to start a chat with every parent account of the world; the ones that start are exactly the ones in the list. */
    async function startable(who: string, tenant: string): Promise<string[]> {
      const out: string[] = [];
      for (const [name, p] of parents) {
        const res = await call("POST", who, "/chat/conversations", { tenant, payload: { peer_user_id: p.userId } });
        expect([201, 403], `${who} -> ${name}: ${res.body}`).toContain(res.statusCode);
        if (res.statusCode === 201) out.push(name);
      }
      // the fixture parent, who has no child at all
      const lone = await call("POST", who, "/chat/conversations", { tenant, payload: { peer_user_id: ids.parentA } });
      expect(lone.statusCode).toBe(403);
      return out.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
    }

    it("for Teacher A and Teacher Two, every parent may_talk allows is listed and every listed parent can be chatted with (nobody else can)", async () => {
      expect(await startable("teacherA", ids.tenantA)).toEqual(await names("teacherA"));
      expect(await startable("teacher2", ids.tenantA)).toEqual(await names("teacher2"));
      // those who read nothing cannot start any chat with a parent either
      for (const who of ["teacher3", "teacher4", "office"]) expect(await startable(who, ids.tenantA), who).toEqual([]);
    });

    it("every listed parent can be chatted with, receives the first message, sees the teacher's name and can reply", async () => {
      const listed = (await list("teacherA", "?limit=200")).parents;
      expect(listed.length).toBeGreaterThan(0);
      for (const p of listed) {
        const start = await call("POST", "teacherA", "/chat/conversations", { payload: { peer_user_id: p.user_id } });
        expect(start.statusCode, start.body).toBe(201);
        const conv = start.json().conversation.id as string;
        expect((await call("POST", "teacherA", `/chat/conversations/${conv}/messages`, { payload: { body: `Hello ${p.full_name}` } })).statusCode).toBe(201);
        const mine = parents.get(p.full_name)!;
        tok[mine.loginId] = await login(mine.tenant, mine.loginId);
        const convs = (await call("GET", mine.loginId, "/chat/conversations")).json().conversations as Array<{ id: string; peer_full_name: string; peer_role: string | null; unread_count: number }>;
        expect(convs.find((c) => c.id === conv)).toMatchObject({ peer_full_name: "Teacher A", peer_role: "teacher", unread_count: 1 });
        const msgs = (await call("GET", mine.loginId, `/chat/conversations/${conv}/messages`)).json().messages as Array<{ body: string }>;
        expect(msgs.map((m) => m.body)).toContain(`Hello ${p.full_name}`);
        expect((await call("POST", mine.loginId, `/chat/conversations/${conv}/messages`, { payload: { body: "Thank you" } })).statusCode).toBe(201);
      }
    });

    it("in school B the same holds: Teacher B's one parent is listed and can be chatted with", async () => {
      const [bea] = (await list("teacherB", "?limit=200", ids.tenantB)).parents;
      expect(bea?.full_name).toBe("Bea Bee");
      const res = await call("POST", "teacherB", "/chat/conversations", { tenant: ids.tenantB, payload: { peer_user_id: bea!.user_id } });
      expect(res.statusCode, res.body).toBe(201);
    });
  });
});
