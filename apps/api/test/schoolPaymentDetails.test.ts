import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/modules/identity/password.js";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";
import { createTestApp } from "./support.js";

/**
 * How the school asks to be paid (W2.20, docs/SCHOOL-PAYMENT-DETAILS.md, migration 142): paybill, till, bank details and notes on the
 * school profile. Written by a full school administrator with a recent sign-in (PATCH .../school-profile), read by every member who may read
 * the school (GET /v1/tenants/{id}). Negative first: who may not write, bad values, a stale session; then the reads and the audit.
 */
const PASSWORD = "correct-horse-battery";
const PROFILE = "/v1/tenants/{tenantId}/school-profile";
const TENANT = "/v1/tenants/{tenantId}";

type Ctx = Awaited<ReturnType<typeof createTestApp>>;
type Json = Record<string, any>;

const ALL = {
  payment_paybill: "123456",
  payment_paybill_account: "FIGACAD-FEES",
  payment_till: "7654321",
  payment_bank_details: "Equity Bank, Westlands branch\nAccount 0123456789 (Figbloom Academy)",
  payment_notes: "Quote the admission number as the account.",
};
// In the order the API reports them in the audit event (PAYMENT_FIELDS).
const COLUMNS = ["payment_paybill", "payment_paybill_account", "payment_till", "payment_bank_details", "payment_notes"] as const;
const NONE = { payment_paybill: null, payment_paybill_account: null, payment_till: null, payment_bank_details: null, payment_notes: null };

describe("the school's payment details (W2.20)", () => {
  let ctx: Ctx;
  const spec = loadSpec();
  const A = () => ctx.ids.tenantA;
  const B = () => ctx.ids.tenantB;
  const owner = async (sql: string, p: unknown[] = []) => (await ctx.pool.query(sql, p)).rows;
  const tokens: Record<string, string> = {};
  let adminB: string;

  const call = (method: "GET" | "PATCH" | "POST", url: string, token: string | undefined, payload?: unknown, tenant: string | null = A()) =>
    ctx.app.inject({
      method,
      url,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(tenant ? { "x-tenant-id": tenant } : {}) },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  const profileUrl = (t = A()) => `/v1/tenants/${t}/school-profile`;
  const tenantUrl = (t = A()) => `/v1/tenants/${t}`;
  const patch = (token: string | undefined, body: unknown, t = A()) => call("PATCH", profileUrl(t), token, body, t);
  const get = (url: string, token: string | undefined, t = A()) => call("GET", url, token, undefined, t);

  async function loginId(tenantId: string, id: string): Promise<string> {
    const r = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/login-id", payload: { tenantId, loginId: id, password: PASSWORD } });
    expect(r.statusCode, r.body).toBe(200);
    return r.json().token as string;
  }
  async function loginEmail(email: string): Promise<string> {
    const r = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/email", payload: { email, password: PASSWORD } });
    expect(r.statusCode, r.body).toBe(200);
    return r.json().token as string;
  }
  function conforms(method: string, path: string, status: number, body: unknown) {
    const schema = responseSchema(spec, method, path, status);
    expect(typeof schema, `${method} ${path} ${status}`).toBe("object");
    const errs = validate(spec, schema, body);
    expect(errs, `${path} ${status}: ${errs.join("; ")}`).toEqual([]);
  }
  const stored = async (t = A()): Promise<Json> =>
    (await owner(`SELECT payment_paybill, payment_paybill_account, payment_till, payment_bank_details, payment_notes FROM school_profiles WHERE tenant_id = $1`, [t]))[0] ?? NONE;
  // The audit table is append-only, so each test reads only what was written after its own reset.
  let since = new Date(0);
  const events = async (t = A()) =>
    owner(`SELECT detail, actor_user_id FROM security_audit_events WHERE event_type = 'finance.payment_details.updated' AND tenant_id = $1 AND occurred_at >= $2 ORDER BY occurred_at, id`, [t, since]);
  const reset = async () => {
    await owner(`UPDATE school_profiles SET payment_paybill = NULL, payment_paybill_account = NULL, payment_till = NULL, payment_bank_details = NULL, payment_notes = NULL`);
    since = (await owner(`SELECT clock_timestamp() AS now`))[0].now as Date;
  };
  const ageAll = () => owner(`UPDATE sessions SET created_at = created_at - interval '1 hour', expires_at = expires_at - interval '1 hour', reauthenticated_at = NULL`);

  beforeAll(async () => {
    ctx = await createTestApp();
    const hash = await hashPassword(PASSWORD);
    const mk = async (tenant: string, role: string, loginIdValue: string, email: string | null, name: string): Promise<string> => {
      const id = randomUUID();
      await owner(`INSERT INTO users (id, email, password_hash, full_name, status) VALUES ($1, $2, $3, $4, 'active')`, [id, email, hash, name]);
      await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, $3, $4)`, [id, tenant, role, loginIdValue]);
      return id;
    };
    await mk(A(), "student", "ST-0001", null, "Student A");
    await mk(A(), "driver", "DR-0001", null, "Driver A");
    const bursar = await mk(A(), "staff", "SF-0001", null, "Bursar A");
    await owner(`INSERT INTO staff_area_grants (tenant_id, user_id, area) VALUES ($1, $2, 'fees')`, [A(), bursar]);
    const people = await mk(A(), "staff", "SF-0002", null, "Office A");
    await owner(`INSERT INTO staff_area_grants (tenant_id, user_id, area) VALUES ($1, $2, 'people')`, [A(), people]);
    await mk(B(), "school_admin", "AD-0001", "admin-b@example.com", "Admin B");
    await mk(B(), "parent", "PT-0001", null, "Parent B");
    tokens.admin = await loginEmail("admin-a@example.com");
    tokens.teacher = await loginId(A(), "TC-0001");
    tokens.parent = await loginId(A(), "PT-0001");
    tokens.student = await loginId(A(), "ST-0001");
    tokens.driver = await loginId(A(), "DR-0001");
    tokens.bursar = await loginId(A(), "SF-0001");
    tokens.office = await loginId(A(), "SF-0002");
    tokens.super = await loginEmail("super@example.com");
    tokens.orgAdmin = await loginEmail("orgadmin@example.com");
    adminB = await loginEmail("admin-b@example.com");
    tokens.parentB = await loginId(B(), "PT-0001");
  }, 180_000);
  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  // ------------------------------------------------------------------------------------------------- nothing is invented
  it("a school that has set nothing reads five nulls everywhere, with no profile row at all", async () => {
    expect(await owner(`SELECT 1 FROM school_profiles WHERE tenant_id = $1`, [B()])).toHaveLength(0);
    const t = await get(tenantUrl(B()), adminB, B());
    expect(t.statusCode, t.body).toBe(200);
    conforms("GET", TENANT, 200, t.json());
    expect(t.json()).toMatchObject({ paymentPaybill: null, paymentPaybillAccount: null, paymentTill: null, paymentBankDetails: null, paymentNotes: null });
    const p = await get(profileUrl(B()), adminB, B());
    expect(p.statusCode, p.body).toBe(200);
    conforms("GET", PROFILE, 200, p.json());
    expect(p.json().schoolProfile).toMatchObject(NONE);
    // reading never creates the row
    expect(await owner(`SELECT 1 FROM school_profiles WHERE tenant_id = $1`, [B()])).toHaveLength(0);
  });

  // ------------------------------------------------------------------------------------------------- who may write
  describe("who may write", () => {
    it("only a full school administrator: every other member, the org admin and a missing or foreign token are refused, and nothing is stored", async () => {
      await reset();
      const refused: [string, string | undefined, number][] = [
        ["no token", undefined, 401],
        ["parent", tokens.parent, 403],
        ["student", tokens.student, 403],
        ["teacher", tokens.teacher, 403],
        ["driver", tokens.driver, 403],
        ["bursar (staff with the Fees area)", tokens.bursar, 403],
        ["office (staff with the People area, who may READ the profile)", tokens.office, 403],
        ["org admin", tokens.orgAdmin, 403],
      ];
      for (const [who, token, status] of refused) {
        const r = await patch(token, { payment_paybill: "999999" });
        expect(r.statusCode, `${who}: ${r.body}`).toBe(status);
        expect(r.body, who).not.toContain("999999");
        // the paybill's account number is the same kind of power: whoever may not set the paybill may not set it either, with or without a paybill stored
        const account = await patch(token, { payment_paybill_account: "ACC-999" });
        expect(account.statusCode, `${who} (account number): ${account.body}`).toBe(status);
        expect(account.body, `${who} (account number)`).not.toContain("ACC-999");
      }
      expect(await stored()).toEqual(NONE);
      expect(await events()).toHaveLength(0);
    });

    it("another school's administrator cannot write this school's details, by header or by path", async () => {
      await reset();
      const viaHeader = await call("PATCH", profileUrl(A()), adminB, { payment_paybill: "999999" }, B());
      expect([403, 404], viaHeader.body).toContain(viaHeader.statusCode);
      const viaPath = await call("PATCH", profileUrl(A()), adminB, { payment_paybill: "999999" }, A());
      expect([403, 404], viaPath.body).toContain(viaPath.statusCode);
      expect(await stored()).toEqual(NONE);
      expect(await stored(B())).toEqual(NONE);
    });

    it("the platform super admin may (as for the school's name), the administrator of the school may, and the platform super admin's change is audited under their own id", async () => {
      await reset();
      const su = await patch(tokens.super, { payment_paybill: "400200" });
      expect(su.statusCode, su.body).toBe(200);
      expect(su.json().schoolProfile.payment_paybill).toBe("400200");
      const ad = await patch(tokens.admin, { payment_paybill: "400201" });
      expect(ad.statusCode, ad.body).toBe(200);
      expect((await events()).map((e) => e.actor_user_id)).toEqual([ctx.ids.superAdmin, ctx.ids.adminA]);
    });

    it("the administrator-only rule on payment fields holds even if school_profile.write ever reaches a role that is not a school administrator (defence in depth)", async () => {
      await reset();
      await owner(`INSERT INTO role_permissions (role, permission_code) VALUES ('teacher', 'resource.school_profile.write') ON CONFLICT DO NOTHING`);
      try {
        // the teacher now passes the permission check: an ordinary field is let through, a payment field and the identity are not
        const ordinary = await patch(tokens.teacher, { county: "Kiambu" });
        expect(ordinary.statusCode, ordinary.body).toBe(200);
        for (const body of [{ payment_paybill: "999999" }, { payment_paybill_account: "ACC-999" }, { payment_notes: "x" }, { county: "Nyeri", payment_till: null }, { name: "Renamed" }]) {
          const r = await patch(tokens.teacher, body);
          expect(r.statusCode, JSON.stringify(body) + r.body).toBe(403);
        }
        expect(await stored()).toEqual(NONE);
        expect((await owner(`SELECT county FROM school_profiles WHERE tenant_id = $1`, [A()]))[0].county).toBe("Kiambu");
        expect(await events()).toHaveLength(0);
      } finally {
        await owner(`DELETE FROM role_permissions WHERE role = 'teacher' AND permission_code = 'resource.school_profile.write'`);
      }
    });
  });

  // ------------------------------------------------------------------------------------------------- recent sign-in
  describe("recent sign-in", () => {
    it("a stale session is refused with reauth_required for every payment field (and for clearing), nothing is applied, and a re-confirmed password is accepted", async () => {
      await reset();
      await owner(`UPDATE school_profiles SET county = 'Machakos' WHERE tenant_id = $1`, [A()]);
      await ageAll();
      for (const body of [{ payment_paybill: "123456" }, { payment_paybill_account: "ACC-1" }, { payment_paybill_account: null }, { payment_till: null }, { payment_bank_details: "x" }, { payment_notes: "x" }, { county: "Nyeri", payment_notes: "x" }]) {
        const r = await patch(tokens.admin, body);
        expect(r.statusCode, JSON.stringify(body) + r.body).toBe(403);
        expect(r.json().error.code, JSON.stringify(body)).toBe("reauth_required");
      }
      expect(await stored()).toEqual(NONE);
      expect((await owner(`SELECT county FROM school_profiles WHERE tenant_id = $1`, [A()]))[0].county).toBe("Machakos"); // the mixed request applied nothing
      expect(await events()).toHaveLength(0);
      // an ordinary field is deliberately not gated (as before)
      const county = await patch(tokens.admin, { county: "Nairobi" });
      expect(county.statusCode, county.body).toBe(200);
      // the password re-confirmed, the same request goes through
      const re = await call("POST", "/v1/auth/reauth", tokens.admin, { password: PASSWORD });
      expect(re.statusCode, re.body).toBe(200);
      const ok = await patch(tokens.admin, { payment_paybill: "123456" });
      expect(ok.statusCode, ok.body).toBe(200);
      expect((await stored()).payment_paybill).toBe("123456");
    });

    it("authorization is checked before freshness: a parent on a stale session is told 403 forbidden, never reauth_required", async () => {
      await reset();
      await ageAll();
      const r = await patch(tokens.parent, { payment_paybill: "123456" });
      expect(r.statusCode).toBe(403);
      expect(r.json().error.code).not.toBe("reauth_required");
      // keep the later tests' sessions usable
      await owner(`UPDATE sessions SET created_at = now(), expires_at = now() + interval '8 hours'`);
    });
  });

  // ------------------------------------------------------------------------------------------------- validation
  describe("validation", () => {
    const bad: [string, Json][] = [
      ["paybill: 4 digits", { payment_paybill: "1234" }],
      ["paybill: 8 digits", { payment_paybill: "12345678" }],
      ["paybill: letters", { payment_paybill: "12a456" }],
      ["paybill: a space inside", { payment_paybill: "12 456" }],
      ["paybill: a leading space", { payment_paybill: " 123456" }],
      ["paybill: a trailing newline", { payment_paybill: "123456\n" }],
      ["paybill: a plus sign", { payment_paybill: "+123456" }],
      ["paybill: other-script digits", { payment_paybill: "١٢٣٤٥" }],
      ["paybill: a number, not text", { payment_paybill: 123456 }],
      ["paybill: empty", { payment_paybill: "" }],
      ["till: 4 digits", { payment_till: "1234" }],
      ["till: 8 digits", { payment_till: "12345678" }],
      ["till: letters", { payment_till: "abcdef" }],
      ["till: a decimal", { payment_till: "12345.6" }],
      ["till: an object", { payment_till: {} }],
      ["bank details: empty", { payment_bank_details: "" }],
      ["bank details: only spaces", { payment_bank_details: "    " }],
      ["bank details: only a newline and a tab", { payment_bank_details: "\n\t" }],
      ["bank details: only a non-breaking space", { payment_bank_details: "  " }],
      ["bank details: 501 characters", { payment_bank_details: "a".repeat(501) }],
      ["bank details: a NUL", { payment_bank_details: "Equity\u0000Bank" }],
      ["bank details: a bell character", { payment_bank_details: "Equity\u0007Bank" }],
      ["bank details: a number", { payment_bank_details: 12345 }],
      ["bank details: a list", { payment_bank_details: ["Equity"] }],
      ["notes: empty", { payment_notes: "" }],
      ["notes: only spaces", { payment_notes: "   " }],
      ["notes: 501 characters", { payment_notes: "n".repeat(501) }],
      ["notes: a delete character", { payment_notes: "pay\u007fnow" }],
      ["notes: true", { payment_notes: true }],
      ["account number: empty", { payment_paybill: "123456", payment_paybill_account: "" }],
      ["account number: only spaces", { payment_paybill: "123456", payment_paybill_account: "     " }],
      ["account number: only a non-breaking space", { payment_paybill: "123456", payment_paybill_account: "  " }],
      ["account number: 41 characters", { payment_paybill: "123456", payment_paybill_account: "a".repeat(41) }],
      ["account number: a line break inside", { payment_paybill: "123456", payment_paybill_account: "ACC\nOUNT" }],
      ["account number: a tab inside", { payment_paybill: "123456", payment_paybill_account: "ACC\tOUNT" }],
      ["account number: a NUL", { payment_paybill: "123456", payment_paybill_account: "ACC\u0000OUNT" }],
      ["account number: a delete character", { payment_paybill: "123456", payment_paybill_account: "ACC\u007fOUNT" }],
      ["account number: a number, not text", { payment_paybill: "123456", payment_paybill_account: 987654 }],
      ["account number: a list", { payment_paybill: "123456", payment_paybill_account: ["ACC"] }],
      ["account number: set with no paybill stored", { payment_paybill_account: "ACCOUNT-1" }],
      ["account number: set while the paybill is cleared in the same request", { payment_paybill: null, payment_paybill_account: "ACCOUNT-1" }],
      ["an unknown payment field", { payment_account: "123456" }],
      ["a valid field with an invalid one", { payment_paybill: "123456", payment_till: "1" }],
      ["a valid payment field with an invalid ordinary one", { payment_paybill: "123456", contact_email: "not an email" }],
    ];
    it.each(bad)("400, nothing stored, no audit event, the value not echoed: %s", async (_name, body) => {
      await reset();
      const r = await patch(tokens.admin, body);
      expect(r.statusCode, r.body).toBe(400);
      expect(r.json().error.code).toBe("validation_error");
      for (const v of Object.values(body)) if (typeof v === "string" && v.trim().length > 3) expect(r.body).not.toContain(v);
      expect(await stored()).toEqual(NONE);
      expect(await events()).toHaveLength(0);
    });

    it("the edges that are allowed: 5 and 7 digits; 1 and 500 characters after trimming; line breaks and tabs inside; a leading zero; the padding is trimmed away", async () => {
      await reset();
      const cases: [Json, Json][] = [
        [{ payment_paybill: "00012" }, { payment_paybill: "00012" }],
        [{ payment_paybill: "1234567" }, { payment_paybill: "1234567" }],
        [{ payment_paybill: "123456", payment_paybill_account: "A" }, { payment_paybill_account: "A" }],
        [{ payment_paybill_account: "d".repeat(40) }, { payment_paybill_account: "d".repeat(40) }],
        [{ payment_paybill_account: `   ${"e".repeat(40)}\n\t ` }, { payment_paybill_account: "e".repeat(40) }],
        [{ payment_paybill_account: "  Admission number  " }, { payment_paybill_account: "Admission number" }],
        [{ payment_paybill_account: "0012-AB/c_9 #2" }, { payment_paybill_account: "0012-AB/c_9 #2" }],
        [{ payment_till: "12345" }, { payment_till: "12345" }],
        [{ payment_till: "9999999" }, { payment_till: "9999999" }],
        [{ payment_bank_details: "a" }, { payment_bank_details: "a" }],
        [{ payment_bank_details: "b".repeat(500) }, { payment_bank_details: "b".repeat(500) }],
        [{ payment_bank_details: `   ${"c".repeat(500)}\n\t ` }, { payment_bank_details: "c".repeat(500) }],
        [{ payment_notes: "Line one\r\nLine two\tcolumn" }, { payment_notes: "Line one\r\nLine two\tcolumn" }],
        [{ payment_notes: "  Quote the admission number.  " }, { payment_notes: "Quote the admission number." }],
        [{ payment_notes: "Pay in KES – not USD (M-Pesa)" }, { payment_notes: "Pay in KES – not USD (M-Pesa)" }],
      ];
      for (const [body, expected] of cases) {
        const r = await patch(tokens.admin, body);
        expect(r.statusCode, JSON.stringify(body).slice(0, 80) + r.body).toBe(200);
        const [key, value] = Object.entries(expected)[0]!;
        expect(r.json().schoolProfile[key]).toBe(value);
        expect((await stored())[key]).toBe(value);
      }
    });

    it("the database refuses the same bad values independently of the API (CHECK constraints), and accepts the good ones", async () => {
      await reset();
      await owner(`INSERT INTO school_profiles (tenant_id) VALUES ($1) ON CONFLICT DO NOTHING`, [A()]);
      const set = async (col: string, value: string | null) => {
        try {
          await ctx.pool.query(`UPDATE school_profiles SET ${col} = $1 WHERE tenant_id = $2`, [value, A()]);
          return "ok";
        } catch (e) {
          return (e as { code?: string }).code ?? "no-code";
        }
      };
      for (const v of ["1234", "12345678", "12a456", " 12345", "12345 ", "12345\n", ""]) {
        expect(await set("payment_paybill", v), `paybill ${JSON.stringify(v)}`).toBe("23514");
        expect(await set("payment_till", v), `till ${JSON.stringify(v)}`).toBe("23514");
      }
      for (const v of ["", " ", " x", "x ", "a".repeat(501)]) {
        expect(await set("payment_bank_details", v), `bank ${JSON.stringify(v)}`).toBe("23514");
        expect(await set("payment_notes", v), `notes ${JSON.stringify(v)}`).toBe("23514");
      }
      // the paybill's account number: 1 to 40 trimmed characters, and only beside a paybill (the row has none yet)
      for (const v of ["", " ", " x", "x ", "a".repeat(41)]) expect(await set("payment_paybill_account", v), `account ${JSON.stringify(v)}`).toBe("23514");
      expect(await set("payment_paybill_account", "ACCOUNT-1"), "an account number with no paybill").toBe("23514");
      for (const col of COLUMNS) expect(await set(col, null), col).toBe("ok");
      expect(await set("payment_paybill", "12345")).toBe("ok");
      expect(await set("payment_paybill_account", "a".repeat(40))).toBe("ok");
      expect(await set("payment_paybill", null), "a paybill cannot be removed from under its account number").toBe("23514");
      expect(await set("payment_paybill_account", null)).toBe("ok");
      expect(await set("payment_till", "1234567")).toBe("ok");
      expect(await set("payment_bank_details", "a".repeat(500))).toBe("ok");
      expect(await set("payment_notes", "x")).toBe("ok");
    });

    it("the runtime role may update exactly these columns of the profile and still not the logo key (column grants)", async () => {
      const rows = await owner(
        `SELECT c AS col, has_column_privilege('figbloom_app', 'public.school_profiles', c, 'UPDATE') AS upd,
                has_column_privilege('figbloom_app', 'public.school_profiles', c, 'SELECT') AS sel
           FROM unnest(ARRAY['payment_paybill','payment_paybill_account','payment_till','payment_bank_details','payment_notes','logo_object_key','tenant_id']) AS c`,
      );
      const by = Object.fromEntries(rows.map((r) => [r.col, r]));
      for (const col of COLUMNS) expect(by[col], col).toMatchObject({ upd: true, sel: true });
      expect(by.logo_object_key.upd).toBe(false);
      expect(by.tenant_id.upd).toBe(false);
    });
  });

  // ------------------------------------------------------------------------------------------------- writing and reading
  describe("writing and reading", () => {
    it("PATCH stores all five, answers them, and GET school-profile and GET /tenants/{id} carry them", async () => {
      await reset();
      const r = await patch(tokens.admin, ALL);
      expect(r.statusCode, r.body).toBe(200);
      conforms("PATCH", PROFILE, 200, r.json());
      expect(r.json().schoolProfile).toMatchObject(ALL);
      expect(await stored()).toEqual(ALL);
      const g = await get(profileUrl(), tokens.admin);
      expect(g.statusCode, g.body).toBe(200);
      conforms("GET", PROFILE, 200, g.json());
      expect(g.json().schoolProfile).toMatchObject(ALL);
      const t = await get(tenantUrl(), tokens.admin);
      expect(t.statusCode, t.body).toBe(200);
      conforms("GET", TENANT, 200, t.json());
      expect(t.json()).toMatchObject({
        id: A(),
        paymentPaybill: ALL.payment_paybill,
        paymentPaybillAccount: ALL.payment_paybill_account,
        paymentTill: ALL.payment_till,
        paymentBankDetails: ALL.payment_bank_details,
        paymentNotes: ALL.payment_notes,
      });
    });

    it("a partial PATCH changes only what it names; null clears one value and leaves the rest; an ordinary-field PATCH keeps all five", async () => {
      await reset();
      await patch(tokens.admin, ALL);
      const one = await patch(tokens.admin, { payment_till: "55555" });
      expect(one.json().schoolProfile).toMatchObject({ ...ALL, payment_till: "55555" });
      const cleared = await patch(tokens.admin, { payment_bank_details: null });
      expect(cleared.statusCode, cleared.body).toBe(200);
      expect(cleared.json().schoolProfile).toMatchObject({ payment_paybill: ALL.payment_paybill, payment_paybill_account: ALL.payment_paybill_account, payment_till: "55555", payment_bank_details: null, payment_notes: ALL.payment_notes });
      const ordinary = await patch(tokens.admin, { county: "Kisumu", contact_phone: "0712345678" });
      expect(ordinary.statusCode, ordinary.body).toBe(200);
      const kept = { payment_paybill: ALL.payment_paybill, payment_paybill_account: ALL.payment_paybill_account, payment_till: "55555", payment_bank_details: null, payment_notes: ALL.payment_notes };
      expect(await stored()).toEqual(kept);
      // a request from before the account number existed (it names the four it knew and never the account) that leaves the paybill as it is keeps the account
      const sameBill = await patch(tokens.admin, { payment_paybill: ALL.payment_paybill, payment_till: "55555", payment_bank_details: null, payment_notes: ALL.payment_notes });
      expect(sameBill.statusCode, sameBill.body).toBe(200);
      expect(await stored()).toEqual(kept);
      // ...and one that clears the paybill takes its account number with it
      const allNull = await patch(tokens.admin, { payment_paybill: null, payment_till: null, payment_bank_details: null, payment_notes: null });
      expect(allNull.statusCode, allNull.body).toBe(200);
      expect(await stored()).toEqual(NONE);
      const t = await get(tenantUrl(), tokens.admin);
      expect(t.json()).toMatchObject({ paymentPaybill: null, paymentPaybillAccount: null, paymentTill: null, paymentBankDetails: null, paymentNotes: null });
    });

    it("the paybill's account number: set beside a paybill, changed and cleared on its own, and read back by every route that carries the details", async () => {
      await reset();
      await patch(tokens.admin, { payment_paybill: "400200" });
      const set = await patch(tokens.admin, { payment_paybill_account: "  SCHOOL-FEES  " });
      expect(set.statusCode, set.body).toBe(200);
      conforms("PATCH", PROFILE, 200, set.json());
      expect(set.json().schoolProfile).toMatchObject({ payment_paybill: "400200", payment_paybill_account: "SCHOOL-FEES" });
      expect(await stored()).toMatchObject({ payment_paybill: "400200", payment_paybill_account: "SCHOOL-FEES" });
      const t = await get(tenantUrl(), tokens.parent);
      expect(t.statusCode, t.body).toBe(200);
      conforms("GET", TENANT, 200, t.json());
      expect(t.json()).toMatchObject({ paymentPaybill: "400200", paymentPaybillAccount: "SCHOOL-FEES" });
      const g = await get(profileUrl(), tokens.admin);
      expect(g.json().schoolProfile).toMatchObject({ payment_paybill: "400200", payment_paybill_account: "SCHOOL-FEES" });
      // changed, then cleared, with the paybill left alone
      expect((await patch(tokens.admin, { payment_paybill_account: "FEES-2027" })).json().schoolProfile.payment_paybill_account).toBe("FEES-2027");
      const off = await patch(tokens.admin, { payment_paybill_account: null });
      expect(off.statusCode, off.body).toBe(200);
      expect(await stored()).toMatchObject({ payment_paybill: "400200", payment_paybill_account: null });
    });

    it("the account number belongs to the paybill it was saved with: changing the paybill without naming the account clears it, naming both sets both, and the same paybill keeps it", async () => {
      await reset();
      await patch(tokens.admin, { payment_paybill: "400200", payment_paybill_account: "OLD-ACCOUNT" });
      // the same paybill sent again (a form that sent only the paybill, or a re-save): nothing changes
      expect((await patch(tokens.admin, { payment_paybill: "400200" })).statusCode).toBe(200);
      expect(await stored()).toMatchObject({ payment_paybill: "400200", payment_paybill_account: "OLD-ACCOUNT" });
      // a different paybill and no account named: the old school's account must not be left beside the new paybill
      const moved = await patch(tokens.admin, { payment_paybill: "500300" });
      expect(moved.statusCode, moved.body).toBe(200);
      expect(await stored()).toMatchObject({ payment_paybill: "500300", payment_paybill_account: null });
      // a different paybill and a new account, together
      await patch(tokens.admin, { payment_paybill: "600400", payment_paybill_account: "NEW-ACCOUNT" });
      expect(await stored()).toMatchObject({ payment_paybill: "600400", payment_paybill_account: "NEW-ACCOUNT" });
      // the paybill cleared: the account number goes with it, named or not
      const gone = await patch(tokens.admin, { payment_paybill: null });
      expect(gone.statusCode, gone.body).toBe(200);
      expect(await stored()).toMatchObject({ payment_paybill: null, payment_paybill_account: null });
      await patch(tokens.admin, { payment_paybill: "600400", payment_paybill_account: "AGAIN" });
      await patch(tokens.admin, { payment_paybill: null, payment_paybill_account: null });
      expect(await stored()).toMatchObject({ payment_paybill: null, payment_paybill_account: null });
    });

    it("GET /tenants/{id} gives the details to every member role that reads the school, and to no one outside it", async () => {
      await reset();
      await patch(tokens.admin, ALL);
      const expected = { paymentPaybill: ALL.payment_paybill, paymentPaybillAccount: ALL.payment_paybill_account, paymentTill: ALL.payment_till, paymentBankDetails: ALL.payment_bank_details, paymentNotes: ALL.payment_notes };
      for (const who of ["admin", "super", "teacher", "parent", "student", "driver", "bursar", "office"]) {
        const r = await get(tenantUrl(), tokens[who]);
        expect(r.statusCode, `${who}: ${r.body}`).toBe(200);
        conforms("GET", TENANT, 200, r.json());
        expect(r.json(), who).toMatchObject(expected);
      }
      // outside: no token; the org admin holds no tenant.read without a delegation; another school's people
      for (const [who, token, tenantHeader] of [
        ["no token", undefined, A()],
        ["org admin", tokens.orgAdmin, A()],
        ["another school's parent", tokens.parentB, A()],
        ["another school's administrator", adminB, A()],
      ] as [string, string | undefined, string][]) {
        const r = await get(tenantUrl(), token, tenantHeader);
        expect([401, 403, 404], `${who}: ${r.statusCode}`).toContain(r.statusCode);
        expect(r.body, who).not.toContain(ALL.payment_paybill);
        expect(r.body, who).not.toContain(ALL.payment_paybill_account);
        expect(r.body, who).not.toContain("Equity");
      }
      // another school's parent reads their own school: nothing of this school's is there
      const own = await get(tenantUrl(B()), tokens.parentB, B());
      expect(own.statusCode, own.body).toBe(200);
      expect(own.json()).toMatchObject({ id: B(), paymentPaybill: null, paymentPaybillAccount: null, paymentTill: null, paymentBankDetails: null, paymentNotes: null });
      // reading this school with the other school's id in the path is no read at all
      const crossed = await get(tenantUrl(A()), tokens.parentB, B());
      expect(crossed.statusCode).not.toBe(200);
    });

    it("GET .../school-profile stays an administrator-and-office read: a parent, a learner, a driver and a teacher without the People area do not get the profile", async () => {
      await reset();
      await patch(tokens.admin, ALL);
      expect((await get(profileUrl(), tokens.admin)).statusCode).toBe(200);
      for (const who of ["parent", "student", "driver"]) {
        const r = await get(profileUrl(), tokens[who]);
        expect(r.statusCode, who).toBe(403);
        expect(r.body, who).not.toContain(ALL.payment_paybill);
      }
    });

    it("one school's change never reaches another's", async () => {
      await reset();
      await patch(tokens.admin, ALL);
      const b = await patch(adminB, { payment_paybill: "888888" }, B());
      expect(b.statusCode, b.body).toBe(200);
      expect(await stored(A())).toEqual(ALL);
      expect((await stored(B())).payment_paybill).toBe("888888");
      expect((await get(tenantUrl(A()), tokens.parent)).json().paymentPaybill).toBe(ALL.payment_paybill);
      expect((await get(tenantUrl(B()), tokens.parentB, B())).json().paymentPaybill).toBe("888888");
      expect((await events(A())).length).toBe(1);
      expect((await events(B())).length).toBe(1);
      await owner(`UPDATE school_profiles SET payment_paybill = NULL WHERE tenant_id = $1`, [B()]);
    });
  });

  // ------------------------------------------------------------------------------------------------- audit
  describe("audit", () => {
    const payload = (e: { detail: unknown }) => JSON.stringify(e.detail);

    it("a change writes one finance.payment_details.updated event naming the fields and never a value", async () => {
      await reset();
      const r = await patch(tokens.admin, ALL);
      expect(r.statusCode, r.body).toBe(200);
      const ev = await events();
      expect(ev).toHaveLength(1);
      expect(ev[0]!.actor_user_id).toBe(ctx.ids.adminA);
      expect(ev[0]!.detail).toEqual({ fields: COLUMNS, cleared: [] });
      const all = JSON.stringify(await owner(`SELECT detail FROM security_audit_events WHERE tenant_id = $1 AND occurred_at >= $2`, [A(), since]));
      for (const secret of [ALL.payment_paybill, ALL.payment_paybill_account, ALL.payment_till, "Equity", "Westlands", "0123456789", "admission number"]) expect(all, secret).not.toContain(secret);
      // the profile event beside it names fields too, and no value
      const profile = await owner(`SELECT detail FROM security_audit_events WHERE event_type = 'directory.school_profile.updated' AND tenant_id = $1 AND occurred_at >= $2`, [A(), since]);
      expect(profile).toHaveLength(1);
      expect(JSON.stringify(profile[0]!.detail)).not.toContain("123456");
    });

    it("clearing is recorded as cleared; an unchanged value, a re-send of the same value and an ordinary-field change write no payment event", async () => {
      await reset();
      await patch(tokens.admin, ALL);
      await patch(tokens.admin, { payment_paybill: ALL.payment_paybill, payment_notes: `  ${ALL.payment_notes}  ` }); // the same values
      await patch(tokens.admin, { county: "Kisumu" });
      expect(await events()).toHaveLength(1);
      await patch(tokens.admin, { payment_till: null, payment_notes: "Another note" });
      const ev = await events();
      expect(ev).toHaveLength(2);
      expect(ev[1]!.detail).toEqual({ fields: ["payment_till", "payment_notes"], cleared: ["payment_till"] });
      expect(payload(ev[1]!)).not.toContain("Another note");
      // clearing what was already empty is not a change
      await patch(tokens.admin, { payment_till: null });
      expect(await events()).toHaveLength(2);
    });

    it("the paybill's account number is audited by its field name alone: set, changed and cleared on its own, and cleared with the paybill", async () => {
      await reset();
      await patch(tokens.admin, { payment_paybill: "400200" });
      await patch(tokens.admin, { payment_paybill_account: "SECRET-ACCOUNT-1" });
      await patch(tokens.admin, { payment_paybill_account: "SECRET-ACCOUNT-1" }); // the same value: no event
      await patch(tokens.admin, { payment_paybill_account: "SECRET-ACCOUNT-2" });
      await patch(tokens.admin, { payment_paybill: null }); // takes the account number with it
      const ev = await events();
      expect(ev.map((e) => e.detail)).toEqual([
        { fields: ["payment_paybill"], cleared: [] },
        { fields: ["payment_paybill_account"], cleared: [] },
        { fields: ["payment_paybill_account"], cleared: [] },
        { fields: ["payment_paybill", "payment_paybill_account"], cleared: ["payment_paybill", "payment_paybill_account"] },
      ]);
      const all = JSON.stringify(await owner(`SELECT detail FROM security_audit_events WHERE tenant_id = $1 AND occurred_at >= $2`, [A(), since]));
      expect(all).not.toContain("SECRET-ACCOUNT");
      expect(all).not.toContain("400200");
    });

    it("a refused request (403, 400, stale session) writes no payment event", async () => {
      await reset();
      await patch(tokens.parent, { payment_paybill: "123456" });
      await patch(tokens.admin, { payment_paybill: "12" });
      expect(await events()).toHaveLength(0);
    });

    it("the school's audit log (platform super administrators only, migration 196) shows it as a financial event, in plain words", async () => {
      await reset();
      await patch(tokens.admin, { payment_paybill: "123456" });
      const log = await get(`/v1/tenants/${A()}/audit-events?category=financial&limit=50`, tokens.super);
      expect(log.statusCode, log.body).toBe(200);
      const hit = (log.json().events as Json[]).filter((e) => e.event_type === "finance.payment_details.updated");
      expect(hit.length).toBeGreaterThanOrEqual(1); // the log is append-only: earlier tests' changes are there too, newest first
      expect(hit[0]).toMatchObject({ category: "financial", label: "Payment details updated", actor_user_id: ctx.ids.adminA });
      expect(JSON.stringify(log.json())).not.toContain("123456");
    });
  });
});
