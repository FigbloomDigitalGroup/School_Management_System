import { adminAccessFor, mayOpenAdminPage } from "@figbloom/shared";
import { useTenantSession } from "../../lib/sessionContext";

/** The School reports page with its "All reports" list open: where a report page's back link goes. */
export const ALL_REPORTS_VIEW = "all";

export function allReportsPath(slug: string): string {
  return `/s/${slug}/admin/reports?view=${ALL_REPORTS_VIEW}`;
}

/**
 * The "← All reports" link above a report's title (PageHead `back`), or nothing for someone who cannot open School reports. A bursar who holds
 * only the Fees area can open Fee balances but not School reports (it needs full access), and a link that only bounces them home would mislead.
 */
export function useReportsBack(): { to: string; label: string } | undefined {
  const { profile, tenant, adminAreas, actingForTenant, delegatedOrgConsole } = useTenantSession();
  const access = adminAccessFor(profile.role, adminAreas, actingForTenant, delegatedOrgConsole);
  return mayOpenAdminPage(access, "admin/reports") ? { to: allReportsPath(tenant.slug), label: "All reports" } : undefined;
}
