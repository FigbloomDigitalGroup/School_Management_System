import AsyncStorage from "@react-native-async-storage/async-storage";
import { SAVED_SESSION_KEY, isStoredLoginKey } from "@figbloom/shared";
import { noteSessionEnded } from "./apiSessionEnd";
import { phoneTokenStore, type KeychainTokenStore } from "./keychainTokenStore";

/**
 * First launch on an API build (FIG-1907). The two backends have separate accounts, so the login the phone kept from the
 * Supabase build (the login library's `sb-*-auth-token` keys, and who the phone last opened as) means nothing to the API:
 * the first launch after the update removes both, once, and people sign in again.
 */

/** Set once the old login has been cleared. Never removed (not by sign-out either), so this runs once per install. */
export const API_SWITCH_MARKER = "figbloom.apiSwitch.v1";

/**
 * Removes the Supabase-era login keys and saved identities, unless the marker says it was done. Never touches the keychain
 * (the API session lives there). Safe on every launch, and it never throws: a failure leaves the marker unset, so the next
 * launch tries again, and the app opens either way. Returns true when it cleared something this time.
 */
export async function clearLegacySupabaseLogin(): Promise<boolean> {
  try {
    if (await AsyncStorage.getItem(API_SWITCH_MARKER)) return false;
    const keys = await AsyncStorage.getAllKeys();
    const legacy = keys.filter((key) => isStoredLoginKey(key) || key.startsWith(`${SAVED_SESSION_KEY}.`));
    if (legacy.length > 0) await AsyncStorage.multiRemove(legacy);
    await AsyncStorage.setItem(API_SWITCH_MARKER, new Date().toISOString());
    return legacy.length > 0;
  } catch {
    return false;
  }
}

const started = new WeakMap<object, Promise<void>>();

/**
 * Everything an API build needs done before its first API call: the keychain read into memory, and the old login cleared. The
 * app waits for this (App.tsx `load`, behind its loading screen). The same promise is returned to every caller. A session
 * that had run out while the app was closed is reported as ended, so the sign-in screen says why.
 */
export function prepareApiSession(store: KeychainTokenStore = phoneTokenStore()): Promise<void> {
  let ready = started.get(store);
  if (!ready) {
    ready = (async () => {
      const [outcome] = await Promise.all([store.load(), clearLegacySupabaseLogin()]);
      if (outcome === "expired") noteSessionEnded("expired");
    })();
    started.set(store, ready);
  }
  return ready;
}
