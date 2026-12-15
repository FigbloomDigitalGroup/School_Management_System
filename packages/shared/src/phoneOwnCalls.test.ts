import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initBackend } from "./backend";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./api/client";
import { setApiActiveRole } from "./api/ownLearner";
import { forgetApiSchools } from "./api/sessionApi";
import { createMemoryTokenStore, type TokenStore } from "./api/tokenStore";
import { BASE, createFakeApi, type FakeRoute } from "./testing/fakeApi";
import { fetchLearnerHome } from "./learners";
import { fetchMyAccountSummary } from "./profile";
import { requireMyUserId, signOutHere, signOutThisDevice } from "./session";
import * as client from "./supabase";
import { fetchTeacherSubjectAssignments } from "./teacherData";

/**
 * The phone app used to call Supabase itself for these (FIG-1904, milestone M2). They are shared functions now, so the
 * phone can move to the API in one place later. On Supabase each does exactly what the phone's own call did; where the API
 * has nothing that answers the same, it says so (NotOnApiError) instead of doing nothing.
 */

interface Read { table: string; select: string; eq: Record<string, unknown>; end: "single" | "maybeSingle" | "list" }
interface Answer { data: unknown; error?: unknown }

/** A stand-in Supabase client: answers each table read as told and remembers what it was asked. */
function fakeSupabase(options: {
  user?: { id: string } | null;
  authError?: { message: string } | null;
  tables?: (read: Read) => Answer | undefined;
  signOut?: { error: unknown };
} = {}) {
  const reads: Read[] = [];
  const answer = (read: Read): Answer => options.tables?.(read) ?? { data: null, error: null };
  function from(table: string) {
    const read: Read = { table, select: "", eq: {}, end: "list" };
    reads.push(read);
    const builder = {
      select(columns: string) { read.select = columns; return builder; },
      eq(column: string, value: unknown) { read.eq[column] = value; return builder; },
      returns() { return builder; },
      maybeSingle() { read.end = "maybeSingle"; return Promise.resolve(answer(read)); },
      then(resolve: (a: Answer) => unknown, reject?: (e: unknown) => unknown) { return Promise.resolve(answer(read)).then(resolve, reject); },
    };
    return builder;
  }
  const auth = {
    getUser: vi.fn(async () => ({ data: { user: options.user === undefined ? { id: "u1" } : options.user }, error: options.authError ?? null })),
    signOut: vi.fn(async () => options.signOut ?? { error: null }),
  };
  vi.spyOn(client, "supabase").mockReturnValue({ auth, from } as unknown as ReturnType<typeof client.supabase>);
  return { auth, reads };
}

// ---------------------------------------------------------------- the API side

const USER = "99999999-9999-4999-8999-999999999999";
const SCHOOL = "11111111-1111-4111-8111-111111111111";
const SESSION = { token: "tok-1", expiresAt: "2099-01-01T00:00:00.000Z", userId: USER };
let store: TokenStore;

function bootApi(routes: Record<string, FakeRoute>, session: typeof SESSION | null = SESSION) {
  const api = createFakeApi(routes);
  store = createMemoryTokenStore(session ?? undefined);
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  forgetApiSchools();
  setApiTokenStore(store);
  return api;
}

beforeEach(() => initBackend({ kind: "supabase" }));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); resetApiClient(); initBackend({ kind: "supabase" }); });

// ---------------------------------------------------------------- who is signed in

describe("requireMyUserId", () => {
  it("asks the login service and answers the person's id", async () => {
    const { auth } = fakeSupabase({ user: { id: "u1" } });
    expect(await requireMyUserId()).toBe("u1");
    expect(auth.getUser).toHaveBeenCalledOnce();
  });

  it("throws the service's own message when it refuses", async () => {
    fakeSupabase({ user: null, authError: { message: "Network request failed" } });
    await expect(requireMyUserId()).rejects.toThrow("Network request failed");
  });

  it("throws 'You are not signed in.' when nobody is", async () => {
    fakeSupabase({ user: null });
    await expect(requireMyUserId()).rejects.toThrow("You are not signed in.");
  });

  it("on the API answers from who the server says is signed in, and throws when no login is kept", async () => {
    const user = { id: USER, full_name: "Wanjiru", email: "w@school.test", must_change_password: false, platform_role: null };
    bootApi({ "GET /v1/auth/me": { body: { user, session: {}, memberships: [], membershipsComplete: true, authz: null } } });
    expect(await requireMyUserId()).toBe(USER);

    bootApi({}, null);
    await expect(requireMyUserId()).rejects.toThrow("You are not signed in.");
  });
});

describe("signOutThisDevice", () => {
  it("ends this device's login only (scope local) and answers how the service answered", async () => {
    const { auth } = fakeSupabase();
    expect(await signOutThisDevice()).toEqual({ error: null });
    expect(auth.signOut).toHaveBeenCalledWith({ scope: "local" });
  });

  it("hands back the service's error instead of throwing: with no signal the phone then removes the stored login itself", async () => {
    const offline = { name: "AuthRetryableFetchError", message: "Network request failed" };
    fakeSupabase({ signOut: { error: offline } });
    expect(await signOutThisDevice()).toEqual({ error: offline });
  });

  it("signOutHere still ignores the answer", async () => {
    const { auth } = fakeSupabase({ signOut: { error: { message: "no" } } });
    await expect(signOutHere()).resolves.toBeUndefined();
    expect(auth.signOut).toHaveBeenCalledWith({ scope: "local" });
  });

  it("on the API tells the server, forgets the login here and answers no error", async () => {
    const api = bootApi({ "POST /v1/auth/logout": { body: { ok: true } } });
    expect(await signOutThisDevice()).toEqual({ error: null });
    expect(api.callsTo("POST /v1/auth/logout")).toHaveLength(1);
    expect(store.get()).toBeNull();
  });

  it("on the API forgets the login even when the server cannot be reached", async () => {
    bootApi({ "POST /v1/auth/logout": { networkError: true } });
    expect(await signOutThisDevice()).toEqual({ error: null });
    expect(store.get()).toBeNull();
  });
});

// ---------------------------------------------------------------- the Account screens

describe("fetchMyAccountSummary", () => {
  const PROFILE = { full_name: "Rose Atieno", phone: "0712345678", tenant_id: "t1" };

  it("reads the profile row, then the school's name, and answers both", async () => {
    const { reads } = fakeSupabase({
      tables: (r) => r.table === "profiles" ? { data: PROFILE } : r.table === "tenants" ? { data: { name: "Kijani Ridge" } } : undefined,
    });
    expect(await fetchMyAccountSummary("u1")).toEqual({ fullName: "Rose Atieno", phone: "0712345678", tenantName: "Kijani Ridge" });
    expect(reads.map((r) => [r.table, r.select, r.eq, r.end])).toEqual([
      ["profiles", "full_name, phone, tenant_id", { id: "u1" }, "maybeSingle"],
      ["tenants", "name", { id: "t1" }, "maybeSingle"],
    ]);
  });

  it("does not ask for a school when the profile has none", async () => {
    const { reads } = fakeSupabase({ tables: () => ({ data: { ...PROFILE, tenant_id: null } }) });
    expect(await fetchMyAccountSummary("u1")).toEqual({ fullName: "Rose Atieno", phone: "0712345678", tenantName: null });
    expect(reads.map((r) => r.table)).toEqual(["profiles"]);
  });

  it("leaves the school's name null, without an error, when it cannot be read", async () => {
    fakeSupabase({ tables: (r) => r.table === "profiles" ? { data: PROFILE } : { data: null, error: { message: "denied" } } });
    expect((await fetchMyAccountSummary("u1")).tenantName).toBeNull();
  });

  it("throws the service's message when the profile cannot be read, and says so when there is none", async () => {
    fakeSupabase({ tables: () => ({ data: null, error: { message: "JWT expired" } }) });
    await expect(fetchMyAccountSummary("u1")).rejects.toThrow("JWT expired");
    fakeSupabase({ tables: () => ({ data: null, error: null }) });
    await expect(fetchMyAccountSummary("u1")).rejects.toThrow("No profile found for this account.");
  });

  it("on the API reads the person from GET /auth/me and the school's name from the school being used, and never asks Supabase", async () => {
    const supabaseSpy = vi.spyOn(client, "supabase");
    const api = bootApi({
      "GET /v1/auth/me": { body: { user: { id: USER, full_name: "Rose Atieno", phone: "0712345678", email: "rose@school.test" }, memberships: [], authz: null } },
      [`GET /v1/tenants/${SCHOOL}`]: { body: { id: SCHOOL, name: "Alliance Girls" } },
    });
    setApiActiveTenant(SCHOOL);
    expect(await fetchMyAccountSummary("u1")).toEqual({ fullName: "Rose Atieno", phone: "0712345678", tenantName: "Alliance Girls" });
    expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /v1/auth/me", `GET /v1/tenants/${SCHOOL}`]);
    expect(supabaseSpy).not.toHaveBeenCalled();
  });

  it("on the API asks no school when none is open, answers no phone for a person with none, and leaves the name null when the school cannot be read", async () => {
    const api = bootApi({ "GET /v1/auth/me": { body: { user: { id: USER, full_name: "Rose Atieno", phone: null }, memberships: [], authz: null } } });
    expect(await fetchMyAccountSummary("u1")).toEqual({ fullName: "Rose Atieno", phone: null, tenantName: null });
    expect(api.calls.map((c) => c.path)).toEqual(["/v1/auth/me"]);
    setApiActiveTenant(SCHOOL);
    api.on(`GET /v1/tenants/${SCHOOL}`, { status: 403, body: { error: { code: "forbidden", message: "no" } } });
    expect((await fetchMyAccountSummary("u1")).tenantName).toBeNull();
  });
});

// ---------------------------------------------------------------- the parent's health card and the teacher's live class

describe("fetchLearnerHome", () => {
  const HOME = { home_address: "Plot 4", home_landmark: "Blue gate", home_lat: -1.29, home_lng: 36.82 };

  it("reads the learner's home columns by id", async () => {
    const { reads } = fakeSupabase({ tables: () => ({ data: HOME }) });
    expect(await fetchLearnerHome("s1")).toEqual(HOME);
    expect(reads).toEqual([{ table: "students", select: "home_address, home_landmark, home_lat, home_lng", eq: { id: "s1" }, end: "maybeSingle" }]);
  });

  it("answers null when there is no row, and throws the service's message when it cannot read", async () => {
    fakeSupabase({ tables: () => ({ data: null }) });
    expect(await fetchLearnerHome("s1")).toBeNull();
    fakeSupabase({ tables: () => ({ data: null, error: { message: "boom" } }) });
    await expect(fetchLearnerHome("s1")).rejects.toThrow("boom");
  });

  it("on the API reads the child's home fields from GET /me/children (and returns null when missing or student)", async () => {
    const api = bootApi({
      [`GET /v1/tenants/${SCHOOL}/me/children`]: {
        body: {
          children: [{
            learner_id: "s1", full_name: "Amina", admission_no: "A1", boarding: false,
            relationship: "mother", is_primary_payer: true, class: null,
            ...HOME,
          }],
        },
      },
    });
    setApiActiveTenant(SCHOOL);
    setApiActiveRole("parent");
    expect(await fetchLearnerHome("s1")).toEqual(HOME);
    expect(await fetchLearnerHome("missing")).toBeNull();
    setApiActiveRole("student");
    expect(await fetchLearnerHome("s1")).toBeNull();
    setApiActiveRole(null);
    expect(api.callsTo(`GET /v1/tenants/${SCHOOL}/me/children`)).toHaveLength(2);
  });
});

describe("fetchTeacherSubjectAssignments", () => {
  const ROWS = [{ class_id: "c1", subject_id: "sub1", subjects: { name: "Maths" } }];

  it("reads the teacher's (class, subject) pairs with the subject's name", async () => {
    const { reads } = fakeSupabase({ tables: () => ({ data: ROWS }) });
    expect(await fetchTeacherSubjectAssignments("p1")).toEqual(ROWS);
    expect(reads).toEqual([{ table: "teaching_assignments", select: "class_id, subject_id, subjects(name)", eq: { teacher_id: "p1" }, end: "list" }]);
  });

  it("answers an empty list for no rows, and throws the service's message when it cannot read", async () => {
    fakeSupabase({ tables: () => ({ data: null }) });
    expect(await fetchTeacherSubjectAssignments("p1")).toEqual([]);
    fakeSupabase({ tables: () => ({ data: null, error: { message: "boom" } }) });
    await expect(fetchTeacherSubjectAssignments("p1")).rejects.toThrow("boom");
  });

  // On an API build it is the signed-in teacher's own assignments from apps/api: api/phoneOpenApi.test.ts.
});
