import { apiLoginWithEmail, apiLogout, apiMe, type ApiLoginClient } from "./api/authApi";
import { apiClient } from "./api/client";
import { apiLoadMyWorkspaces, apiLoadOrgSession } from "./api/orgApi";
import { apiOnSessionChange } from "./api/sessionEvents";
import { apiPhoneProfile, apiPhoneSchool } from "./api/phoneOpenApi";
import { apiHomeDestination, apiLoadSchoolSession, apiSignInProfile, forgetApiSchools } from "./api/sessionApi";
import { type AdminArea } from "./adminAreas";
import { type WhoIsSignedIn } from "./openSession";
import type { Organization, OrganizationTenantSummary, Profile, Role, Tenant } from "./types";

/**
 * The login, in one place (FIG-1896). The web's screens and hooks used to call Supabase Auth themselves; they call
 * these instead, so moving the apps to the new API (FIG-1890) changes this module and not the screens.
 *
 * Nothing here changes what the apps do: each function is the call a screen made before, with the same answers.
 *
 * On an API build (FIG-1890: `onApi()`) the same functions answer from apps/api instead. A function the API cannot answer
 * yet says so by throwing (never by returning something made up), and its screen is not reachable on an API build
 * (capabilities.ts).
 */

// ---------------------------------------------------------------- the login itself

function isUnauthorized(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "unauthorized";
}

/** Who is signed in, checked with the server (an ended login answers null). */
export async function currentUserId(): Promise<string | null> {
  if (!apiClient().session()) return null;
  try { return (await apiMe()).user.id; } catch (err) { if (isUnauthorized(err)) return null; throw err; }
}

/**
 * Who is signed in, checked with the server, for a screen that cannot go on without it. Unlike currentUserId, a refusal
 * from the login service is thrown with its own message, and nobody being signed in is thrown too.
 */
export async function requireMyUserId(): Promise<string> {
  const id = await currentUserId();
  if (!id) throw new Error("You are not signed in.");
  return id;
}

/** Who the login kept in this browser belongs to, without asking the server. Null when there is none. */
export async function storedSessionUserId(): Promise<string | null> {
  const kept = apiClient().session();
  return kept ? (kept.userId ?? currentUserId()) : null;
}

/** The kept login's access token, for requests that send it themselves (resumable uploads). Null when signed out. */
export async function currentAccessToken(): Promise<string | null> {
  return apiClient().session()?.token ?? null;
}

/** Whether this browser holds a login right now. Opening a password-reset link signs the person in. */
export async function hasSession(): Promise<boolean> {
  return apiClient().session() !== null;
}

/** What changed about the login. */
export type SessionEvent = "initial" | "signed-in" | "signed-out" | "refreshed" | "updated" | "password-recovery" | "other";

const EVENTS: Record<string, SessionEvent> = {
  INITIAL_SESSION: "initial",
  SIGNED_IN: "signed-in",
  SIGNED_OUT: "signed-out",
  TOKEN_REFRESHED: "refreshed",
  USER_UPDATED: "updated",
  PASSWORD_RECOVERY: "password-recovery",
};

/** The login library's own event names, in this module's words. Anything else is "other". */
export function sessionEventOf(event: string): SessionEvent {
  return EVENTS[event] ?? "other";
}

export interface SessionChange {
  event: SessionEvent;
  /** Who is signed in after the change; null when nobody is. */
  userId: string | null;
}

/**
 * Calls `listener` whenever the login changes in this browser: signed in or out, the token renewed, the password
 * changed, a password-reset link opened. Supabase also reports the login as it stands when listening starts
 * ("initial"). Returns the function that stops listening.
 */
export function onSessionChange(listener: (change: SessionChange) => void): () => void {
  return apiOnSessionChange(listener);
}

/**
 * Signs in with an email (or the email a login ID resolved to) and a password, and returns the person's id. When the
 * login service refuses, its answer is thrown as it is, so the caller can tell a suspended account (isBannedAuthError)
 * from a wrong password.
 */
export async function signInWithEmail(email: string, password: string, client?: ApiLoginClient): Promise<string | null> {
  return (await apiLoginWithEmail(email, password, client)).user.id;
}

/**
 * Ends the login in this browser only: the person's other devices stay signed in (FIG-1340; supabase-js signs out
 * everywhere unless told otherwise). The answer is not checked, as before: the screen goes to sign-in either way.
 */
export async function signOutHere(): Promise<void> {
  await signOutThisDevice();
}

/**
 * The same sign-out as signOutHere, but it says how the login service answered, for the phone: with no signal the service
 * answers with an error and keeps the login, and the phone then deletes the stored login by hand (endLoginEvenOffline).
 * On the API the login is always forgotten here, so the answer is never an error.
 */
export async function signOutThisDevice(): Promise<{ error: unknown }> {
  await apiLogout(); forgetApiSchools(); return { error: null };
}

/** Emails a link for choosing a new password; the link opens `redirectTo`. Throws when the service refuses. */
export async function sendPasswordResetEmail(email: string, redirectTo: string): Promise<void> {
  throw new Error("Password reset by email is not on the new system yet (no email provider is set up).");
}

/** Changes the signed-in person's password. Throws the service's answer when it refuses (too short, too weak). */
export async function changeMyPassword(password: string): Promise<void> {
  // The API asks for the current password too (apiChangePassword): a screen on an API build calls that instead.
  throw new Error("Changing the password on the new system needs the current password: use apiChangePassword.");
}

// ---------------------------------------------------------------- who the signed-in person is

/** What a school's console knows about the signed-in person there (the web's useSession). */
export interface SchoolSessionSnapshot {
  profile: Profile | null;
  /** The school at that address, if this person may see it: row-level security answers, not the app. */
  tenant: Tenant | null;
  /** An org_admin inside a school of one of their organizations (their own profile has no school). */
  actingForTenant: boolean;
  /** The organization that gives that access, while actingForTenant. */
  actingOrganization: { id: string; name: string; slug: string } | null;
  /** On the API build, an org administrator has only the explicitly delegated area permissions. */
  delegatedOrgConsole: boolean;
  /** Current API delegation set, used to prevent client caches crossing a permission change. */
  delegatedPermissions: string[];
  /** A teacher's or other staff member's admin areas; empty for everyone else. */
  adminAreas: AdminArea[];
  /** The person's own school is suspended, so the console shows that instead of bouncing to sign-in. */
  schoolSuspended: boolean;
}

/**
 * Reads who is signed in and, for a school's address (`slug`), that school and the person's place in it. Null when
 * nobody is signed in. With `slug` null (outside any school) no school is read.
 */
export async function loadSchoolSession(slug: string | null): Promise<SchoolSessionSnapshot | null> {
  return apiLoadSchoolSession(slug);



  // An org_admin's own tenant_id is always null, so a school read here is one they reach through their organization
  // (organization_read_own already refused it otherwise).

  // A failed lookup leaves them with their own console only, never more.

  // Only asked inside a school's routes, and only when that school couldn't be read.

}

/** What the org-admin console knows about the signed-in person (the web's useOrgSession). */
export interface OrgSessionSnapshot {
  profile: Profile | null;
  /** The organization at that address. Only one the person administers is readable, so this is the access check. */
  organization: Organization | null;
}

/** Reads who is signed in and the organization at `orgSlug`. Null when nobody is signed in. */
export async function loadOrgSession(orgSlug: string | null): Promise<OrgSessionSnapshot | null> {
  // On the API the organisation is found among the person's own (GET /v1/org/organizations, S11).
  return apiLoadOrgSession(orgSlug);


}

/** An org_admin's workspaces: their name, the organizations they run, and every school in them. */
export interface MyWorkspaces {
  name: string;
  orgs: Organization[];
  schools: OrganizationTenantSummary[];
}

/** The workspace picker's data. Null when nobody is signed in or the person is not an org_admin. */
export async function loadMyWorkspaces(): Promise<MyWorkspaces | null> {
  return apiLoadMyWorkspaces();


}

// ---------------------------------------------------------------- where to go after signing in

/** The signed-in person's role and school, read straight after signing in. */
export interface SignInProfile {
  role: Role;
  tenant_id: string | null;
}

/** Null when the account has no profile yet (not fully set up). */
export async function fetchSignInProfile(userId: string): Promise<SignInProfile | null> {
  return apiSignInProfile();
}

// ---------------------------------------------------------------- opening the phone app (FIG-1487, FIG-1904)

/**
 * Who is signed in, for the phone as it opens: like currentUserId, but it tells "the server cannot be reached" (no signal,
 * where the phone opens from what it saved) apart from "nobody is signed in" (the sign-in screen). Only the login
 * service's own answer means signed out; openSession (openSession.ts) decides what to do with each.
 */
export async function askWhoIsSignedIn(): Promise<WhoIsSignedIn> {
  if (!apiClient().session()) return "signed-out";
  try { return { id: (await apiMe()).user.id }; } catch (err) { return isUnauthorized(err) ? "signed-out" : "no-signal"; }
}

/** What the phone's opening reads about the signed-in person from their profile row. */
export interface PhoneProfile {
  role: Role;
  tenant_id: string | null;
  full_name: string;
  login_id: string | null;
  /** The school-issued password is still in use, so the phone asks for one of their own first. */
  must_change_password: boolean;
  staff_title: string | null;
}

/**
 * The profile the phone opens from. Null when the account has no profile row. Throws the service's message when the read
 * fails, which the phone treats as "cannot reach the server", never as signed out.
 *
 * On the API (FIG-1907) it is the signed-in session's own answer (`GET /v1/auth/me`), so `userId` is not used; a 401 is thrown as the
 * client's `unauthorized` error, which the phone's open path (lib/apiOpen.ts) reads as signed out. `staff_title` is null there.
 */
export async function fetchPhoneProfile(userId: string): Promise<PhoneProfile | null> {
  return apiPhoneProfile();
}

/** The school's own look and place, which the phone applies as it opens. Any field can be null. */
export interface PhoneSchool {
  accent: string | null;
  country: string | null;
  name: string | null;
  slug: string | null;
  timezone: string | null;
}

/**
 * The school row of `tenantId`. Null when it cannot be read, for any reason (the phone then asks whether the school was
 * suspended, which hides its row, and otherwise carries on with the defaults), so this never throws on a failed read.
 *
 * On the API (FIG-1907) a refusal or a missing school is null, but a read that failed for another reason (no signal, a server
 * fault, a 401) is thrown, so the open path can tell it from a hidden school. `role` (the person's role in that school) says whether
 * they may read the school's profile, which holds its colour and country; the Supabase path ignores it.
 */
export async function fetchPhoneSchool(tenantId: string, role?: string): Promise<PhoneSchool | null> {
  return apiPhoneSchool(tenantId, role);
}

/** Where a signed-in person's console is. */
export interface HomeDestination {
  /** Their school's slug, or an org_admin's organization's. Null when it cannot be read, and for a super_admin. */
  slug: string | null;
  institutionType?: Tenant["institution_type"];
  /** An org_admin who runs more than one organization chooses one on the workspace picker. */
  pickOrganization: boolean;
}

/**
 * Finds the console a person belongs in: by their real school, not one assumed in the app (every school onboarded
 * after the first needs this to reach its console). An org_admin has no school: organization_admins says which
 * organizations they run. They can run several (only profile+organization is unique), so one goes straight there and
 * several go to the picker.
 */
export async function fetchHomeDestination(userId: string, profile: SignInProfile): Promise<HomeDestination> {
  if (profile.tenant_id) return { ...(await apiHomeDestination(profile.tenant_id, profile.role)), pickOrganization: false };
  return { slug: null, pickOrganization: false };
}
