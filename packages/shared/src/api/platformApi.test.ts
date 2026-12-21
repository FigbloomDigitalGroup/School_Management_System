import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend } from "../backend";
import { isNotOnApiError, platformCapabilities } from "../capabilities";
import {
  activateTenant,
  declarePlatformIncident,
  fetchAllTenants,
  fetchImpersonationLog,
  fetchOrganizationAdminProfiles,
  fetchOrganizations,
  fetchPlatformAudit,
  fetchPlatformIncidents,
  fetchPlatformInvoices,
  fetchPlatformNavCounts,
  fetchPlatformSubscriptions,
  fetchPlatformUsage,
  fetchSchoolAdmins,
  fetchServiceHistory,
  resolvePlatformIncident,
} from "../platform";
import { BASE, createFakeApi, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiTokenStore } from "./client";
import {
  apiFetchPlatformAuditEvents,
  apiFetchPlatformOpsStatus,
  apiFetchPlatformOrganization,
  apiFetchPlatformOrganizationAdmins,
  apiFetchPlatformOrganizations,
  apiFetchPlatformSchool,
  apiFetchPlatformSchoolAdmins,
  apiFetchPlatformSchools,
  apiFetchPlatformUsage,
  apiInviteSchoolAdmin,
  apiLoadPlatformSession,
  apiProvisionSchool,
  parsePlatformOpsStatus,
  platformInvoiceBalances,
  platformOrganizationFromApi,
  platformSchoolFromApi,
  platformSchoolToTenant,
  type PlatformBillingInvoice,
} from "./platformApi";
import { createMemoryTokenStore } from "./tokenStore";

const USER = "99999999-9999-4999-8999-999999999999";
const SCHOOL_A = "11111111-1111-4111-8111-111111111111";
const SCHOOL_B = "22222222-2222-4222-8222-222222222222";
const ORG_1 = "33333333-3333-4333-8333-333333333333";
const SESSION = { token: "tok-plat", expiresAt: "2099-01-01T00:00:00.000Z", userId: USER };

function boot(routes: Record<string, FakeRoute>, signedIn = true) {
  const api = createFakeApi(routes);
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  setApiTokenStore(createMemoryTokenStore(signedIn ? SESSION : null));
  return api;
}

const rawSchool = (id: string, name: string, slug: string, status = "active") => ({
  id,
  name,
  slug,
  status,
  timezone: "Africa/Nairobi",
  createdAt: "2026-11-20T08:00:00.000Z",
  organization: {
    id: ORG_1,
    name: "Rift Group",
    slug: "rift-group",
    kind: "group_owner",
    status: "active",
  },
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetApiClient();
  initBackend({ kind: "supabase" });
});

describe("platformApi mapping", () => {
  it("normalizes school directory rows and falls back safely on unknown statuses", () => {
    const mapped = platformSchoolFromApi({
      ...rawSchool(SCHOOL_A, "Kijani Ridge", "kijani-ridge", "unknown_status"),
      organization: { id: ORG_1, name: "Org", slug: "org", kind: "weird", status: "weird" },
    });
    expect(mapped.status).toBe("setup_stalled");
    expect(mapped.organization.kind).toBe("group_owner");
    expect(mapped.organization.status).toBe("pending");

    const tenant = platformSchoolToTenant(mapped);
    expect(tenant.id).toBe(SCHOOL_A);
    expect(tenant.slug).toBe("kijani-ridge");
    expect(tenant.organization_id).toBe(ORG_1);
    expect(tenant.licensed_seats).toBe(0);
  });

  it("carries the HR & Payroll request (camelCase on the API): when the school asked, and the account that did", () => {
    const asked = platformSchoolFromApi({ ...rawSchool(SCHOOL_A, "Alpha", "alpha"), hrRequestedAt: "2026-11-20T08:30:00.000Z", hrRequestedBy: ORG_1 });
    expect(asked).toMatchObject({ hrRequestedAt: "2026-11-20T08:30:00.000Z", hrRequestedBy: ORG_1 });
    // a school that never asked, a row from an older server, and an account that is gone since
    expect(platformSchoolFromApi({ ...rawSchool(SCHOOL_A, "Alpha", "alpha"), hrRequestedAt: null, hrRequestedBy: null })).toMatchObject({ hrRequestedAt: null, hrRequestedBy: null });
    expect(platformSchoolFromApi(rawSchool(SCHOOL_A, "Alpha", "alpha"))).toMatchObject({ hrRequestedAt: null, hrRequestedBy: null });
    expect(platformSchoolFromApi({ ...rawSchool(SCHOOL_A, "Alpha", "alpha"), hrRequestedAt: "2026-11-20T08:30:00.000Z", hrRequestedBy: null }))
      .toMatchObject({ hrRequestedAt: "2026-11-20T08:30:00.000Z", hrRequestedBy: null });
    // nobody is recorded without a time
    expect(platformSchoolFromApi({ ...rawSchool(SCHOOL_A, "Alpha", "alpha"), hrRequestedAt: null, hrRequestedBy: ORG_1 })).toMatchObject({ hrRequestedAt: null, hrRequestedBy: null });
  });

  it("parses finance_ops_snapshot cleanly even with missing optional sections", () => {
    const parsed = parsePlatformOpsStatus({
      generated_at: "2026-11-25T10:00:00.000Z",
      workers: [{ worker: "main-worker", last_seen_age_seconds: 12, last_sweep_age_seconds: 40, last_cycle_outcome: "ok" }],
      queue: { queued_due: 2, queued_future: 5, leased: 1, dead: 0, oldest_due_lag_seconds: 8, retrying: 1 },
      reconciliation: { open_cases: 3, escalated_open: 1, unassigned_open: 2, oldest_open_age_seconds: 600 },
      unmatched_callbacks: 4,
      unmatched_cases: { open: 2, escalated_open: 1, unassigned_open: 1, oldest_open_age_seconds: 300 },
    });
    expect(parsed.workers).toHaveLength(1);
    expect(parsed.workers[0]!.worker).toBe("main-worker");
    expect(parsed.queue.queuedDue).toBe(2);
    expect(parsed.reconciliation.escalatedOpen).toBe(1);
    expect(parsed.unmatchedCases?.open).toBe(2);

    const minimal = parsePlatformOpsStatus({});
    expect(minimal.workers).toEqual([]);
    expect(minimal.queue.dead).toBe(0);
    expect(minimal.unmatchedCases).toBeNull();
  });
});

describe("platformApi HTTP calls", () => {
  it("lists schools across pages without sending X-Tenant-Id", async () => {
    let pageCalls = 0;
    const api = boot({
      "GET /v1/platform/schools": (req) => {
        expect(req.headers["x-tenant-id"]).toBeUndefined();
        pageCalls += 1;
        if (pageCalls === 1) {
          return { body: { items: [rawSchool(SCHOOL_A, "Alpha", "alpha")], page: { limit: 200, next_cursor: "cur-2" } } };
        }
        expect(req.query.get("cursor")).toBe("cur-2");
        return { body: { items: [rawSchool(SCHOOL_B, "Beta", "beta", "onboarding")], page: { limit: 200, next_cursor: null } } };
      },
    });
    const schools = await apiFetchPlatformSchools();
    expect(schools.map((s) => s.slug)).toEqual(["alpha", "beta"]);
    expect(api.callsTo("GET /v1/platform/schools")).toHaveLength(2);
  });

  it("reads one school by id", async () => {
    boot({ [`GET /v1/platform/schools/${SCHOOL_A}`]: { body: rawSchool(SCHOOL_A, "Alpha", "alpha") } });
    const school = await apiFetchPlatformSchool(SCHOOL_A);
    expect(school.name).toBe("Alpha");
    expect(school.organization.name).toBe("Rift Group");
    expect(school.hrRequestedAt).toBeNull();
  });

  it("lists the schools' HR & Payroll requests with the rest of the row", async () => {
    boot({
      "GET /v1/platform/schools": {
        body: {
          items: [
            { ...rawSchool(SCHOOL_A, "Alpha", "alpha"), hrRequestedAt: "2026-11-20T08:30:00.000Z", hrRequestedBy: ORG_1 },
            { ...rawSchool(SCHOOL_B, "Beta", "beta"), hrRequestedAt: null, hrRequestedBy: null },
          ],
          page: { limit: 200, next_cursor: null },
        },
      },
    });
    const schools = await apiFetchPlatformSchools();
    expect(schools.map((s) => s.hrRequestedAt)).toEqual(["2026-11-20T08:30:00.000Z", null]);
    expect(schools[0]!.hrRequestedBy).toBe(ORG_1);
  });

  it("provisions a school and returns one-time invitation token when email is not configured", async () => {
    const api = boot({
      "POST /v1/platform/schools": (req) => {
        expect(req.headers["x-tenant-id"]).toBeUndefined();
        expect(req.body).toEqual({
          school_name: "Kijani Ridge",
          slug: "kijani-ridge",
          admin_email: "head@kijani.ac.ke",
          admin_name: "Grace Wanjiru",
          // No organization chosen: the school's own name names its single-school organization (else the API 400s).
          organization_name: "Kijani Ridge",
        });
        return {
          status: 201,
          body: {
            school: { tenant_id: SCHOOL_A, organization_id: ORG_1 },
            invitation: {
              id: "inv-1",
              role: "school_admin",
              expires_at: "2026-12-02T00:00:00.000Z",
              delivery: "not_configured",
              token: "secret-invite-token-1234567890",
            },
          },
        };
      },
    });

    const out = await apiProvisionSchool({
      schoolName: " Kijani Ridge ",
      slug: "KIJANI-RIDGE",
      adminEmail: "head@kijani.ac.ke",
      adminName: "Grace Wanjiru",
    });
    expect(out.school.tenantId).toBe(SCHOOL_A);
    expect(out.invitation.delivery).toBe("not_configured");
    expect(out.invitation.token).toBe("secret-invite-token-1234567890");
    expect(api.callsTo("POST /v1/platform/schools")).toHaveLength(1);
  });

  it("keeps a chosen existing organization and a chosen new organization name as given", async () => {
    const seen: unknown[] = [];
    boot({
      "POST /v1/platform/schools": (req) => {
        seen.push(req.body);
        return {
          status: 201,
          body: {
            school: { tenant_id: SCHOOL_A, organization_id: ORG_1 },
            invitation: { id: "inv-2", role: "school_admin", expires_at: "2026-12-02T00:00:00.000Z", delivery: "sent" },
          },
        };
      },
    });

    await apiProvisionSchool({ schoolName: "Kijani Ridge", slug: "kijani-ridge", adminEmail: "head@kijani.ac.ke", organizationId: ORG_1 });
    await apiProvisionSchool({
      schoolName: "Kijani Ridge",
      slug: "kijani-ridge",
      adminEmail: "head@kijani.ac.ke",
      organizationName: " Kijani Group ",
    });

    expect(seen).toEqual([
      { school_name: "Kijani Ridge", slug: "kijani-ridge", admin_email: "head@kijani.ac.ke", organization_id: ORG_1 },
      { school_name: "Kijani Ridge", slug: "kijani-ridge", admin_email: "head@kijani.ac.ke", organization_name: "Kijani Group" },
    ]);
  });

  it("invites another school administrator inside that school, as the role only a super administrator may invite", async () => {
    const route = `POST /v1/tenants/${SCHOOL_A}/invitations`;
    const api = boot({
      [route]: (req) => {
        expect(req.headers["x-tenant-id"]).toBe(SCHOOL_A);
        return {
          status: 201,
          body: { invitation: { id: "inv-3", role: "school_admin", expires_at: "2026-12-24T00:00:00.000Z", delivery: "not_configured", token: "one-time-token-1234567890" } },
        };
      },
    });

    const out = await apiInviteSchoolAdmin({ schoolId: SCHOOL_A, email: "  Principal@Kijani.ac.ke ", fullName: " Grace Wanjiru " });

    expect(api.callsTo(route)).toHaveLength(1);
    expect(api.callsTo(route)[0]!.body).toEqual({ email: "Principal@Kijani.ac.ke", role: "school_admin", full_name: "Grace Wanjiru" });
    expect(out).toEqual({ id: "inv-3", expiresAt: "2026-12-24T00:00:00.000Z", delivery: "not_configured", token: "one-time-token-1234567890" });
  });

  it("sends no name when none is typed, and has no token when the e-mail went out", async () => {
    const route = `POST /v1/tenants/${SCHOOL_A}/invitations`;
    const api = boot({
      [route]: { status: 201, body: { invitation: { id: "inv-4", role: "school_admin", expires_at: "2026-12-24T00:00:00.000Z", delivery: "sent" } } },
    });

    const out = await apiInviteSchoolAdmin({ schoolId: SCHOOL_A, email: "head@kijani.ac.ke", fullName: "   " });

    expect(api.callsTo(route)[0]!.body).toEqual({ email: "head@kijani.ac.ke", role: "school_admin" });
    expect(out.delivery).toBe("sent");
    expect(out.token).toBeNull();
  });

  it("passes the API's refusal on: an e-mail already in the school, or an open invitation, is a 409 and nothing is returned", async () => {
    boot({
      [`POST /v1/tenants/${SCHOOL_A}/invitations`]: { status: 409, body: { error: { code: "conflict", message: "this person already belongs to the school" } } },
    });

    await expect(apiInviteSchoolAdmin({ schoolId: SCHOOL_A, email: "head@kijani.ac.ke" })).rejects.toMatchObject({ status: 409 });
  });

  it("fetches ops status without X-Tenant-Id", async () => {
    boot({
      "GET /v1/platform/ops/status": (req) => {
        expect(req.headers["x-tenant-id"]).toBeUndefined();
        return {
          body: {
            status: {
              generated_at: "2026-11-25T10:00:00.000Z",
              workers: [],
              queue: { queued_due: 0, queued_future: 1, leased: 0, dead: 0, oldest_due_lag_seconds: null, retrying: 0 },
              reconciliation: { open_cases: 0, escalated_open: 0, unassigned_open: 0, oldest_open_age_seconds: null },
              unmatched_callbacks: 0,
            },
          },
        };
      },
    });
    const status = await apiFetchPlatformOpsStatus();
    expect(status.queue.queuedFuture).toBe(1);
    expect(status.workers).toEqual([]);
  });

  it("loads the platform session for super_admin, school users, and signed-out callers", async () => {
    boot({}, false);
    expect(await apiLoadPlatformSession()).toBeNull();

    boot({
      "GET /v1/auth/me": {
        body: {
          user: { id: USER, full_name: "Platform Op", email: "op@figbloom.org", must_change_password: false, platform_role: "super_admin" },
          memberships: [],
          authz: { role: "super_admin", isSuperAdmin: true },
        },
      },
    });
    const superSnap = await apiLoadPlatformSession();
    expect(superSnap?.profile?.role).toBe("super_admin");
    expect(superSnap?.profile?.full_name).toBe("Platform Op");

    boot({
      "GET /v1/auth/me": {
        body: {
          user: { id: USER, full_name: "Teacher", email: "t@school.test", must_change_password: false, platform_role: null },
          memberships: [{ tenantId: SCHOOL_A, role: "teacher", loginId: null, tenantStatus: "active" }],
          authz: { role: "teacher", isSuperAdmin: false },
        },
      },
    });
    const teacherSnap = await apiLoadPlatformSession();
    expect(teacherSnap?.profile?.role).toBe("teacher");
  });
});

describe("platform.ts on API backend & platformCapabilities", () => {
  it("routes P2 + P3 platform reads through the API and fails loudly on unbacked pages", async () => {
    boot({
      "GET /v1/platform/schools": {
        body: { items: [rawSchool(SCHOOL_A, "Alpha", "alpha")], page: { limit: 200, next_cursor: null } },
      },
      "GET /v1/platform/organizations": {
        body: {
          items: [{ id: ORG_1, name: "Rift Group", slug: "rift-group", kind: "group_owner", status: "active", createdAt: "2026-11-20T08:00:00.000Z", schoolCount: 2 }],
          page: { limit: 200, next_cursor: null },
        },
      },
      [`GET /v1/platform/organizations/${ORG_1}`]: {
        body: { id: ORG_1, name: "Rift Group", slug: "rift-group", kind: "group_owner", status: "active", createdAt: "2026-11-20T08:00:00.000Z", schoolCount: 2 },
      },
      [`GET /v1/platform/organizations/${ORG_1}/admins`]: {
        body: {
          organizationId: ORG_1,
          items: [{ userId: USER, fullName: "Org Lead", email: "lead@rift.org", status: "active", since: "2026-11-20T08:00:00.000Z" }],
          page: { limit: 200, next_cursor: null },
        },
      },
      [`GET /v1/platform/schools/${SCHOOL_A}/admins`]: {
        body: {
          schoolId: SCHOOL_A,
          items: [{ userId: USER, fullName: "Principal", email: "head@alpha.ac.ke", status: "active", since: "2026-11-20T08:00:00.000Z" }],
          page: { limit: 200, next_cursor: null },
        },
      },
      "GET /v1/platform/usage": {
        body: {
          items: [{ tenantId: SCHOOL_A, name: "Alpha", slug: "alpha", status: "active", activeLearners: 120, activeStaff: 14, activeGuardianLinks: 110 }],
          totals: { schools: 1, activeLearners: 120, activeStaff: 14, activeGuardianLinks: 110 },
        },
      },
      "GET /v1/platform/incidents": {
        body: { items: [], page: { limit: 200, next_cursor: null } },
      },
      "GET /v1/platform/audit-events": {
        body: {
          items: [
            {
              id: "ev-1",
              occurredAt: "2026-11-25T10:00:00.000Z",
              eventType: "platform.school.provisioned",
              schoolId: SCHOOL_A,
              schoolName: "Alpha",
              actorUserId: USER,
              actorName: "Platform Op",
            },
          ],
          page: { limit: 100, next_cursor: null },
        },
      },
    });

    const tenants = await fetchAllTenants();
    expect(tenants).toHaveLength(1);
    expect(tenants[0]!.slug).toBe("alpha");

    const orgs = await fetchOrganizations();
    expect(orgs).toHaveLength(1);
    expect(orgs[0]!.slug).toBe("rift-group");

    const orgOne = await apiFetchPlatformOrganization(ORG_1);
    expect(orgOne.schoolCount).toBe(2);
    expect((await apiFetchPlatformOrganizations()).length).toBe(1);
    expect((await apiFetchPlatformOrganizationAdmins(ORG_1))[0]!.email).toBe("lead@rift.org");
    expect((await fetchOrganizationAdminProfiles(ORG_1))[0]!.full_name).toBe("Org Lead");
    expect((await apiFetchPlatformSchoolAdmins(SCHOOL_A))[0]!.fullName).toBe("Principal");
    expect((await fetchSchoolAdmins(SCHOOL_A))[0]!.email).toBe("head@alpha.ac.ke");
    expect((await apiFetchPlatformUsage()).totals.activeLearners).toBe(120);
    expect((await fetchPlatformUsage())[0]!.inUse).toBe(134);
    expect((await apiFetchPlatformAuditEvents()).items[0]!.eventType).toBe("platform.school.provisioned");
    expect((await fetchPlatformAudit())[0]!.category).toBe("platform");
    expect(platformOrganizationFromApi({ id: ORG_1, name: "X", slug: "x", kind: "bad", status: "bad", createdAt: "2026-01-01T00:00:00.000Z", schoolCount: -1 }).status).toBe("pending");

    const nav = await fetchPlatformNavCounts();
    expect(nav).toEqual({ tenants: 1, openIncidents: 0, dueInvoices: 0 });

    const unbacked = [
      () => activateTenant(SCHOOL_A),
      () => fetchServiceHistory(),
      () => fetchPlatformSubscriptions(),
      () => fetchPlatformInvoices(),
      () => fetchImpersonationLog(),
    ];
    for (const fn of unbacked) {
      await expect(fn()).rejects.toSatisfy(isNotOnApiError);
    }

    const apiCaps = platformCapabilities();
    expect(apiCaps.organizationsPage).toBe(true);
    expect(apiCaps.tenantAdminsPanel).toBe(true);
    expect(apiCaps.usagePage).toBe(true);
    expect(apiCaps.incidentsPage).toBe(true);
    expect(apiCaps.auditPage).toBe(true);
    expect(apiCaps.tenantIllustrativeCharts).toBe(false);
    expect(apiCaps.liveProviderChecks).toBe(false);
    // W0.6: headcounts, plan and invoice balance are on; MRR and seats stay off (Q2: no invented figures); lifecycle waits on Q1.
    expect(apiCaps.tenantFiguresAndBilling).toBe(true);
    expect(apiCaps.tenantMrrAndSeats).toBe(false);
    expect(apiCaps.tenantLifecycleActions).toBe(false);

    initBackend({ kind: "supabase" });
    const sbCaps = platformCapabilities();
    expect(sbCaps.organizationsPage).toBe(true);
    expect(sbCaps.liveProviderChecks).toBe(true);
    expect(sbCaps.tenantFiguresAndBilling).toBe(true);
    expect(sbCaps.tenantMrrAndSeats).toBe(true);
  });

  it("routes platform incident list, declare and resolve calls through identity-scoped API endpoints", async () => {
    const incidentId = "44444444-4444-4444-8444-444444444444";
    const opened = {
      id: incidentId,
      severity: "SEV-1",
      title: "Attendance sync backlog",
      summary: "Schools see stale attendance records",
      affectedSchools: 8,
      status: "investigating",
      openedAt: "2026-11-25T10:00:00.000Z",
      openedBy: USER,
      openedByName: "Platform Operator",
      resolvedAt: null,
      resolvedBy: null,
      resolvedByName: null,
    };
    const resolved = {
      ...opened,
      id: "55555555-5555-4555-8555-555555555555",
      status: "resolved",
      resolvedAt: "2026-11-25T11:00:00.000Z",
    };
    const api = boot({
      "GET /v1/platform/incidents": (call) => ({
        body: {
          items: call.query.get("state") === "open" ? [opened] : call.query.has("cursor") ? [resolved] : [opened],
          page: { limit: 200, next_cursor: call.query.get("state") === "open" || call.query.has("cursor") ? null : "cursor-2" },
        },
      }),
      "POST /v1/platform/incidents": { status: 201, body: { incident: opened } },
      [`POST /v1/platform/incidents/${incidentId}/resolve`]: { body: { incident: resolved, changed: true } },
    });

    expect(await fetchPlatformIncidents()).toEqual([
      {
        id: incidentId,
        severity: "SEV-1",
        title: "Attendance sync backlog",
        summary: "Schools see stale attendance records",
        affected_schools: 8,
        status: "investigating",
        opened_at: "2026-11-25T10:00:00.000Z",
        resolved_at: null,
        created_by: USER,
      },
      {
        id: "55555555-5555-4555-8555-555555555555",
        severity: "SEV-1",
        title: "Attendance sync backlog",
        summary: "Schools see stale attendance records",
        affected_schools: 8,
        status: "resolved",
        opened_at: "2026-11-25T10:00:00.000Z",
        resolved_at: "2026-11-25T11:00:00.000Z",
        created_by: USER,
      },
    ]);
    await declarePlatformIncident({ severity: "SEV-2", title: "Queue lag", summary: "Some schools are delayed", affected_schools: 3 });
    await resolvePlatformIncident(incidentId);

    const list = api.callsTo("GET /v1/platform/incidents")[0]!;
    expect(list.query.get("limit")).toBe("200");
    expect(list.headers["x-tenant-id"]).toBeUndefined();
    expect(api.callsTo("POST /v1/platform/incidents")[0]!.body).toEqual({
      severity: "SEV-2", title: "Queue lag", summary: "Some schools are delayed", affected_schools: 3,
    });
    expect(api.callsTo(`POST /v1/platform/incidents/${incidentId}/resolve`)[0]!.body).toBeUndefined();
    expect(api.calls.every((call) => call.headers["x-tenant-id"] === undefined)).toBe(true);
    expect(api.callsTo("GET /v1/platform/incidents")[1]!.query.get("cursor")).toBe("cursor-2");

    api.on("GET /v1/platform/schools", { body: { items: [], page: { limit: 200, next_cursor: null } } });
    expect((await fetchPlatformNavCounts()).openIncidents).toBe(1);
    expect(api.callsTo("GET /v1/platform/incidents")[2]!.query.get("state")).toBe("open");
  });
});

describe("platformInvoiceBalances (W0.6: what each school owes Figbloom)", () => {
  const invoice = (over: Partial<PlatformBillingInvoice> & Pick<PlatformBillingInvoice, "invoiceId">): PlatformBillingInvoice => ({
    tenantId: SCHOOL_A,
    tenantName: "Alpha",
    amountCents: 100_00,
    dueDate: "2026-12-01",
    status: "due",
    paidAt: null,
    createdAt: "2026-11-01T08:00:00.000Z",
    ...over,
  });

  it("answers nothing for a school with no invoice, so the screen can say 'nothing billed yet'", () => {
    expect(platformInvoiceBalances([], "2026-11-27").size).toBe(0);
    const balances = platformInvoiceBalances([invoice({ invoiceId: "i1" })], "2026-11-27");
    expect(balances.has(SCHOOL_B)).toBe(false);
  });

  it("adds up unpaid invoices per school and keeps one school's money out of another's", () => {
    const balances = platformInvoiceBalances([
      invoice({ invoiceId: "i1", amountCents: 150_000, dueDate: "2026-12-05" }),
      invoice({ invoiceId: "i2", amountCents: 250_000, dueDate: "2026-12-20" }),
      invoice({ invoiceId: "i3", tenantId: SCHOOL_B, amountCents: 999_00, dueDate: "2026-12-01" }),
    ], "2026-11-27");
    expect(balances.get(SCHOOL_A)).toMatchObject({ dueCount: 2, dueCents: 400_000, overdueCount: 0, overdueCents: 0, nextDueDate: "2026-12-05" });
    expect(balances.get(SCHOOL_B)).toMatchObject({ dueCount: 1, dueCents: 99_900 });
  });

  it("calls an unpaid invoice overdue only after its due date, in the school's own day", () => {
    const invoices = [
      invoice({ invoiceId: "past", amountCents: 10_000, dueDate: "2026-11-26" }),
      invoice({ invoiceId: "today", amountCents: 20_000, dueDate: "2026-11-27" }),
      invoice({ invoiceId: "later", amountCents: 40_000, dueDate: "2026-11-28" }),
    ];
    const balance = platformInvoiceBalances(invoices, "2026-11-27").get(SCHOOL_A)!;
    // due today is not late yet; only the one dated yesterday is
    expect(balance.overdueCount).toBe(1);
    expect(balance.overdueCents).toBe(10_000);
    expect(balance.dueCents).toBe(70_000);
    // the earliest unpaid due date is the overdue one
    expect(balance.nextDueDate).toBe("2026-11-26");
  });

  it("leaves paid invoices out of what is owed and remembers the latest payment", () => {
    const balance = platformInvoiceBalances([
      invoice({ invoiceId: "p1", amountCents: 500_000, status: "paid", dueDate: "2026-10-01", paidAt: "2026-10-03T09:00:00.000Z" }),
      invoice({ invoiceId: "p2", amountCents: 500_000, status: "paid", dueDate: "2026-11-01", paidAt: "2026-11-09T09:00:00.000Z" }),
      invoice({ invoiceId: "p3", amountCents: 500_000, status: "paid", dueDate: "2026-09-01", paidAt: null }),
    ], "2026-11-27").get(SCHOOL_A)!;
    expect(balance).toMatchObject({ dueCount: 0, dueCents: 0, overdueCount: 0, nextDueDate: null, paidCount: 3, lastPaidAt: "2026-11-09T09:00:00.000Z" });
  });
});
