import { apiFetchMyProfile } from "./api/accountApi";
import { onApi } from "./backend";
import { NotOnApiError } from "./capabilities";
import { supabase } from "./supabase";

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
  if (onApi()) return apiFetchMyProfile();
  const { data, error } = await supabase()
    .from("profiles").select("full_name, phone, alt_phone, avatar_url, login_id, email").eq("id", id)
    .single<MyProfile>();
  if (error) throw new Error(error.message);
  return data;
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
  // The API's own profile has no phone and no school name (apiFetchMyProfile): nothing to answer this with yet.
  if (onApi()) throw new NotOnApiError("Your account details");
  const { data: p, error: pErr } = await supabase()
    .from("profiles").select("full_name, phone, tenant_id").eq("id", userId).maybeSingle();
  if (pErr) throw new Error(pErr.message);
  if (!p) throw new Error("No profile found for this account.");
  let tenantName: string | null = null;
  if (p.tenant_id) {
    const { data: tenant } = await supabase().from("tenants").select("name").eq("id", p.tenant_id).maybeSingle();
    tenantName = tenant?.name ?? null;
  }
  return { fullName: p.full_name, phone: p.phone, tenantName };
}

/** full_name is optional: a driver's name is the school's to change, not theirs
 *  (guard_profile_self_edit, 20261007010000_profile_self_edit.sql). */
export async function updateMyProfile(id: string, fields: { full_name?: string; phone: string | null; alt_phone?: string | null }): Promise<void> {
  if (onApi()) throw new NotOnApiError("Changing your own name or phone");
  const { error } = await supabase().from("profiles").update(fields).eq("id", id);
  if (error) throw new Error(error.message);
}

/**
 * Replace an admin-issued password with one of the person's own, and clear
 * the "choose your own password" prompt that came with it.
 */
export async function setMyPassword(id: string, password: string): Promise<void> {
  // On the API a new password needs the current one: screens call apiChangePassword (authApi.ts) instead.
  if (onApi()) throw new NotOnApiError("Setting a password without the current one");
  const { error } = await supabase().auth.updateUser({ password });
  if (error) throw new Error(error.message);
  const { error: flagErr } = await supabase().from("profiles").update({ must_change_password: false }).eq("id", id);
  if (flagErr) throw new Error(flagErr.message);
}

export async function updateMyAvatarUrl(id: string, avatarUrl: string): Promise<void> {
  if (onApi()) throw new NotOnApiError("Your photo");
  const { error } = await supabase().from("profiles").update({ avatar_url: avatarUrl }).eq("id", id);
  if (error) throw new Error(error.message);
}
