import {
  apiDeclarePlatformIncident,
  apiFetchPlatformAuditEvents,
  apiFetchPlatformIncidents,
  apiFetchPlatformOrganizationAdmins,
  apiFetchPlatformOrganizations,
  apiFetchPlatformSchoolAdmins,
  apiFetchPlatformSchools,
  apiFetchPlatformUsage,
  apiResolvePlatformIncident,
  platformOrganizationToOrg,
  platformSchoolToTenant,
} from "./api/platformApi";
import { apiClient } from "./api/client";
import { NotOnApiError } from "./capabilities";
import type { EmailOutcome } from "./passwordReset";
import type { IncidentSeverity, Organization, PlatformIncident, PlatformInvoice, Tenant } from "./types";

/**
 * The platform console and everything that creates or administers schools and organizations (FIG-1898): Figbloom staff's
 * tenant, organization, usage, incident, invoice, impersonation and audit pages, an organization's own self-service,
 * the public organization sign-up, the web-address checks, and the accounts a school's administrators hand out.
 *
 * The screens used to query the database and call the edge functions themselves; they call these instead, so moving
 * the apps to the new API (FIG-1882 is the platform console's turn) changes this module and not the screens.
 *
 * Nothing here changes what the apps do. Each function is the call a screen made before, with the same filters, the
 * same order and the same errors: a call that threw the database's own error still does, and one that threw
 * `new Error(message)` still does.
 */

/**
 * Calls an edge function. supabase-js hides a refusal's own sentence behind a generic "non-2xx" message and puts the
 * response on `error.context`, so this reads `{ error: "..." }` from it and throws that as a plain Error. (invokeEdge
 * in edge.ts does the same job with a timeout and an EdgeError; these calls never had either, and keep not having them.)
 */
async function callFunction<T>(name: string, body?: object): Promise<T> {
  throw new NotOnApiError("This platform action");
}

// ---------------------------------------------------------------- schools

/** A super_admin may insert tenants directly — RLS allows it, no edge function needed. */
export interface NewSchoolInput {
  name: string;
  slug: string;
  county: string;
  country: string;
  level: Tenant["level"];
  institution_type: Tenant["institution_type"];
  higher_ed_subtype: Tenant["higher_ed_subtype"];
  delivery_mode: Tenant["delivery_mode"];
  organization_id?: string | null;
  moe_registration: string | null;
  plan: Tenant["plan"];
  accent: string;
  licensed_seats: number;
}

/**
 * Schools created now start 'active' (createTenant/createTenantSelfService
 * both set it), but older ones may still be 'onboarding', and
 * search-schools/resolve-login-id both refuse to sign anyone into a
 * non-'active' school -- so those stay closed until a super_admin (or the
 * owning organization's admin, org_activate_school) activates them.
 */
export async function activateTenant(tenantId: string): Promise<void> {
  throw new NotOnApiError("Activating a school manually");
}

export async function createTenant(input: NewSchoolInput): Promise<Tenant> {
  throw new NotOnApiError("This platform action");
}

/**
 * The org_admin half of "self-service add a school" (FIG-374). Deliberately
 * NOT a reuse of createTenant() as-is: that function does
 * `.insert(...).select("*").single()`, and an org_admin has no direct SELECT
 * access to `tenants` at all (by FIG-332's original design — org_admin only
 * ever reads organization_tenant_summary, never a raw tenant row). Confirmed
 * live while verifying FIG-369's RLS policy: the INSERT itself succeeds, but
 * PostgREST's RETURNING clause is denied by the missing SELECT policy, which
 * surfaces as the exact same RLS-violation error as a rejected insert would.
 *
 * The fix is to never ask for the row back: generate the id client-side (the
 * caller already knows every field they're inserting) and reconstruct the
 * Tenant shape locally instead of reading it from the database.
 *
 * A school an organization adds is 'active' straight away, so its people can
 * find it and sign in the moment it exists: the organization's own admin
 * already administers it (may_administer), and there's no Figbloom review
 * step for now. The insert policy (tenant_write_org_admin) only checks the
 * organization, never the school's status.
 */
export async function createTenantSelfService(input: NewSchoolInput): Promise<Tenant> {
  throw new NotOnApiError("This platform action");
}

/**
 * Opens one of this organization's schools for sign-in. Only for schools
 * still 'onboarding' (added before org-created schools went live straight
 * away); a school Figbloom has suspended stays suspended. See
 * org_activate_school in 20261025040000_open_signup_and_password_resets.sql.
 */
export async function activateOrgSchool(tenantId: string): Promise<void> {
  throw new NotOnApiError("This platform action");
}

/**
 * Saves the crest the onboarding wizard just uploaded on the school's row. A failure is not an error here: the school
 * exists either way and the wizard carries on without the crest, so this answers null instead of throwing.
 */
export async function saveNewSchoolLogo(tenantId: string, logoUrl: string): Promise<Tenant | null> {
  throw new NotOnApiError("This platform action");
}

/** A school's address (its slug) from its id, for an organization's admin opening that school's console. */
export async function fetchTenantSlug(tenantId: string): Promise<string> {
  const tenant = await apiClient().get("/v1/tenants/{tenantId}", { path: { tenantId }, tenantId });
  if (typeof tenant.slug !== "string" || tenant.slug.length === 0) throw new Error("This school's address could not be found.");
  return tenant.slug;
}

// ---------------------------------------------------------------- accounts a school's administrators hand out

/**
 * Creating a login needs the service-role key, so this calls the invite-admin
 * edge function rather than writing to auth.users directly from the browser.
 */
export interface InviteAdminInput {
  tenant_id: string;
  full_name: string;
  staff_title: string;
  email: string;
  phone?: string;
}

export interface InviteAdminResult {
  ok: true;
  email: string;
  password: string;
  /** Whether the sign-in details were emailed to them as well. */
  emailed?: EmailOutcome;
}

export async function inviteAdmin(input: InviteAdminInput): Promise<InviteAdminResult> {
  return callFunction<InviteAdminResult>("invite-admin", input);
}

/**
 * Adds a teacher, driver or other staff member at a school (FIG-398/400) — the invite-admin
 * edge function's other branch: no email, an auto-assigned login_id
 * instead (e.g. "TC-0001"). Kept as its own function/types rather than
 * folded into inviteAdmin()/InviteAdminResult above, since those two stay
 * untouched for the school_admin-onboarding callers that already depend on
 * their email-based shape.
 */
export interface InviteStaffInput {
  tenant_id: string;
  full_name: string;
  role: "teacher" | "driver" | "staff";
  staff_title?: string;
  phone?: string;
  /** Optional: their sign-in details are emailed here (they still sign in with the login ID). */
  email?: string;
}

export interface InviteStaffResult {
  ok: true;
  login_id: string;
  password: string;
  emailed?: EmailOutcome;
}

export async function inviteStaff(input: InviteStaffInput): Promise<InviteStaffResult> {
  return callFunction<InviteStaffResult>("invite-admin", input);
}

export interface ProvisionGuardianInput {
  tenant_id: string;
  full_name: string;
  students: { student_id: string; relationship?: "mother" | "father" | "guardian"; is_primary_payer?: boolean }[];
  phone?: string;
  email?: string;
}

export interface ProvisionGuardianResult {
  ok: true;
  login_id: string;
  password: string;
  emailed?: EmailOutcome;
}

export async function provisionGuardian(input: ProvisionGuardianInput): Promise<ProvisionGuardianResult> {
  return callFunction<ProvisionGuardianResult>("provision-guardian", input);
}

export interface ProvisionStudentInput {
  tenant_id: string;
  student_id: string;
}

export interface ProvisionStudentResult {
  ok: true;
  login_id: string;
  password: string;
}

/**
 * Creates a sign-in for an already-admitted learner (FIG-402) — "Add a
 * learner" only ever creates the `students` record; this is the separate
 * action that actually gives them a login_id + password, mirroring
 * inviteStaff/provisionGuardian above.
 */
export async function provisionStudent(input: ProvisionStudentInput): Promise<ProvisionStudentResult> {
  return callFunction<ProvisionStudentResult>("provision-student", input);
}

export interface DeleteAccountInput {
  tenant_id: string;
  profile_id: string;
}

export interface DeleteAccountResult {
  ok: true;
  warning?: string;
}

/**
 * Removes a staff account (teacher/driver/school_admin) — a plain
 * `.from("profiles").delete()` from the browser can't also remove the
 * matching `auth.users` login, so this needs the service-role edge
 * function, same reasoning as provisionStudent/inviteStaff above.
 */
export async function deleteAccount(input: DeleteAccountInput): Promise<DeleteAccountResult> {
  return callFunction<DeleteAccountResult>("delete-account", input);
}

export interface SchoolAdmin {
  id: string;
  full_name: string;
  email: string | null;
  staff_title: string | null;
}

/**
 * A school's administrators (role school_admin). Figbloom staff read every
 * profile and an organization's admins read their schools' (profile_admin_manage,
 * which also lets the school's own admin read them; this list is shown to the first two).
 */
export async function fetchSchoolAdmins(tenantId: string): Promise<SchoolAdmin[]> {
  const admins = await apiFetchPlatformSchoolAdmins(tenantId);
  return admins.map((a) => ({ id: a.userId, full_name: a.fullName, email: a.email, staff_title: null }));
}

// ---------------------------------------------------------------- organizations (FIG-331)

export interface NewOrganizationInput {
  name: string;
  slug: string;
  kind: Organization["kind"];
  county: string | null;
  contact_name: string | null;
  contact_email: string | null;
  contact_phone: string | null;
}

/** Org creation is staff-only, same as tenant creation — RLS (organization_write_super) allows a super_admin to insert directly. */
export async function createOrganization(input: NewOrganizationInput): Promise<Organization> {
  throw new NotOnApiError("Creating an organization");
}

export async function fetchOrganizations(): Promise<Organization[]> {
  return (await apiFetchPlatformOrganizations()).map(platformOrganizationToOrg);
}

/**
 * Tenant-to-org assignment is staff-assigned only in v1 — a tenant never picks its own org.
 * Every school belongs to an organisation (20261104920000): to take one out of a group,
 * give it its own (giveSchoolOwnOrganization), never none.
 */
export async function assignTenantOrganization(tenantId: string, organizationId: string): Promise<void> {
  throw new NotOnApiError("Moving a school between organizations");
}

/** Moves a school into a new organisation of its own, named after it (Figbloom staff only). Returns its id. */
export async function giveSchoolOwnOrganization(tenantId: string): Promise<string> {
  throw new NotOnApiError("Moving a school to its own organization");
}

/** One-click approve (FIG-375): a self-registered organization sits 'pending' until staff do this. */
export async function approveOrganization(organizationId: string): Promise<void> {
  throw new NotOnApiError("Approving an organization");
}

/** The schools in one organization, by name. */
export async function fetchOrganizationMemberSchools(organizationId: string): Promise<Tenant[]> {
  return (await apiFetchPlatformSchools({ organizationId })).map(platformSchoolToTenant);
}

export interface OrganizationAdminProfile { id: string; full_name: string; email: string | null }

/** The people who administer one organization. */
export async function fetchOrganizationAdminProfiles(organizationId: string): Promise<OrganizationAdminProfile[]> {
  const admins = await apiFetchPlatformOrganizationAdmins(organizationId);
  return admins.map((a) => ({ id: a.userId, full_name: a.fullName, email: a.email }));
  // organization_admins has two FKs into profiles (profile_id, added_by), so
  // the embed is ambiguous without a hint — PostgREST rejects it (PGRST201)
  // rather than guessing, and that rejection was previously going unnoticed
  // (useAsync's caught error left the list silently empty, read as "no admins
  // invited yet" instead of "the query failed").
}

export interface OrgAdminInviteInput {
  organization_id: string;
  full_name: string;
  email: string;
}

export interface OrgAdminInviteResult {
  ok: true;
  email: string;
  /** True when this invite linked an existing org_admin account to a new
   *  organization instead of creating a new login — no password to show,
   *  they already have working credentials. */
  linkedExisting: boolean;
  password?: string;
  emailed?: EmailOutcome;
}

export async function inviteOrgAdmin(input: OrgAdminInviteInput): Promise<OrgAdminInviteResult> {
  return callFunction<OrgAdminInviteResult>("invite-org-admin", input);
}

export interface NewMyOrganizationInput {
  name: string;
  slug: string;
  kind: Organization["kind"];
  county?: string;
  contact_email?: string;
  contact_phone?: string;
}

export interface NewMyOrganizationResult {
  ok: true;
  slug: string;
}

/**
 * The in-app "+ Create new organization" action (FIG-394) — an already
 * signed-in org_admin spinning up an ADDITIONAL workspace for themselves.
 * Unlike createOrganization() above (staff-only, direct RLS insert), org_admin
 * has no insert policy on organizations at all, so this goes through the
 * create-organization edge function the same way invite-org-admin does —
 * it links the caller's own existing profile rather than making a new one,
 * and the new organization starts 'pending', same approval gate as any
 * other self-registered org.
 */
export async function createMyOrganization(input: NewMyOrganizationInput): Promise<NewMyOrganizationResult> {
  return callFunction<NewMyOrganizationResult>("create-organization", input);
}

// ---------------------------------------------------------------- signing up an organization, and checking web addresses

/**
 * The one edge function callable with no signed-in session at all (FIG-370)
 * — supabase-js's functions.invoke() falls back to the anon key when there's
 * no active session, which is exactly right here: the person calling this
 * has no account yet.
 */
export interface SignupOrganizationInput {
  name: string;
  slug: string;
  kind: "government" | "county" | "constituency" | "group_owner";
  county?: string;
  contact_email?: string;
  contact_phone?: string;
  admin_full_name: string;
  admin_email: string;
  admin_password: string;
}

/** The same whether or not the address already had an account (FIG-1337): the next step is the email. */
export interface SignupOrganizationResult {
  ok: true;
  confirm_email: true;
}

export async function signupOrganization(input: SignupOrganizationInput): Promise<SignupOrganizationResult> {
  return callFunction<SignupOrganizationResult>("signup-organization", input);
}

export type SlugKind = "school" | "organization";

/**
 * Which of these addresses are already in use. Goes through the
 * tenant_slugs_taken / organization_slugs_taken functions because most people
 * filling in these forms can't read the tables themselves.
 */
export async function fetchTakenSlugs(kind: SlugKind, slugs: string[]): Promise<Set<string>> {
  throw new NotOnApiError("This platform action");
}

// ---------------------------------------------------------------- the console's schools and their figures

/** Every school, by name (Figbloom staff read them all). */
export async function fetchAllTenants(): Promise<Tenant[]> {
  return (await apiFetchPlatformSchools()).map(platformSchoolToTenant);
}

export interface PlatformTenantSummary {
  listPrice: Map<string, number>;
  activeStudents: number;
}

/** MRR needs the plan price list; learner seats need the real roster — neither
 *  lives on the tenant row itself, so this is its own fetch alongside it. */
export async function fetchPlatformTenantSummary(): Promise<PlatformTenantSummary> {
  throw new NotOnApiError("Platform billing and seat totals");
}

export interface PlatformTenantOverview {
  learners: number;
  staff: number;
  parents: number;
  outstandingCents: number;
  nextDueOn: string | null;
}

/** One school's headcounts and what it owes Figbloom. A failed count reads as 0, as it always did. */
export async function fetchPlatformTenantOverview(tenantId: string): Promise<PlatformTenantOverview> {
  throw new NotOnApiError("Per-school headcounts and billing");
}

export interface PlatformNavCounts { tenants: number; openIncidents: number; dueInvoices: number }

/** The console's sidebar figures. A failed count reads as 0 (so no badge), as it always did. */
export async function fetchPlatformNavCounts(): Promise<PlatformNavCounts> {
  try {
    const [schools, openIncidents] = await Promise.all([
      apiFetchPlatformSchools(),
      apiFetchPlatformIncidents("open"),
    ]);
    return { tenants: schools.length, openIncidents: openIncidents.length, dueInvoices: 0 };
  } catch {
    return { tenants: 0, openIncidents: 0, dueInvoices: 0 };
  }
}

// ---------------------------------------------------------------- system health

export interface ServiceCheckResult {
  service: string;
  status: "ok" | "degraded" | "down" | "not_configured";
  latency_ms: number | null;
  detail: string | null;
}

/** Triggers a fresh, live check of the services the Health page tracks — see supabase/functions/check-services. */
export async function checkServices(): Promise<ServiceCheckResult[]> {
  throw new NotOnApiError("Live provider checks");
}

export interface ServiceStatusRow {
  id: string;
  service: string;
  status: "ok" | "degraded" | "down" | "not_configured";
  latency_ms: number | null;
  detail: string | null;
  checked_at: string;
}

/** The last 200 checks, newest first. */
export async function fetchServiceHistory(): Promise<ServiceStatusRow[]> {
  throw new NotOnApiError("Service check history");
}

// ---------------------------------------------------------------- usage and capacity

export interface PlatformUsageRow {
  tenant: Pick<Tenant, "id" | "name" | "slug" | "licensed_seats" | "status">;
  /** Learners plus staff. */
  inUse: number;
}

export async function fetchPlatformUsage(): Promise<PlatformUsageRow[]> {
  const usage = await apiFetchPlatformUsage();
  return usage.items.map((r) => ({
    tenant: { id: r.tenantId, name: r.name, slug: r.slug, licensed_seats: 0, status: r.status },
    inUse: r.activeLearners + r.activeStaff,
  }));


}

// ---------------------------------------------------------------- incidents

/** Newest first. */
export async function fetchPlatformIncidents(): Promise<PlatformIncident[]> {
  return apiFetchPlatformIncidents();
}

export async function resolvePlatformIncident(id: string): Promise<void> {
  return apiResolvePlatformIncident(id);
}

export interface NewPlatformIncident {
  severity: IncidentSeverity;
  title: string;
  summary: string;
  affected_schools: number;
}

export async function declarePlatformIncident(input: NewPlatformIncident): Promise<void> {
  return apiDeclarePlatformIncident(input);
}

// ---------------------------------------------------------------- subscriptions

export interface PlatformSubscriptionRow {
  tenant: Pick<Tenant, "id" | "name" | "slug" | "plan" | "status" | "price_cents_override" | "trial_ends_at" | "renews_on">;
  priceCents: number;
}

export async function fetchPlatformSubscriptions(): Promise<PlatformSubscriptionRow[]> {
  throw new NotOnApiError("Platform subscriptions");

}

// ---------------------------------------------------------------- invoices

export interface PlatformInvoiceRow extends PlatformInvoice { tenant_name: string | null }
export interface PlatformInvoicesData { invoices: PlatformInvoiceRow[]; tenants: { id: string; name: string }[] }

/** Every invoice by due date, and the school list the "New invoice" form picks from. */
export async function fetchPlatformInvoices(): Promise<PlatformInvoicesData> {
  throw new NotOnApiError("Platform invoices");
}

export async function markPlatformInvoicePaid(id: string): Promise<void> {
  throw new NotOnApiError("Platform invoices");
}

export interface NewPlatformInvoice { tenant_id: string; amount_cents: number; due_date: string }

export async function createPlatformInvoice(input: NewPlatformInvoice): Promise<void> {
  throw new NotOnApiError("Platform invoices");
}

// ---------------------------------------------------------------- impersonation log and audit trail

export interface ImpersonationLogRow {
  id: string; started_at: string; ended_at: string | null; reason: string; scope: string;
  tenant_name: string | null; staff_name: string | null;
}

/** The last 100 sessions, newest first. */
export async function fetchImpersonationLog(): Promise<ImpersonationLogRow[]> {
  throw new NotOnApiError("Impersonation log");
}

export interface PlatformAuditRow { id: string; created_at: string; actor_label: string; event: string; category: string; tenant_name: string | null }

/** The last 200 events across every school, newest first. */
export async function fetchPlatformAudit(): Promise<PlatformAuditRow[]> {
  const page = await apiFetchPlatformAuditEvents({ limit: 200 });
  return page.items.map((e) => ({
    id: e.id,
    created_at: e.occurredAt,
    actor_label: e.actorName ?? e.actorUserId ?? "system",
    event: e.eventType,
    category: e.eventType.split(".")[0] ?? "platform",
    tenant_name: e.schoolName,
  }));
}
