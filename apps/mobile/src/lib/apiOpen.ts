import {
  apiSetActiveSchool, consolesFor, fetchMyAdminAreas, fetchMyOrganizations, fetchPhoneProfile, fetchPhoneSchool, isApiError, sessionSchoolSuspended,
  type AdminArea, type PhoneSchool, type ProfileRead,
} from "@figbloom/shared";
import type { OrgSession, PlatformSession } from "./outsideSession";
import { readSavedSession, type AppSession } from "./savedSession";
import type { StaffSession } from "./staffSession";

/**
 * Opening the phone on an API build (FIG-1907, M3 wave 2): the part of App.tsx's `readProfile` that reads who the person is and what
 * they hold. The Supabase build keeps its own body there; this is the same decision made from what the API answers, which differs
 * in three ways:
 *
 *  - Every call is a 401 when the login is no longer good. The shared client has already forgotten the session and told the app
 *    (apiSessionEnd.ts), so the answer is "signed out", not "cannot reach the server" (which would open the saved copy).
 *  - While the school-issued password is still in use (`must_change_password`) the server refuses every call but the sign-in ones,
 *    so nothing about the school can be read. The person is opened on "choose a password", with what is not known left at its
 *    default, and App reads again once the password is chosen.
 *  - The school and the person's role in it have to be made active for the calls the screens make afterwards (apiSetActiveSchool),
 *    which the Supabase build never needed.
 */

export type OpenedSession = AppSession | StaffSession | OrgSession | PlatformSession;

/** What only a fresh read of the profile knows, which App uses to ask for a password of the person's own. */
export interface OpenedExtra { fullName: string; loginId: string | null; mustChoose: boolean }

/** `why` is set when the person is to be signed out with a notice on the sign-in screen. */
export interface ApiOpenRead {
  read: ProfileRead<OpenedSession, OpenedExtra>;
  why?: "suspended" | "unsupported";
}

const DEFAULT_ACCENT = "#7A1F2B";
const DEFAULT_COUNTRY = "KE";
const DEFAULT_TIMEZONE = "Africa/Nairobi";

const unauthorized = (err: unknown): boolean => isApiError(err) && err.code === "unauthorized";

/**
 * Reads the signed-in person's profile and school from the API and builds the session the phone opens with. Never throws:
 * a 401 is `signed-out`, any other failed read is `no-signal` (the phone opens from what it saved).
 */
export async function readApiProfile(userId: string): Promise<ApiOpenRead> {
  try {
    return await read(userId);
  } catch (err) {
    return { read: unauthorized(err) ? "signed-out" : "no-signal" };
  }
}

const unsupported = (): ApiOpenRead => ({ read: "unsupported", why: "unsupported" });

async function read(userId: string): Promise<ApiOpenRead> {
  const profile = await fetchPhoneProfile(userId);
  // No profile row (no school, no organization) or a role this app does not know: refused, and the sign-in screen says why.
  if (!profile) return unsupported();

  const { role, tenant_id: tenantId } = profile;
  const extra: OpenedExtra = { fullName: profile.full_name, loginId: profile.login_id, mustChoose: profile.must_change_password };
  // The server refuses everything else until the password is replaced (see the note above): read nothing, open on "choose a password".
  const gated = profile.must_change_password;

  // An organization administrator and a platform administrator belong to no school: nothing to make active, no school to be suspended.
  if (role === "org_admin" || role === "super_admin") {
    apiSetActiveSchool(null, null);
    if (role === "super_admin") return { read: { session: { role: "super_admin", accent: DEFAULT_ACCENT, profileId: userId, fullName: profile.full_name }, extra } };
    const organizations = gated ? [] : (await fetchMyOrganizations(userId)).map((o) => ({ id: o.id, name: o.name, slug: o.slug, status: o.status }));
    // No organization to open (never for a gated person: their list is read once the password is chosen).
    if (!gated && organizations.length === 0) return unsupported();
    return { read: { session: { role: "org_admin", accent: DEFAULT_ACCENT, profileId: userId, fullName: profile.full_name, organizations }, extra } };
  }

  // A school person: their school is theirs for every call that follows.
  if (!tenantId) return unsupported();
  apiSetActiveSchool(tenantId, role);

  let tenant: PhoneSchool | null = null;
  if (!gated) tenant = await fetchPhoneSchool(tenantId, role);
  const accent = tenant?.accent ?? DEFAULT_ACCENT;
  const country = tenant?.country ?? DEFAULT_COUNTRY;
  // The school cannot be read: if that is because it was suspended, this phone is signed out and sign-in says so.
  if (await sessionSchoolSuspended(profile, !!tenant)) return { read: "unsupported", why: "suspended" };

  if (role === "teacher" || role === "school_admin" || role === "staff") {
    // A teacher's or other staff member's admin areas. A school admin has all of it by role. A failed lookup leaves a teacher with
    // their own console only, never more; other staff have nothing else to open, so it is "cannot reach", not "no". A 401 ends all.
    let adminAreas: AdminArea[] = [];
    if (role !== "school_admin" && !gated) {
      try { adminAreas = await fetchMyAdminAreas(tenantId); } catch (err) {
        if (unauthorized(err)) throw err;
        if (role === "staff") return { read: "no-signal" };
      }
    }
    if (consolesFor({ role, adminAreas }).length === 0) return unsupported();
    // The staff screens name the school; a gated person's are filled in by the read after the password is chosen.
    if (!gated && (!tenant?.name || !tenant.slug)) return { read: "no-signal" };
    const session: StaffSession = {
      role, accent, profileId: userId, tenantId, fullName: profile.full_name, country, adminAreas,
      school: { name: tenant?.name ?? "", slug: tenant?.slug ?? "" }, title: profile.staff_title ?? null,
      timezone: tenant?.timezone || DEFAULT_TIMEZONE,
    };
    return { read: { session, extra } };
  }
  if (role === "driver") return { read: { session: { role: "driver", accent, profileId: userId, tenantId, fullName: profile.full_name }, extra } };
  if (role === "parent" || role === "student") return { read: { session: { role, accent, profileId: userId, country, tenantId }, extra } };
  return unsupported();
}

/**
 * The identity saved last time (savedSession.ts), for opening with no signal. On an API build the school and role it names are made
 * active too, so the reads the screens make once the signal is back go to the right school.
 */
export async function readSavedForApi(userId: string): Promise<AppSession | null> {
  const saved = await readSavedSession(userId);
  if (saved) apiSetActiveSchool(saved.tenantId, saved.role);
  return saved;
}
