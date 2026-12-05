import { onApi } from "./backend";
import { NotOnApiError } from "./capabilities";
import { supabase } from "./supabase";

/**
 * This phone's notification token on the signed-in person's account (device_tokens): what the phone app keeps current so the
 * school's notices reach it (FIG-1489 takes it off again at sign-out).
 *
 * The API has `POST /v1/me/device-tokens` and a delete by the token's own id, but no shared function calls them yet, and
 * deleting by the token's text needs a lookup first: until then both say so instead of doing nothing.
 */

/**
 * Puts a phone's notification token on the signed-in person's account (or moves it here if another account held it).
 * Does nothing when nobody is signed in. The database's answer is not checked, as before: push is additive, never a gate.
 */
export async function registerDeviceToken(token: string, platform: "android" | "ios"): Promise<void> {
  if (onApi()) throw new NotOnApiError("Notifications on this phone");
  const { data: { user } } = await supabase().auth.getUser();
  if (!user) return;
  await supabase().from("device_tokens").upsert(
    { profile_id: user.id, token, platform },
    { onConflict: "token" },
  );
}

/**
 * Takes a phone's notification token off the signed-in person's account, so the school stops sending their notifications
 * there. Needs the login (the database only lets a person delete their own row). Throws when it cannot (no signal).
 */
export async function deleteDeviceToken(token: string): Promise<void> {
  if (onApi()) throw new NotOnApiError("Turning notifications off on this phone");
  const { error } = await supabase().from("device_tokens").delete().eq("token", token);
  if (error) throw new Error(error.message);
}
