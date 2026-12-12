import { sortAreas, type AdminArea } from "../adminAreas";
import type { PhoneProfile, PhoneSchool } from "../session";
import { apiMe } from "./authApi";
import { apiClient, setApiActiveTenant } from "./client";
import { setApiActiveRole } from "./ownLearner";
import { adminAreasFromPermissions, isRole, mayReadSchoolProfile, permissionCodes, profileFromApi, roleOutsideSchools, schoolProfile, tenantFromApi, tenantRecord, viewOfMe } from "./sessionApi";

/**
 * What the phone reads as it opens, on an API build (FIG-1907, M3 wave 2): the API side of `fetchPhoneProfile`, `fetchPhoneSchool`,
 * `fetchMyAdminAreas` and the suspended-school check. They are built on the web's own session reads (sessionApi.ts), so the two
 * apps shape the API's answers the same way, and a field the API does not return keeps the plain default the web uses.
 */

/**
 * The profile the phone opens from, read with `GET /v1/auth/me`. Null when the account has no usable place: no school and not an
 * organization or platform administrator, or a role this app does not know (the same answer `apiSignInProfile` gives).
 *
 * `staff_title` is null: the API's `me` has none (it is on the person's staff record, which the open path does not read).
 * A person with more than one school opens in the first, as the web's sign-in does.
 */
export async function apiPhoneProfile(): Promise<PhoneProfile | null> {
  const me = viewOfMe(await apiMe());
  const outside = roleOutsideSchools(me);
  const membership = outside ? null : me.memberships[0] ?? null;
  const role = outside ?? (membership && isRole(membership.role) ? membership.role : null);
  if (!role) return null;
  const p = profileFromApi(me, membership, role);
  return { role: p.role, tenant_id: p.tenant_id, full_name: p.full_name, login_id: p.login_id, must_change_password: p.must_change_password, staff_title: p.staff_title };
}

/**
 * The school's look and place for the phone. Null when the person may not read it (a refusal, or no such school): the phone then asks
 * whether the school is suspended. Any other failure (no signal, a timeout, a server fault, a 401) is thrown, so the open path can
 * tell "cannot reach the server" and "signed out" from "this school is hidden".
 *
 * Only a school administrator may read the school's profile, which is where the colour and country are; everyone else gets the
 * web's plain defaults for them (the API's school record has neither).
 */
export async function apiPhoneSchool(tenantId: string, role?: string): Promise<PhoneSchool | null> {
  const record = await tenantRecord(tenantId);
  if (!record) return null;
  const profile = role && mayReadSchoolProfile(role) ? await schoolProfile(tenantId) : null;
  const t = tenantFromApi(record, profile);
  return { accent: t.accent, country: t.country, name: t.name || null, slug: t.slug || null, timezone: t.timezone ?? null };
}

/**
 * The admin areas the signed-in person holds in their school (the `area.*` permission codes of `GET /v1/rbac/permissions`), in the
 * order of ADMIN_AREAS. `tenantId` is the school; without it, the school the app has made active.
 */
export async function apiMyAdminAreas(tenantId?: string): Promise<AdminArea[]> {
  const id = tenantId ?? apiClient().activeTenant();
  if (!id) throw new Error("No active school selected.");
  return sortAreas(adminAreasFromPermissions(await permissionCodes(id)));
}

/**
 * Whether the signed-in person's school is suspended, from their membership in `GET /v1/auth/me` (the API says so there, and
 * refuses every other call for a suspended school). A failed check answers false, as the Supabase one does: the app carries on as
 * it would have, and a suspension is never invented.
 */
export async function apiMySchoolSuspended(): Promise<boolean> {
  try {
    return viewOfMe(await apiMe()).memberships[0]?.tenantStatus === "suspended";
  } catch {
    return false;
  }
}

/**
 * Makes `tenantId` the school every call is for, and `role` the person's role in it, until sign-out (`forgetApiSchools`). The web's
 * school session does this as it finds the person's membership; the phone has no such address, so its open path does it once it
 * knows the person (and when it opens from the saved identity), because the shared reads take the school from here. Null for
 * someone who belongs to no school (an organization or platform administrator).
 */
export function apiSetActiveSchool(tenantId: string | null, role: string | null): void {
  setApiActiveTenant(tenantId);
  setApiActiveRole(role);
}
