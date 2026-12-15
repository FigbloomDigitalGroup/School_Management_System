import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend } from "../backend";
import { runChunks, type BulkMode } from "../bulkInvitations";
import { BASE, createFakeApi, type FakeApi, type FakeRoute } from "../testing/fakeApi";
import {
  apiBulkCreateStudentAccounts, apiBulkInviteGuardians, apiBulkInviteStaff, apiSignInAccess, apiSignInStatus, apiSignInStatusAll,
} from "./bulkInvitationsApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { createMemoryTokenStore } from "./tokenStore";

const T = "11111111-1111-4111-8111-111111111111";
const U = "55555555-5555-4555-8555-555555555555";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const P = `/v1/tenants/${T}`;
const STAFF = `POST ${P}/bulk-invitations/staff`;
const GUARDIANS = `POST ${P}/bulk-invitations/guardians`;
const LOGINS = `POST ${P}/bulk-student-accounts`;
const refused = (status: number, code: string, message = "no", headers: Record<string, string> = {}) => ({ status, headers, body: { error: { code, message } } });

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
  vi.restoreAllMocks();
  resetApiClient();
  initBackend({ kind: "supabase" });
});

const invitations = (mode: BulkMode, results: unknown[]) => ({ status: 200, body: { mode, counts: {}, results } });

describe("inviting staff in bulk", () => {
  it("sends the ids and the mode to the bulk route and reads one result per person", async () => {
    boot({
      [STAFF]: invitations("invite", [
        { person_id: id(1), outcome: "created", invitation: { id: id(91), expires_at: "2026-12-10T00:00:00Z", delivery: "sent" } },
        { person_id: id(2), outcome: "already_invited" },
        { person_id: id(3), outcome: "refused", reason: "administrator_role" },
      ]),
    });
    const a = await apiBulkInviteStaff(T, [id(1), id(2), id(3)]);
    expect(api.callsTo(STAFF)[0]!.body).toEqual({ staff_ids: [id(1), id(2), id(3)], mode: "invite" });
    expect(api.callsTo(STAFF)[0]!.headers["x-tenant-id"]).toBe(T);
    expect(a.results).toEqual([
      { personId: id(1), outcome: "created", reason: null, delivery: "sent" },
      { personId: id(2), outcome: "already_invited", reason: null, delivery: null },
      { personId: id(3), outcome: "refused", reason: "administrator_role", delivery: null },
    ]);
    expect(a.totals).toMatchObject({ requested: 3, created: 1, alreadyInvited: 1, refused: 1, sent: 1, failed: 0 });
    expect(a.secrets).toEqual({ logins: [], links: [] });
  });

  it("asks to send again with mode resend, and names each person once", async () => {
    boot({ [STAFF]: invitations("resend", [{ person_id: id(1), outcome: "not_invited" }]) });
    await apiBulkInviteStaff(T, [id(1), id(1)], "resend");
    expect(api.callsTo(STAFF)[0]!.body).toEqual({ staff_ids: [id(1)], mode: "resend" });
  });

  it("refuses to send more than 25 people, or nobody, before any request is made", async () => {
    boot({ [STAFF]: invitations("invite", []) });
    await expect(apiBulkInviteStaff(T, Array.from({ length: 26 }, (_, i) => id(i)))).rejects.toThrow("At most 25");
    await expect(apiBulkInviteStaff(T, [])).rejects.toThrow("at least one");
    expect(api.calls).toHaveLength(0);
  });

  it("keeps a link only when e-mail is off (not_configured), in the secrets and never in the results; a failed e-mail has no link", async () => {
    boot({
      [STAFF]: invitations("invite", [
        { person_id: id(1), outcome: "created", invitation: { id: id(91), expires_at: "2026-12-10T00:00:00Z", delivery: "not_configured", token: "TOKEN-ONCE-1" } },
        { person_id: id(2), outcome: "created", invitation: { id: id(92), expires_at: "2026-12-10T00:00:00Z", delivery: "failed" } },
      ]),
    });
    const a = await apiBulkInviteStaff(T, [id(1), id(2)]);
    expect(a.secrets.links).toEqual([{ personId: id(1), kind: "staff", token: "TOKEN-ONCE-1", expiresAt: "2026-12-10T00:00:00Z" }]);
    expect(JSON.stringify(a.results)).not.toContain("TOKEN-ONCE-1");
    expect(JSON.stringify(a.totals)).not.toContain("TOKEN-ONCE-1");
    expect(a.totals).toMatchObject({ created: 2, failed: 1, sent: 0 });
    expect(a.results[0]!.delivery).toBe("not_configured");
  });
});

describe("inviting guardians in bulk", () => {
  it("sends each guardian with the relationship the status read gave, and leaves learner_id out when there is none", async () => {
    boot({ [GUARDIANS]: invitations("invite", [{ person_id: id(1), outcome: "already_has_account" }, { person_id: id(2), outcome: "refused", reason: "no_email" }]) });
    const a = await apiBulkInviteGuardians(T, [{ guardianId: id(1), learnerId: id(11) }, { guardianId: id(2), learnerId: null }, { guardianId: id(1), learnerId: id(11) }], "resend");
    expect(api.callsTo(GUARDIANS)[0]!.body).toEqual({ guardians: [{ guardian_id: id(1), learner_id: id(11) }, { guardian_id: id(2) }], mode: "resend" });
    expect(a.results.map((r) => [r.personId, r.outcome, r.reason])).toEqual([[id(1), "already_has_account", null], [id(2), "refused", "no_email"]]);
  });

  it("refuses more than 25 guardians before any request is made", async () => {
    boot({ [GUARDIANS]: invitations("invite", []) });
    await expect(apiBulkInviteGuardians(T, Array.from({ length: 26 }, (_, i) => ({ guardianId: id(i) })))).rejects.toThrow("At most 25");
    expect(api.calls).toHaveLength(0);
  });

  it("reads a guardian link as the guardians' link kind", async () => {
    boot({ [GUARDIANS]: invitations("invite", [{ person_id: id(1), outcome: "created", invitation: { id: id(91), expires_at: "2026-12-10T00:00:00Z", delivery: "not_configured", token: "G-TOKEN" } }]) });
    const a = await apiBulkInviteGuardians(T, [{ guardianId: id(1) }]);
    expect(a.secrets.links[0]).toMatchObject({ kind: "guardians", token: "G-TOKEN" });
  });
});

describe("making learner logins in bulk", () => {
  const answer = {
    counts: {},
    results: [
      { person_id: id(1), outcome: "created", login_id: "ST-0001", one_time_password: "PASSWORD-ONE" },
      { person_id: id(2), outcome: "created", login_id: "ST-0002", one_time_password: "PASSWORD-TWO" },
      { person_id: id(3), outcome: "already_has_account" },
      { person_id: id(4), outcome: "refused", reason: "logins_exhausted" },
    ],
  };

  it("sends the learner ids, caps one request at 50, and puts each login and password in the secrets only", async () => {
    boot({ [LOGINS]: { status: 200, body: answer } });
    const a = await apiBulkCreateStudentAccounts(T, [id(1), id(2), id(3), id(4)]);
    expect(api.callsTo(LOGINS)[0]!.body).toEqual({ learner_ids: [id(1), id(2), id(3), id(4)] });
    expect(a.secrets.logins).toEqual([
      { personId: id(1), loginId: "ST-0001", password: "PASSWORD-ONE" },
      { personId: id(2), loginId: "ST-0002", password: "PASSWORD-TWO" },
    ]);
    const everythingElse = JSON.stringify({ results: a.results, totals: a.totals, mode: a.mode });
    expect(everythingElse).not.toContain("PASSWORD-ONE");
    expect(everythingElse).not.toContain("PASSWORD-TWO");
    expect(a.totals).toMatchObject({ requested: 4, created: 2, alreadyHasAccount: 1, refused: 1 });
    await expect(apiBulkCreateStudentAccounts(T, Array.from({ length: 51 }, (_, i) => id(i)))).rejects.toThrow("At most 50");
  });

  it("never writes a password to storage, the address bar or the console, while sending, receiving or running chunks", async () => {
    const writes: string[] = [];
    const store = { setItem: (_k: string, v: string) => { writes.push(v); }, getItem: () => null, removeItem: () => {}, clear: () => {}, key: () => null, length: 0 };
    vi.stubGlobal("localStorage", store);
    vi.stubGlobal("sessionStorage", store);
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    boot({ [LOGINS]: { status: 200, body: answer } });
    const kept: string[] = [];
    await runChunks({
      kind: "learners", items: [id(1), id(2), id(3), id(4)],
      send: (people) => apiBulkCreateStudentAccounts(T, people),
      afterChunk: ({ answer: a }) => { kept.push(...a.secrets.logins.map((l) => l.password)); },
      sleep: async () => {},
    });
    expect(kept).toEqual(["PASSWORD-ONE", "PASSWORD-TWO"]);
    expect(writes).toEqual([]);
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    // the request itself never asks the server to cache it, and the password is never in the request
    expect(JSON.stringify(api.calls.map((c) => [c.url, c.body]))).not.toContain("PASSWORD");
  });

  it("keeps no password in the error when a call fails", async () => {
    boot({ [LOGINS]: refused(500, "internal_error", "boom") });
    const err = await apiBulkCreateStudentAccounts(T, [id(1)]).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 500, code: "internal_error" });
    expect(JSON.stringify(err, Object.getOwnPropertyNames(err))).not.toContain("PASSWORD");
  });
});

describe("a 429 from the real client", () => {
  it("is waited out with the server's Retry-After and the SAME chunk is sent again (no person sent twice)", async () => {
    let calls = 0;
    boot({
      [STAFF]: () => {
        calls++;
        return calls === 1
          ? refused(429, "rate_limited", "slow down", { "Retry-After": "7" })
          : invitations("invite", [{ person_id: id(1), outcome: "created", invitation: { id: id(91), expires_at: "2026-12-10T00:00:00Z", delivery: "sent" } }]);
      },
    });
    const waits: number[] = [];
    const end = await runChunks({
      kind: "staff", items: [id(1)],
      send: (people) => apiBulkInviteStaff(T, people),
      afterChunk: () => {},
      sleep: async (ms) => { waits.push(ms); },
    });
    expect(end.status).toBe("done");
    expect(waits).toEqual([7000]);
    expect(api.callsTo(STAFF)).toHaveLength(2);
    expect(api.callsTo(STAFF)[1]!.body).toEqual(api.callsTo(STAFF)[0]!.body);
  });
});

describe("who has not signed in yet", () => {
  const counts = { total: 10, not_invited: 4, invited: 3, expired: 1, accepted: 2, signed_in: 1 };
  const item = (n: number, over: Record<string, unknown> = {}) => ({
    id: id(n), learner_id: null, full_name: `Person ${n}`, role: "teacher", has_email: true, state: "not_invited", invited_at: null, expires_at: null, delivery: null, last_sign_in_at: null, ...over,
  });

  it("reads each kind from its own path, with the state, limit and cursor", async () => {
    boot({
      [`GET ${P}/sign-in-status/staff`]: { body: { kind: "staff", counts, items: [item(1)], page: { limit: 200, next_cursor: null } } },
      [`GET ${P}/sign-in-status/guardians`]: { body: { kind: "guardians", counts, items: [item(2, { learner_id: id(12), role: null })], page: { limit: 200, next_cursor: "c2" } } },
      [`GET ${P}/sign-in-status/learners`]: { body: { kind: "learners", counts, items: [item(3, { role: null, has_email: null })], page: { limit: 200, next_cursor: null } } },
    });
    const staff = await apiSignInStatus(T, "staff", { state: "not_signed_in" });
    expect(api.callsTo(`GET ${P}/sign-in-status/staff`)[0]!.query.get("state")).toBe("not_signed_in");
    expect(api.callsTo(`GET ${P}/sign-in-status/staff`)[0]!.query.get("limit")).toBe("200");
    expect(staff.counts).toEqual({ total: 10, notInvited: 4, invited: 3, expired: 1, accepted: 2, signedIn: 1 });
    expect(staff.people[0]).toEqual({ id: id(1), learnerId: null, name: "Person 1", role: "teacher", hasEmail: true, state: "not_invited", invitedAt: null, expiresAt: null, delivery: null, lastSignInAt: null });
    const guardians = await apiSignInStatus(T, "guardians", { cursor: "c1", limit: 50 });
    expect(guardians.nextCursor).toBe("c2");
    expect(guardians.people[0]!.learnerId).toBe(id(12));
    expect(api.callsTo(`GET ${P}/sign-in-status/guardians`)[0]!.query.get("cursor")).toBe("c1");
    expect(api.callsTo(`GET ${P}/sign-in-status/guardians`)[0]!.query.has("state")).toBe(false);
    const learners = await apiSignInStatus(T, "learners");
    expect(learners.people[0]!.hasEmail).toBeNull();
  });

  it("pages through everything and keeps the counts of the first page (they cover the whole school)", async () => {
    boot({
      [`GET ${P}/sign-in-status/learners`]: (call) => call.query.get("cursor") === "c1"
        ? { body: { kind: "learners", counts: { ...counts, total: 11 }, items: [item(3), item(4)], page: { limit: 200, next_cursor: null } } }
        : { body: { kind: "learners", counts, items: [item(1), item(2)], page: { limit: 200, next_cursor: "c1" } } },
    });
    const all = await apiSignInStatusAll(T, "learners", "not_signed_in");
    expect(all.people.map((p) => p.id)).toEqual([id(1), id(2), id(3), id(4)]);
    expect(all.counts.total).toBe(10);
    expect(api.callsTo(`GET ${P}/sign-in-status/learners`).map((c) => c.query.get("state"))).toEqual(["not_signed_in", "not_signed_in"]);
  });

  it("raises the API's refusal for someone who may not read it", async () => {
    boot({ [`GET ${P}/sign-in-status/staff`]: refused(403, "forbidden", "Missing permission: identity.accounts.manage") });
    await expect(apiSignInStatusAll(T, "staff")).rejects.toMatchObject({ status: 403 });
  });
});

describe("what the page shows this person", () => {
  const perms = (codes: string[]) => ({ "GET /v1/rbac/permissions": { body: { items: codes, page: { limit: 200, next_cursor: null } } } });

  it("reads their own permission list", async () => {
    boot(perms(["identity.accounts.manage", "resource.staff.read", "resource.learner.read", "resource.learner.write"]));
    expect(await apiSignInAccess(T)).toEqual({ page: true, staff: true, guardians: false, learners: true });
  });

  it("shows nothing to a teacher", async () => {
    boot(perms(["resource.teaching.read", "resource.attendance.write"]));
    expect(await apiSignInAccess(T)).toEqual({ page: false, staff: false, guardians: false, learners: false });
  });

  it("shows nothing when the list cannot be read", async () => {
    boot({ "GET /v1/rbac/permissions": refused(500, "internal_error", "boom") });
    expect(await apiSignInAccess(T)).toEqual({ page: false, staff: false, guardians: false, learners: false });
  });
});
