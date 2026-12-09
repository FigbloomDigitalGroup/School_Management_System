import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp } from "./support.js";
import { verifyPassword } from "../src/modules/identity/password.js";

// A test-only password and the cost-10 bcrypt hash of it made by Postgres pgcrypto (not by the code under test).
const PASSWORD = "correct-horse-battery";
const HASH = "$2a$10$abcdefghijklmnopqrstuuVXnBLFLU5JfGWbrHXddZ/3PyNLGYeqO";
const SLUG = "legacy-test-school";
const EMAIL = "Owner.Person@Example.org";
const REASON = "Moved from the old system; asked and approved by the owner on 9 Dec";

type Run = { code: number; out: string };

describe("re-creating a school from the old system (scripts/legacy-school.mjs, the ops task's legacy-school command)", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;

  const env = (over: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => {
    const e: NodeJS.ProcessEnv = {
      ...process.env,
      MIGRATION_DATABASE_URL: process.env.MIGRATION_DATABASE_URL!,
      FIGBLOOM_LEGACY_SCHOOL_CONFIRM: "yes",
      LEGACY_SCHOOL_NAME: "Legacy Test School",
      LEGACY_SCHOOL_SLUG: SLUG,
      LEGACY_ORGANIZATION_NAME: "Legacy Test Group",
      LEGACY_ADMIN_EMAIL: EMAIL,
      LEGACY_ADMIN_NAME: "Owner Person",
      LEGACY_ADMIN_PASSWORD_HASH: HASH,
      LEGACY_SCHOOL_REASON: REASON,
    };
    for (const [k, v] of Object.entries(over)) {
      if (v === undefined) delete e[k];
      else e[k] = v;
    }
    return e;
  };
  const run = (e: NodeJS.ProcessEnv): Run => {
    try {
      return { code: 0, out: execFileSync(process.execPath, ["scripts/legacy-school.mjs"], { env: e, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
    } catch (err) {
      const x = err as { status?: number; stdout?: string; stderr?: string };
      return { code: x.status ?? 1, out: `${x.stdout ?? ""}${x.stderr ?? ""}` };
    }
  };
  const counts = async () =>
    (
      await ctx.pool.query(`SELECT (SELECT count(*) FROM users)::int AS users, (SELECT count(*) FROM tenants)::int AS tenants,
        (SELECT count(*) FROM organizations)::int AS orgs, (SELECT count(*) FROM school_memberships)::int AS memberships,
        (SELECT count(*) FROM organization_memberships)::int AS org_memberships, (SELECT count(*) FROM account_tokens)::int AS tokens,
        (SELECT count(*) FROM security_audit_events WHERE event_type = 'platform.school.restored')::int AS audits`)
    ).rows[0];
  const login = (email: string, password = PASSWORD) => ctx.app.inject({ method: "POST", url: "/v1/auth/login/email", payload: { email, password } });
  const hashOfUser = async () => (await ctx.pool.query<{ password_hash: string }>(`SELECT password_hash FROM users WHERE email = $1`, [EMAIL.toLowerCase()])).rows[0]?.password_hash;

  beforeAll(async () => {
    ctx = await createTestApp();
  }, 120_000);
  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  it("refuses everything it should, changes nothing, and never echoes the hash", async () => {
    const before = await counts();
    const bad: Array<[string, Record<string, string | undefined>]> = [
      ["no confirmation", { FIGBLOOM_LEGACY_SCHOOL_CONFIRM: undefined }],
      ["a confirmation that is not exactly yes", { FIGBLOOM_LEGACY_SCHOOL_CONFIRM: "true" }],
      ["no reason", { LEGACY_SCHOOL_REASON: undefined }],
      ["a reason that is too short", { LEGACY_SCHOOL_REASON: "because" }],
      ["a bad web address", { LEGACY_SCHOOL_SLUG: "-x" }],
      ["a web address that is too short", { LEGACY_SCHOOL_SLUG: "ab" }],
      ["no school name", { LEGACY_SCHOOL_NAME: "" }],
      ["no organization name", { LEGACY_ORGANIZATION_NAME: undefined }],
      ["a bad e-mail address", { LEGACY_ADMIN_EMAIL: "not-an-email" }],
      ["a plaintext password instead of a hash", { LEGACY_ADMIN_PASSWORD_HASH: "correct-horse-battery" }],
      ["an Argon2id hash", { LEGACY_ADMIN_PASSWORD_HASH: "$argon2id$v=19$m=47104,t=1,p=1$AAAAAAAAAAAAAAAAAAAAAA$BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB" }],
      ["a scrypt hash", { LEGACY_ADMIN_PASSWORD_HASH: "scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA==$BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=" }],
      ["a bcrypt cost above 12", { LEGACY_ADMIN_PASSWORD_HASH: `$2a$13$${HASH.slice(7)}` }],
      ["a bcrypt cost below 4", { LEGACY_ADMIN_PASSWORD_HASH: `$2a$03$${HASH.slice(7)}` }],
      ["a bcrypt hash with something after it", { LEGACY_ADMIN_PASSWORD_HASH: `${HASH}extra` }],
      ["no hash at all", { LEGACY_ADMIN_PASSWORD_HASH: undefined }],
    ];
    for (const [what, over] of bad) {
      const r = run(env(over));
      expect(r.code, `${what}: ${r.out}`).toBe(2);
      expect(r.out, what).toMatch(/legacy-school refused/);
      expect(r.out, `${what} must not echo the hash`).not.toContain(HASH.slice(7));
    }
    expect(await counts()).toEqual(before);
  });

  it("creates the organization, the active school, the administrator with the old hash, both memberships and an audit event, and sends nothing", async () => {
    const before = await counts();
    const r = run(env());
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toContain(HASH);
    expect(r.out).not.toContain(HASH.slice(7)); // not even the salted part
    expect(r.out).toMatch(/no e-mail was sent, no token was issued/);

    const org = (await ctx.pool.query(`SELECT id, name, kind, status, slug FROM organizations WHERE slug = $1`, [`${SLUG}-org`])).rows[0];
    expect(org).toMatchObject({ name: "Legacy Test Group", kind: "group_owner", status: "active" });
    const school = (await ctx.pool.query(`SELECT id, name, status, organization_id FROM tenants WHERE slug = $1`, [SLUG])).rows[0];
    expect(school).toMatchObject({ name: "Legacy Test School", status: "active", organization_id: org.id });
    const user = (await ctx.pool.query(`SELECT id, email, full_name, status, must_change_password, password_hash FROM users WHERE email = $1`, [EMAIL.toLowerCase()])).rows[0];
    expect(user).toMatchObject({ email: "owner.person@example.org", full_name: "Owner Person", status: "active", must_change_password: false });
    expect(user.password_hash).toBe(HASH); // the old hash, byte for byte
    const sm = (await ctx.pool.query(`SELECT role, login_id, archived_at FROM school_memberships WHERE user_id = $1 AND tenant_id = $2`, [user.id, school.id])).rows;
    expect(sm).toEqual([{ role: "school_admin", login_id: "AD-0001", archived_at: null }]);
    const om = (await ctx.pool.query(`SELECT role FROM organization_memberships WHERE user_id = $1 AND organization_id = $2`, [user.id, org.id])).rows;
    expect(om).toEqual([{ role: "org_admin" }]);

    const audit = (await ctx.pool.query(`SELECT actor_user_id, tenant_id, detail FROM security_audit_events WHERE event_type = 'platform.school.restored'`)).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].tenant_id).toBe(school.id);
    expect(audit[0].actor_user_id).toBeNull();
    expect(audit[0].detail).toMatchObject({ organizationId: org.id, adminUserId: user.id, passwordHashFormat: "bcrypt", emailSent: false, reason: REASON });
    expect(JSON.stringify(audit[0].detail)).not.toMatch(/\$2[aby]\$/);

    const after = await counts();
    expect(after).toEqual({
      users: before.users + 1, tenants: before.tenants + 1, orgs: before.orgs + 1, memberships: before.memberships + 1,
      org_memberships: before.org_memberships + 1, tokens: before.tokens, audits: before.audits + 1, // no invitation, no reset token: nothing to send or leak
    });
  });

  it("the administrator signs in with the password they already had, and the hash is swapped for Argon2id", async () => {
    expect((await login(EMAIL, "wrong-password-1")).statusCode).toBe(401);
    expect(await hashOfUser()).toBe(HASH); // a failed sign-in changes nothing
    const ok = await login(EMAIL.toLowerCase());
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().user).toMatchObject({ email: "owner.person@example.org", full_name: "Owner Person" });
    const after = await hashOfUser();
    expect(after!.startsWith("$argon2id$")).toBe(true);
    expect(await verifyPassword(PASSWORD, after!)).toBe(true);
    expect((await login(EMAIL.toLowerCase())).statusCode).toBe(200);
    expect(await hashOfUser()).toBe(after); // swapped once, then left alone
  });

  it("the school is findable by name on the sign-in page (it is active, not onboarding)", async () => {
    const r = await ctx.app.inject({ method: "GET", url: `/v1/public/schools/${SLUG}` });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ name: "Legacy Test School" });
  });

  it("only ever creates: a second run, the same e-mail under another address, and a taken organization address are all refused untouched", async () => {
    const before = await counts();
    const again = run(env());
    expect(again.code, again.out).toBe(2);
    expect(again.out).toMatch(/already in use/);
    const sameMail = run(env({ LEGACY_SCHOOL_SLUG: "another-school-xyz" }));
    expect(sameMail.code, sameMail.out).toBe(2);
    expect(sameMail.out).toMatch(/e-mail address is already in use/);
    // an organization somebody else already made under the address this school would take
    await ctx.pool.query(`INSERT INTO organizations (name, slug, kind, status) VALUES ('Taken', 'taken-school-org', 'group_owner', 'active')`);
    const orgTaken = run(env({ LEGACY_SCHOOL_SLUG: "taken-school", LEGACY_ADMIN_EMAIL: "someone.else@example.org" }));
    expect(orgTaken.code, orgTaken.out).toBe(2);
    expect(orgTaken.out).toMatch(/organization address/);
    expect({ ...(await counts()), orgs: (await counts()).orgs - 1 }).toEqual(before);
    expect(await hashOfUser()).toMatch(/^\$argon2id\$/); // the administrator's account was not touched either
  });

  it("a database failure rolls everything back and is printed as a code only, so the hash can never reach the log", async () => {
    // A trigger whose error text quotes the new row, hash included, as a database's own error text can.
    await ctx.pool.query(`CREATE FUNCTION public.zz_legacy_boom_users() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.email = 'boom.person@example.org' THEN RAISE EXCEPTION 'row refused: %', NEW.password_hash USING ERRCODE = '23514', CONSTRAINT = 'zz_boom'; END IF; RETURN NEW; END $$`);
    await ctx.pool.query(`CREATE TRIGGER zz_legacy_boom_users BEFORE INSERT ON public.users FOR EACH ROW EXECUTE FUNCTION public.zz_legacy_boom_users()`);
    try {
      const before = await counts();
      const r = run(env({ LEGACY_SCHOOL_SLUG: "boom-school", LEGACY_ADMIN_EMAIL: "boom.person@example.org" }));
      expect(r.code, r.out).toBe(1);
      expect(r.out).toMatch(/legacy-school failed: database error 23514 \(zz_boom\); nothing was changed/);
      expect(r.out).not.toContain(HASH);
      expect(r.out).not.toContain(HASH.slice(7));
      expect(r.out).not.toContain("row refused");
      expect(await counts()).toEqual(before); // organization and school made before the failing insert were rolled back
      expect((await ctx.pool.query(`SELECT 1 FROM tenants WHERE slug = 'boom-school'`)).rowCount).toBe(0);
    } finally {
      await ctx.pool.query(`DROP TRIGGER IF EXISTS zz_legacy_boom_users ON public.users`);
      await ctx.pool.query(`DROP FUNCTION IF EXISTS public.zz_legacy_boom_users()`);
    }
  });
});
