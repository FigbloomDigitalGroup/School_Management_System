import { apiFetchMyOrganizations, apiFetchMyOrgAuditLog, apiFetchOrgAdmins, apiFetchOrgSchools } from "./api/orgApi";
import { NotOnApiError } from "./capabilities";
import type { Organization, OrganizationAccessLog, OrganizationTenantSummary } from "./types";

/**
 * Data access for the org-admin read-only aggregation layer (FIG-332). The
 * org-admin console (FIG-333) is the only consumer of these — an org_admin
 * has zero RLS access to students/marks/attendance/fee_invoices/payments
 * directly, only to organization_tenant_summary (trigger-maintained, never
 * a live view — see that migration's header).
 */

/**
 * Every organization a profile administers — a profile can belong to more
 * than one (organization_admins only unique-constrains profile+org, not
 * profile alone), the way SignIn.tsx's workspace picker needs when there's
 * more than one to choose from.
 */
export async function fetchMyOrganizations(profileId: string): Promise<Organization[]> {
  // The signed-in person's own organisations; there is no asking about someone else's.
  return apiFetchMyOrganizations();
}

export interface OrgAdminSummary {
  id: string;
  full_name: string;
  email: string | null;
  /** The new API says which row is the signed-in person (S11). */
  is_you?: boolean;
}

/**
 * Every admin of one organization, including the caller's own co-admins —
 * needs the organization_admins_read_own RLS policy to grant "any org I
 * administer", not just "my own row" (FIG-390's migration), otherwise this
 * silently returns only the caller themselves.
 */
export async function fetchOrgAdminsForOwnOrg(organizationId: string): Promise<OrgAdminSummary[]> {
  return apiFetchOrgAdmins(organizationId);
  // organization_admins has two FKs into profiles (profile_id, added_by), so
  // the embed is ambiguous without a hint — PostgREST rejects it (PGRST201)
  // rather than guessing.
}

/** Name, address and status only (the figures are 0 and hidden, see orgCapabilities). */
export async function fetchOrganizationTenantSummaries(organizationId: string): Promise<OrganizationTenantSummary[]> {
  return apiFetchOrgSchools(organizationId);
}

/**
 * Every school across every organization a profile administers, combined —
 * same organization_tenant_summary table as fetchOrganizationTenantSummaries,
 * just without the organization_id filter. RLS's my_organization_tenant_ids()
 * already unions across every org membership, so this is otherwise identical.
 */
export async function fetchAllMyOrganizationTenantSummaries(): Promise<OrganizationTenantSummary[]> {
  return apiFetchOrgSchools();
}

/** Every /org/* page view logs itself — the same trust-but-verify pattern impersonation_sessions already gives Figbloom staff, extended to an owning organization. */
export async function logOrganizationAccess(_organizationId: string, _profileId: string, _action: string, _tenantId: string | null = null): Promise<void> {
  // The API records what a person does, not which pages they open (orgCapabilities().pageViewLog).
  throw new NotOnApiError("Logging each page view");
}

/** An org-admin's own view of their access history: their own recorded actions in the organisation (S11). */
export async function fetchOrganizationAccessLog(organizationId: string): Promise<OrganizationAccessLog[]> {
  return apiFetchMyOrgAuditLog(organizationId);
}
