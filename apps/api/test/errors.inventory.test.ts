import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { financeHarness } from "./support/financeHarness.js";

/**
 * Residual closure workstream 6: the explicit raw-error inventory. The earlier audit counted ~15 request-path `throw new Error(...)`
 * sites (auth/sessionProof 2, directory documents/guardians/learners/staff 1 each, finance money 1, mpesa 2, mpesaProvider 6).
 * Each is classified here, the set is PINNED (a new raw throw outside startup/ops code fails this test until it is classified), and the
 * ones that could plausibly be reached by a client are exercised. A raw `Error` becomes an opaque 500 by design: that is correct for an
 * invariant violation and wrong for anything a client can cause; the hostile-input sweep (errors.sweep) proves the latter class is empty.
 *
 * | file                              | n | condition                                         | class       | reachable by a client? |
 * | modules/auth/sessionProof.ts      | 2 | server-generated Date not ISO; missing HMAC key    | invariant / startup config | no |
 * | modules/directory/documents.ts    | 1 | INSERT ... RETURNING returned no row               | invariant   | no (a refused insert throws, never returns zero rows) |
 * | modules/directory/guardians.ts    | 1 | same                                               | invariant   | no |
 * | modules/directory/learners.ts     | 1 | same                                               | invariant   | no |
 * | modules/directory/staffMembers.ts | 1 | same                                               | invariant   | no |
 * | modules/finance/money.ts          | 1 | database money value is not a safe integer         | invariant   | no: finance_payments CHECK caps amounts at 1e11 |
 * | modules/finance/mpesa.ts          | 2 | operator context mismatch; settle without checkout | invariant   | no: the operator path answers 'inconclusive' first; callbacks and the job locate the payment BY checkout id |
 * | modules/finance/mpesaCredentials.ts | 3 | encryption key not configured; a stored M-Pesa secret is unreadable (twice: wrong key, moved to another school or column, or damaged) | invariant / operational | no: the key is checked first (503 not_configured) so nothing is encrypted without it, and an unreadable secret is caught in SchoolDarajaSource.settingsOf, logged without any value, and that school's M-Pesa stays off until it connects again |
 * | modules/finance/mpesaProvider.ts  | 6 | provider unconfigured / auth / push / query failed | operational | no: every caller catches it (503 / inconclusive / retry) |
 * | modules/account/resendNotifier.ts | 4 | RESEND_API_KEY set but ACCOUNT_EMAIL_FROM / ACCOUNT_LINK_BASE_URL unusable | startup config | no: only index.ts main() calls resendNotifierFromEnv, before the server listens |
 * | modules/account/sesNotifier.ts    | 8 | EMAIL_PROVIDER=ses but the region, sender, link origin or credentials are unusable | startup config | no: only index.ts main() calls sesNotifierFromEnv, before the server listens |
 * | modules/auth/figbloomCognito.ts   | 16 | Cognito token exchange failed, or the ID token / JWKS did not verify (signature, issuer, audience, expiry, nonce ...) | operational | no: the one caller (the /v1/auth/figbloom/callback route) catches every one, counts the failure against the IP and redirects to the sign-in page; a raw Error never reaches the client |
 * | platform/figbloomUsers.ts         | 1 | Platform POST /users answered without a user sub    | operational | no: only the figbloom-backfill operator script calls it, and its main() catches and reports |
 * | modules/identity/password.ts      | 1 | crypto.argon2 unavailable (Node < 24.7)            | startup/environment | no |
 * | modules/storage/storageProvider.ts| 2 | S3 provider built with neither static keys nor a credentials provider; signing with static keys that are not there | invariant | no: storageProviderFromEnv builds it only when one of the two exists, and signs with static keys only when they are set |
 * | modules/sms/credentials.ts        | 3 | SMS credentials key not configured; a stored SMS secret is unreadable (twice) | invariant / operational | no: the PUT route checks the key first (503 not_configured); an unreadable secret is caught in source.ts decryptSmsConnectionKeys, logged without any value, and the school's texts stay not_configured until the keys are saved again |
 * | modules/sms/service.ts            | 1 | a text that is empty after GSM-7 cleaning (programming error in the caller) | invariant | no: callers build the text from their own data |
 * | modules/sms/source.ts             | 1 | no credentials key, thrown inside decryptSmsConnectionKeys' own try | invariant | no: caught in the same function (returns null) |
 * | src/worker/index.ts               | 1 | worker configuration                               | startup     | n/a (not an HTTP path) |
 */
const EXPECTED: Record<string, number> = {
  "config.ts": 36, // +1 startup refusal (MFA_REQUIRED_ROLES set together with MFA_ENFORCEMENT=optional); +3 startup refusals (088): MFA; +1 startup refusal (PayHero HTTPS callback URL outside local/test); +1 (MFA attempt limit looser than the default in staging/production); +1 (My HR: PLATFORM_TOKEN_URL / PLATFORM_API_URL / HR_MY_HR_URL set but not an https address)
  "db/migrate.ts": 7,
  "db/pool.ts": 2,
  "db/roleAssert.ts": 14,
  "db/tenantContext.ts": 1,
  "db/tenantTransaction.ts": 1,
  "modules/account/resendNotifier.ts": 4, // startup refusals: e-mail on (RESEND_API_KEY) but the sender or link origin is unusable
  "modules/account/sesNotifier.ts": 8, // startup refusals: e-mail on (EMAIL_PROVIDER=ses) but the region, sender, link origin or credentials are unusable
  "modules/auth/figbloomCognito.ts": 16, // Cognito code exchange / ID-token verification failures; the callback route catches each one (redirect, never a 500)
  "modules/auth/sessionProof.ts": 2,
  "modules/directory/documents.ts": 1,
  "modules/directory/guardians.ts": 1,
  "modules/directory/learners.ts": 1,
  "modules/directory/staffMembers.ts": 1,
  "modules/finance/money.ts": 1,
  "modules/finance/mpesa.ts": 2,
  "modules/finance/mpesaCredentials.ts": 3, // key unset (callers check connectionsAvailable first: 503 not_configured); an unreadable stored secret x2 (caught in SchoolDarajaSource.settingsOf: logged without a value, the school's M-Pesa is off until it reconnects)
  "modules/finance/mpesaProvider.ts": 6,
  "modules/finance/payheroProvider.ts": 4,
  "modules/inventory/inventory.ts": 1, // database bigint outside JS safe range; the write path cannot create this condition
  "modules/identity/password.ts": 1,
  "modules/sms/credentials.ts": 3, // migration 211: key unset (the PUT route checks smsConnectionsAvailable first: 503 not_configured); an unreadable stored SMS secret x2 (caught in source.ts decryptSmsConnectionKeys: logged without a value, the school's texts are not_configured until the keys are saved again)
  "modules/sms/service.ts": 1, // programming error: a caller passed a text that is empty once cleaned (callers build the text from their own data; no request supplies it)
  "modules/sms/source.ts": 1, // migration 211: "no key" thrown INSIDE decryptSmsConnectionKeys' own try and caught there (logged as key_missing, returns null); never leaves the function
  "modules/storage/storageProvider.ts": 2, // programming errors: an S3 provider without any credentials source; the env builder never creates one
  "platform/figbloomUsers.ts": 1, // Platform POST /users answered without a sub; only the operator backfill script calls it
  "worker/index.ts": 1,
};

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : [];
  });
}

describe("raw error inventory", () => {
  it("the set of raw `throw new Error` sites in src is exactly the classified inventory", () => {
    const src = join(process.cwd(), "src");
    const actual: Record<string, number> = {};
    for (const f of walk(src)) {
      const n = (readFileSync(f, "utf8").match(/throw new Error\(/g) ?? []).length;
      if (n > 0) actual[f.slice(src.length + 1).replace(/\\/g, "/")] = n;
    }
    expect(actual, "a new raw throw must be classified here (invariant vs client-caused) or replaced by an AppError helper").toEqual(EXPECTED);
  });

  describe("the plausible client-reachable ones, exercised", () => {
    const h = financeHarness();
    const F = (p: string) => `/v1/tenants/${h.A()}/finance${p}`;

    it("operator reconciliation of a pending M-Pesa payment with NO checkout id never reaches the settle invariant: every action is an inconclusive 200", async () => {
      const inv = await h.freshInvoice(1_000_000);
      const id = (await h.owner(`INSERT INTO finance_payments (tenant_id, invoice_id, amount_minor, method, status, msisdn) VALUES ($1, $2, 100000, 'mpesa', 'pending', '254712345678') RETURNING id`, [h.A(), inv]))[0]!.id as string;
      for (const body of [{ action: "refresh", note: "reconcile without a checkout id" }, { action: "settle_success", receipt: "ABC123XYZ9", note: "reconcile without a checkout id" }, { action: "mark_failed", note: "reconcile without a checkout id" }]) {
        const r = await h.call("POST", F(`/payments/${id}/mpesa-reconciliation`), h.admin, body, { "x-tenant-id": h.A() });
        expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
        expect(r.json().outcome).toBe("inconclusive");
      }
      expect((await h.payment(id)).status).toBe("pending");
    });

    it("an unconfigured or unreachable provider is an inconclusive answer, never a 500", async () => {
      const inv = await h.freshInvoice(1_000_000);
      const p = await h.startPrompt(inv, 100_000);
      h.fake.queries.set(p.checkout, "throw");
      const r = await h.call("POST", F(`/payments/${p.payment.id}/mpesa-reconciliation`), h.admin, { action: "refresh", note: "provider is down right now" }, { "x-tenant-id": h.A() });
      expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
      expect(r.json().outcome).toBe("inconclusive");
    });

    it("the money invariant is unreachable: the database caps every amount well below 2^53", async () => {
      const def = (await h.owner(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'finance_payments_amount_chk'`))[0]!.d as string;
      expect(def).toMatch(/100000000000/);
      expect(100_000_000_000).toBeLessThan(Number.MAX_SAFE_INTEGER);
    });
  });
});
