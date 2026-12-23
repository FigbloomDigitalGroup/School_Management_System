import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend, resetBackend } from "../backend";
import { summaryLine, tallyResults, deliveryText } from "../bulkInvitations";
import { BASE, createFakeApi, type FakeApi, type FakeRoute } from "../testing/fakeApi";
import { apiBulkInvitePhoneGuardians } from "./bulkInvitationsApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { apiAcceptGuardianInvitation, apiInviteGuardian, apiPreviewGuardianInvitation } from "./invitationsApi";
import { createMemoryTokenStore } from "./tokenStore";

/** Sign-in invitations by text for phone-only parents (apps/api/docs/SMS.md, migration 202): what the client does with the new answers. */
const T = "11111111-1111-4111-8111-111111111111";
const G = "22222222-2222-4222-8222-222222222222";
const L = "33333333-3333-4333-8333-333333333333";
const INV = "44444444-4444-4444-8444-444444444444";
const U = "55555555-5555-4555-8555-555555555555";
const P = `/v1/tenants/${T}`;
const CODE = "code-0123456789-abcdefghij";
let api: FakeApi;

function boot(routes: Record<string, FakeRoute>, session = true) {
  api = createFakeApi(routes);
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  setApiTokenStore(createMemoryTokenStore(session ? { token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: U } : null));
  setApiActiveTenant(T);
}
afterEach(() => {
  vi.unstubAllGlobals();
  resetApiClient();
  resetBackend();
});

describe("inviting a phone-only guardian", () => {
  it("a texted invitation answers sms_sent with the masked number and no token", async () => {
    boot({ [`POST ${P}/guardians/${G}/invitations`]: { status: 201, body: { invitation: { id: INV, method: "sms", expires_at: "2026-12-26T10:00:00Z", delivery: "sms_sent", phone_hint: "***678" } } } });
    const r = await apiInviteGuardian({ tenantId: T, guardianId: G, learnerId: L, method: "sms" });
    expect(r).toEqual({ id: INV, method: "sms", expiresAt: "2026-12-26T10:00:00Z", delivery: "sms_sent", token: null, phoneHint: "***678" });
  });

  it("when the text could not go the code comes back with the reason", async () => {
    boot({ [`POST ${P}/guardians/${G}/invitations`]: { status: 201, body: { invitation: { id: INV, method: "sms", expires_at: "2026-12-26T10:00:00Z", delivery: "not_configured", sms_reason: "refused_limit", token: "code-once" } } } });
    const r = await apiInviteGuardian({ tenantId: T, guardianId: G, learnerId: L, method: "sms" });
    expect(r).toMatchObject({ delivery: "not_configured", smsReason: "refused_limit", token: "code-once" });
  });
});

describe("accepting a texted phone invitation", () => {
  it("previews as a new account (the page asks for a password)", async () => {
    boot({ "POST /v1/guardian-invitations/preview": { body: { valid: true, school_name: "Gate Test Academy", relationship: "Mother", contact_method: "sms", existing_account: false } } }, false);
    expect(await apiPreviewGuardianInvitation(CODE)).toMatchObject({ contactMethod: "sms", existingAccount: false });
  });

  it("returns the login ID, the school code and whether it was texted, with no session sent", async () => {
    boot({ "POST /v1/guardian-invitations/accept": { body: { status: "accepted", tenant_id: T, login_id: "PT-0042", school_code: "gate-test", login_id_texted: true } } }, false);
    const r = await apiAcceptGuardianInvitation({ token: CODE, contact: "0712 345 678", password: "Str0ngpass99", fullName: "Fatuma" });
    expect(r).toEqual({ tenantId: T, loginId: "PT-0042", schoolCode: "gate-test", loginIdTexted: true });
    const call = api.callsTo("POST /v1/guardian-invitations/accept")[0]!;
    expect(call.body).toEqual({ token: CODE, contact: "0712 345 678", confirm: true, password: "Str0ngpass99", full_name: "Fatuma" });
    expect(call.headers.authorization).toBeUndefined();
  });
});

describe("bulk phone invitations", () => {
  const body = (results: unknown[]) => ({ counts: { requested: results.length, created: results.length, refused: 0, not_found: 0 }, texted: 1, results });
  const inv = { id: INV, expires_at: "2026-12-26T10:00:00Z" };

  it("a texted guardian has no link to hand over and shows the masked number; the rest keep their one-time link", async () => {
    boot({
      [`POST ${P}/bulk-invitations/guardians-phone`]: {
        body: body([
          { person_id: "a", outcome: "created", phone: "0712345678", invitation: { ...inv, delivery: "sms_sent", phone_hint: "***678" } },
          { person_id: "b", outcome: "created", phone: "0712000111", invitation: { ...inv, delivery: "manual_sms_code", sms_reason: "refused_limit", token: "tok-b" } },
          { person_id: "c", outcome: "refused", reason: "Guardian has no phone number on file" },
        ]),
      },
    });
    const a = await apiBulkInvitePhoneGuardians(T, [{ guardianId: "a" }, { guardianId: "b" }, { guardianId: "c" }]);
    expect(a.results.map((r) => [r.personId, r.delivery, r.phoneHint])).toEqual([["a", "texted", "***678"], ["b", "text_not_sent", undefined], ["c", null, undefined]]);
    expect(a.secrets.links.map((l) => [l.personId, l.token])).toEqual([["b", "tok-b"]]);
    expect(JSON.stringify(a.results)).not.toContain("tok-b");
  });

  it("the end-of-run line says how many were texted", () => {
    const results = [
      { personId: "a", outcome: "created" as const, reason: null, delivery: "texted" as const },
      { personId: "b", outcome: "created" as const, reason: null, delivery: "texted" as const },
      { personId: "c", outcome: "created" as const, reason: null, delivery: "text_not_sent" as const },
    ];
    expect(summaryLine("guardians", tallyResults(results), 2)).toBe("3 invitations made (2 texted, 1 not sent).");
    expect(summaryLine("guardians", tallyResults([{ personId: "x", outcome: "created", reason: null, delivery: "sent" }]))).toBe("1 invitation made (1 e-mailed).");
    expect(deliveryText("texted")).toMatch(/texted to their phone/);
    expect(deliveryText("text_not_sent")).toMatch(/shown once/);
  });
});
