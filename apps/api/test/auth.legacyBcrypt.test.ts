import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp } from "./support.js";
import { hashPassword, passwordNeedsRehash, verifyPassword } from "../src/modules/identity/password.js";

/**
 * Old-system bcrypt hashes are verify-only (identity/password.ts, verifyLegacyBcrypt): a person moved from the self-hosted
 * Supabase keeps their password, and the first successful sign-in swaps the hash for Argon2id.
 *
 * Every positive vector below was made by a DIFFERENT bcrypt implementation (Postgres pgcrypto `crypt()`; the first two are also
 * the published OpenBSD/Openwall crypt_blowfish vectors), so these tests do not just agree with the library under test.
 */
const U_STAR_U = "$2a$05$CCCCCCCCCCCCCCCCCCCCC.E5YPO9kmyuRGyh0XouQYb4YMJKvyOeW"; // password: U*U
const U_STAR_U_STAR = "$2a$05$CCCCCCCCCCCCCCCCCCCCC.VGOzA784oUp/Z0DY336zx7pLYAy0lwK"; // password: U*U*
const PASSWORD = "correct-horse-battery";
const PASSWORD_COST_10 = "$2a$10$abcdefghijklmnopqrstuuVXnBLFLU5JfGWbrHXddZ/3PyNLGYeqO"; // what the old system stores (cost 10)
const SEVENTY_TWO_BYTES = "a".repeat(72);
const SEVENTY_TWO_A_COST_10 = "$2a$10$yHlhoQ9NRvHxiIfKhZXt7OJQtn.BrSN7OqUzjBjJfI/pToHwn63bq";

describe("verifyPassword with an old-system bcrypt hash", () => {
  it("accepts the right password and refuses a wrong one, for hashes made by another implementation", async () => {
    expect(await verifyPassword("U*U", U_STAR_U)).toBe(true);
    expect(await verifyPassword("U*U*", U_STAR_U_STAR)).toBe(true);
    expect(await verifyPassword(PASSWORD, PASSWORD_COST_10)).toBe(true);
    expect(await verifyPassword("U*U*", U_STAR_U)).toBe(false);
    expect(await verifyPassword(PASSWORD + "x", PASSWORD_COST_10)).toBe(false);
    expect(await verifyPassword(PASSWORD.slice(0, -1), PASSWORD_COST_10)).toBe(false);
    expect(await verifyPassword("", PASSWORD_COST_10)).toBe(false);
  });

  it("a bcrypt hash is always migrated, and the migrated hash is Argon2id", async () => {
    expect(passwordNeedsRehash(PASSWORD_COST_10)).toBe(true);
    expect(passwordNeedsRehash(U_STAR_U)).toBe(true);
    expect(passwordNeedsRehash(await hashPassword(PASSWORD))).toBe(false);
  });

  it("a password longer than 72 bytes never matches (bcrypt would ignore the tail); exactly 72 bytes still does", async () => {
    expect(await verifyPassword(SEVENTY_TWO_BYTES, SEVENTY_TWO_A_COST_10)).toBe(true);
    expect(await verifyPassword(SEVENTY_TWO_BYTES + "b", SEVENTY_TWO_A_COST_10)).toBe(false);
    // 36 two-byte characters = 72 bytes, 37 = 74 bytes: counted in bytes, not characters
    expect(await verifyPassword("é".repeat(37), SEVENTY_TWO_A_COST_10)).toBe(false);
  });

  it("refuses hostile or malformed stored hashes without doing the work (cost outside 4..12, wrong shape, other revisions)", async () => {
    const body = ".".repeat(53);
    const started = Date.now();
    expect(await verifyPassword(PASSWORD, `$2a$13$${body}`)).toBe(false); // cost 13: above the cap
    expect(await verifyPassword(PASSWORD, `$2a$31$${body}`)).toBe(false); // cost 31: 2^31 rounds, would hold a worker for days
    expect(await verifyPassword(PASSWORD, `$2a$03$${body}`)).toBe(false); // below the minimum
    expect(await verifyPassword(PASSWORD, `$2a$10$${body.slice(1)}`)).toBe(false); // one character short
    expect(await verifyPassword(PASSWORD, `$2a$10$${body}.`)).toBe(false); // one character long
    expect(await verifyPassword(PASSWORD, `$2a$10$${body.slice(1)}!`)).toBe(false); // a character outside the bcrypt alphabet
    expect(await verifyPassword(PASSWORD, `$2x$10$${body}`)).toBe(false); // an old, broken revision is not accepted
    expect(await verifyPassword(PASSWORD, `$2$10$${body}`)).toBe(false);
    expect(await verifyPassword(PASSWORD, `${PASSWORD_COST_10} `)).toBe(false); // trailing space
    expect(await verifyPassword(PASSWORD, `x${PASSWORD_COST_10}`)).toBe(false);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("the $2b$ and $2y$ spellings of the same hash verify too", async () => {
    expect(await verifyPassword(PASSWORD, PASSWORD_COST_10.replace("$2a$", "$2b$"))).toBe(true);
    expect(await verifyPassword(PASSWORD, PASSWORD_COST_10.replace("$2a$", "$2y$"))).toBe(true);
  });
});

describe("signing in with an old-system bcrypt hash", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  beforeAll(async () => {
    ctx = await createTestApp();
  }, 120_000);
  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  const hashOf = async (id: string) => (await ctx.pool.query<{ password_hash: string }>(`SELECT password_hash FROM users WHERE id = $1`, [id])).rows[0]!.password_hash;
  const login = (email: string, password = PASSWORD) => ctx.app.inject({ method: "POST", url: "/v1/auth/login/email", payload: { email, password } });
  async function bcryptUser(hash = PASSWORD_COST_10): Promise<{ id: string; email: string }> {
    const id = randomUUID();
    const email = `bcrypt-${id}@example.com`;
    await ctx.pool.query(`INSERT INTO users (id, email, password_hash, full_name, status) VALUES ($1, $2, $3, 'Moved', 'active')`, [id, email, hash]);
    return { id, email };
  }

  it("a wrong password is refused and changes nothing; the right one signs in and the hash becomes Argon2id; later sign-ins keep working", async () => {
    const u = await bcryptUser();
    expect((await login(u.email, "wrong-password-1")).statusCode).toBe(401);
    expect(await hashOf(u.id)).toBe(PASSWORD_COST_10); // a FAILED sign-in never migrates
    expect((await login(u.email)).statusCode).toBe(200);
    const after = await hashOf(u.id);
    expect(after.startsWith("$argon2id$")).toBe(true);
    expect(await verifyPassword(PASSWORD, after)).toBe(true);
    expect(await verifyPassword(PASSWORD, PASSWORD_COST_10)).toBe(true); // the old hash itself still checks, it is just no longer stored
    expect((await login(u.email)).statusCode).toBe(200);
    expect(await hashOf(u.id)).toBe(after); // already current: not rewritten
    const audit = await ctx.pool.query(`SELECT detail FROM security_audit_events WHERE event_type = 'auth.password.rehashed' AND actor_user_id = $1`, [u.id]);
    expect(audit.rows).toHaveLength(1);
    expect((audit.rows[0]!.detail as { to: string }).to).toBe("argon2id");
    expect(JSON.stringify(audit.rows[0]!.detail)).not.toMatch(/\$2[aby]\$|\$argon2id\$/);
  });

  it("after the swap the old password still works and a different one does not", async () => {
    const u = await bcryptUser();
    expect((await login(u.email)).statusCode).toBe(200);
    expect((await login(u.email, PASSWORD + "1")).statusCode).toBe(401);
    expect((await login(u.email)).statusCode).toBe(200);
  });

  it("a hash that breaks the rules (cost 13) never signs anyone in, however the password is spelled, and costs no time", async () => {
    const u = await bcryptUser(`$2a$13$${".".repeat(53)}`);
    const started = Date.now();
    expect((await login(u.email)).statusCode).toBe(401);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(await hashOf(u.id)).toBe(`$2a$13$${".".repeat(53)}`);
  });

  it("a disabled account with a bcrypt hash is refused and not rewritten", async () => {
    const u = await bcryptUser();
    await ctx.pool.query(`UPDATE users SET status = 'disabled' WHERE id = $1`, [u.id]);
    expect((await login(u.email)).statusCode).toBe(401);
    expect(await hashOf(u.id)).toBe(PASSWORD_COST_10);
  });

  it("changing the password with the bcrypt one as the current password works and stores Argon2id", async () => {
    const u = await bcryptUser();
    const signedIn = await login(u.email);
    expect(signedIn.statusCode).toBe(200);
    // the sign-in already swapped the hash; put the bcrypt one back to prove the change-password path takes it as well
    await ctx.pool.query(`UPDATE users SET password_hash = $2 WHERE id = $1`, [u.id, PASSWORD_COST_10]);
    const token = (signedIn.json() as { token?: string }).token;
    expect(typeof token).toBe("string");
    const changed = await ctx.app.inject({
      method: "POST",
      url: "/v1/auth/password/change",
      headers: { authorization: `Bearer ${token}` },
      payload: { currentPassword: PASSWORD, newPassword: "another-long-passphrase-9" },
    });
    expect([200, 204]).toContain(changed.statusCode);
    expect((await hashOf(u.id)).startsWith("$argon2id$")).toBe(true);
    expect((await login(u.email, "another-long-passphrase-9")).statusCode).toBe(200);
    expect((await login(u.email, PASSWORD)).statusCode).toBe(401);
  });
});
