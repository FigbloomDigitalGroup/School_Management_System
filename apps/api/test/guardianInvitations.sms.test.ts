import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { verifyPassword } from "../src/modules/identity/password.js";
import {
  setSmsProviderForTesting,
  type SmsProvider,
  type SmsProviderMessage,
  type SmsProviderResult,
} from "../src/modules/sms/index.js";
import { createTestApp } from "./support.js";

/**
 * Sign-in invitations by text for parents who have only a phone number (migration 202, docs/SMS.md, docs/web-on-api/sign-in-invitations.md
 * item 37), through the real figbloom_app login and a FAKE Celcom: nothing here calls the real API, and every number is a 2547000000xx
 * test number. The invariants:
 *   - the invitation link is texted; the one-time token is never in the answer, the stored text, the audit event or a log;
 *   - only a TEXTED phone invitation can make an account without a session; a code handed over by hand still needs a session;
 *   - the account has no e-mail; the parent signs in with the school code, the PT- login ID and the password; the login ID is texted
 *     (never the password);
 *   - whatever the text could not do (SMS off, no web address, over the limit, bad number, Celcom refused) hands the code back as before.
 */
const PASSWORD = "correct-horse-battery";
const NEW_PW = "brand-new-passw0rd";
const BASE = "http://localhost:5199";

class FakeSms implements SmsProvider {
  configured = true;
  sent: SmsProviderMessage[] = [];
  bulkCalls = 0;
  singleCalls = 0;
  failTo = new Set<string>();
  private result(m: SmsProviderMessage): SmsProviderResult {
    this.sent.push(m);
    if (this.failTo.has(m.to)) return { clientId: m.clientId, ok: false, providerMessageId: null, errorCode: "low_credit", retryable: false };
    return { clientId: m.clientId, ok: true, providerMessageId: `fake-${this.sent.length}`, errorCode: null, retryable: false };
  }
  async send(m: SmsProviderMessage) {
    this.singleCalls++;
    return this.result(m);
  }
  async sendBulk(ms: SmsProviderMessage[]) {
    this.bulkCalls++;
    return ms.map((m) => this.result(m));
  }
  async balance(): Promise<number | null> {
    return 100;
  }
  /** The token in the link of the text sent to `to`. */
  tokenSentTo(to: string): string {
    const m = this.sent.filter((x) => x.to === to).at(-1);
    const hit = m?.message.match(/accept-invite\?token=([A-Za-z0-9_-]+)/);
    expect(hit, `a link text to ${to}`).toBeTruthy();
    return hit![1]!;
  }
}

describe("guardian invitations by text (parents with only a phone)", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let fake: FakeSms;
  let admin: string;
  let adminB: string;
  let teacher: string;
  let parent: string;
  const savedBase = process.env.ACCOUNT_LINK_BASE_URL;
  const A = () => ctx.ids.tenantA;
  const B = () => ctx.ids.tenantB;
  const owner = async (sql: string, p: unknown[] = []) => (await ctx.pool.query(sql, p)).rows as any[];
  const phone = (n: number) => `2547000000${String(n).padStart(2, "0")}`;
  const local = (n: number) => `0700000${String(n).padStart(3, "0")}`; // 0700000nnn, the same number as 254700000nnn

  async function login(body: Record<string, unknown>): Promise<string> {
    const r = await ctx.app.inject({ method: "POST", url: body.email ? "/v1/auth/login/email" : "/v1/auth/login/login-id", payload: body });
    expect(r.statusCode, r.body).toBe(200);
    return r.json().token as string;
  }
  const call = (method: "GET" | "POST", url: string, token?: string, payload?: unknown, tenant?: string) =>
    ctx.app.inject({
      method,
      url,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(tenant ? { "x-tenant-id": tenant } : {}) },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });

  async function seed(o: { phone?: string | null; email?: string | null; tenant?: string } = {}) {
    const tenant = o.tenant ?? A();
    const learner = (await owner(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, 'Text Learner', 'female') RETURNING id`, [tenant, "S" + randomUUID().slice(0, 8)]))[0].id as string;
    const guardian = (
      await owner(`INSERT INTO guardians (tenant_id, full_name, email, phone) VALUES ($1, 'Text Guardian', $2, $3) RETURNING id`, [tenant, o.email ?? null, o.phone === undefined ? local(1) : o.phone])
    )[0].id as string;
    await owner(`INSERT INTO guardian_links (tenant_id, guardian_id, learner_id, relationship) VALUES ($1, $2, $3, 'mother')`, [tenant, guardian, learner]);
    return { tenant, learner, guardian };
  }
  /** A guardian with its own number: 0700000{n} (so tests never share a number). */
  let counter = 10;
  const seedPhone = (extra: { tenant?: string; phone?: string | null } = {}) => seed({ ...extra, phone: extra.phone === undefined ? local(counter++) : extra.phone });
  const invite = (g: { tenant: string; guardian: string; learner: string }, method: "email" | "sms" = "sms", token = admin) =>
    call("POST", `/v1/tenants/${g.tenant}/guardians/${g.guardian}/invitations`, token, { learner_id: g.learner, method }, g.tenant);
  const accept = (token: string, contact: string, extra: Record<string, unknown> = {}, bearer?: string, confirm = true) =>
    call("POST", "/v1/guardian-invitations/accept", bearer, { token, contact, confirm, ...extra });
  const preview = (token: string) => call("POST", "/v1/guardian-invitations/preview", undefined, { token });
  const smsRows = (tenant = A()) => owner(`SELECT * FROM sms_messages WHERE tenant_id = $1 ORDER BY created_at, id`, [tenant]);
  const phoneOf = async (g: { guardian: string }) => (await owner(`SELECT phone FROM guardians WHERE id = $1`, [g.guardian]))[0].phone as string;
  const setLimit = (tenant: string, n: number) => owner(`UPDATE sms_settings SET monthly_limit = $2 WHERE tenant_id = $1`, [tenant, n]);
  const invitationRow = async (id: string) => (await owner(`SELECT * FROM guardian_invitations WHERE id = $1`, [id]))[0];
  const post = (path: string, token: string | undefined, payload: unknown, tenant = A()) =>
    ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${tenant}${path}`,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "x-tenant-id": tenant },
      payload: payload as Record<string, unknown>,
    });

  beforeAll(async () => {
    process.env.ACCOUNT_LINK_BASE_URL = BASE;
    ctx = await createTestApp();
    admin = await login({ email: "admin-a@example.com", password: PASSWORD });
    teacher = await login({ tenantId: A(), loginId: "TC-0001", password: PASSWORD });
    parent = await login({ tenantId: A(), loginId: "PT-0001", password: PASSWORD });
    const bId = randomUUID();
    const hash = (await owner(`SELECT password_hash AS h FROM users WHERE id = $1`, [ctx.ids.adminA]))[0].h as string;
    await owner(`INSERT INTO users (id, email, password_hash, full_name, status) VALUES ($1, 'admin-b-sms@example.com', $2, 'Admin B', 'active')`, [bId, hash]);
    await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'school_admin', 'AD-0001')`, [bId, B()]);
    adminB = await login({ email: "admin-b-sms@example.com", password: PASSWORD });
  }, 120_000);
  afterAll(async () => {
    setSmsProviderForTesting(null);
    if (savedBase === undefined) delete process.env.ACCOUNT_LINK_BASE_URL;
    else process.env.ACCOUNT_LINK_BASE_URL = savedBase;
    await ctx.app.close();
    await ctx.pool.end();
  });
  beforeEach(async () => {
    fake = new FakeSms();
    setSmsProviderForTesting(fake);
    process.env.ACCOUNT_LINK_BASE_URL = BASE;
    await owner(`DELETE FROM auth_rate_buckets WHERE bucket_key LIKE 'bulk\\_%'`);
    await owner(`DELETE FROM sms_messages`);
    await setLimit(A(), 1000);
    await setLimit(B(), 1000);
  });

  describe("an invitation that was not texted proves nothing about the phone", () => {
    it("SMS off: the code comes back to the issuer with the reason, and without a session it is refused (401), with a session it still attaches", async () => {
      fake.configured = false;
      const g = await seedPhone();
      const r = await invite(g);
      expect(r.statusCode, r.body).toBe(201);
      const inv = r.json().invitation;
      expect(inv).toMatchObject({ method: "sms", delivery: "not_configured", sms_reason: "not_configured" });
      expect(inv.token).toMatch(/\S{20,}/);
      expect(fake.sent).toHaveLength(0);
      expect(await smsRows()).toHaveLength(0);
      expect((await invitationRow(inv.id)).delivery_status).toBe("not_configured");
      expect((await preview(inv.token)).json()).toMatchObject({ valid: true, contact_method: "sms", existing_account: true });
      const users0 = (await owner(`SELECT count(*)::int AS n FROM users`))[0].n;
      expect((await accept(inv.token, await phoneOf(g), { password: NEW_PW, full_name: "Nobody" })).statusCode).toBe(401);
      expect((await owner(`SELECT count(*)::int AS n FROM users`))[0].n).toBe(users0);
      expect((await invitationRow(inv.id)).status).toBe("pending");
      expect((await accept(inv.token, "0799999999", {}, parent)).statusCode).toBe(400);
      expect((await accept(inv.token, await phoneOf(g), {}, parent)).statusCode).toBe(200);
      expect((await owner(`SELECT user_id FROM guardian_accounts WHERE guardian_id = $1`, [g.guardian]))[0].user_id).toBe(ctx.ids.parentA);
    });

    it("no web address (ACCOUNT_LINK_BASE_URL unset or not an origin) means no text and the code comes back", async () => {
      for (const value of [undefined, "http://localhost:5199/some/path", "not a url"]) {
        if (value === undefined) delete process.env.ACCOUNT_LINK_BASE_URL;
        else process.env.ACCOUNT_LINK_BASE_URL = value;
        const g = await seedPhone();
        const r = await invite(g);
        expect(r.statusCode, r.body).toBe(201);
        expect(r.json().invitation, String(value)).toMatchObject({ delivery: "not_configured", sms_reason: "not_configured" });
        expect(r.json().invitation.token).toBeTruthy();
      }
      expect(fake.sent).toHaveLength(0);
    });

    it("over the school's monthly limit, a number that is not a Kenyan mobile, or a Celcom refusal: the code comes back with the reason, nothing is accepted without a session", async () => {
      await setLimit(A(), 0);
      const limited = await seedPhone();
      const a = (await invite(limited)).json().invitation;
      expect(a).toMatchObject({ delivery: "not_configured", sms_reason: "refused_limit" });
      expect(a.token).toBeTruthy();
      expect((await invitationRow(a.id)).delivery_status).toBe("not_configured");
      expect((await accept(a.token, await phoneOf(limited), { password: NEW_PW })).statusCode).toBe(401);
      await setLimit(A(), 1000);

      const bad = await seedPhone({ phone: "12345" });
      const b = (await invite(bad)).json().invitation;
      expect(b).toMatchObject({ delivery: "not_configured", sms_reason: "invalid_number" });
      expect(b.token).toBeTruthy();

      const refused = await seedPhone();
      fake.failTo.add(`254${(await phoneOf(refused)).slice(1)}`);
      const c = (await invite(refused)).json().invitation;
      expect(c).toMatchObject({ delivery: "failed", sms_reason: "failed" });
      expect(c.token).toBeTruthy();
      expect((await invitationRow(c.id)).delivery_status).toBe("failed");
      // none of the three can make an account without a session
      expect((await accept(c.token, await phoneOf(refused), { password: NEW_PW })).statusCode).toBe(401);
      // and no stored text holds a token
      for (const row of await smsRows()) for (const t of [a.token, b.token, c.token]) expect(row.body).not.toContain(t);
    });
  });

  describe("a texted invitation", () => {
    it("is texted with the link, the token is not in the answer, the text log has [link], and the invitation is recorded as delivered", async () => {
      const g = await seedPhone({ phone: "0700000555" });
      const r = await invite(g);
      expect(r.statusCode, r.body).toBe(201);
      const inv = r.json().invitation;
      expect(inv).toMatchObject({ method: "sms", delivery: "sms_sent", phone_hint: "***555" });
      expect(inv.token).toBeUndefined();
      expect(inv.sms_reason).toBeUndefined();
      expect(fake.sent).toHaveLength(1);
      const token = fake.tokenSentTo("254700000555");
      expect(r.body).not.toContain(token);
      expect(fake.sent[0]!.message).toContain(`${BASE}/accept-invite?token=${token}`);
      expect(fake.sent[0]!.message).toMatch(/^School A: You're invited to the parent app\. Open http/);
      expect(fake.sent[0]!.message).toMatch(/The link expires on \d{1,2} [A-Z][a-z]{2}\.$/);
      const rows = await smsRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ purpose: "invitation", status: "sent", source_id: inv.id, guardian_id: g.guardian, dedupe_key: `invitation:${inv.id}` });
      expect(rows[0].body).toContain("[link]");
      expect(rows[0].body).not.toContain(token);
      expect(JSON.stringify(rows)).not.toContain(token);
      expect(await invitationRow(inv.id)).toMatchObject({ delivery_status: "sent", status: "pending" });
      // the listing shows it as texted, the number masked, no token
      const list = await call("GET", `/v1/tenants/${A()}/guardian-invitations?status=pending`, admin, undefined, A());
      const listed = list.json().invitations.find((x: any) => x.id === inv.id);
      expect(listed).toMatchObject({ contact_method: "sms", contact_hint: "***555", delivery_status: "sent" });
      expect(JSON.stringify(list.json())).not.toContain(token);
      // the preview asks for a password: a new account will be made
      expect((await preview(token)).json()).toMatchObject({ valid: true, school_name: "School A", contact_method: "sms", existing_account: false });
    });

    it("makes an account with no e-mail, a parent login ID and the chosen password; texts the login ID (never the password); signs in with the school code", async () => {
      const g = await seedPhone({ phone: "0700000601" });
      const inv = (await invite(g)).json().invitation;
      const token = fake.tokenSentTo("254700000601");
      const users0 = (await owner(`SELECT count(*)::int AS n FROM users`))[0].n;

      // negative first: wrong number, no password, no confirmation, a weak password, a different school's code: nothing is made
      expect((await accept(token, "0799999999", { password: NEW_PW })).statusCode).toBe(400);
      expect((await accept(token, "+254 700 000 602", { password: NEW_PW })).statusCode).toBe(400); // another number with the same prefix
      expect((await accept(token, "0700000601", {})).statusCode).toBe(400); // no password, no session
      expect((await accept(token, "0700000601", { password: NEW_PW }, undefined, false)).statusCode).toBe(400);
      expect((await accept(token, "0700000601", { password: "short" })).statusCode).toBe(400);
      expect((await owner(`SELECT count(*)::int AS n FROM users`))[0].n).toBe(users0);
      expect((await invitationRow(inv.id)).status).toBe("pending");

      // the same number written another way is accepted
      const ok = await accept(token, "+254 700 000 601", { password: NEW_PW, full_name: "  Wanjiru Texted " });
      expect(ok.statusCode, ok.body).toBe(200);
      const body = ok.json();
      expect(body).toMatchObject({ status: "accepted", tenant_id: A(), school_code: "school-a", login_id_texted: true });
      expect(body.login_id).toMatch(/^PT-\d{4,}$/);
      expect(ok.body).not.toContain(NEW_PW);
      expect(ok.body).not.toContain(token);

      const u = (await owner(`SELECT u.* FROM users u JOIN school_memberships m ON m.user_id = u.id WHERE m.tenant_id = $1 AND m.login_id = $2`, [A(), body.login_id]))[0];
      expect(u).toMatchObject({ email: null, full_name: "Wanjiru Texted", status: "active", must_change_password: false });
      expect(u.password_hash).toMatch(/^\$argon2id\$/);
      expect(await verifyPassword(NEW_PW, u.password_hash)).toBe(true);
      expect((await owner(`SELECT count(*)::int AS n FROM users`))[0].n).toBe(users0 + 1);
      expect((await owner(`SELECT role FROM school_memberships WHERE user_id = $1`, [u.id])).map((r) => r.role)).toEqual(["parent"]);
      expect((await owner(`SELECT user_id, invitation_id FROM guardian_accounts WHERE guardian_id = $1 AND revoked_at IS NULL`, [g.guardian]))[0]).toEqual({ user_id: u.id, invitation_id: inv.id });
      expect(await invitationRow(inv.id)).toMatchObject({ status: "accepted", contact_verification: "delivered_token", accepted_by: u.id });

      // the login ID text: no password, no token; the invitation text is stored with [link]
      const rows = await smsRows();
      expect(rows.map((r) => r.dedupe_key)).toEqual([`invitation:${inv.id}`, `invitation-login:${inv.id}`]);
      const loginText = fake.sent.at(-1)!;
      expect(loginText.to).toBe("254700000601");
      expect(loginText.message).toBe(`School A: Your parent login ID is ${body.login_id}. Sign in at ${BASE} with school code school-a.`);
      expect(rows[1]).toMatchObject({ purpose: "invitation", status: "sent", source_id: inv.id, guardian_id: g.guardian });
      expect(JSON.stringify(rows)).not.toContain(NEW_PW);
      expect(JSON.stringify(fake.sent)).not.toContain(NEW_PW);

      // the audit event: ids and a flag only
      const ev = (await owner(`SELECT detail::text AS d FROM security_audit_events WHERE event_type = 'guardian.invitation.accepted' AND tenant_id = $1 ORDER BY occurred_at DESC LIMIT 1`, [A()]))[0].d as string;
      expect(JSON.parse(ev)).toMatchObject({ invitationId: inv.id, newAccount: true });
      for (const secret of [token, NEW_PW, "Wanjiru", "0700000601", "254700000601"]) expect(ev).not.toContain(secret);

      // signing in: the school's address, the login ID and the password
      const wrong = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/login-id", payload: { tenantId: A(), loginId: body.login_id, password: "not-the-password-1" } });
      expect(wrong.statusCode).toBe(401);
      const other = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/login-id", payload: { tenantId: B(), loginId: body.login_id, password: NEW_PW } });
      expect(other.statusCode).toBe(401); // another school does not know this login ID
      const signedIn = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/login-id", payload: { tenantId: A(), loginId: body.login_id.toLowerCase(), password: NEW_PW } });
      expect(signedIn.statusCode, signedIn.body).toBe(200);
      const links = await call("GET", "/v1/me/guardian-links", signedIn.json().token);
      expect(links.json().links).toEqual([{ tenant_id: A(), guardian_id: g.guardian, learner_id: g.learner }]);

      // the link works once
      expect((await accept(token, "0700000601", { password: NEW_PW })).statusCode).toBe(400);
      expect((await preview(token)).json()).toEqual({ valid: false });
    });

    it("a failing login-ID text never undoes the account: the answer still carries the login ID and says it was not texted", async () => {
      const g = await seedPhone({ phone: "0700000611" });
      await invite(g);
      const token = fake.tokenSentTo("254700000611");
      fake.configured = true;
      fake.failTo.add("254700000611");
      const ok = await accept(token, "0700000611", { password: NEW_PW });
      expect(ok.statusCode, ok.body).toBe(200);
      expect(ok.json().login_id).toMatch(/^PT-/);
      expect(ok.json().login_id_texted).toBe(false);
      expect((await owner(`SELECT count(*)::int AS n FROM guardian_accounts WHERE guardian_id = $1 AND revoked_at IS NULL`, [g.guardian]))[0].n).toBe(1);
    });

    it("a signed-in person who accepts attaches to their own account (no new account, no login ID text)", async () => {
      const g = await seedPhone({ phone: "0700000621" });
      await invite(g);
      const token = fake.tokenSentTo("254700000621");
      const users0 = (await owner(`SELECT count(*)::int AS n FROM users`))[0].n;
      const ok = await accept(token, "0700000621", { password: NEW_PW }, parent);
      expect(ok.statusCode, ok.body).toBe(200);
      expect(ok.json()).toEqual({ status: "accepted", tenant_id: A() });
      expect((await owner(`SELECT count(*)::int AS n FROM users`))[0].n).toBe(users0);
      expect((await owner(`SELECT user_id FROM guardian_accounts WHERE guardian_id = $1`, [g.guardian]))[0].user_id).toBe(ctx.ids.parentA);
      expect(fake.sent).toHaveLength(1); // only the invitation text
    });

    it("an expired, revoked or superseded link makes nothing; neither does a guardian who already has a login", async () => {
      const expired = await seedPhone({ phone: "0700000631" });
      const e = (await invite(expired)).json().invitation;
      await owner(`UPDATE guardian_invitations SET created_at = now() - interval '5 days', expires_at = now() - interval '1 day' WHERE id = $1`, [e.id]);
      const eTok = fake.tokenSentTo("254700000631");
      expect((await accept(eTok, "0700000631", { password: NEW_PW })).statusCode).toBe(400);
      expect((await preview(eTok)).json()).toEqual({ valid: false });

      const revoked = await seedPhone({ phone: "0700000632" });
      const r = (await invite(revoked)).json().invitation;
      const rTok = fake.tokenSentTo("254700000632");
      expect((await call("POST", `/v1/tenants/${A()}/guardian-invitations/${r.id}/revoke`, admin, {}, A())).statusCode).toBe(200);
      expect((await accept(rTok, "0700000632", { password: NEW_PW })).statusCode).toBe(400);

      const again = await seedPhone({ phone: "0700000633" });
      await invite(again);
      const first = fake.tokenSentTo("254700000633");
      await invite(again); // the resend supersedes the first link
      const second = fake.tokenSentTo("254700000633");
      expect(second).not.toBe(first);
      expect((await accept(first, "0700000633", { password: NEW_PW })).statusCode).toBe(400);
      expect((await accept(second, "0700000633", { password: NEW_PW })).statusCode).toBe(200);
      // a guardian with a live login cannot be invited again until the link is revoked
      expect((await invite(again)).statusCode).toBe(409);
    });

    it("the login ID read answers only the token holder, only for an account that very acceptance made", async () => {
      const g = await seedPhone({ phone: "0700000641" });
      await invite(g);
      const token = fake.tokenSentTo("254700000641");
      const { createHash } = await import("node:crypto");
      const h = createHash("sha256").update(token).digest("hex");
      const read = async (hash: string) => (await owner(`SELECT * FROM public.guardian_phone_login_for_token($1)`, [hash])).length;
      expect(await read(h)).toBe(0); // not accepted yet
      expect((await accept(token, "0700000641", { password: NEW_PW })).statusCode).toBe(200);
      expect(await read(h)).toBe(1);
      expect(await read(createHash("sha256").update("another-token-0123456789").digest("hex"))).toBe(0);
      expect(await read("not-a-hash")).toBe(0);
      await owner(`UPDATE guardian_invitations SET accepted_at = now() - interval '31 minutes' WHERE token_hash = $1`, [h]);
      expect(await read(h)).toBe(0); // after 30 minutes it is gone
    });
  });

  describe("e-mail invitations are unchanged", () => {
    it("an e-mail invitation is never texted, still returns its code when e-mail is off, and makes an account that has the e-mail address", async () => {
      const email = `texts-${randomUUID().slice(0, 8)}@example.com`;
      const g = await seed({ email, phone: local(901) });
      const r = await invite(g, "email");
      expect(r.statusCode, r.body).toBe(201);
      expect(r.json().invitation).toMatchObject({ method: "email", delivery: "not_configured" });
      expect(r.json().invitation.sms_reason).toBeUndefined();
      expect(fake.sent).toHaveLength(0);
      expect(await smsRows()).toHaveLength(0);
      const token = r.json().invitation.token as string;
      expect((await preview(token)).json()).toMatchObject({ contact_method: "email", existing_account: false });
      const ok = await accept(token, email, { password: NEW_PW });
      expect(ok.statusCode, ok.body).toBe(200);
      expect(ok.json()).toEqual({ status: "accepted", tenant_id: A() });
      expect((await owner(`SELECT email FROM users WHERE email = $1`, [email]))).toHaveLength(1);
      expect(fake.sent).toHaveLength(0);
    });
  });

  describe("who may and who may not", () => {
    it("a teacher, a parent, nobody and another school's administrator cannot invite by text; nothing is texted", async () => {
      const g = await seedPhone();
      for (const [who, tok, code] of [["teacher", teacher, 403], ["parent", parent, 403], ["anonymous", undefined, 401], ["admin of another school", adminB, 403]] as const) {
        const r = await call("POST", `/v1/tenants/${g.tenant}/guardians/${g.guardian}/invitations`, tok, { learner_id: g.learner, method: "sms" }, g.tenant);
        expect(r.statusCode, `${who}: ${r.body}`).toBe(code);
      }
      expect(fake.sent).toHaveLength(0);
      expect(await smsRows()).toHaveLength(0);
      expect((await owner(`SELECT count(*)::int AS n FROM guardian_invitations WHERE guardian_id = $1`, [g.guardian]))[0].n).toBe(0);
    });

    it("another school's guardian is not found, and a text sent for school B is logged for school B only", async () => {
      const gB = await seedPhone({ tenant: B() });
      expect((await call("POST", `/v1/tenants/${A()}/guardians/${gB.guardian}/invitations`, admin, { learner_id: gB.learner, method: "sms" }, A())).statusCode).toBe(404);
      expect(fake.sent).toHaveLength(0);
      const ok = await call("POST", `/v1/tenants/${B()}/guardians/${gB.guardian}/invitations`, adminB, { learner_id: gB.learner, method: "sms" }, B());
      expect(ok.statusCode, ok.body).toBe(201);
      expect(ok.json().invitation.delivery).toBe("sms_sent");
      expect(await smsRows(A())).toHaveLength(0);
      expect(await smsRows(B())).toHaveLength(1);
      expect(fake.sent[0]!.message.startsWith("School B: ")).toBe(true);
      // the school B parent's account belongs to school B only
      const phoneB = await phoneOf(gB);
      const token = fake.tokenSentTo(`254${phoneB.slice(1)}`);
      const done = await accept(token, phoneB, { password: NEW_PW });
      expect(done.statusCode, done.body).toBe(200);
      expect(done.json()).toMatchObject({ tenant_id: B(), school_code: "school-b" });
      const asA = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/login-id", payload: { tenantId: A(), loginId: done.json().login_id, password: NEW_PW } });
      expect(asA.statusCode).toBe(401);
    });
  });

  describe("bulk guardians-phone", () => {
    const bulk = (token: string | undefined, guardians: string[]) => post("/bulk-invitations/guardians-phone", token, { guardians: guardians.map((guardian_id) => ({ guardian_id })) });

    it("texts every guardian with ONE text call; no token reaches the answer, the log or the audit; the code panel is not needed", async () => {
      const gs = [await seedPhone({ phone: "0700000701" }), await seedPhone({ phone: "0700000702" }), await seedPhone({ phone: "0700000703" })];
      const r = await bulk(admin, gs.map((g) => g.guardian));
      expect(r.statusCode, r.body).toBe(200);
      expect(r.headers["cache-control"]).toContain("no-store");
      expect(fake.bulkCalls).toBe(1);
      expect(fake.singleCalls).toBe(0);
      expect(fake.sent).toHaveLength(3);
      const j = r.json();
      expect(j.counts).toEqual({ requested: 3, created: 3, refused: 0, not_found: 0 });
      expect(j.texted).toBe(3);
      for (const x of j.results) {
        expect(x.invitation.delivery).toBe("sms_sent");
        expect(x.invitation.phone_hint).toMatch(/^\*\*\*70[123]$/);
        expect(x.invitation.token).toBeUndefined();
      }
      const tokens = ["254700000701", "254700000702", "254700000703"].map((to) => fake.tokenSentTo(to));
      for (const t of tokens) expect(r.body).not.toContain(t);
      const rows = await smsRows();
      expect(rows).toHaveLength(3);
      expect(rows.every((x) => x.status === "sent" && x.body.includes("[link]"))).toBe(true);
      for (const t of tokens) expect(JSON.stringify(rows)).not.toContain(t);
      const detail = (await owner(`SELECT detail FROM security_audit_events WHERE event_type = 'account.invitations.bulk' AND tenant_id = $1 ORDER BY occurred_at DESC LIMIT 1`, [A()]))[0].detail;
      expect(detail).toMatchObject({ kind: "guardians", mode: "phone_invite", requested: 3, created: 3, texted: 3 });
      for (const t of tokens) expect(JSON.stringify(detail)).not.toContain(t);
      for (const g of gs) expect((await owner(`SELECT delivery_status FROM guardian_invitations WHERE guardian_id = $1`, [g.guardian]))[0].delivery_status).toBe("sent");
      // a texted one can make an account
      expect((await accept(tokens[0]!, "0700000701", { password: NEW_PW })).statusCode).toBe(200);
    });

    it("SMS off: every created guardian gets the code as before, with the reason; nothing is logged", async () => {
      fake.configured = false;
      const gs = [await seedPhone(), await seedPhone()];
      const r = await bulk(admin, gs.map((g) => g.guardian));
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json().texted).toBe(0);
      for (const x of r.json().results) {
        expect(x.invitation).toMatchObject({ delivery: "manual_sms_code", sms_reason: "not_configured" });
        expect(x.invitation.token).toMatch(/\S{20,}/);
      }
      expect(await smsRows()).toHaveLength(0);
      expect(fake.sent).toHaveLength(0);
    });

    it("over the school's limit part-way: the texts that fit go, the rest get their code with refused_limit; a bad number gets its code too", async () => {
      await setLimit(A(), 4); // an invitation text is 2 segments (the link alone is about 90 characters), so two fit
      const gs = [await seedPhone({ phone: "0700000711" }), await seedPhone({ phone: "0700000712" }), await seedPhone({ phone: "0700000713" })];
      const r = await bulk(admin, gs.map((g) => g.guardian));
      expect(r.statusCode, r.body).toBe(200);
      const res = r.json().results as any[];
      expect(res.map((x) => x.invitation.delivery)).toEqual(["sms_sent", "sms_sent", "manual_sms_code"]);
      expect(res[2].invitation).toMatchObject({ sms_reason: "refused_limit" });
      expect(res[2].invitation.token).toBeTruthy();
      expect(r.json().texted).toBe(2);
      expect((await owner(`SELECT delivery_status FROM guardian_invitations WHERE guardian_id = $1`, [gs[2]!.guardian]))[0].delivery_status).toBe("not_configured");

      await setLimit(A(), 1000);
      const bad = await seedPhone({ phone: "12345" });
      const good = await seedPhone({ phone: "0700000714" });
      const r2 = await bulk(admin, [bad.guardian, good.guardian]);
      const res2 = r2.json().results as any[];
      expect(res2[0].invitation).toMatchObject({ delivery: "manual_sms_code", sms_reason: "invalid_number" });
      expect(res2[1].invitation.delivery).toBe("sms_sent");
    });

    it("who may not: a teacher, a parent, nobody and another school's administrator get nothing made or sent", async () => {
      const g = await seedPhone();
      for (const [tok, code] of [[teacher, 403], [parent, 403], [undefined, 401], [adminB, 403]] as const) {
        expect((await bulk(tok, [g.guardian])).statusCode).toBe(code);
      }
      expect(fake.sent).toHaveLength(0);
      expect((await owner(`SELECT count(*)::int AS n FROM guardian_invitations WHERE guardian_id = $1`, [g.guardian]))[0].n).toBe(0);
    });
  });
});
