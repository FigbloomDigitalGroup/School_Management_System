import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend, resetBackend } from "../backend";
import { BASE, createFakeApi, type FakeApi, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import {
  acceptInviteLink, apiAcceptGuardianInvitation, apiInviteDriverByPhone, apiInviteGuardian, apiInviteStaff, apiIssueMemberReset, apiListGuardianInvitations,
  apiPreviewGuardianInvitation, apiRevokeGuardianInvitation, apiRevokeStaffInvitation, apiSetGuardianEmail, guardianEmailProblem,
  guardianInviteMethod, resetPasswordLink,
} from "./invitationsApi";
import { createMemoryTokenStore } from "./tokenStore";
import { apiAcceptInvitation } from "./authApi";

const T = "11111111-1111-4111-8111-111111111111";
const G = "22222222-2222-4222-8222-222222222222";
const L = "33333333-3333-4333-8333-333333333333";
const INV = "44444444-4444-4444-8444-444444444444";
const U = "55555555-5555-4555-8555-555555555555";
const P = `/v1/tenants/${T}`;
const refused = (status: number, code: string, message = "no") => ({ status, body: { error: { code, message } } });

let api: FakeApi;

function boot(routes: Record<string, FakeRoute>) {
  api = createFakeApi(routes);
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  setApiTokenStore(createMemoryTokenStore({ token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: U }));
  setApiActiveTenant(T);
  return api;
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetApiClient();
  resetBackend();
});

describe("inviting a member of staff", () => {
  it("sends the address, role and name, and answers when it expires and how it was delivered", async () => {
    boot({ [`POST ${P}/invitations`]: { status: 201, body: { invitation: { id: INV, role: "teacher", expires_at: "2026-11-27T10:00:00Z", delivery: "sent" } } } });
    const r = await apiInviteStaff({ tenantId: T, email: "  amina@school.test ", role: "teacher", fullName: " Amina Noor " });
    expect(r).toEqual({ id: INV, expiresAt: "2026-11-27T10:00:00Z", delivery: "sent", token: null });
    expect(api.callsTo(`POST ${P}/invitations`)[0]!.body).toEqual({ email: "amina@school.test", role: "teacher", full_name: "Amina Noor" });
  });

  it("leaves the name out when there is none, and hands back the one-time token when the e-mail was not sent", async () => {
    boot({ [`POST ${P}/invitations`]: { status: 201, body: { invitation: { id: INV, role: "staff", expires_at: "2026-11-27T10:00:00Z", delivery: "not_configured", token: "tok-once" } } } });
    const r = await apiInviteStaff({ tenantId: T, email: "x@school.test", role: "staff", fullName: "   " });
    expect(api.callsTo(`POST ${P}/invitations`)[0]!.body).toEqual({ email: "x@school.test", role: "staff" });
    expect(r).toMatchObject({ delivery: "not_configured", token: "tok-once" });
  });

  it("passes on a person who already belongs to the school (409) and a missing permission (403)", async () => {
    boot({ [`POST ${P}/invitations`]: refused(409, "conflict", "This person already belongs to the school") });
    await expect(apiInviteStaff({ tenantId: T, email: "a@b.co", role: "teacher" })).rejects.toMatchObject({ code: "conflict", message: "This person already belongs to the school" });
    api.on(`POST ${P}/invitations`, refused(403, "forbidden"));
    await expect(apiInviteStaff({ tenantId: T, email: "a@b.co", role: "teacher" })).rejects.toMatchObject({ code: "forbidden" });
  });

  it("invites a driver by phone (migration 204): sends the number, the driver role, the staff record and the name; no code comes back", async () => {
    const S = "66666666-6666-4666-8666-666666666666";
    boot({ [`POST ${P}/invitations`]: { status: 201, body: { invitation: { id: INV, role: "driver", expires_at: "2026-12-26T10:00:00Z", delivery: "sms_sent", phone_hint: "***678" } } } });
    const r = await apiInviteDriverByPhone({ tenantId: T, phone: " 0712 345 678 ", staffId: S, fullName: " Otieno Ouma " });
    expect(r).toEqual({ id: INV, expiresAt: "2026-12-26T10:00:00Z", phoneHint: "***678" });
    expect(api.callsTo(`POST ${P}/invitations`)[0]!.body).toEqual({ phone: "0712 345 678", role: "driver", staff_id: S, full_name: "Otieno Ouma" });
  });

  it("passes on why a driver's text could not go (the invitation was cancelled)", async () => {
    boot({ [`POST ${P}/invitations`]: refused(409, "conflict", "This school has used all its text messages for this month, so the invitation was not sent.") });
    await expect(apiInviteDriverByPhone({ tenantId: T, phone: "0712345678" })).rejects.toMatchObject({ code: "conflict" });
    expect(api.callsTo(`POST ${P}/invitations`)[0]!.body).toEqual({ phone: "0712345678", role: "driver" });
    api.on(`POST ${P}/invitations`, refused(503, "service_unavailable", "Text messages are not set up"));
    await expect(apiInviteDriverByPhone({ tenantId: T, phone: "0712345678" })).rejects.toMatchObject({ code: "service_unavailable" });
  });

  it("accepting a driver's texted invitation answers the login ID and school code; an e-mail one answers neither", async () => {
    boot({ "POST /v1/invitations/accept": { status: 200, body: { status: "accepted", tenant_id: T, login_id: "DR-0003", school_code: "kijani", login_id_texted: true } } });
    expect(await apiAcceptInvitation({ token: "t".repeat(43), password: "brand-new-passw0rd" })).toEqual({
      status: "accepted", tenantId: T, loginId: "DR-0003", schoolCode: "kijani", loginIdTexted: true,
    });
    api.on("POST /v1/invitations/accept", { status: 200, body: { status: "accepted", tenant_id: T } });
    expect(await apiAcceptInvitation({ token: "t".repeat(43), password: "brand-new-passw0rd" })).toEqual({ status: "accepted", tenantId: T });
  });

  it("revokes an open invitation by its id", async () => {
    boot({ [`POST ${P}/invitations/${INV}/revoke`]: { body: { revoked: true } } });
    await apiRevokeStaffInvitation(T, INV);
    expect(api.callsTo(`POST ${P}/invitations/${INV}/revoke`)).toHaveLength(1);
  });
});

describe("inviting a guardian", () => {
  it("picks e-mail first, then the phone, and says so when the record has neither", () => {
    expect(guardianInviteMethod({ email: "r@x.co", phone: "0712" })).toBe("email");
    expect(guardianInviteMethod({ email: " ", phone: "0712 345 678" })).toBe("sms");
    expect(guardianInviteMethod({ email: null, phone: null })).toBeNull();
  });

  it("invites one guardian for one learner and answers the delivery", async () => {
    boot({ [`POST ${P}/guardians/${G}/invitations`]: { status: 201, body: { invitation: { id: INV, method: "email", expires_at: "2026-11-27T10:00:00Z", delivery: "not_configured", token: "code-once" } } } });
    const r = await apiInviteGuardian({ tenantId: T, guardianId: G, learnerId: L, method: "email" });
    expect(r).toEqual({ id: INV, method: "email", expiresAt: "2026-11-27T10:00:00Z", delivery: "not_configured", token: "code-once" });
    expect(api.callsTo(`POST ${P}/guardians/${G}/invitations`)[0]!.body).toEqual({ learner_id: L, method: "email" });
  });

  it("is refused for a guardian who already has a login (409)", async () => {
    boot({ [`POST ${P}/guardians/${G}/invitations`]: refused(409, "conflict", "Guardian already has a live login") });
    await expect(apiInviteGuardian({ tenantId: T, guardianId: G, learnerId: L, method: "sms" })).rejects.toMatchObject({ code: "conflict" });
  });

  it("records a phone-only guardian's e-mail with the existing PATCH, trimmed, and sends nothing else", async () => {
    boot({ [`PATCH ${P}/guardians/${G}`]: { body: { guardian: { id: G, tenantId: T } } } });
    await apiSetGuardianEmail(T, G, "  mama@example.com ");
    expect(api.callsTo(`PATCH ${P}/guardians/${G}`)).toHaveLength(1);
    expect(api.callsTo(`PATCH ${P}/guardians/${G}`)[0]!.body).toEqual({ email: "mama@example.com" });
  });

  it("refuses an e-mail that is empty or malformed before asking the server, and passes the server's refusal on", async () => {
    boot({ [`PATCH ${P}/guardians/${G}`]: refused(400, "validation_error", "email: invalid") });
    expect(guardianEmailProblem("")).toMatch(/Type the e-mail/);
    expect(guardianEmailProblem("not an address")).toMatch(/does not look like/);
    expect(guardianEmailProblem("a@b")).toMatch(/does not look like/);
    expect(guardianEmailProblem("x".repeat(250) + "@a.co")).toMatch(/does not look like/);
    expect(guardianEmailProblem("mama@example.com")).toBeNull();
    await expect(apiSetGuardianEmail(T, G, "nope")).rejects.toThrow(/does not look like/);
    expect(api.callsTo(`PATCH ${P}/guardians/${G}`)).toHaveLength(0);
    await expect(apiSetGuardianEmail(T, G, "a@valid.example")).rejects.toMatchObject({ code: "validation_error" });
  });

  it("lists the open invitations, with the contact the server masked, asking for no more than 200", async () => {
    boot({
      [`GET ${P}/guardian-invitations`]: {
        body: {
          invitations: [{
            id: INV, guardian_id: G, learner_id: L, contact_method: "email", contact_hint: "r***@gmail.com", status: "pending", delivery_status: "sent",
            created_at: "2026-11-24T10:00:00Z", expires_at: "2026-11-27T10:00:00Z", accepted_at: null,
          }],
        },
      },
    });
    expect(await apiListGuardianInvitations(T, "pending")).toEqual([{
      id: INV, guardianId: G, learnerId: L, method: "email", contactHint: "r***@gmail.com", status: "pending", deliveryStatus: "sent",
      createdAt: "2026-11-24T10:00:00Z", expiresAt: "2026-11-27T10:00:00Z", acceptedAt: null,
    }]);
    const q = api.callsTo(`GET ${P}/guardian-invitations`)[0]!.query;
    expect(q.get("status")).toBe("pending");
    expect(q.get("limit")).toBe("200");
    await apiListGuardianInvitations(T);
    expect(api.callsTo(`GET ${P}/guardian-invitations`)[1]!.query.has("status")).toBe(false);
  });

  it("revokes an open guardian invitation", async () => {
    boot({ [`POST ${P}/guardian-invitations/${INV}/revoke`]: { body: { revoked: true } } });
    await apiRevokeGuardianInvitation(T, INV);
    expect(api.callsTo(`POST ${P}/guardian-invitations/${INV}/revoke`)).toHaveLength(1);
  });
});

describe("a password reset for a member", () => {
  it("issues a one-time token for the person's sign-in", async () => {
    boot({ [`POST ${P}/members/${U}/password-reset`]: { status: 201, body: { reset: { expires_at: "2026-11-24T11:00:00Z", delivery: "not_configured", token: "reset-once" } } } });
    expect(await apiIssueMemberReset(T, U)).toEqual({ expiresAt: "2026-11-24T11:00:00Z", token: "reset-once" });
  });

  it("is refused without a recent password confirmation unless the app asks for it, and then retried", async () => {
    let first = true;
    boot({
      [`POST ${P}/members/${U}/password-reset`]: () => {
        if (first) { first = false; return refused(403, "reauth_required", "Confirm your password to continue"); }
        return { status: 201, body: { reset: { expires_at: "2026-11-24T11:00:00Z", delivery: "not_configured", token: "reset-2" } } };
      },
    });
    const { setApiAuthHandlers } = await import("./client");
    setApiAuthHandlers({ onReauthRequired: async () => true });
    expect((await apiIssueMemberReset(T, U)).token).toBe("reset-2");
    expect(api.callsTo(`POST ${P}/members/${U}/password-reset`)).toHaveLength(2);
  });
});

describe("a guardian accepting the code the school handed over", () => {
  const CODE = "guardian-code-0123456789-abcdefghij";

  it("previews a live code without a session: the school, the relationship, which contact it is for and whether an account is needed", async () => {
    boot({ ["POST /v1/guardian-invitations/preview"]: { body: { valid: true, school_name: "Gate Test Academy", relationship: "Mother", contact_method: "email", existing_account: false } } });
    expect(await apiPreviewGuardianInvitation(`  ${CODE} `)).toEqual({ schoolName: "Gate Test Academy", relationship: "Mother", contactMethod: "email", existingAccount: false });
    const call = api.callsTo("POST /v1/guardian-invitations/preview")[0]!;
    expect(call.body).toEqual({ token: CODE });
    expect(call.headers.authorization).toBeUndefined();
    expect(call.headers["x-tenant-id"]).toBeUndefined();
  });

  it("says an e-mail that already has an account, or a phone invitation, needs a sign-in", async () => {
    boot({ ["POST /v1/guardian-invitations/preview"]: { body: { valid: true, school_name: "Gate Test Academy", relationship: "Aunt", contact_method: "sms", existing_account: true } } });
    expect(await apiPreviewGuardianInvitation(CODE)).toMatchObject({ contactMethod: "sms", existingAccount: true });
  });

  it("answers null for a code that is not a live guardian invitation (a staff token, a used or an expired code)", async () => {
    boot({ ["POST /v1/guardian-invitations/preview"]: { body: { valid: false } } });
    expect(await apiPreviewGuardianInvitation("staff-token-0123456789-abcdefghij")).toBeNull();
  });

  it("passes on a rate limit instead of calling the code invalid", async () => {
    boot({ ["POST /v1/guardian-invitations/preview"]: refused(429, "rate_limited", "Too many attempts") });
    await expect(apiPreviewGuardianInvitation(CODE)).rejects.toMatchObject({ code: "rate_limited" });
  });

  it("accepts as a new account: the code, the contact typed back, the confirmation, a password and a name, with no session sent", async () => {
    api = createFakeApi({ ["POST /v1/guardian-invitations/accept"]: { body: { status: "accepted", tenant_id: T } } });
    vi.stubGlobal("fetch", api.fetch);
    initBackend({ kind: "api", apiUrl: BASE });
    resetApiClient();
    setApiTokenStore(createMemoryTokenStore(null));

    const r = await apiAcceptGuardianInvitation({ token: ` ${CODE} `, contact: "  Fatuma@Parent.KE ", password: "Str0ngpass99", fullName: "  Fatuma Hussein " });

    expect(r).toEqual({ tenantId: T });
    const call = api.callsTo("POST /v1/guardian-invitations/accept")[0]!;
    expect(call.body).toEqual({ token: CODE, contact: "Fatuma@Parent.KE", confirm: true, password: "Str0ngpass99", full_name: "Fatuma Hussein" });
    expect(call.headers.authorization).toBeUndefined();
  });

  it("leaves the password and name out for an existing account, and sends the signed-in session", async () => {
    boot({ ["POST /v1/guardian-invitations/accept"]: { body: { status: "accepted", tenant_id: T } } });
    await apiAcceptGuardianInvitation({ token: CODE, contact: "0712345678", fullName: "   " });
    const call = api.callsTo("POST /v1/guardian-invitations/accept")[0]!;
    expect(call.body).toEqual({ token: CODE, contact: "0712345678", confirm: true });
    expect(call.headers.authorization).toBe("Bearer tok");
  });

  it("passes on the one refusal for any wrong code or contact, and keeps the session when it asks for a sign-in", async () => {
    boot({ ["POST /v1/guardian-invitations/accept"]: refused(400, "validation_error", "The invitation is invalid or has expired") });
    await expect(apiAcceptGuardianInvitation({ token: CODE, contact: "x@y.co", password: "Str0ngpass99" })).rejects.toMatchObject({ code: "validation_error" });

    api.on("POST /v1/guardian-invitations/accept", refused(401, "unauthorized", "Sign in to the existing account to accept this invitation"));
    await expect(apiAcceptGuardianInvitation({ token: CODE, contact: "x@y.co" })).rejects.toMatchObject({ code: "unauthorized" });
    const { apiClient } = await import("./client");
    expect(apiClient().session()).not.toBeNull();
  });
});

describe("the links an e-mail would carry", () => {
  it("are the web's own addresses with the token in the query, encoded, whatever the origin's trailing slash", () => {
    expect(acceptInviteLink("https://app.test/", "a b+c")).toBe("https://app.test/accept-invite?token=a%20b%2Bc");
    expect(resetPasswordLink("http://localhost:5214", "t1")).toBe("http://localhost:5214/reset-password?token=t1");
  });
});
