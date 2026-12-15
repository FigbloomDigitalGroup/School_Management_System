import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp } from "./support.js";

// A test-only password: it meets the API's rules (10+ characters, a letter and a digit). Not any real account's password.
const PASSWORD = "Temp-admin-pass-2026";
const REASON = "Short-lived admin to copy a demo school; asked and approved by the owner on 9 Dec 2026";
const NEW_EMAIL = "data-load@example.com";

type Run = { code: number; out: string };

describe("extra platform administrators (scripts/platform-admin.mjs, the ops task's platform-admin command)", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;

  const env = (over: Record<string, string> = {}): NodeJS.ProcessEnv => ({
    ...process.env,
    MIGRATION_DATABASE_URL: process.env.MIGRATION_DATABASE_URL!,
    PLATFORM_ADMIN_ACTION: "add",
    PLATFORM_ADMIN_EMAIL: NEW_EMAIL,
    PLATFORM_ADMIN_REASON: REASON,
    FIGBLOOM_PLATFORM_ADMIN_CONFIRM: "yes",
    ...over,
  });
  const run = (e: NodeJS.ProcessEnv): Run => {
    try {
      return { code: 0, out: execFileSync(process.execPath, ["scripts/platform-admin.mjs"], { env: e, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
    } catch (err) {
      const x = err as { status?: number; stderr?: string };
      return { code: x.status ?? 1, out: String(x.stderr ?? "") };
    }
  };
  const token = (out: string) => out.trim().split("\n").pop()!.trim();
  const counts = async () =>
    (await ctx.pool.query(`SELECT (SELECT count(*) FROM users)::int AS users, (SELECT count(*) FROM platform_roles)::int AS roles,
        (SELECT count(*) FROM account_tokens)::int AS tokens,
        (SELECT count(*) FROM security_audit_events WHERE event_type LIKE 'platform.admin.%')::int AS audits`)).rows[0];
  const login = (email: string, password = PASSWORD) => ctx.app.inject({ method: "POST", url: "/v1/auth/login/email", payload: { email, password } });
  const platformRead = (bearer: string) => ctx.app.inject({ method: "GET", url: "/v1/platform/schools", headers: { authorization: `Bearer ${bearer}` } });

  beforeAll(async () => {
    ctx = await createTestApp();
  }, 180_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  it("refuses, and writes nothing, without the confirmation or a reason, for a bad action or address, and for anything it must not touch", async () => {
    const before = await counts();
    expect(run(env({ FIGBLOOM_PLATFORM_ADMIN_CONFIRM: "no" })).code).toBe(2);
    expect(run(env({ FIGBLOOM_PLATFORM_ADMIN_CONFIRM: "" })).code).toBe(2);
    expect(run(env({ PLATFORM_ADMIN_REASON: "" })).code).toBe(2);
    expect(run(env({ PLATFORM_ADMIN_REASON: "short" })).code).toBe(2);
    expect(run(env({ PLATFORM_ADMIN_REASON: "x".repeat(501) })).code).toBe(2);
    expect(run(env({ PLATFORM_ADMIN_ACTION: "" })).code).toBe(2);
    expect(run(env({ PLATFORM_ADMIN_ACTION: "promote" })).code).toBe(2);
    expect(run(env({ PLATFORM_ADMIN_EMAIL: "not-an-email" })).code).toBe(2);
    expect(run(env({ MIGRATION_DATABASE_URL: "" })).code).toBe(2);
    // add never touches an existing account (it would otherwise be a way to promote anyone)
    expect(run(env({ PLATFORM_ADMIN_EMAIL: "admin-a@example.com" })).out).toMatch(/already belongs to a user/);
    expect(run(env({ PLATFORM_ADMIN_EMAIL: "super@example.com" })).out).toMatch(/already belongs to a user/);
    // retire: unknown person, a person who is not a platform administrator, and the last active platform administrator
    expect(run(env({ PLATFORM_ADMIN_ACTION: "retire", PLATFORM_ADMIN_EMAIL: "nobody@example.com" })).out).toMatch(/no user has that e-mail/);
    expect(run(env({ PLATFORM_ADMIN_ACTION: "retire", PLATFORM_ADMIN_EMAIL: "admin-a@example.com" })).out).toMatch(/not a platform administrator/);
    expect(run(env({ PLATFORM_ADMIN_ACTION: "retire", PLATFORM_ADMIN_EMAIL: "super@example.com" })).out).toMatch(/last active platform administrator/);
    expect(await counts()).toEqual(before);
  });

  it("add creates one new super administrator whose setup token sets a password under the API's rules, and who can use the platform", async () => {
    const before = await counts();
    const r = run(env({ PLATFORM_ADMIN_NAME: "Data Load" }));
    expect(r.code, r.out).toBe(0);
    const t = token(r.out);
    expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const after = await counts();
    expect(after.users - before.users).toBe(1);
    expect(after.roles - before.roles).toBe(1);
    expect(after.audits - before.audits).toBe(1);
    const row = (await ctx.pool.query(`SELECT u.status, u.must_change_password, u.full_name FROM users u WHERE u.email = $1`, [NEW_EMAIL])).rows[0];
    expect(row).toEqual({ status: "invited", must_change_password: false, full_name: "Data Load" });
    const audit = (await ctx.pool.query(`SELECT detail FROM security_audit_events WHERE event_type = 'platform.admin.added'`)).rows[0].detail;
    expect(audit.reason).toBe(REASON);
    expect(JSON.stringify(audit)).not.toContain(t);

    // Nobody can sign in with a placeholder; the token sets the password, and the API's rules still apply.
    expect((await login(NEW_EMAIL, "anything-at-all-1")).statusCode).toBe(401);
    const weak = await ctx.app.inject({ method: "POST", url: "/v1/auth/password-reset/complete", payload: { token: t, password: "no-digit-here" } });
    expect(weak.statusCode).toBe(400);
    const done = await ctx.app.inject({ method: "POST", url: "/v1/auth/password-reset/complete", payload: { token: t, password: PASSWORD } });
    expect(done.statusCode, done.body).toBe(200);
    const signedIn = await login(NEW_EMAIL);
    expect(signedIn.statusCode, signedIn.body).toBe(200);
    expect((await platformRead(signedIn.json().token)).statusCode).toBe(200);
    // The same address cannot be added twice.
    expect(run(env()).out).toMatch(/already belongs to a user/);
  });

  it("retire removes the role, disables the account, signs it out everywhere, audits it, leaves the others alone, and never retires the last one", async () => {
    const live = await login(NEW_EMAIL);
    expect(live.statusCode).toBe(200);
    const bearer = live.json().token as string;
    expect((await platformRead(bearer)).statusCode).toBe(200);

    const r = run(env({ PLATFORM_ADMIN_ACTION: "retire" }));
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/retired/);
    const gone = (await ctx.pool.query(`SELECT u.status, (SELECT count(*) FROM platform_roles p WHERE p.user_id = u.id)::int AS roles FROM users u WHERE u.email = $1`, [NEW_EMAIL])).rows[0];
    expect(gone).toEqual({ status: "disabled", roles: 0 });
    // The open session is dead and a new sign-in is refused.
    expect((await platformRead(bearer)).statusCode).toBe(401);
    expect((await login(NEW_EMAIL)).statusCode).toBe(401);
    const audit = (await ctx.pool.query(`SELECT detail FROM security_audit_events WHERE event_type = 'platform.admin.retired'`)).rows[0].detail;
    expect(audit.reason).toBe(REASON);
    expect(audit.sessionsRevoked).toBeGreaterThanOrEqual(1);
    // The original super administrator is untouched and still signs in; it is now the last one.
    const original = await login("super@example.com", "correct-horse-battery");
    expect(original.statusCode, original.body).toBe(200);
    expect((await platformRead(original.json().token)).statusCode).toBe(200);
    expect(run(env({ PLATFORM_ADMIN_ACTION: "retire", PLATFORM_ADMIN_EMAIL: "super@example.com" })).out).toMatch(/last active platform administrator/);
    // A retired person is no longer a platform administrator, so a second retire is refused.
    expect(run(env({ PLATFORM_ADMIN_ACTION: "retire" })).out).toMatch(/not a platform administrator/);
  });
});
