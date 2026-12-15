import { describe, expect, it } from "vitest";
import { checkCall, emailAllowed, guardedFetch, isDemoSchool, newGuardState, phoneAllowed } from "./guard";

const T = "cafb79dc-2148-49bb-a927-25850549194c";
const verified = () => ({ ...newGuardState(), verifiedTenantId: T });
const base = `/v1/tenants/${T}`;

describe("isDemoSchool", () => {
  it("accepts only Kijani Ridge Academy / kijani-ridge", () => {
    expect(isDemoSchool({ name: "Kijani Ridge Academy", slug: "kijani-ridge", tenantId: T })).toBe(true);
    expect(isDemoSchool({ name: "Kijani Ridge Academy", slug: "alliance", tenantId: T })).toBe(false);
    expect(isDemoSchool({ name: "Alliance High School", slug: "kijani-ridge", tenantId: T })).toBe(false);
    expect(isDemoSchool(null)).toBe(false);
    expect(isDemoSchool({ name: "Kijani Ridge Academy", slug: "kijani-ridge" })).toBe(false);
  });
});

describe("checkCall", () => {
  it("lets every read through, even before the school is verified", () => {
    expect(checkCall(newGuardState(), "GET", `${base}/learners`, undefined)).toBeNull();
  });

  it("never deletes", () => {
    expect(checkCall(verified(), "DELETE", `${base}/learners/x`, undefined)).toMatch(/never deletes/);
  });

  it("refuses writes until the school is verified, and for any other school", () => {
    expect(checkCall(newGuardState(), "POST", `${base}/guardians`, {})).toMatch(/not been verified/);
    expect(checkCall(verified(), "POST", `/v1/tenants/11111111-1111-1111-1111-111111111111/guardians`, {})).toMatch(/not the verified/);
  });

  it("refuses writes outside a school, apart from the head teacher's sign-in", () => {
    expect(checkCall(verified(), "POST", "/v1/platform/schools", {})).toMatch(/outside a school/);
    expect(checkCall(verified(), "POST", "/v1/invitations/accept", {})).toMatch(/outside a school/);
    expect(checkCall(verified(), "POST", "/v1/auth/password-reset/complete", {})).toMatch(/outside a school/);
    expect(checkCall(newGuardState(), "POST", "/v1/auth/login/email", {})).toBeNull();
    expect(checkCall(newGuardState(), "POST", "/v1/auth/mfa/challenge", {})).toBeNull();
    expect(checkCall(verified(), "POST", "/v1/auth/reauth", {})).toBeNull();
  });

  it("refuses every route that could message or sign in a person", () => {
    const denied = [
      "/invitations",
      "/guardians/abc/invitations",
      "/bulk-invitations/guardians",
      "/learners/abc/student-account",
      "/members/abc/password-reset",
      "/finance/mpesa/prompts",
      "/finance/invoices/abc/send",
      "/finance/terms/abc/invoices/send",
      "/report-cards/abc/send",
      "/notifications/outbox",
      "/chat/conversations",
      "/chat/conversations/abc/messages",
      "/ai/query",
      "/reports/exports",
    ];
    for (const rel of denied) expect(checkCall(verified(), "POST", `${base}${rel}`, {}), rel).toMatch(/refused/);
  });

  it("lets the ordinary demo writes through", () => {
    const ok: Array<[string, string, unknown]> = [
      ["POST", "/learners", { full_name: "A B" }],
      ["POST", "/finance/payments", { invoice_id: "x", amount_minor: 100, method: "cash" }],
      ["POST", "/assessments/abc/marks", { learner_id: "x", score: 50 }],
      ["PATCH", "/staff/abc", { staff_title: "Teacher" }],
    ];
    for (const [m, rel, body] of ok) expect(checkCall(verified(), m, `${base}${rel}`, body), `${m} ${rel}`).toBeNull();
  });

  it("allows an announcement only on the in_app channel, and only when the channel is spelled out", () => {
    const rel = `${base}/communications/announcements`;
    expect(checkCall(verified(), "POST", rel, { subject: "s", body: "b", channels: ["in_app"] })).toBeNull();
    expect(checkCall(verified(), "POST", rel, { subject: "s", body: "b" })).toMatch(/channels must be given/);
    expect(checkCall(verified(), "POST", rel, { channels: ["in_app", "push"] })).toMatch(/exactly/);
    expect(checkCall(verified(), "POST", rel, { channels: ["email"] })).toMatch(/exactly/);
    expect(checkCall(verified(), "POST", `${rel}/abc/publish`, undefined)).toBeNull();
  });

  it("allows only demo e-mail addresses and +254 000 phones, however deep in the body", () => {
    const rel = `${base}/guardians`;
    expect(checkCall(verified(), "POST", rel, { full_name: "x", email: "someone@gmail.com" })).toMatch(/email/);
    expect(checkCall(verified(), "POST", rel, { full_name: "x", email: "mum@kijaniridge-demo.invalid", phone: "+254 000 123 456" })).toBeNull();
    expect(checkCall(verified(), "POST", rel, { full_name: "x", phone: "+254722000111" })).toMatch(/phone/);
    expect(checkCall(verified(), "POST", rel, { full_name: "x", alt_phone: "0722 000 111" })).toMatch(/alt_phone/);
    expect(checkCall(verified(), "POST", `${base}/visits`, { visitor_phone: "+254722123456" })).toMatch(/visitor_phone/);
    expect(checkCall(verified(), "POST", rel, { people: [{ contact: { guardian_email: "a@b.co" } }] })).toMatch(/guardian_email/);
  });
});

describe("emailAllowed / phoneAllowed", () => {
  it("accepts null and the demo forms only", () => {
    expect(emailAllowed(null)).toBe(true);
    expect(emailAllowed("A@KIJANIRIDGE-DEMO.INVALID")).toBe(true);
    expect(emailAllowed("a@kijaniridge.sc.ke")).toBe(false);
    expect(phoneAllowed(null)).toBe(true);
    expect(phoneAllowed("+254000123456")).toBe(true);
    expect(phoneAllowed("+254 000 123 456")).toBe(true);
    expect(phoneAllowed("+254 700 123 456")).toBe(false);
  });
});

describe("guardedFetch", () => {
  it("answers a refused call with a 403 carrying the reason, and never calls the real fetch", async () => {
    const state = verified();
    let called = 0;
    const f = guardedFetch(state, async () => { called++; return new Response("{}"); });
    const res = await f(`https://api.example${base}/invitations`, { method: "POST", body: "{}" });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(/^guard: /);
    expect(called).toBe(0);
    expect(state.refusals).toHaveLength(1);
  });

  it("passes an allowed call on and records the write path once, with ids replaced", async () => {
    const state = verified();
    const writes = new Set<string>();
    const f = guardedFetch(state, async () => new Response("{}"), writes);
    await f(`https://api.example${base}/assessments/11111111-1111-1111-1111-111111111111/marks`, { method: "POST", body: JSON.stringify({ score: 1 }) });
    await f(`https://api.example${base}/assessments/22222222-2222-2222-2222-222222222222/marks`, { method: "POST", body: JSON.stringify({ score: 2 }) });
    await f(`https://api.example${base}/learners`, { method: "GET" });
    expect([...writes]).toEqual(["POST /v1/tenants/{id}/assessments/{id}/marks"]);
    expect(state.refusals).toHaveLength(0);
  });
});
