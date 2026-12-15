import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchMyAdminAreas } from "../adminAreas";
import { initBackend } from "../backend";
import { NotOnApiError } from "../capabilities";
import { fetchPhoneProfile, fetchPhoneSchool } from "../session";
import { sessionSchoolSuspended } from "../suspended";
import { fetchTeacherSubjectAssignments } from "../teacherData";
import { BASE, createFakeApi, type FakeApi, type FakeRoute } from "../testing/fakeApi";
import { apiClient, resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { isApiError } from "./errors";
import { apiActiveRole } from "./ownLearner";
import { apiSetActiveSchool } from "./phoneOpenApi";
import { forgetApiSchools } from "./sessionApi";
import { clearTeachingLookups } from "./teachingLookups";
import { createMemoryTokenStore, type TokenStore } from "./tokenStore";

// FIG-1907 (M3 wave 2): what the phone reads as it opens, on an API build. Each test says what the server answers and checks what
// the shared functions made of it, the way sessionApi.test.ts does for the web.

const SCHOOL = "11111111-1111-4111-8111-111111111111";
const USER = "99999999-9999-4999-8999-999999999999";
const ORG = "33333333-3333-4333-8333-333333333333";
const SESSION = { token: "tok-1", expiresAt: "2099-01-01T00:00:00.000Z", userId: USER };
const stamp = { created_at: "2026-05-01T08:00:00Z", updated_at: "2026-05-01T08:00:00Z" };

const user = (over: Record<string, unknown> = {}) => ({ id: USER, full_name: "Wanjiru Kamau", email: "w@school.test", must_change_password: false, platform_role: null, ...over });
const membership = (over: Record<string, unknown> = {}) => ({ tenantId: SCHOOL, role: "parent", loginId: "PT-0002", tenantStatus: "active", ...over });
const me = (over: Record<string, unknown> = {}) => ({
  user: user(), session: { id: "s1", activeTenantId: null, expiresAt: SESSION.expiresAt }, memberships: [membership()], membershipsComplete: true,
  authz: { role: "parent", tenantId: SCHOOL, isSuperAdmin: false }, ...over,
});
const tenant = (over: Record<string, unknown> = {}) => ({ id: SCHOOL, name: "Alliance High", slug: "alliance", status: "active", timezone: "Africa/Nairobi", organizationId: ORG, ...over });
const profile = (over: Record<string, unknown> = {}) => ({
  schoolProfile: { tenantId: SCHOOL, name: "Alliance High", slug: "alliance", status: "active", timezone: "Africa/Nairobi", organizationId: ORG,
    county: "Kiambu", country: "ke", level: "secondary", institution_type: "k12", accent: "#112233", ...over },
});
const permissions = (items: string[]) => ({ body: { role: "teacher", tenantId: SCHOOL, mayAdminister: false, isOrgAdminForTenant: false, isSuperAdmin: false, delegatedPermissions: [], actingVia: "membership", items, page: { limit: 200, next_cursor: null } } });
const refused = (status: number, code: string): FakeRoute => ({ status, body: { error: { code, message: "no" } } });

let api: FakeApi;
let store: TokenStore;

function boot(routes: Record<string, FakeRoute>, session: typeof SESSION | null = SESSION) {
  api = createFakeApi(routes);
  store = createMemoryTokenStore(session);
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  forgetApiSchools();
  clearTeachingLookups();
  setApiTokenStore(store);
}

beforeEach(() => { vi.useRealTimers(); });
afterEach(() => {
  vi.unstubAllGlobals();
  resetApiClient();
  initBackend({ kind: "supabase" });
});

describe("fetchPhoneProfile on the API", () => {
  it.each(["parent", "student", "driver", "teacher", "staff", "school_admin"])("shapes a %s's own answer as the phone's profile", async (role) => {
    boot({ "GET /v1/auth/me": { body: me({ memberships: [membership({ role, loginId: "XX-0001" })], user: user({ must_change_password: true }) }) } });
    expect(await fetchPhoneProfile(USER)).toEqual({
      role, tenant_id: SCHOOL, full_name: "Wanjiru Kamau", login_id: "XX-0001", must_change_password: true, staff_title: null,
    });
    expect(api.callsTo("GET /v1/auth/me")).toHaveLength(1);
  });

  it("gives a person with no login id a null one, and never invents the title", async () => {
    boot({ "GET /v1/auth/me": { body: me({ memberships: [membership({ role: "teacher", loginId: null })] }) } });
    expect(await fetchPhoneProfile(USER)).toMatchObject({ login_id: null, staff_title: null });
  });

  it("opens a platform administrator, who belongs to no school, whatever memberships they also have", async () => {
    boot({ "GET /v1/auth/me": { body: me({ user: user({ platform_role: "super_admin" }), memberships: [membership({ role: "school_admin" })], authz: { role: "school_admin", tenantId: SCHOOL, isSuperAdmin: true } }) } });
    expect(await fetchPhoneProfile(USER)).toEqual({ role: "super_admin", tenant_id: null, full_name: "Wanjiru Kamau", login_id: null, must_change_password: false, staff_title: null });
  });

  it("opens an organization administrator, who belongs to no school", async () => {
    boot({ "GET /v1/auth/me": { body: me({ memberships: [], authz: { role: "org_admin", tenantId: null, isSuperAdmin: false } }) } });
    expect(await fetchPhoneProfile(USER)).toEqual({ role: "org_admin", tenant_id: null, full_name: "Wanjiru Kamau", login_id: null, must_change_password: false, staff_title: null });
  });

  it("opens in the first school of a person who belongs to several", async () => {
    boot({ "GET /v1/auth/me": { body: me({ memberships: [membership({ role: "teacher" }), membership({ tenantId: "22222222-2222-4222-8222-222222222222", role: "parent" })] }) } });
    expect(await fetchPhoneProfile(USER)).toMatchObject({ role: "teacher", tenant_id: SCHOOL });
  });

  it("answers null for an account that has no place: no school, no organization, or a role the app does not know", async () => {
    boot({ "GET /v1/auth/me": { body: me({ memberships: [], authz: null }) } });
    expect(await fetchPhoneProfile(USER)).toBeNull();
    boot({ "GET /v1/auth/me": { body: me({ memberships: [membership({ role: "auditor" })] }) } });
    expect(await fetchPhoneProfile(USER)).toBeNull();
  });

  it("throws the client's unauthorized error, with the session already forgotten, when the server no longer honours it", async () => {
    boot({ "GET /v1/auth/me": refused(401, "unauthorized") });
    const err = await fetchPhoneProfile(USER).catch((e: unknown) => e);
    expect(isApiError(err) && err.code).toBe("unauthorized");
    expect(store.get()).toBeNull();
  });

  it("throws, and keeps the session, when the server cannot be reached", async () => {
    boot({ "GET /v1/auth/me": { networkError: true } });
    const err = await fetchPhoneProfile(USER).catch((e: unknown) => e);
    expect(isApiError(err) && err.code).toBe("network_error");
    expect(store.get()).not.toBeNull();
  });
});

describe("fetchPhoneSchool on the API", () => {
  const routes = (extra: Record<string, FakeRoute> = {}) => ({
    [`GET /v1/tenants/${SCHOOL}`]: { body: tenant() },
    [`GET /v1/tenants/${SCHOOL}/school-profile`]: { body: profile() },
    ...extra,
  });

  it("gives a parent the school's name, address and time zone, the web's defaults for what only an administrator reads, and asks nothing more", async () => {
    boot(routes());
    expect(await fetchPhoneSchool(SCHOOL, "parent")).toEqual({ accent: "#1B4D2E", country: "KE", name: "Alliance High", slug: "alliance", timezone: "Africa/Nairobi" });
    expect(api.callsTo(`GET /v1/tenants/${SCHOOL}/school-profile`)).toHaveLength(0);
  });

  it("does not read the profile when it is not told the role either", async () => {
    boot(routes());
    expect(await fetchPhoneSchool(SCHOOL)).toMatchObject({ accent: "#1B4D2E" });
    expect(api.callsTo(`GET /v1/tenants/${SCHOOL}/school-profile`)).toHaveLength(0);
  });

  it("gives a school administrator the colour and country from the school's profile", async () => {
    boot(routes());
    expect(await fetchPhoneSchool(SCHOOL, "school_admin")).toEqual({ accent: "#112233", country: "KE", name: "Alliance High", slug: "alliance", timezone: "Africa/Nairobi" });
  });

  it("still gives the school when an administrator's profile read is refused", async () => {
    boot(routes({ [`GET /v1/tenants/${SCHOOL}/school-profile`]: refused(403, "forbidden") }));
    expect(await fetchPhoneSchool(SCHOOL, "school_admin")).toMatchObject({ name: "Alliance High", accent: "#1B4D2E" });
  });

  it("answers null for a school the person may not read, or that is not there (the phone then asks whether it is suspended)", async () => {
    boot(routes({ [`GET /v1/tenants/${SCHOOL}`]: refused(403, "forbidden") }));
    expect(await fetchPhoneSchool(SCHOOL, "parent")).toBeNull();
    boot(routes({ [`GET /v1/tenants/${SCHOOL}`]: refused(404, "not_found") }));
    expect(await fetchPhoneSchool(SCHOOL, "parent")).toBeNull();
  });

  it("throws, never answering null, when the read failed for another reason: no signal, a server fault, a 401", async () => {
    boot(routes({ [`GET /v1/tenants/${SCHOOL}`]: { networkError: true } }));
    expect(await fetchPhoneSchool(SCHOOL, "parent").catch((e: unknown) => (isApiError(e) ? e.code : e))).toBe("network_error");
    boot(routes({ [`GET /v1/tenants/${SCHOOL}`]: refused(500, "internal") }));
    await expect(fetchPhoneSchool(SCHOOL, "parent")).rejects.toThrow();
    boot(routes({ [`GET /v1/tenants/${SCHOOL}`]: refused(401, "unauthorized") }));
    expect(await fetchPhoneSchool(SCHOOL, "parent").catch((e: unknown) => (isApiError(e) ? e.code : e))).toBe("unauthorized");
    expect(store.get()).toBeNull();
  });
});

describe("fetchMyAdminAreas on the API", () => {
  it("lists the area.* permissions in the school, once each, in the order of the areas, and ignores the other codes", async () => {
    boot({ "GET /v1/rbac/permissions": permissions(["resource.learner.read", "area.fees", "area.people", "area.nonsense", "area.fees", "area.visitors"]) });
    expect(await fetchMyAdminAreas(SCHOOL)).toEqual(["people", "fees", "visitors"]);
    expect(api.callsTo("GET /v1/rbac/permissions")[0]!.headers["x-tenant-id"]).toBe(SCHOOL);
  });

  it("answers no areas for a teacher who holds none", async () => {
    boot({ "GET /v1/rbac/permissions": permissions(["resource.teaching.read"]) });
    expect(await fetchMyAdminAreas(SCHOOL)).toEqual([]);
  });

  it("uses the school the app has made active when it is not given one", async () => {
    boot({ "GET /v1/rbac/permissions": permissions(["area.leave"]) });
    apiSetActiveSchool(SCHOOL, "teacher");
    expect(await fetchMyAdminAreas()).toEqual(["leave"]);
    expect(api.callsTo("GET /v1/rbac/permissions")[0]!.headers["x-tenant-id"]).toBe(SCHOOL);
  });

  it("throws, asking nothing, when there is no school to ask about", async () => {
    boot({ "GET /v1/rbac/permissions": permissions(["area.leave"]) });
    await expect(fetchMyAdminAreas()).rejects.toThrow(/No active school/);
    expect(api.calls).toHaveLength(0);
  });

  it("throws when the permissions cannot be read, so the phone can tell it from 'holds none'", async () => {
    boot({ "GET /v1/rbac/permissions": { networkError: true } });
    await expect(fetchMyAdminAreas(SCHOOL)).rejects.toThrow();
  });
});

describe("whether the school is suspended, on the API", () => {
  it("is true when the person's membership says the school is suspended", async () => {
    boot({ "GET /v1/auth/me": { body: me({ memberships: [membership({ tenantStatus: "suspended" })] }) } });
    expect(await sessionSchoolSuspended({ tenant_id: SCHOOL }, false)).toBe(true);
  });

  it("is false for an active school, and a failed check never invents a suspension", async () => {
    boot({ "GET /v1/auth/me": { body: me() } });
    expect(await sessionSchoolSuspended({ tenant_id: SCHOOL }, false)).toBe(false);
    boot({ "GET /v1/auth/me": { networkError: true } });
    expect(await sessionSchoolSuspended({ tenant_id: SCHOOL }, false)).toBe(false);
  });

  it("asks nothing when the school was readable, or the person has none", async () => {
    boot({ "GET /v1/auth/me": { body: me({ memberships: [membership({ tenantStatus: "suspended" })] }) } });
    expect(await sessionSchoolSuspended({ tenant_id: SCHOOL }, true)).toBe(false);
    expect(await sessionSchoolSuspended({ tenant_id: null }, false)).toBe(false);
    expect(api.calls).toHaveLength(0);
  });
});

describe("making the school active", () => {
  it("sets the school every call is for, and the person's role in it, and clears both for a person with no school", () => {
    boot({});
    apiSetActiveSchool(SCHOOL, "student");
    expect(apiClient().activeTenant()).toBe(SCHOOL);
    expect(apiActiveRole()).toBe("student");
    apiSetActiveSchool(null, null);
    expect(apiClient().activeTenant()).toBeNull();
    expect(apiActiveRole()).toBeNull();
  });

  it("is forgotten with everything else learnt about schools (sign-out)", () => {
    boot({});
    apiSetActiveSchool(SCHOOL, "teacher");
    forgetApiSchools();
    expect(apiClient().activeTenant()).toBeNull();
    expect(apiActiveRole()).toBeNull();
  });
});

describe("fetchTeacherSubjectAssignments on the API", () => {
  const ME_STAFF = "30000001-1111-4111-8111-111111111111";
  const OTHER_STAFF = "30000002-1111-4111-8111-111111111111";
  const C1 = "c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1";
  const C2 = "c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2";
  const MATH = "40000001-1111-4111-8111-111111111111";
  const ENG = "40000002-1111-4111-8111-111111111111";
  const P = `/v1/tenants/${SCHOOL}`;
  const page = { limit: 200, next_cursor: null };
  const assignment = (id: string, staffId: string, classId: string, subjectId: string) => ({
    id, tenantId: SCHOOL, staff_member_id: staffId, class_id: classId, subject_id: subjectId, active: true, archived_at: null, ...stamp,
  });
  const subject = (id: string, name: string) => ({ id, tenantId: SCHOOL, code: name.slice(0, 3).toUpperCase(), name, active: true, archived_at: null, ...stamp });
  const staff = { staff: { id: ME_STAFF, tenantId: SCHOOL, full_name: "Wanjiru Kamau", staff_title: null, classification: "teacher", phone: null, email: null, userId: USER, active: true, archived_at: null, ...stamp } };

  const routes = (extra: Record<string, FakeRoute> = {}): Record<string, FakeRoute> => ({
    [`GET ${P}/staff/me`]: { body: staff },
    [`GET ${P}/teaching-assignments`]: {
      body: { assignments: [assignment("a1", ME_STAFF, C1, MATH), assignment("a2", ME_STAFF, C2, ENG), assignment("a3", OTHER_STAFF, C1, ENG)], page },
    },
    [`GET ${P}/subjects`]: { body: { subjects: [subject(MATH, "Mathematics"), subject(ENG, "English")], page } },
    ...extra,
  });

  beforeEach(() => { /* each test boots its own */ });

  it("lists the teacher's own (class, subject) pairs with the subject's name, and no colleague's", async () => {
    boot(routes());
    setApiActiveTenant(SCHOOL);
    expect(await fetchTeacherSubjectAssignments(USER)).toEqual([
      { class_id: C1, subject_id: MATH, subjects: { name: "Mathematics" } },
      { class_id: C2, subject_id: ENG, subjects: { name: "English" } },
    ]);
  });

  it("leaves a subject's name out (null), never guessing it, when the teacher may not read the subject list", async () => {
    boot(routes({ [`GET ${P}/subjects`]: refused(403, "forbidden") }));
    setApiActiveTenant(SCHOOL);
    expect(await fetchTeacherSubjectAssignments(USER)).toEqual([
      { class_id: C1, subject_id: MATH, subjects: null },
      { class_id: C2, subject_id: ENG, subjects: null },
    ]);
  });

  it("answers an empty list for a person with no staff record, without reading the assignments' owners", async () => {
    boot(routes({ [`GET ${P}/staff/me`]: refused(404, "not_found") }));
    setApiActiveTenant(SCHOOL);
    expect(await fetchTeacherSubjectAssignments(USER)).toEqual([]);
  });

  it("says another teacher's are not on the API (the API names assignments by staff id), asking nothing", async () => {
    boot(routes());
    setApiActiveTenant(SCHOOL);
    await expect(fetchTeacherSubjectAssignments("someone-else")).rejects.toBeInstanceOf(NotOnApiError);
    expect(api.calls).toHaveLength(0);
  });

  it("throws when no school is active", async () => {
    boot(routes());
    await expect(fetchTeacherSubjectAssignments(USER)).rejects.toThrow(/No active school/);
  });
});
