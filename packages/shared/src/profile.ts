import { apiFetchMyAccountSummary, apiFetchMyProfile, apiUpdateMyProfile } from "./api/accountApi";
import { NotOnApiError } from "./capabilities";

/**
 * "Edit my own name/phone/photo" — the one thing every role's Account
 * screen needs, web or mobile. login_id/email/role stay read-only callers'
 * side; this only ever touches full_name/phone/alt_phone/avatar_url.
 */
export interface MyProfile {
  full_name: string;
  phone: string | null;
  /** A second number; parents set it (20261027040000). */
  alt_phone: string | null;
  avatar_url: string | null;
  login_id: string | null;
  email: string | null;
}

export async function fetchMyProfile(id: string): Promise<MyProfile> {
  return apiFetchMyProfile();
}

/** What the phone's Account screens show about the signed-in person: their name, phone and the name of their school. */
export interface MyAccountSummary {
  fullName: string;
  phone: string | null;
  /** Null for someone with no school, and when the school's name could not be read (that is not an error). */
  tenantName: string | null;
}

/**
 * The profile row of `userId` (the signed-in person) and, if it names a school, the school's name. Throws the service's
 * message when the profile cannot be read, and "No profile found for this account." when there is none; a school name that
 * cannot be read is left null, as the screens always did.
 */
export async function fetchMyAccountSummary(userId: string): Promise<MyAccountSummary> {
  return apiFetchMyAccountSummary();
}

/** full_name is optional: a driver's name is the school's to change, not theirs
 *  (guard_profile_self_edit, 20261007010000_profile_self_edit.sql). */
export async function updateMyProfile(id: string, fields: { full_name?: string; phone: string | null; alt_phone?: string | null }): Promise<void> {
  return apiUpdateMyProfile(fields);
}

/**
 * Replace an admin-issued password with one of the person's own, and clear
 * the "choose your own password" prompt that came with it.
 */
export async function setMyPassword(_id: string, _password: string): Promise<void> {
  // On the API a new password needs the current one: screens call apiChangePassword (authApi.ts) instead.
  throw new NotOnApiError("Setting a password without the current one");
}

export async function updateMyAvatarUrl(id: string, avatarUrl: string): Promise<void> {
  return apiUpdateMyProfile({ avatar_object_id: avatarUrl || null });
}
