import AsyncStorage from "@react-native-async-storage/async-storage";
import { apiClient, isStoredLoginKey, onApi, userIdFromStoredLogin } from "@figbloom/shared";

/** The keys under which the login library keeps the session on this phone. */
export const storedLoginKeys = async (): Promise<string[]> => (await AsyncStorage.getAllKeys()).filter(isStoredLoginKey);

/**
 * Who is signed in on this phone, read from storage with no network (see userIdFromStoredLogin).
 *
 * On an API build the session is the keychain's, already read into memory at start-up (apiSwitch.ts), and its `userId` is
 * stored at sign-in: a parent with no signal still opens from what the phone saved (FIG-1487). Read from the store itself,
 * not through the client's `session()`, which would also clear a session past its expiry and fire the signed-out handler:
 * this is only a question about who it was.
 */
export async function storedUserId(): Promise<string | null> {
  if (onApi()) return apiClient().store.get()?.userId ?? null;
  const tokenKey = (await storedLoginKeys()).find((key) => key.endsWith("-auth-token"));
  return userIdFromStoredLogin(tokenKey ? await AsyncStorage.getItem(tokenKey) : null);
}
