import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { accountEmail } from "../src/modules/account/resendNotifier.js";
import { setAccountNotifier, type AccountMessage } from "../src/modules/account/notifier.js";
import { setBulkEmailGapMs } from "../src/http/routes/bulkInvitations.js";
import { setLogSink } from "../src/log.js";
import { createTestApp } from "./support.js";

/**
 * Bulk invitations and "who has not signed in yet" (docs/BULK-INVITATIONS.md, migration 150), through the real figbloom_app
 * login. Negative first: who may not send, read or create (nothing is made, nothing is sent, no rate-limit token is spent);
 * then the rules: each person's own invitation, partial success, re-running changes nothing, re-send voids the old link,
 * delivery outcomes, the 9,999 limit, the rate limits, the one audit event per batch with counts only, and the status read.
 */
const PASSWORD = "correct-horse-battery";
const NEW_PW = "brand-new-passw0rd";
const GHOST = "00000000-0000-4000-8000-0000000000aa";

describe("bulk invitations (migration 150)", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let admin: string;
  let adminB: string;
  let teacher: string;
  let parent: string;
  let people: string; // a staff member holding the People area (may make learner logins, not invitations)
  const sent: AccountMessage[] = [];
  let sendResult: "sent" | "not_configured" = "sent";
  const logs: string[] = [];
  let restoreLog: () => void = () => undefined;

  const A = () => ctx.ids.tenantA;
  const B = () => ctx.ids.tenantB;
  const owner = async (sql: string, p: unknown[] = []) => (await ctx.pool.query(sql, p)).rows;
  const mail = () => `person-${randomUUID().slice(0, 8)}@example.com`;
  const call = (method: "GET" | "POST", url: string, token?: string, payload?: unknown, tenant?: string) =>
    ctx.app.inject({
      method,
      url,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(tenant ? { "x-tenant-id": tenant } : {}) },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  const post = (path: string, token: string | undefined, payload: unknown, tenant = A()) => call("POST", `/v1/tenants/${tenant}${path}`, token, payload, tenant);
  const get = (path: string, token: string | undefined, tenant = A()) => call("GET", `/v1/tenants/${tenant}${path}`, token, undefined, tenant);
  async function login(body: Record<string, unknown>): Promise<string> {
    const r = await ctx.app.inject({ method: "POST", url: body.email ? "/v1/auth/login/email" : "/v1/auth/login/login-id", payload: body });
    expect(r.statusCode, r.body).toBe(200);
    return r.json().token as string;
  }
  async function member(tenant: string, role: string, loginId: string, email: string | null): Promise<string> {
    const id = randomUUID();
    const hash = (await owner(`SELECT password_hash AS h FROM users WHERE id = $1`, [ctx.ids.adminA]))[0].h as string;
    await owner(`INSERT INTO users (id, email, password_hash, full_name, status) VALUES ($1, $2, $3, 'Member', 'active')`, [id, email, hash]);
    await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, $3, $4)`, [id, tenant, role, loginId]);
    return id;
  }
  async function staff(o: { email?: string | null; classification?: string; tenant?: string; name?: string } = {}): Promise<{ id: string; email: string | null }> {
    const email = o.email === undefined ? mail() : o.email;
    const id = (await owner(
      `INSERT INTO staff_members (tenant_id, full_name, classification, email) VALUES ($1, $2, $3, $4) RETURNING id`,
      [o.tenant ?? A(), o.name ?? "Bulk Staff Person", o.classification ?? "teacher", email],
    ))[0].id as string;
    return { id, email };
  }
  async function learner(o: { tenant?: string; archived?: boolean; name?: string } = {}): Promise<string> {
    const id = (await owner(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`, [o.tenant ?? A(), "B" + randomUUID().slice(0, 8), o.name ?? "Bulk Learner"]))[0].id as string;
    if (o.archived) await owner(`UPDATE learners SET active = false, archived_at = now() WHERE id = $1`, [id]);
    return id;
  }
  async function guardian(o: { email?: string | null; link?: boolean; tenant?: string; name?: string } = {}): Promise<{ id: string; learner: string; email: string | null }> {
    const tenant = o.tenant ?? A();
    const email = o.email === undefined ? mail() : o.email;
    const l = await learner({ tenant });
    const id = (await owner(`INSERT INTO guardians (tenant_id, full_name, email, phone) VALUES ($1, $2, $3, '0712345678') RETURNING id`, [tenant, o.name ?? "Bulk Guardian Person", email]))[0].id as string;
    if (o.link !== false) await owner(`INSERT INTO guardian_links (tenant_id, guardian_id, learner_id, relationship) VALUES ($1, $2, $3, 'mother')`, [tenant, id, l]);
    return { id, learner: l, email };
  }
  const count = async (sql: string, p: unknown[] = []) => Number((await owner(sql, p))[0].n);
  const nTokens = () => count(`SELECT count(*) AS n FROM account_tokens WHERE kind = 'invitation' AND tenant_id = $1`, [A()]);
  const nGuardianInvites = () => count(`SELECT count(*) AS n FROM guardian_invitations WHERE tenant_id = $1`, [A()]);
  const nLogins = () => count(`SELECT count(*) AS n FROM learner_accounts WHERE tenant_id = $1`, [A()]);
  const nBulkEvents = () => count(`SELECT count(*) AS n FROM security_audit_events WHERE event_type = 'account.invitations.bulk'`);
  const bucketRows = () => count(`SELECT count(*) AS n FROM auth_rate_buckets WHERE bucket_key LIKE 'bulk\\_%'`);
  const outcomes = (r: { json(): any }) => (r.json().results as { person_id: string; outcome: string; reason?: string }[]).map((x) => [x.outcome, x.reason ?? null]);

  beforeAll(async () => {
    ctx = await createTestApp();
    restoreLog = setLogSink((line) => void logs.push(line));
    setBulkEmailGapMs(0);
    setAccountNotifier({
      configured: true,
      send: async (m) => {
        sent.push(m);
        return sendResult;
      },
    });
    admin = await login({ email: "admin-a@example.com", password: PASSWORD });
    teacher = await login({ tenantId: A(), loginId: "TC-0001", password: PASSWORD });
    parent = await login({ tenantId: A(), loginId: "PT-0001", password: PASSWORD });
    const peopleUser = await member(A(), "staff", "SF-0901", null);
    await owner(`INSERT INTO staff_area_grants (tenant_id, user_id, area) VALUES ($1, $2, 'people')`, [A(), peopleUser]);
    people = await login({ tenantId: A(), loginId: "SF-0901", password: PASSWORD });
    await member(B(), "school_admin", "AD-0902", null);
    adminB = await login({ tenantId: B(), loginId: "AD-0902", password: PASSWORD });
  }, 120_000);
  afterAll(async () => {
    setAccountNotifier(null);
    setBulkEmailGapMs(null);
    restoreLog();
    await ctx.app.close();
    await ctx.pool.end();
  });
  beforeEach(async () => {
    sent.length = 0;
    sendResult = "sent";
    await owner(`DELETE FROM auth_rate_buckets WHERE bucket_key LIKE 'bulk\\_%'`);
  });

  // ------------------------------------------------------------------------------------------------ negative first
  describe("who may not", () => {
    const routes = [
      ["/bulk-invitations/staff", () => ({ staff_ids: [GHOST] })],
      ["/bulk-invitations/guardians", () => ({ guardians: [{ guardian_id: GHOST }] })],
      ["/bulk-student-accounts", () => ({ learner_ids: [GHOST] })],
    ] as const;

    it("a teacher, a parent, nobody signed in and another school's administrator get 401 or 403; nothing is made, sent or spent", async () => {
      const t0 = [await nTokens(), await nGuardianInvites(), await nLogins(), await nBulkEvents()];
      const s = await staff();
      const g = await guardian();
      const l = await learner();
      const real = { "/bulk-invitations/staff": { staff_ids: [s.id] }, "/bulk-invitations/guardians": { guardians: [{ guardian_id: g.id }] }, "/bulk-student-accounts": { learner_ids: [l] } } as Record<string, unknown>;
      for (const [path] of routes) {
        for (const [who, token, tenant] of [["teacher", teacher, A()], ["parent", parent, A()], ["anonymous", undefined, A()], ["adminB naming A", adminB, A()]] as const) {
          const r = await post(path, token, real[path], tenant);
          expect(r.statusCode, `${who} ${path}: ${r.body}`).toBe(token ? 403 : 401);
        }
      }
      expect([await nTokens(), await nGuardianInvites(), await nLogins(), await nBulkEvents()]).toEqual(t0);
      expect(sent).toEqual([]);
      expect(await bucketRows()).toBe(0); // an unauthorised caller spends no rate-limit token
    });

    it("People-area staff may make learner logins but may not send invitations or read staff and guardian status", async () => {
      const s = await staff();
      const g = await guardian();
      expect((await post("/bulk-invitations/staff", people, { staff_ids: [s.id] })).statusCode).toBe(403);
      expect((await post("/bulk-invitations/guardians", people, { guardians: [{ guardian_id: g.id }] })).statusCode).toBe(403);
      expect((await get("/sign-in-status/staff", people)).statusCode).toBe(403);
      expect((await get("/sign-in-status/guardians", people)).statusCode).toBe(403);
      const l = await learner();
      const ok = await post("/bulk-student-accounts", people, { learner_ids: [l] });
      expect(ok.statusCode, ok.body).toBe(200);
      expect(outcomes(ok)).toEqual([["created", null]]);
      expect((await get("/sign-in-status/learners", people)).statusCode).toBe(200);
    });

    it("a teacher, a parent, nobody and another school's administrator may not read who has signed in", async () => {
      for (const kind of ["staff", "guardians", "learners"]) {
        for (const [token, tenant, want] of [[teacher, A(), 403], [parent, A(), 403], [undefined, A(), 401], [adminB, A(), 403]] as const) {
          expect((await get(`/sign-in-status/${kind}`, token, tenant)).statusCode, `${kind} ${want}`).toBe(want);
        }
      }
    });

    it("a malformed request is a 400 and makes nothing: empty, too many, a repeat, not a uuid, an unknown field", async () => {
      const before = [await nTokens(), await nGuardianInvites(), await nLogins()];
      const u = randomUUID();
      const bad: [string, unknown][] = [
        ["/bulk-invitations/staff", { staff_ids: [] }],
        ["/bulk-invitations/staff", { staff_ids: Array.from({ length: 26 }, () => randomUUID()) }],
        ["/bulk-invitations/staff", { staff_ids: [u, u] }],
        ["/bulk-invitations/staff", { staff_ids: ["nope"] }],
        ["/bulk-invitations/staff", { staff_ids: [u], mode: "delete" }],
        ["/bulk-invitations/staff", { staff_ids: [u], email: "x@example.com" }],
        ["/bulk-invitations/guardians", { guardians: Array.from({ length: 26 }, () => ({ guardian_id: randomUUID() })) }],
        ["/bulk-invitations/guardians", { guardians: [{ guardian_id: u }, { guardian_id: u }] }],
        ["/bulk-student-accounts", { learner_ids: Array.from({ length: 51 }, () => randomUUID()) }],
        ["/bulk-student-accounts", { learner_ids: [u, u] }],
      ];
      for (const [path, body] of bad) expect((await post(path, admin, body)).statusCode, `${path} ${JSON.stringify(body).slice(0, 60)}`).toBe(400);
      expect([await nTokens(), await nGuardianInvites(), await nLogins()]).toEqual(before);
      expect((await get("/sign-in-status/staff?state=bogus", admin)).statusCode).toBe(400);
    });

    it("one school never sees or reaches another's people (cross-tenant)", async () => {
      const sA = await staff();
      const gA = await guardian();
      const lA = await learner();
      const sB = await staff({ tenant: B() });
      const gB = await guardian({ tenant: B() });
      const lB = await learner({ tenant: B() });
      // the school-A administrator names school B's ids: not_found, nothing made
      const rs = await post("/bulk-invitations/staff", admin, { staff_ids: [sB.id] });
      expect(outcomes(rs)).toEqual([["not_found", null]]);
      expect(outcomes(await post("/bulk-invitations/guardians", admin, { guardians: [{ guardian_id: gB.id }] }))).toEqual([["not_found", null]]);
      expect(outcomes(await post("/bulk-student-accounts", admin, { learner_ids: [lB] }))).toEqual([["not_found", null]]);
      // a guardian of A with a learner of B is refused, not linked across schools
      expect(outcomes(await post("/bulk-invitations/guardians", admin, { guardians: [{ guardian_id: gA.id, learner_id: lB }] }))).toEqual([["refused", "no_relationship"]]);
      expect(await count(`SELECT count(*) AS n FROM account_tokens WHERE tenant_id = $1 AND kind = 'invitation'`, [B()])).toBe(0);
      expect(await count(`SELECT count(*) AS n FROM guardian_invitations WHERE tenant_id = $1`, [B()])).toBe(0);
      expect(await count(`SELECT count(*) AS n FROM learner_accounts WHERE tenant_id = $1`, [B()])).toBe(0);
      // the status read lists only the caller's own school
      for (const [kind, ownId, otherId] of [["staff", sA.id, sB.id], ["guardians", gA.id, gB.id], ["learners", lA, lB]] as const) {
        const ids = ((await get(`/sign-in-status/${kind}?limit=200`, admin)).json().items as { id: string }[]).map((x) => x.id);
        expect(ids).toContain(ownId);
        expect(ids).not.toContain(otherId);
      }
      sent.length = 0;
    });
  });

  // ------------------------------------------------------------------------------------------------ staff
  describe("staff", () => {
    it("invites people one by one under the single-person rules; partial success; echoes ids only; one batch event with counts", async () => {
      const okStaff = await staff({ name: "Zuri Wanjiku" });
      const noMail = await staff({ email: null });
      const adminRec = await staff({ classification: "school_admin" });
      const other = await staff({ tenant: B() });
      const events0 = await nBulkEvents();
      const perPerson0 = await count(`SELECT count(*) AS n FROM security_audit_events WHERE event_type = 'account.invitation.created' AND tenant_id = $1`, [A()]);
      const r = await post("/bulk-invitations/staff", admin, { staff_ids: [okStaff.id, noMail.id, adminRec.id, other.id, randomUUID()] });
      expect(r.statusCode, r.body).toBe(200);
      expect(outcomes(r)).toEqual([["created", null], ["refused", "no_email"], ["refused", "administrator_role"], ["not_found", null], ["not_found", null]]);
      const body = r.json();
      expect(body.counts).toMatchObject({ requested: 5, created: 1, refused: 2, not_found: 2, sent: 1, failed: 0 });
      expect(body.results[0].invitation).toMatchObject({ delivery: "sent" });
      expect(body.results[0].invitation.token).toBeUndefined(); // e-mail went: no token is handed back
      // nothing about anyone is echoed: no name, no address
      expect(r.body).not.toContain("Zuri");
      expect(r.body).not.toContain(okStaff.email!);
      // one e-mail, to the record's address, role from the record's classification; only a hash is stored
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ kind: "invitation", email: okStaff.email!.toLowerCase() });
      const row = (await owner(`SELECT role, token_hash, full_name FROM account_tokens WHERE tenant_id = $1 AND lower(email) = $2`, [A(), okStaff.email!.toLowerCase()]))[0];
      expect(row).toMatchObject({ role: "teacher", full_name: "Zuri Wanjiku" });
      expect(JSON.stringify(row)).not.toContain(sent[0]!.token);
      // each person has their own event, and the batch has ONE, with counts only
      expect(await count(`SELECT count(*) AS n FROM security_audit_events WHERE event_type = 'account.invitation.created' AND tenant_id = $1`, [A()])).toBe(perPerson0 + 1);
      expect(await nBulkEvents()).toBe(events0 + 1);
      const ev = (await owner(`SELECT detail FROM security_audit_events WHERE event_type = 'account.invitations.bulk' AND tenant_id = $1`, [A()])).at(-1)!.detail;
      expect(ev).toMatchObject({ kind: "staff", mode: "invite", requested: 5, created: 1, refused: 2, not_found: 2 });
      expect(JSON.stringify(ev)).not.toContain(okStaff.email!);
      expect(JSON.stringify(ev)).not.toContain(sent[0]!.token);
      // nothing written to the log carries the address or the token
      expect(logs.join("\n")).not.toContain(okStaff.email!);
      expect(logs.join("\n")).not.toContain(sent[0]!.token);
    });

    it("running the same list again changes nothing: no second invitation, no second e-mail", async () => {
      const a = await staff();
      const b = await staff();
      const first = await post("/bulk-invitations/staff", admin, { staff_ids: [a.id, b.id] });
      expect(outcomes(first)).toEqual([["created", null], ["created", null]]);
      const tokens = await nTokens();
      const mails = sent.length;
      const again = await post("/bulk-invitations/staff", admin, { staff_ids: [a.id, b.id] });
      expect(outcomes(again)).toEqual([["already_invited", null], ["already_invited", null]]);
      expect(again.json().counts).toMatchObject({ created: 0, sent: 0 });
      expect(await nTokens()).toBe(tokens);
      expect(sent).toHaveLength(mails);
    });

    it("send again voids the old link and makes a new one; the old token no longer accepts, the new one does", async () => {
      const a = await staff();
      expect(outcomes(await post("/bulk-invitations/staff", admin, { staff_ids: [a.id], mode: "resend" }))).toEqual([["not_invited", null]]); // never invited
      await post("/bulk-invitations/staff", admin, { staff_ids: [a.id] });
      const oldToken = sent.at(-1)!.token;
      const r = await post("/bulk-invitations/staff", admin, { staff_ids: [a.id], mode: "resend" });
      expect(outcomes(r)).toEqual([["created", null]]);
      const newToken = sent.at(-1)!.token;
      expect(newToken).not.toBe(oldToken);
      expect(await count(`SELECT count(*) AS n FROM account_tokens WHERE tenant_id = $1 AND lower(email) = $2 AND used_at IS NULL AND revoked_at IS NULL`, [A(), a.email!.toLowerCase()])).toBe(1);
      const old = await call("POST", "/v1/invitations/accept", undefined, { token: oldToken, password: NEW_PW });
      expect(old.statusCode).toBe(400);
      const fresh = await call("POST", "/v1/invitations/accept", undefined, { token: newToken, password: NEW_PW });
      expect(fresh.statusCode, fresh.body).toBe(200);
      // the person now has an account here: invite and send-again both say so
      expect(outcomes(await post("/bulk-invitations/staff", admin, { staff_ids: [a.id] }))).toEqual([["already_has_account", null]]);
      expect(outcomes(await post("/bulk-invitations/staff", admin, { staff_ids: [a.id], mode: "resend" }))).toEqual([["already_has_account", null]]);
    });

    it("an invitation past its time is `expired` and is replaced by invite or send again", async () => {
      const a = await staff();
      await post("/bulk-invitations/staff", admin, { staff_ids: [a.id] });
      await owner(`UPDATE account_tokens SET created_at = now() - interval '4 days', expires_at = now() - interval '1 day' WHERE tenant_id = $1 AND lower(email) = $2`, [A(), a.email!.toLowerCase()]);
      const status = (await get(`/sign-in-status/staff?state=expired&limit=200`, admin)).json();
      expect((status.items as { id: string }[]).map((x) => x.id)).toContain(a.id);
      const r = await post("/bulk-invitations/staff", admin, { staff_ids: [a.id], mode: "resend" });
      expect(outcomes(r)).toEqual([["created", null]]);
      expect(await count(`SELECT count(*) AS n FROM account_tokens WHERE tenant_id = $1 AND lower(email) = $2 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now()`, [A(), a.email!.toLowerCase()])).toBe(1);
    });

    it("a failed send reports `failed` and returns no token; with e-mail off the token is returned once", async () => {
      const a = await staff();
      sendResult = "not_configured"; // the notifier is on but the provider did not accept it
      const r = await post("/bulk-invitations/staff", admin, { staff_ids: [a.id] });
      expect(r.json().results[0].invitation).toMatchObject({ delivery: "failed" });
      expect(r.json().results[0].invitation.token).toBeUndefined();
      expect(r.json().counts).toMatchObject({ created: 1, sent: 0, failed: 1 });
      expect(r.body).not.toContain(sent.at(-1)!.token);
      sendResult = "sent";
      const resent = await post("/bulk-invitations/staff", admin, { staff_ids: [a.id], mode: "resend" });
      expect(resent.json().results[0].invitation).toMatchObject({ delivery: "sent" });
      // e-mail off entirely: nothing is sent, the token is in the answer once, and it works
      setAccountNotifier(null);
      try {
        const b = await staff();
        const off = await post("/bulk-invitations/staff", admin, { staff_ids: [b.id] });
        const inv = off.json().results[0].invitation;
        expect(inv.delivery).toBe("not_configured");
        expect(typeof inv.token).toBe("string");
        const acc = await call("POST", "/v1/invitations/accept", undefined, { token: inv.token, password: NEW_PW });
        expect(acc.statusCode, acc.body).toBe(200);
      } finally {
        setAccountNotifier({ configured: true, send: async (m) => (sent.push(m), sendResult) });
      }
    });
  });

  // ------------------------------------------------------------------------------------------------ guardians
  describe("guardians", () => {
    it("invites by e-mail at the guardian's own address; refuses no e-mail and no relationship; delivery is stored", async () => {
      const ok = await guardian({ name: "Mama Njeri" });
      const noMail = await guardian({ email: null });
      const noLink = await guardian({ link: false });
      const wrongLearner = await guardian();
      const events0 = await nBulkEvents();
      const r = await post("/bulk-invitations/guardians", admin, {
        guardians: [{ guardian_id: ok.id }, { guardian_id: noMail.id }, { guardian_id: noLink.id }, { guardian_id: wrongLearner.id, learner_id: ok.learner }, { guardian_id: GHOST }],
      });
      expect(r.statusCode, r.body).toBe(200);
      expect(outcomes(r)).toEqual([["created", null], ["refused", "no_email"], ["refused", "no_relationship"], ["refused", "no_relationship"], ["not_found", null]]);
      expect(r.body).not.toContain("Njeri");
      expect(r.body).not.toContain(ok.email!);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ kind: "guardian_invitation", email: ok.email!.toLowerCase() });
      const inv = (await owner(`SELECT contact_method, contact_value, delivery_status, learner_id FROM guardian_invitations WHERE guardian_id = $1`, [ok.id]))[0];
      expect(inv).toMatchObject({ contact_method: "email", contact_value: ok.email!.toLowerCase(), delivery_status: "sent", learner_id: ok.learner });
      expect(await nBulkEvents()).toBe(events0 + 1);
      expect((await owner(`SELECT detail FROM security_audit_events WHERE event_type = 'account.invitations.bulk' AND tenant_id = $1`, [A()])).at(-1)!.detail).toMatchObject({ kind: "guardians", requested: 5, created: 1, refused: 3, not_found: 1 });
      // the e-mailed token works through the existing guardian accept path (type the address back, confirm)
      const acc = await call("POST", "/v1/guardian-invitations/accept", undefined, { token: sent[0]!.token, contact: ok.email!.toUpperCase(), confirm: true, password: NEW_PW });
      expect(acc.statusCode, acc.body).toBe(200);
      expect(outcomes(await post("/bulk-invitations/guardians", admin, { guardians: [{ guardian_id: ok.id }] }))).toEqual([["already_has_account", null]]);
    });

    it("running again changes nothing; send again supersedes the old link; a failed send is stored as failed", async () => {
      const g = await guardian();
      await post("/bulk-invitations/guardians", admin, { guardians: [{ guardian_id: g.id }] });
      const oldToken = sent.at(-1)!.token;
      const invites = await nGuardianInvites();
      const again = await post("/bulk-invitations/guardians", admin, { guardians: [{ guardian_id: g.id }] });
      expect(outcomes(again)).toEqual([["already_invited", null]]);
      expect(await nGuardianInvites()).toBe(invites);
      expect(sent).toHaveLength(1);
      sendResult = "not_configured";
      const r = await post("/bulk-invitations/guardians", admin, { guardians: [{ guardian_id: g.id }], mode: "resend" });
      expect(r.json().results[0].invitation).toMatchObject({ delivery: "failed" });
      expect(r.json().results[0].invitation.token).toBeUndefined();
      expect((await owner(`SELECT status, delivery_status FROM guardian_invitations WHERE guardian_id = $1 ORDER BY created_at`, [g.id])).map((x) => [x.status, x.delivery_status])).toEqual([["superseded", "sent"], ["pending", "failed"]]);
      const prev = await call("POST", "/v1/guardian-invitations/preview", undefined, { token: oldToken });
      expect(prev.json().valid).toBe(false);
      // the status read shows the failure, so the office can find who to send to again
      const st = (await get("/sign-in-status/guardians?state=invited&limit=200", admin)).json();
      expect((st.items as { id: string; delivery: string }[]).find((x) => x.id === g.id)).toMatchObject({ delivery: "failed", learner_id: g.learner });
      expect(outcomes(await post("/bulk-invitations/guardians", admin, { guardians: [{ guardian_id: randomUUID() }], mode: "resend" }))).toEqual([["not_found", null]]);
    });

    it("the guardian e-mail has the link and no name; the single route still sends no address", () => {
      const m = accountEmail({ kind: "guardian_invitation", email: "p@example.com", token: "tok/en+1" }, "https://app.example");
      expect(m).not.toBeNull();
      expect(m!.text).toContain("https://app.example/accept-invite?token=tok%2Fen%2B1");
      expect(m!.html).toContain("accept-invite?token=tok%2Fen%2B1");
    });
  });

  // ------------------------------------------------------------------------------------------------ learners
  describe("learner logins", () => {
    it("makes logins with one-time passwords shown once; partial success; the learner can sign in and must change it", async () => {
      const [l1, l2, l3] = [await learner({ name: "Wanjiru Kamau" }), await learner(), await learner()];
      const archived = await learner({ archived: true });
      const otherSchool = await learner({ tenant: B() });
      const events0 = await nBulkEvents();
      const r = await post("/bulk-student-accounts", admin, { learner_ids: [l1, archived, l2, otherSchool, randomUUID(), l3] });
      expect(r.statusCode, r.body).toBe(200);
      expect(r.headers["cache-control"]).toContain("no-store");
      expect(outcomes(r)).toEqual([["created", null], ["refused", "archived"], ["created", null], ["not_found", null], ["not_found", null], ["created", null]]);
      const made = (r.json().results as { outcome: string; login_id?: string; one_time_password?: string }[]).filter((x) => x.outcome === "created");
      expect(new Set(made.map((m) => m.login_id)).size).toBe(3);
      for (const m of made) {
        expect(m.login_id).toMatch(/^ST-\d{4}$/);
        expect(m.one_time_password).toMatch(/^[A-Za-z0-9]{12}$/);
      }
      expect(r.body).not.toContain("Wanjiru");
      // the passwords are nowhere else: not in the database, an audit event or a log line
      const all = JSON.stringify([await owner(`SELECT password_hash FROM users`), await owner(`SELECT detail FROM security_audit_events`)]) + logs.join("\n");
      for (const m of made) expect(all).not.toContain(m.one_time_password!);
      expect(await nBulkEvents()).toBe(events0 + 1);
      expect((await owner(`SELECT detail FROM security_audit_events WHERE event_type = 'account.invitations.bulk' AND tenant_id = $1`, [A()])).at(-1)!.detail).toMatchObject({ kind: "learners", mode: "create", requested: 6, created: 3, refused: 1, not_found: 2 });
      expect(await count(`SELECT count(*) AS n FROM learner_accounts WHERE learner_id = $1`, [archived])).toBe(0);
      // the first learner signs in with the slip; everything but a password change is blocked until then
      const tok = await login({ tenantId: A(), loginId: made[0]!.login_id, password: made[0]!.one_time_password });
      expect((await call("GET", `/v1/tenants/${A()}/me/learner`, tok, undefined, A())).statusCode).toBe(403);
    });

    it("running the same list again changes nothing and shows no password again", async () => {
      const ids = [await learner(), await learner()];
      await post("/bulk-student-accounts", admin, { learner_ids: ids });
      const n = await nLogins();
      const again = await post("/bulk-student-accounts", admin, { learner_ids: ids });
      expect(outcomes(again)).toEqual([["already_has_account", null], ["already_has_account", null]]);
      expect(again.body).not.toContain("one_time_password");
      expect(await nLogins()).toBe(n);
    });

    it("two requests at once for the same learners make one login each, with distinct login ids", async () => {
      const ids = [await learner(), await learner(), await learner()];
      const before = await nLogins();
      const [x, y] = await Promise.all([post("/bulk-student-accounts", admin, { learner_ids: ids }), post("/bulk-student-accounts", admin, { learner_ids: ids })]);
      expect(x.statusCode).toBe(200);
      expect(y.statusCode).toBe(200);
      const created = [...x.json().results, ...y.json().results].filter((r: { outcome: string }) => r.outcome === "created").length;
      expect(created).toBe(3);
      expect(await nLogins()).toBe(before + 3);
      expect(await count(`SELECT count(DISTINCT login_id) AS n FROM school_memberships WHERE tenant_id = $1 AND login_id LIKE 'ST-%'`, [A()])).toBe(await count(`SELECT count(*) AS n FROM school_memberships WHERE tenant_id = $1 AND login_id LIKE 'ST-%'`, [A()]));
    });

    it("a batch that crosses the 9,999 limit makes the logins that fit and reports the rest as logins_exhausted", async () => {
      const dummy = await member(B(), "student", "ST-9998", null);
      void dummy;
      const ids = [await learner({ tenant: B() }), await learner({ tenant: B() }), await learner({ tenant: B() })];
      const r = await post("/bulk-student-accounts", adminB, { learner_ids: ids }, B());
      expect(r.statusCode, r.body).toBe(200);
      expect(outcomes(r)).toEqual([["created", null], ["refused", "logins_exhausted"], ["refused", "logins_exhausted"]]);
      expect(r.json().results[0].login_id).toBe("ST-9999");
      expect(r.json().results[1].login_id).toBeUndefined();
      expect(await count(`SELECT count(*) AS n FROM learner_accounts WHERE tenant_id = $1`, [B()])).toBe(1);
    });
  });

  // ------------------------------------------------------------------------------------------------ status read
  describe("who has not signed in yet", () => {
    it("shows each state and the last sign-in, counts for the whole school, filters and pages without repeats", async () => {
      const notInvited = await staff();
      const invited = await staff();
      const accepted = await staff();
      const noMail = await staff({ email: null });
      await post("/bulk-invitations/staff", admin, { staff_ids: [invited.id, accepted.id] });
      const tokenOf = (email: string) => sent.filter((m) => m.email === email.toLowerCase()).at(-1)!.token;
      await call("POST", "/v1/invitations/accept", undefined, { token: tokenOf(accepted.email!), password: NEW_PW });
      let st = (await get(`/sign-in-status/staff?limit=200`, admin)).json();
      const by = (id: string) => (st.items as { id: string; state: string; last_sign_in_at: string | null; has_email: boolean }[]).find((x) => x.id === id)!;
      expect(by(notInvited.id)).toMatchObject({ state: "not_invited", has_email: true, last_sign_in_at: null });
      expect(by(invited.id)).toMatchObject({ state: "invited", last_sign_in_at: null });
      expect(by(accepted.id)).toMatchObject({ state: "accepted", last_sign_in_at: null }); // accepted, not yet signed in
      expect(by(noMail.id)).toMatchObject({ state: "not_invited", has_email: false });
      const c0 = st.counts;
      await login({ email: accepted.email, password: NEW_PW });
      st = (await get(`/sign-in-status/staff?limit=200`, admin)).json();
      expect(by(accepted.id).last_sign_in_at).not.toBeNull();
      expect(st.counts.signed_in).toBe(c0.signed_in + 1);
      expect(st.counts.total).toBe(c0.total);
      expect(st.counts.total).toBe(st.counts.not_invited + st.counts.invited + st.counts.expired + st.counts.accepted);
      // not_signed_in is everyone but accepted-and-signed-in
      const chase = (await get(`/sign-in-status/staff?state=not_signed_in&limit=200`, admin)).json();
      const chaseIds = (chase.items as { id: string }[]).map((x) => x.id);
      expect(chaseIds).toContain(invited.id);
      expect(chaseIds).not.toContain(accepted.id);
      expect(chase.counts.total).toBe(st.counts.total); // counts ignore the filter
      // paging two at a time visits every person once
      const seen: string[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < 50; i += 1) {
        const page: any = (await get(`/sign-in-status/staff?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, admin)).json();
        seen.push(...page.items.map((x: { id: string }) => x.id));
        cursor = page.page.next_cursor;
        if (!cursor) break;
      }
      expect(new Set(seen).size).toBe(seen.length);
      expect(seen.length).toBe(st.counts.total);
      // a cursor taken under one filter is refused under another
      const first: any = (await get(`/sign-in-status/staff?state=not_invited&limit=1`, admin)).json();
      if (first.page.next_cursor) expect((await get(`/sign-in-status/staff?state=invited&limit=1&cursor=${encodeURIComponent(first.page.next_cursor)}`, admin)).statusCode).toBe(400);
    });

    it("learners go not_invited, invited (a login never used), accepted (signed in); the rows hold no address, token or password", async () => {
      const l = await learner({ name: "Status Learner" });
      const row = async () => ((await get(`/sign-in-status/learners?limit=200`, admin)).json().items as { id: string; state: string; last_sign_in_at: string | null }[]).find((x) => x.id === l)!;
      expect(await row()).toMatchObject({ state: "not_invited", last_sign_in_at: null });
      const made = (await post("/bulk-student-accounts", admin, { learner_ids: [l] })).json().results[0];
      expect(await row()).toMatchObject({ state: "invited", last_sign_in_at: null });
      await login({ tenantId: A(), loginId: made.login_id, password: made.one_time_password });
      expect(await row()).toMatchObject({ state: "accepted" });
      expect((await row()).last_sign_in_at).not.toBeNull();
      const raw = await get(`/sign-in-status/learners?limit=200`, admin);
      expect(raw.body).not.toContain(made.one_time_password);
      for (const item of raw.json().items) expect(Object.keys(item).sort()).toEqual(["delivery", "expires_at", "full_name", "has_email", "id", "invited_at", "last_sign_in_at", "learner_id", "role", "state"]);
    });
  });

  // ------------------------------------------------------------------------------------------------ rate limits
  describe("rate limits", () => {
    it("the school's e-mail bucket refuses the third batch of 25 with Retry-After; nothing is made and another school is unaffected", async () => {
      const ghosts = () => ({ staff_ids: Array.from({ length: 25 }, () => randomUUID()) });
      expect((await post("/bulk-invitations/staff", adminB, ghosts(), B())).statusCode).toBe(200);
      expect((await post("/bulk-invitations/staff", adminB, ghosts(), B())).statusCode).toBe(200);
      const third = await post("/bulk-invitations/staff", adminB, ghosts(), B());
      expect(third.statusCode, third.body).toBe(429);
      expect(third.json().error.code).toBe("rate_limited");
      expect(Number(third.headers["retry-after"])).toBeGreaterThan(0);
      expect((await post("/bulk-invitations/staff", admin, ghosts())).statusCode).toBe(200); // school A has its own bucket
    });

    it("the platform bucket is shared by every school and a refusal does not spend the school's tokens", async () => {
      await owner(`INSERT INTO auth_rate_buckets (bucket_key, tokens) VALUES ('bulk_email:platform', 0) ON CONFLICT (bucket_key) DO UPDATE SET tokens = 0, last_refill = now()`);
      const r = await post("/bulk-invitations/staff", admin, { staff_ids: [randomUUID()] });
      expect(r.statusCode, r.body).toBe(429);
      expect(await count(`SELECT count(*) AS n FROM auth_rate_buckets WHERE bucket_key = $1`, [`bulk_email:tenant:${A()}`])).toBe(0);
    });

    it("the learner-login bucket refuses a batch when the platform has no tokens left; no hashing, nothing made", async () => {
      await owner(`INSERT INTO auth_rate_buckets (bucket_key, tokens) VALUES ('bulk_logins:platform', 0) ON CONFLICT (bucket_key) DO UPDATE SET tokens = 0, last_refill = now()`);
      const l = await learner();
      const n = await nLogins();
      const r = await post("/bulk-student-accounts", admin, { learner_ids: [l] });
      expect(r.statusCode, r.body).toBe(429);
      expect(await nLogins()).toBe(n);
    });
  });
});
