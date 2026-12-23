import { describe, expect, it } from "vitest";
import { decryptSmsSecret, encryptSmsSecret, smsConnectionsAvailable, smsCredentialsConfig } from "../src/modules/sms/index.js";
import { decryptConnectionSecret, encryptConnectionSecret } from "../src/modules/finance/mpesaCredentials.js";

/** The sealing of a school's own SMS keys (migration 211, docs/SMS-SCHOOL-ACCOUNTS.md): same scheme as the M-Pesa connection, its own label. */
const KEY = "unit-test-sms-credentials-key-0123456789abcdef";
const cfg = { mpesaCredentialsKey: KEY };
const SCHOOL = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const SECRET = "SECRET-API-KEY-aaaa1111bbbb2222";

describe("SMS credentials", () => {
  it("round-trips a value; two seals of one value differ; the sealed text holds neither the value nor the key", () => {
    const where = { tenantId: SCHOOL, field: "api_key" as const };
    const a = encryptSmsSecret(cfg, where, SECRET);
    const b = encryptSmsSecret(cfg, where, SECRET);
    expect(decryptSmsSecret(cfg, where, a)).toBe(SECRET);
    expect(a).not.toBe(b);
    expect(a).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(a).not.toContain(SECRET);
    expect(a).not.toContain(KEY);
    expect(decryptSmsSecret(cfg, { tenantId: SCHOOL, field: "account_id" }, encryptSmsSecret(cfg, { tenantId: SCHOOL, field: "account_id" }, "partner 42 é"))).toBe("partner 42 é");
  });

  it("a value cannot be moved to another school or another column, or opened with another key", () => {
    const sealed = encryptSmsSecret(cfg, { tenantId: SCHOOL, field: "api_key" }, SECRET);
    for (const attempt of [
      () => decryptSmsSecret(cfg, { tenantId: OTHER, field: "api_key" }, sealed),
      () => decryptSmsSecret(cfg, { tenantId: SCHOOL, field: "account_id" }, sealed),
      () => decryptSmsSecret({ mpesaCredentialsKey: KEY + "x" }, { tenantId: SCHOOL, field: "api_key" }, sealed),
      () => decryptSmsSecret(cfg, { tenantId: SCHOOL, field: "api_key" }, sealed.slice(0, -2) + (sealed.at(-2) === "A" ? "B" : "A") + sealed.slice(-1)),
      () => decryptSmsSecret(cfg, { tenantId: SCHOOL, field: "api_key" }, "not-a-sealed-value"),
      () => decryptSmsSecret(cfg, { tenantId: SCHOOL, field: "api_key" }, ""),
      () => decryptSmsSecret(cfg, { tenantId: SCHOOL, field: "api_key" }, "v2.a.b.c"),
    ]) {
      expect(attempt).toThrow("unreadable SMS secret");
      try {
        attempt();
      } catch (err) {
        expect(String((err as Error).message)).not.toContain(SECRET);
        expect(String((err as Error).message)).not.toContain(sealed);
      }
    }
  });

  it("an M-Pesa value never decrypts as an SMS value (and the other way round), though the key is the same", () => {
    const mpesa = encryptConnectionSecret(cfg, { tenantId: SCHOOL, field: "consumer_key" }, SECRET);
    for (const field of ["api_key", "account_id"] as const) expect(() => decryptSmsSecret(cfg, { tenantId: SCHOOL, field }, mpesa)).toThrow();
    const sms = encryptSmsSecret(cfg, { tenantId: SCHOOL, field: "api_key" }, SECRET);
    for (const field of ["consumer_key", "consumer_secret", "passkey"] as const) expect(() => decryptConnectionSecret(cfg, { tenantId: SCHOOL, field }, sms)).toThrow();
  });

  it("no key, or one shorter than 32 characters, means own accounts are unavailable and nothing can be sealed", () => {
    for (const bad of [undefined, "", "short", "x".repeat(31)]) {
      expect(smsConnectionsAvailable({ mpesaCredentialsKey: bad })).toBe(false);
      expect(() => encryptSmsSecret({ mpesaCredentialsKey: bad }, { tenantId: SCHOOL, field: "api_key" }, SECRET)).toThrow("not configured");
      expect(() => decryptSmsSecret({ mpesaCredentialsKey: bad }, { tenantId: SCHOOL, field: "api_key" }, "v1.a.b.c")).toThrow();
    }
    expect(smsConnectionsAvailable({ mpesaCredentialsKey: "x".repeat(32) })).toBe(true);
    expect(smsConnectionsAvailable(cfg)).toBe(true);
    expect(smsCredentialsConfig({ MPESA_CREDENTIALS_KEY: KEY } as NodeJS.ProcessEnv)).toEqual({ mpesaCredentialsKey: KEY });
    expect(smsConnectionsAvailable(smsCredentialsConfig({} as NodeJS.ProcessEnv))).toBe(false);
    expect(smsConnectionsAvailable(smsCredentialsConfig({ MPESA_CREDENTIALS_KEY: "" } as NodeJS.ProcessEnv))).toBe(false);
  });
});
