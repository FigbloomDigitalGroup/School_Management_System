import { Alert } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { endLoginEvenOffline, onApi, signOutCleanly, signOutThisDevice, unsentWarning, type SignOutParts } from "@figbloom/shared";
import { queue } from "../storage";
import { forgetPushToken } from "../pushNotifications";
import { clearSessionEnded, forgetSavedSessions } from "./apiSessionEnd";
import { CACHE_KEYS } from "./cacheKeys";
import { phoneTokenStore } from "./keychainTokenStore";
import { forgetLastLogin } from "./lastLogin";
import { storedLoginKeys, storedUserId } from "./storedLogin";

/**
 * Deletes every cached copy of family and learner data on this phone, and who it last opened as, whoever it
 * belongs to: they are only there to show the last-known figures with no signal, and signing in again needs signal.
 */
export async function forgetCachedData(): Promise<void> {
  const keys = await AsyncStorage.getAllKeys();
  await AsyncStorage.multiRemove(keys.filter((key) => CACHE_KEYS.some((prefix) => key.startsWith(`${prefix}.`))));
}

/**
 * Ends the login on an API build, after signOutCleanly has taken the notification token off the account (it needs the login,
 * so it comes first). The server is told and the shared client forgets the schools (signOutThisDevice); then the keychain
 * entry is removed and waited for, whatever happened before it, and the saved identities and the sign-in prefill go.
 * No signal must not trap anyone signed in, so nothing here throws.
 */
async function endApiSession(): Promise<void> {
  try { await signOutThisDevice(); } catch { /* the server could not be told: the login is forgotten here all the same */ }
  const store = phoneTokenStore();
  store.clear();
  await store.flush();
  await forgetSavedSessions().catch(() => {});
  await forgetLastLogin().catch(() => {});
  clearSessionEnded();
}

const parts: SignOutParts = {
  userId: storedUserId,
  queue,
  forgetDevice: forgetPushToken,
  forgetCachedData,
  endSession: () => onApi() ? endApiSession() : endLoginEvenOffline({
    signOut: signOutThisDevice,
    removeStoredLogin: async () => { await AsyncStorage.multiRemove(await storedLoginKeys()); },
  }),
};

/**
 * Every "Sign out" in this app goes through here (FIG-1489): ending the login alone left the phone's
 * notification token on the person's account and their data on the phone. Anything saved on the phone that
 * has not been sent yet is sent first; if it cannot be, the person is asked before it is thrown away.
 */
export async function signOutOfThisPhone(): Promise<void> {
  const first = await signOutCleanly(parts);
  if (first.done) return;

  const warning = unsentWarning(first.unsent);
  const lose = await new Promise<boolean>((resolve) => {
    Alert.alert(
      warning.title,
      warning.message,
      [
        { text: warning.stay, style: "cancel", onPress: () => resolve(false) },
        { text: warning.leave, style: "destructive", onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
  if (lose) await signOutCleanly(parts, { discardUnsent: true });
}
