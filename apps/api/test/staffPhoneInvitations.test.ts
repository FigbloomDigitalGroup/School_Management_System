import { createHash, randomUUID } from "node:crypto";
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
 * Drivers invited by phone number (migration 204, docs/ACCOUNT-LIFECYCLE.md "Drivers invited by text", docs/SMS.md), through the real
 * figbloom_app login and a FAKE Celcom: nothing here calls the real API, and every number is a 2547000007xx test number. The invariants:
 *   - the invitation link is texted; the one-time token is never in the answer, the stored text, the audit event or a log;
 *   - only a TEXTED phone invitation can make an account; a text that did not go revokes the invitation and the call fails, so an
 *     untexted phone invitation is never left open and its code is never shown;
 *   - the account has no e-mail, a DR- login ID and the chosen password, and is linked to the staff record it was invited from; the
 *     login ID is texted (never the password);
 *   - only a driver, only by a school administrator of the school; e-mail invitations are unchanged.
 */
const PASSWORD = "correct-horse-battery";
const NEW_PW = "brand-new-passw0rd";
const BASE = "http://localhost:5199";

class FakeSms implements SmsProvider {
  configured = true;
  sent: SmsProviderMessage[] = [];
  failTo = new Set<string>();
  private result(m: SmsProviderMessage): SmsProviderResult {
    this.sent.push(m);
    if (this.failTo.has(m.to)) return { clientId: m.clientId, ok: false, providerMessageId: null, errorCode: "low_credit", retryable: false };
    return { clientId: m.clientId, ok: true, providerMessageId: `fake-${this.sent.length}`, errorCode: null, retryable: false };
  }
  async send(m: SmsProviderMessage) {
    return this.result(m);
  }
  async sendBulk(ms: SmsProviderMessage[]) {
    return ms.map((m) => this.result(m));
  }
  async balance(): Promise<number | null> {
    return 100;
  }
  /** The token in the link of the last text sent to `to`. */
  tokenSentTo(to: string): string {
    const m = this.sent.filter((x) => x.to === to).at(-1);
    const hit = m?.message.match(/accept-invite\?token=([A-Za-z0-9_-]+)/);
    expect(hit, `a link text to ${to}`).toBeTruthy();
    return hit![1]!;
  }
}

describe("drivers invited by phone number", () => {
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
  const sha = (t: string) => createHash("sha256").update(t).digest("hex");

  async function login(body: Record<string, unknown>): Promise<string> {
    const r = await ctx.app.inject({ method: "POST", url: body.email ? "/v1/auth/login/email" : "/v1/auth/login/login-id", payload: body });
    expect(r.statusCode, r.body).toBe(200);
    return r.json().token as string;
  }
  const invite = (payload: Record<string, unknown>, token: string | null = admin, tenant = A()) =>
    ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${tenant}/invitations`,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "x-tenant-id": tenant },
      payload,
    });
  const accept = (token: string, extra: Record<string, unknown> = {}, bearer?: string) =>
    ctx.app.inject({
      method: "POST",
      url: "/v1/invitations/accept",
      headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
      payload: { token, password: NEW_PW, ...extra },
    });
  /** A driver's staff record with its own number (0700000{n}). */
  async function seedDriver(o: { tenant?: string; phone?: string | null; name?: string } = {}) {
    const tenant = o.tenant ?? A();
    const id = (
      await owner(`INSERT INTO staff_members (tenant_id, full_name, classification, phone) VALUES ($1, $2, 'driver', $3) RETURNING id`, [
        tenant,
        o.name ?? "Otieno Driver",
        o.phone === undefined ? null : o.phone,
      ])
    )[0].id as string;
    return { tenant, id };
  }
  const tokenRow = async (id: string) => (await owner(`SELECT * FROM account_tokens WHERE id = $1`, [id]))[0];
  const openPhoneInvites = async (phone: string) =>
    (await owner(`SELECT id FROM account_tokens WHERE kind = 'invitation' AND phone = $1 AND used_at IS NULL AND revoked_at IS NULL`, [phone])).length;
  const smsRows = (tenant = A()) => owner(`SELECT * FROM sms_messages WHERE tenant_id = $1 ORDER BY created_at, id`, [tenant]);
  const setLimit = (tenant: string, n: number) => owner(`UPDATE sms_settings SET monthly_limit = $2 WHERE tenant_id = $1`, [tenant, n]);
  const userCount = async () => (await owner(`SELECT count(*)::int AS n FROM users`))[0].n as number;

  beforeAll(async () => {
    process.env.ACCOUNT_LINK_BASE_URL = BASE;
    ctx = await createTestApp();
    admin = await login({ email: "admin-a@example.com", password: PASSWORD });
    teacher = await login({ tenantId: A(), loginId: "TC-0001", password: PASSWORD });
    parent = await login({ tenantId: A(), loginId: "PT-0001", password: PASSWORD });
    const bId = randomUUID();
    const hash = (await owner(`SELECT password_hash AS h FROM users WHERE id = $1`, [ctx.ids.adminA]))[0].h as string;
    await owner(`INSERT INTO users (id, email, password_hash, full_name, status) VALUES ($1, 'admin-b-driver@example.com', $2, 'Admin B', 'active')`, [bId, hash]);
    await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'school_admin', 'AD-0001')`, [bId, B()]);
    adminB = await login({ email: "admin-b-driver@example.com", password: PASSWORD });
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
    await owner(`DELETE FROM sms_messages`);
    await setLimit(A(), 1000);
    await setLimit(B(), 1000);
  });

  it("texts the link; the answer has no token; the text log has [link]; the invitation is recorded as texted and names the staff record", async () => {
    const d = await seedDriver({ phone: "0700 000 701" });
    const r = await invite({ phone: "0700 000 701", role: "driver", staff_id: d.id, full_name: "Otieno Driver" });
    expect(r.statusCode, r.body).toBe(201);
    const inv = r.json().invitation;
    expect(inv).toMatchObject({ role: "driver", delivery: "sms_sent", phone_hint: "***701" });
    expect(inv.token).toBeUndefined();
    expect(fake.sent).toHaveLength(1);
    const text = fake.sent[0]!;
    expect(text.to).toBe("254700000701");
    expect(text.message).toMatch(new RegExp(`^School A: You're invited to sign in as a driver\\. Open ${BASE}/accept-invite\\?token=[A-Za-z0-9_-]{40,} to set your password\\. The link expires on \\d{1,2} [A-Z][a-z]{2}\\.$`));
    const token = fake.tokenSentTo("254700000701");
    expect(r.body).not.toContain(token);

    const rows = await smsRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ purpose: "invitation", status: "sent", source_id: inv.id, guardian_id: null, dedupe_key: `staff-invitation:${inv.id}` });
    expect(rows[0].body).toContain("[link]");
    expect(rows[0].body).not.toContain(token);

    const row = await tokenRow(inv.id);
    expect(row).toMatchObject({ kind: "invitation", email: null, phone: "254700000701", role: "driver", staff_id: d.id, full_name: "Otieno Driver", used_at: null, revoked_at: null });
    expect(row.texted_at).not.toBeNull();
    expect(row.token_hash).toBe(sha(token));

    const ev = (await owner(`SELECT detail::text AS d FROM security_audit_events WHERE event_type = 'account.invitation.created' AND tenant_id = $1 ORDER BY occurred_at DESC LIMIT 1`, [A()]))[0].d as string;
    expect(JSON.parse(ev)).toMatchObject({ invitationId: inv.id, role: "driver", method: "sms", staffId: d.id });
    for (const secret of [token, "254700000701", "0700000701"]) expect(ev).not.toContain(secret);
  });

  it("makes an account with no e-mail, a DR- login ID and the chosen password, linked to the staff record; texts the login ID (never the password); signs in with the school code", async () => {
    const d = await seedDriver({ phone: "0700000711" });
    const inv = (await invite({ phone: "0700000711", role: "driver", staff_id: d.id, full_name: "Otieno Driver" })).json().invitation;
    const token = fake.tokenSentTo("254700000711");
    const users0 = await userCount();

    // a weak or missing password makes nothing
    expect((await accept(token, { password: "short" })).statusCode).toBe(400);
    expect(await userCount()).toBe(users0);
    expect((await tokenRow(inv.id)).used_at).toBeNull();

    const ok = await accept(token, { full_name: "  Otieno Ouma " });
    expect(ok.statusCode, ok.body).toBe(200);
    const body = ok.json();
    expect(body).toMatchObject({ status: "accepted", tenant_id: A(), school_code: "school-a", login_id_texted: true });
    expect(body.login_id).toMatch(/^DR-\d{4,}$/);
    expect(ok.body).not.toContain(NEW_PW);
    expect(ok.body).not.toContain(token);

    const u = (await owner(`SELECT u.* FROM users u JOIN school_memberships m ON m.user_id = u.id WHERE m.tenant_id = $1 AND m.login_id = $2`, [A(), body.login_id]))[0];
    expect(u).toMatchObject({ email: null, full_name: "Otieno Ouma", status: "active", must_change_password: false });
    expect(await verifyPassword(NEW_PW, u.password_hash)).toBe(true);
    expect(await userCount()).toBe(users0 + 1);
    expect((await owner(`SELECT role FROM school_memberships WHERE user_id = $1`, [u.id])).map((x) => x.role)).toEqual(["driver"]);
    expect((await owner(`SELECT user_id FROM staff_members WHERE id = $1`, [d.id]))[0].user_id).toBe(u.id);
    expect(await tokenRow(inv.id)).toMatchObject({ user_id: u.id });

    // the login ID text: no password, no token
    const rows = await smsRows();
    expect(rows.map((x) => x.dedupe_key)).toEqual([`staff-invitation:${inv.id}`, `staff-invitation-login:${inv.id}`]);
    const loginText = fake.sent.at(-1)!;
    expect(loginText.to).toBe("254700000711");
    expect(loginText.message).toBe(`School A: Your driver login ID is ${body.login_id}. Sign in at ${BASE} with school code school-a.`);
    expect(JSON.stringify(rows)).not.toContain(NEW_PW);
    expect(JSON.stringify(fake.sent)).not.toContain(NEW_PW);

    // the audit events: ids and flags only
    const accepted = (await owner(`SELECT detail::text AS d FROM security_audit_events WHERE event_type = 'account.invitation.accepted' AND tenant_id = $1 ORDER BY occurred_at DESC LIMIT 1`, [A()]))[0].d as string;
    expect(JSON.parse(accepted)).toEqual({ invitationId: inv.id, role: "driver", method: "sms" });
    const linked = (await owner(`SELECT detail FROM security_audit_events WHERE event_type = 'directory.staff.linked_on_invitation' AND tenant_id = $1 ORDER BY occurred_at DESC LIMIT 1`, [A()]))[0].detail;
    expect(linked).toEqual({ invitationId: inv.id, staffId: d.id });

    // signing in: the school, the login ID and the password
    const wrong = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/login-id", payload: { tenantId: A(), loginId: body.login_id, password: "not-the-password-1" } });
    expect(wrong.statusCode).toBe(401);
    const other = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/login-id", payload: { tenantId: B(), loginId: body.login_id, password: NEW_PW } });
    expect(other.statusCode).toBe(401);
    const signedIn = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/login-id", payload: { tenantId: A(), loginId: body.login_id, password: NEW_PW } });
    expect(signedIn.statusCode, signedIn.body).toBe(200);

    // the link works once
    expect((await accept(token)).statusCode).toBe(400);
  });

  it("a signed-in person on the accepting browser changes nothing: a phone invitation always makes a new driver account", async () => {
    await seedDriver({ phone: "0700000721" });
    await invite({ phone: "0700000721", role: "driver" });
    const token = fake.tokenSentTo("254700000721");
    const r = await accept(token, {}, parent);
    expect(r.statusCode, r.body).toBe(200);
    const made = (await owner(`SELECT user_id FROM account_tokens WHERE token_hash = $1`, [sha(token)]))[0].user_id as string;
    expect(made).not.toBe(ctx.ids.parentA);
    expect((await owner(`SELECT role FROM school_memberships WHERE user_id = $1 AND tenant_id = $2`, [ctx.ids.parentA, A()]))[0].role).toBe("parent");
    // with no staff record named, nothing is linked
    expect((await owner(`SELECT count(*)::int AS n FROM staff_members WHERE user_id = $1`, [made]))[0].n).toBe(0);
  });

  it("a failing login-ID text never undoes the account: the answer still carries the login ID and says it was not texted", async () => {
    await invite({ phone: "0700000731", role: "driver" });
    const token = fake.tokenSentTo("254700000731");
    fake.failTo.add("254700000731");
    const r = await accept(token);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ login_id_texted: false, school_code: "school-a" });
    expect(r.json().login_id).toMatch(/^DR-\d{4,}$/);
  });

  describe("a text that did not go leaves nothing open", () => {
    it("SMS off or no web address: 503 before anything is made; nothing is texted or logged", async () => {
      fake.configured = false;
      const r = await invite({ phone: "0700000741", role: "driver" });
      expect(r.statusCode, r.body).toBe(503);
      expect(r.body).not.toMatch(/token/i);
      expect(await openPhoneInvites("254700000741")).toBe(0);
      fake.configured = true;
      for (const value of [undefined, "http://localhost:5199/some/path"]) {
        if (value === undefined) delete process.env.ACCOUNT_LINK_BASE_URL;
        else process.env.ACCOUNT_LINK_BASE_URL = value;
        expect((await invite({ phone: "0700000741", role: "driver" })).statusCode, String(value)).toBe(503);
      }
      expect(fake.sent).toHaveLength(0);
      expect(await smsRows()).toHaveLength(0);
      expect((await owner(`SELECT count(*)::int AS n FROM account_tokens WHERE phone = '254700000741'`))[0].n).toBe(0);
    });

    it("over the school's monthly limit (409) or a Celcom refusal (503): the invitation is revoked and its link can never make an account", async () => {
      await setLimit(A(), 0);
      const limited = await invite({ phone: "0700000751", role: "driver" });
      expect(limited.statusCode, limited.body).toBe(409);
      expect(await openPhoneInvites("254700000751")).toBe(0);
      expect((await owner(`SELECT revoked_at, texted_at FROM account_tokens WHERE phone = '254700000751'`))[0]).toMatchObject({ texted_at: null });
      await setLimit(A(), 1000);

      fake.failTo.add("254700000752");
      const users0 = await userCount();
      const refused = await invite({ phone: "0700000752", role: "driver" });
      expect(refused.statusCode, refused.body).toBe(503);
      expect(await openPhoneInvites("254700000752")).toBe(0);
      const token = fake.tokenSentTo("254700000752"); // Celcom saw it but refused it
      expect((await accept(token)).statusCode).toBe(400);
      expect(await userCount()).toBe(users0);
    });

    it("an open phone invitation that was never texted cannot make an account (the database refuses it)", async () => {
      const token = "untexted-token-" + randomUUID();
      await owner(
        `INSERT INTO account_tokens (kind, token_hash, tenant_id, phone, role, created_by, expires_at) VALUES ('invitation', $1, $2, '254700000761', 'driver', $3, now() + interval '1 day')`,
        [sha(token), A(), ctx.ids.adminA],
      );
      const users0 = await userCount();
      expect((await accept(token)).statusCode).toBe(400);
      expect(await userCount()).toBe(users0);
    });

    it("a number that is not a Kenyan mobile is refused (400) and nothing is made", async () => {
      for (const phone of ["12345678", "0201234567", "+44 7700 900123"]) {
        const r = await invite({ phone, role: "driver" });
        expect(r.statusCode, phone).toBe(400);
      }
      expect(fake.sent).toHaveLength(0);
    });
  });

  it("a TEXTED new invitation replaces the open one to the same number or from the same staff record (send again; a number typed wrong stops working)", async () => {
    const d = await seedDriver({ phone: "0700000771" });
    const first = (await invite({ phone: "0700000772", role: "driver", staff_id: d.id })).json().invitation; // typed wrong
    const wrongToken = fake.tokenSentTo("254700000772");
    const second = (await invite({ phone: "0700000771", role: "driver", staff_id: d.id })).json().invitation;
    const third = await invite({ phone: "0700000771", role: "driver", staff_id: d.id }); // send again
    expect(third.statusCode, third.body).toBe(201);
    expect((await tokenRow(first.id)).revoked_at).not.toBeNull();
    expect((await tokenRow(second.id)).revoked_at).not.toBeNull();
    expect(await openPhoneInvites("254700000771")).toBe(1);
    expect(await openPhoneInvites("254700000772")).toBe(0);
    expect((await accept(wrongToken)).statusCode).toBe(400);
    const revoked = await owner(
      `SELECT detail FROM security_audit_events WHERE event_type = 'account.invitation.revoked' AND detail->>'invitationId' = ANY($1::text[]) ORDER BY occurred_at`,
      [[first.id, second.id]],
    );
    expect(revoked.map((r) => r.detail)).toEqual([
      { invitationId: first.id, replacedBy: second.id },
      { invitationId: second.id, replacedBy: third.json().invitation.id },
    ]);
    const r = await accept(fake.tokenSentTo("254700000771"));
    expect(r.statusCode, r.body).toBe(200);
    expect((await owner(`SELECT user_id FROM staff_members WHERE id = $1`, [d.id]))[0].user_id).not.toBeNull();
  });

  it("a resend whose text does not go leaves the link the driver already has working", async () => {
    const d = await seedDriver({ phone: "0700000775" });
    const first = (await invite({ phone: "0700000775", role: "driver", staff_id: d.id })).json().invitation;
    const firstToken = fake.tokenSentTo("254700000775");
    await setLimit(A(), 0);
    expect((await invite({ phone: "0700000775", role: "driver", staff_id: d.id })).statusCode).toBe(409);
    await setLimit(A(), 1000);
    fake.failTo.add("254700000775");
    expect((await invite({ phone: "0700000775", role: "driver", staff_id: d.id })).statusCode).toBe(503);
    fake.failTo.clear();
    expect((await tokenRow(first.id)).revoked_at).toBeNull();
    expect(await openPhoneInvites("254700000775")).toBe(1);
    const r = await accept(firstToken);
    expect(r.statusCode, r.body).toBe(200);
  });

  describe("who and what may be invited by phone", () => {
    it("only a driver; e-mail and phone together, or a staff record without a phone, is refused", async () => {
      for (const role of ["teacher", "staff", "school_admin"]) {
        expect((await invite({ phone: "0700000781", role })).statusCode, role).toBe(400);
      }
      expect((await invite({ phone: "0700000781", email: "x@example.com", role: "driver" })).statusCode).toBe(400);
      const d = await seedDriver();
      expect((await invite({ staff_id: d.id, role: "driver" })).statusCode).toBe(400);
      expect((await invite({ staff_id: d.id, email: "y@example.com", role: "driver" })).statusCode).toBe(400);
      expect(fake.sent).toHaveLength(0);
    });

    it("a teacher, a parent, nobody and another school's administrator cannot invite; nothing is texted", async () => {
      expect((await invite({ phone: "0700000791", role: "driver" }, teacher)).statusCode).toBe(403);
      expect((await invite({ phone: "0700000791", role: "driver" }, parent)).statusCode).toBe(403);
      expect((await invite({ phone: "0700000791", role: "driver" }, null)).statusCode).toBe(401);
      expect([401, 403]).toContain((await invite({ phone: "0700000791", role: "driver" }, adminB)).statusCode);
      expect(fake.sent).toHaveLength(0);
      expect(await openPhoneInvites("254700000791")).toBe(0);
    });

    it("another school's staff record is not found; an archived one is not found; one that already has a sign-in is refused", async () => {
      const other = await seedDriver({ tenant: B() });
      expect((await invite({ phone: "0700000792", role: "driver", staff_id: other.id })).statusCode).toBe(404);
      const archived = await seedDriver();
      await owner(`UPDATE staff_members SET active = false, archived_at = now() WHERE id = $1`, [archived.id]);
      expect((await invite({ phone: "0700000792", role: "driver", staff_id: archived.id })).statusCode).toBe(404);
      const linked = await seedDriver();
      await owner(`UPDATE staff_members SET user_id = $2 WHERE id = $1`, [linked.id, ctx.ids.teacherA]);
      expect((await invite({ phone: "0700000792", role: "driver", staff_id: linked.id })).statusCode).toBe(409);
      expect(fake.sent).toHaveLength(0);
    });

    it("school B's administrator invites for school B, and the text is logged for school B only", async () => {
      const r = await invite({ phone: "0700000793", role: "driver" }, adminB, B());
      expect(r.statusCode, r.body).toBe(201);
      expect(await smsRows(B())).toHaveLength(1);
      expect(await smsRows(A())).toHaveLength(0);
      const accepted = await accept(fake.tokenSentTo("254700000793"));
      expect(accepted.statusCode, accepted.body).toBe(200);
      expect(accepted.json()).toMatchObject({ tenant_id: B() });
    });
  });

  it("the login ID read answers only the token holder, only for the account that very acceptance made, only for 30 minutes", async () => {
    await invite({ phone: "0700000801", role: "driver" });
    const token = fake.tokenSentTo("254700000801");
    const read = async (hash: string) => (await owner(`SELECT * FROM public.account_phone_login_for_token($1)`, [hash])).length;
    expect(await read(sha(token))).toBe(0); // not accepted yet
    expect((await accept(token)).statusCode).toBe(200);
    expect(await read(sha(token))).toBe(1);
    expect(await read(sha("another-token-0123456789"))).toBe(0);
    expect(await read("not-a-hash")).toBe(0);
    await owner(`UPDATE account_tokens SET used_at = used_at - interval '31 minutes' WHERE token_hash = $1`, [sha(token)]);
    expect(await read(sha(token))).toBe(0);
  });

  it("e-mail invitations are unchanged: never texted, the code comes back when e-mail is off, the account has the address and no login-ID answer", async () => {
    const r = await invite({ email: "Driver.Mail@Example.com", role: "driver" });
    expect(r.statusCode, r.body).toBe(201);
    const inv = r.json().invitation;
    expect(inv).toMatchObject({ role: "driver", delivery: "not_configured" });
    expect(inv.token).toMatch(/\S{20,}/);
    expect(inv.phone_hint).toBeUndefined();
    expect(fake.sent).toHaveLength(0);
    const a = await accept(inv.token);
    expect(a.statusCode, a.body).toBe(200);
    expect(a.json()).toEqual({ status: "accepted", tenant_id: A() });
    expect((await owner(`SELECT count(*)::int AS n FROM users WHERE email = 'driver.mail@example.com'`))[0].n).toBe(1);
    expect((await tokenRow(inv.id)).user_id).toBeNull();
  });
});
