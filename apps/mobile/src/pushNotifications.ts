import AsyncStorage from "@react-native-async-storage/async-storage";
import { PermissionsAndroid, Platform } from "react-native";
import { AuthorizationStatus, getMessaging, getToken, onTokenRefresh, requestPermission } from "@react-native-firebase/messaging";
import { deleteDeviceToken, initDeviceTokenStore, registerDeviceToken } from "@figbloom/shared";

// On the API build the server answers an id for this phone's token and a sign-out needs it, so the shared code keeps
// "token -> id" in the phone's own storage (it survives the app being closed). The Supabase build never reads it.
initDeviceTokenStore(AsyncStorage);

let stopListening: (() => void) | undefined;

/**
 * Registers this device for push and keeps device_tokens current. Android
 * only for now — iOS needs Apple Developer push credentials that don't
 * exist yet (FIG-293). Every failure is swallowed: a parent who declines
 * the notification permission, or is offline, still gets the rest of the
 * app working normally — push is additive, never a gate.
 */
export async function registerPushToken(): Promise<void> {
  if (Platform.OS !== "android") return;

  try {
    if (Platform.Version >= 33) {
      const granted = await PermissionsAndroid.request("android.permission.POST_NOTIFICATIONS");
      if (granted !== PermissionsAndroid.RESULTS.GRANTED) return;
    }

    const messaging = getMessaging();
    const authStatus = await requestPermission(messaging);
    const enabled = authStatus === AuthorizationStatus.AUTHORIZED || authStatus === AuthorizationStatus.PROVISIONAL;
    if (!enabled) return;

    const token = await getToken(messaging);
    // Firebase hands out a new token now and then. Saving it can fail (offline, the API refusing): that must not become an
    // unhandled rejection. On the API build saving it also takes the old token's row off the account. Listening starts
    // before the first save, so a save that fails (no signal) does not leave this session deaf to a new token, and only one
    // listener is ever on (this runs at every sign-in).
    stopListening?.();
    stopListening = onTokenRefresh(messaging, (next: string) => { saveToken(next).catch(() => {}); });
    await saveToken(token);
  } catch {
    // No FCM Play Services on this device/emulator, permission dialog
    // dismissed some other way, offline — push just doesn't register.
  }
}

/**
 * Takes this phone's token off the signed-in person's account, so the school stops sending their
 * notifications here (FIG-1489). Needs the login, so it has to run BEFORE the sign-out; the database only
 * lets a person delete their own row. Throws when it cannot (no signal): the caller signs out anyway.
 */
export async function forgetPushToken(): Promise<void> {
  if (Platform.OS !== "android") return;
  const token = await getToken(getMessaging());
  await deleteDeviceToken(token);
}

async function saveToken(token: string): Promise<void> {
  await registerDeviceToken(token, "android");
}
