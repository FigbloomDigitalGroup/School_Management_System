import { isAdminArea, mayHoldAdminAreas, type AdminArea } from "../adminAreas";
import { parseSchoolLevel } from "../levels";
import type { Profile, Role, Tenant, TenantStatus } from "../types";
import { apiMe, type ApiMe, type ApiUser } from "./authApi";
import { apiClient, setApiActiveTenant } from "./client";
import { ApiError, isApiError } from "./errors";
import { forgetOwnLearner, setApiActiveRole } from "./ownLearner";
import { API_PAGE_LIMIT, listAllPages } from "./paging";
import type { components } from "./schema";

/**
 * Who is signed in, the school at the address, and their place in it, read from apps/api and shaped as the Supabase
 * path shaped them (the types in types.ts), so the screens that use `useSession` need no change (FIG-1890).
 *
 * The API names no school by its address, so the school at `/s/<slug>` is found by asking for each school the person
 * belongs to (a person has one, nearly always). The API's school record is also thinner than the one the screens
 * expect; what it has not is filled with the plain defaults below, never invented from other data.
 */

type TenantRecord = components["schemas"]["TenantRecord"];
type SchoolProfile = components["schemas"]["SchoolProfile"];

const EPOCH = "1970-01-01T00:00:00.000Z";
const DEFAULT_ACCENT = "#1B4D2E";

const ROLES: readonly Role[] = ["super_admin", "school_admin", "teacher", "parent", "student", "driver", "org_admin", "staff"];
const TENANT_STATUSES: readonly TenantStatus[] = ["active", "trial", "onboarding", "overdue", "suspended", "setup_stalled"];

export function isRole(v: unknown): v is Role {
  return typeof v === "string" && (ROLES as readonly string[]).includes(v);
}

// ---------------------------------------------------------------- /v1/auth/me, with the fields the schema leaves optional made certain

export interface MembershipView {
  tenantId: string;
  role: string;
  loginId: string | null;
  tenantStatus: string;
}

export interface MeView {
  user: ApiUser;
  memberships: MembershipView[];
  /** What the server decided about the session's own school; null when that school is no longer usable. */
  authz: { role: string | null; isSuperAdmin: boolean } | null;
}

/** Reads the answer of GET /v1/auth/me. A membership without a school or a role is dropped: it can't be acted on. */
export function viewOfMe(me: ApiMe): MeView {
  if (!me?.user || typeof me.user.id !== "string") throw new Error("The server's answer about who is signed in was not understood.");
  const memberships: MembershipView[] = [];
  for (const m of me.memberships ?? []) {
    if (typeof m.tenantId === "string" && typeof m.role === "string") {
      memberships.push({ tenantId: m.tenantId, role: m.role, loginId: m.loginId ?? null, tenantStatus: m.tenantStatus ?? "active" });
    }
  }
  const authz = me.authz ? { role: typeof me.authz.role === "string" ? me.authz.role : null, isSuperAdmin: me.authz.isSuperAdmin === true } : null;
  return { user: me.user, memberships, authz };
}

// ---------------------------------------------------------------- pure mapping (tested without a server)

/** `area.people` -> "people". Permission codes that are not admin areas are left out. */
export function adminAreasFromPermissions(codes: readonly string[]): AdminArea[] {
  const out: AdminArea[] = [];
  for (const code of codes) {
    if (!code.startsWith("area.")) continue;
    const area = code.slice("area.".length);
    if (isAdminArea(area) && !out.includes(area)) out.push(area);
  }
  return out;
}

/** The school's colour as the app uses it: a #RRGGBB hex. The API stores a looser token, so anything else gets the default. */
export function accentFromApi(v: string | null | undefined): string {
  return typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v) ? v : DEFAULT_ACCENT;
}

/**
 * The school kind, and whether it is really the school's. A blank, an unknown word, or a profile this person may not read gives
 * "secondary" as before (the rest of the app plans years from it) but `known: false`, so a picker lists every level instead of hiding some.
 */
function levelFromApi(v: string | null | undefined): { level: Tenant["level"]; known: boolean } {
  const level = parseSchoolLevel(v);
  return { level: level ?? "secondary", known: level !== null };
}

function countryFromApi(v: string | null | undefined): string {
  return typeof v === "string" && /^[A-Za-z]{2}$/.test(v.trim()) ? v.trim().toUpperCase() : "KE";
}

/**
 * "higher_ed" or "k12". The profile says it when the person may read the profile (administrators); the school record says it for
 * every member, so a lecturer's menu can tell a higher-education school. Anything else is a K-12 school, as before.
 */
function institutionTypeFromApi(v: string | null | undefined): Tenant["institution_type"] {
  return v === "higher_ed" ? "higher_ed" : "k12";
}

/** The school the screens expect, from the API's record and (when the person may read it) its profile. */
export function tenantFromApi(record: TenantRecord, profile: SchoolProfile | null): Tenant {
  const status = (TENANT_STATUSES as readonly string[]).includes(record.status ?? "") ? (record.status as TenantStatus) : "active";
  const schoolKind = levelFromApi(profile?.level);
  return {
    id: record.id ?? profile?.tenantId ?? "",
    name: record.name ?? profile?.name ?? "",
    slug: record.slug ?? profile?.slug ?? "",
    county: profile?.county ?? "",
    country: countryFromApi(profile?.country),
    level: schoolKind.level,
    level_known: schoolKind.known,
    institution_type: institutionTypeFromApi(profile?.institution_type ?? record.institutionType),
    higher_ed_subtype: null,
    delivery_mode: "in_person",
    role_labels: {},
    moe_registration: profile?.moe_registration ?? null,
    plan: "standard",
    status,
    accent: accentFromApi(profile?.accent),
    logo_url: null,
    licensed_seats: 0,
    payment_paybill: record.paymentPaybill ?? profile?.payment_paybill ?? null,
    payment_paybill_account: record.paymentPaybillAccount ?? profile?.payment_paybill_account ?? null,
    payment_till: record.paymentTill ?? profile?.payment_till ?? null,
    payment_bank_details: record.paymentBankDetails ?? profile?.payment_bank_details ?? null,
    payment_notes: record.paymentNotes ?? profile?.payment_notes ?? null,
    price_cents_override: null,
    trial_ends_at: null,
    renews_on: null,
    organization_id: record.organizationId ?? profile?.organizationId ?? null,
    timezone: record.timezone ?? profile?.timezone,
    created_at: EPOCH,
  };
}

/**
 * The signed-in person as a Profile. `membership` is their place in the school (school roles); without one they are an
 * org_admin or super_admin, who belong to no school.
 */
export function profileFromApi(me: MeView, membership: MembershipView | null, role: Role): Profile {
  return {
    id: me.user.id,
    tenant_id: membership?.tenantId ?? null,
    role,
    full_name: me.user.full_name,
    email: me.user.email,
    phone: null,
    staff_title: null,
    login_id: membership?.loginId ?? null,
    avatar_url: null,
    must_change_password: me.user.must_change_password,
    photo_changed_at: null,
    created_at: EPOCH,
  };
}

/** The role to act as when the person is not tied to a school: the platform's or an organization's. */
export function roleOutsideSchools(me: MeView): Role | null {
  if (me.user.platform_role === "super_admin" || me.authz?.isSuperAdmin) return "super_admin";
  if (me.authz?.role === "org_admin") return "org_admin";
  return null;
}

// ---------------------------------------------------------------- reading from the server

/** school id -> its record, so a person's schools are asked about once per page load, not per screen. */
const tenantRecords = new Map<string, TenantRecord>();

export async function tenantRecord(tenantId: string): Promise<TenantRecord | null> {
  const known = tenantRecords.get(tenantId);
  if (known) return known;
  try {
    const rec = await apiClient().get("/v1/tenants/{tenantId}", { path: { tenantId }, tenantId });
    tenantRecords.set(tenantId, rec);
    return rec;
  } catch (err) {
    if (isApiError(err) && (err.code === "forbidden" || err.code === "not_found")) return null;
    throw err;
  }
}

/**
 * Only a school administrator may read the school's profile (`resource.school_profile.read`: no area, and no other role, carries it).
 * Anyone else would be refused, and the refusal is recorded in the audit log on every page load, so they are not asked.
 */
export function mayReadSchoolProfile(role: string): boolean {
  return role === "school_admin";
}

export async function schoolProfile(tenantId: string): Promise<SchoolProfile | null> {
  try {
    const res = await apiClient().get("/v1/tenants/{tenantId}/school-profile", { path: { tenantId }, tenantId });
    return res.schoolProfile;
  } catch (err) {
    // Not everyone may read the profile (a parent, a driver): the school is shown without it.
    if (isApiError(err) && (err.code === "forbidden" || err.code === "not_found")) return null;
    throw err;
  }
}

/** How long one read of a person's permissions is reused. A page asks several times (the session, then each screen's own check). */
const PERMISSIONS_KEPT_MS = 10_000;

interface KeptPermissions {
  /** The session it was read for: a different person on the same tab never sees it. */
  token: string | undefined;
  /** `forgetPermissionCodes` makes everything read before it too old. */
  epoch: number;
  at: number;
  read: Promise<string[]>;
}

let permissionsEpoch = 0;

/** Per client (a new client, as in tests and after a change of token store, starts empty), then per school. */
const keptPermissions = new WeakMap<object, Map<string, KeptPermissions>>();

/**
 * The permission codes the signed-in person holds in this school (`GET /v1/rbac/permissions`, every page). The answer is reused for
 * a few seconds (and shared by calls made at the same moment): a teacher's page used to ask about ten times. A read that failed is
 * not kept. Everything the API decides still happens on the API; this only says what to show.
 */
export function permissionCodes(tenantId: string): Promise<string[]> {
  const client = apiClient();
  const token = client.session()?.token;
  let byTenant = keptPermissions.get(client);
  if (!byTenant) keptPermissions.set(client, (byTenant = new Map()));
  const kept = byTenant.get(tenantId);
  if (kept && kept.token === token && kept.epoch === permissionsEpoch && Date.now() - kept.at < PERMISSIONS_KEPT_MS) return kept.read.then((codes) => [...codes]);
  const read = listAllPages(async (cursor) => {
    const res = await client.get("/v1/rbac/permissions", { query: { limit: API_PAGE_LIMIT, cursor }, tenantId });
    return { items: res.items, page: res.page };
  });
  const entry: KeptPermissions = { token, epoch: permissionsEpoch, at: Date.now(), read };
  byTenant.set(tenantId, entry);
  read.catch(() => {
    if (byTenant.get(tenantId) === entry) byTenant.delete(tenantId);
  });
  return read.then((codes) => [...codes]);
}

/**
 * Stops a read the person's permission list says the API would refuse, before it is sent. The refusal is written to the audit log
 * every time (so a page that cannot work for a plain teacher fills the log from ordinary use), and the screen shows the same
 * "forbidden" it shows for the API's own 403: this throws the error that 403 becomes. The permission list is kept for a few
 * seconds, so the check costs no extra request. When the list itself cannot be read, the read goes ahead and the API decides.
 */
export async function assertMayRead(tenantId: string, code: string, message: string): Promise<void> {
  let codes: string[];
  try {
    codes = await permissionCodes(tenantId);
  } catch {
    return;
  }
  if (!codes.includes(code)) throw new ApiError({ status: 403, code: "forbidden", message });
}

/** Forgets what was read about the person's permissions (sign-out, and after a change to their own access). */
export function forgetPermissionCodes(): void {
  permissionsEpoch += 1;
}

/** The school at `slug` among the ones this person belongs to, with their membership in it. */
async function findMemberSchool(me: MeView, slug: string): Promise<{ record: TenantRecord; membership: MembershipView } | null> {
  for (const membership of me.memberships) {
    const record = await tenantRecord(membership.tenantId);
    if (record?.slug === slug) return { record, membership };
  }
  return null;
}

export interface ApiSchoolSession {
  profile: Profile | null;
  tenant: Tenant | null;
  actingForTenant: boolean;
  actingOrganization: { id: string; name: string; slug: string } | null;
  /** An organization administrator in this school has only the explicitly delegated area permissions. */
  delegatedOrgConsole: boolean;
  /** The current server-reported delegation set, retained to scope client-side cached school data. */
  delegatedPermissions: string[];
  adminAreas: AdminArea[];
  schoolSuspended: boolean;
}

const noSchool = (): Omit<ApiSchoolSession, "profile"> => ({ tenant: null, actingForTenant: false, actingOrganization: null, delegatedOrgConsole: false, delegatedPermissions: [], adminAreas: [], schoolSuspended: false });

type OrgSchoolRow = components["schemas"]["OrgSchoolList"]["items"][number];
type OrgRecord = components["schemas"]["MyOrganizationList"]["items"][number];

/** Finds a school through the caller's own active organizations, never by trusting the URL slug alone. */
async function findOrgSchool(slug: string): Promise<OrgSchoolRow | null> {
  const rows = await listAllPages(async (cursor) => {
    const res = await apiClient().get("/v1/org/schools", { query: { limit: API_PAGE_LIMIT, cursor }, tenantId: null });
    return { items: res.items, page: res.page };
  });
  return rows.find((row) => row.slug === slug) ?? null;
}

async function findMyOrganization(organizationId: string): Promise<OrgRecord | null> {
  const rows = await listAllPages(async (cursor) => {
    const res = await apiClient().get("/v1/org/organizations", { query: { limit: API_PAGE_LIMIT, cursor }, tenantId: null });
    return { items: res.items, page: res.page };
  });
  return rows.find((row) => row.id === organizationId) ?? null;
}

async function organizationForSchool(row: OrgSchoolRow): Promise<{ id: string; name: string; slug: string } | null> {
  if (row.organizationName && row.organizationSlug) {
    return { id: row.organizationId, name: row.organizationName, slug: row.organizationSlug };
  }
  const organization = await findMyOrganization(row.organizationId);
  return organization ? { id: organization.id, name: organization.name, slug: organization.slug } : null;
}

/** The permission metadata is authoritative for the UI, while each later API request enforces it again. */
async function delegatedPermissionCodes(tenantId: string): Promise<string[]> {
  const res = await apiClient().get("/v1/rbac/permissions", { query: { limit: 1 }, tenantId });
  return [...new Set(res.delegatedPermissions ?? [])];
}

/**
 * What a school's console knows about the signed-in person there (the API side of session.ts `loadSchoolSession`).
 * Null when nobody is signed in. A session the server no longer honours is cleared by the client and answers null.
 *
 * An org_admin can find a school among their own organizations, but only enter it when tenant.read is explicitly delegated.
 * The returned admin areas are exactly their delegated area.* permissions; this UI state does not grant API authority.
 * A super_admin still cannot use this path until the platform console has an explicit school-console entry point.
 */
export async function apiLoadSchoolSession(slug: string | null): Promise<ApiSchoolSession | null> {
  const c = apiClient();
  if (!c.session()) return null;

  let me: MeView;
  try {
    me = viewOfMe(await apiMe());
  } catch (err) {
    if (isApiError(err) && err.code === "unauthorized") return null;
    throw err;
  }

  const outside = roleOutsideSchools(me);
  const first = me.memberships[0];

  if (!slug) {
    setApiActiveTenant(null);
    setApiActiveRole(null);
    if (outside) return { ...noSchool(), profile: profileFromApi(me, null, outside) };
    return { ...noSchool(), profile: first && isRole(first.role) ? profileFromApi(me, first, first.role) : null };
  }

  const found = await findMemberSchool(me, slug);
  if (!found) {
    if (outside === "org_admin") {
      const orgSchool = await findOrgSchool(slug);
      if (orgSchool) {
        const codes = await delegatedPermissionCodes(orgSchool.id);
        if (codes.includes("tenant.read")) {
          const [record, orgRecord] = await Promise.all([
            tenantRecord(orgSchool.id),
            organizationForSchool(orgSchool),
          ]);
          if (typeof record?.id === "string" && record.slug === slug && record.organizationId === orgSchool.organizationId && orgRecord) {
            setApiActiveTenant(record.id);
            setApiActiveRole("org_admin");
            const schoolProfileView = await schoolProfile(record.id);
            return {
              profile: profileFromApi(me, null, "org_admin"),
              tenant: tenantFromApi(record, schoolProfileView),
              actingForTenant: true,
              actingOrganization: { id: orgRecord.id, name: orgRecord.name, slug: orgRecord.slug },
              delegatedOrgConsole: true,
              delegatedPermissions: codes,
              adminAreas: adminAreasFromPermissions(codes),
              schoolSuspended: false,
            };
          }
        }
      }
    }
    setApiActiveTenant(null);
    setApiActiveRole(null);
    return { ...noSchool(), profile: outside ? profileFromApi(me, null, outside) : null };
  }
  const { record, membership } = found;
  if (!isRole(membership.role)) throw new Error(`The server gave a role this app does not know: ${membership.role}`);

  const profile = profileFromApi(me, membership, membership.role);
  setApiActiveTenant(membership.tenantId);
  setApiActiveRole(membership.role);

  // A suspended school refuses every call but the sign-in ones; say so instead of failing three requests.
  if (membership.tenantStatus === "suspended") return { ...noSchool(), profile, schoolSuspended: true };

  const tenantId = membership.tenantId;
  const [prof, codes] = await Promise.all([
    mayReadSchoolProfile(membership.role) ? schoolProfile(tenantId) : Promise.resolve(null),
    mayHoldAdminAreas(membership.role) ? permissionCodes(tenantId) : Promise.resolve([] as string[]),
  ]);

  return {
    profile,
    tenant: tenantFromApi(record, prof),
    actingForTenant: false,
    actingOrganization: null,
    delegatedOrgConsole: false,
    delegatedPermissions: [],
    adminAreas: adminAreasFromPermissions(codes),
    schoolSuspended: false,
  };
}

// ---------------------------------------------------------------- after sign-in

/** Where the sign-in stands, from the server: the role and school to open (the API side of `fetchSignInProfile`). */
export async function apiSignInProfile(): Promise<{ role: Role; tenant_id: string | null } | null> {
  const me = viewOfMe(await apiMe());
  const outside = roleOutsideSchools(me);
  if (outside) return { role: outside, tenant_id: null };
  const first = me.memberships[0];
  if (first && isRole(first.role)) return { role: first.role, tenant_id: first.tenantId };
  return null;
}

/**
 * The address and kind of the school a person's console is in (the API side of `fetchHomeDestination`, school people only).
 * `role` is theirs in that school: the profile is read only for a person who may read it, and the kind of school comes from the
 * school's record for everyone else.
 */
export async function apiHomeDestination(tenantId: string, role: string): Promise<{ slug: string | null; institutionType?: Tenant["institution_type"] }> {
  const record = await tenantRecord(tenantId);
  if (!record?.slug) return { slug: null };
  const profile = mayReadSchoolProfile(role) ? await schoolProfile(tenantId) : null;
  return { slug: record.slug, institutionType: institutionTypeFromApi(profile?.institution_type ?? record.institutionType) };
}

/** Forgets what was learnt about schools: on sign-out, so the next person on this browser starts clean. */
export function forgetApiSchools(): void {
  tenantRecords.clear();
  forgetPermissionCodes();
  setApiActiveTenant(null);
  setApiActiveRole(null);
  forgetOwnLearner();
}
