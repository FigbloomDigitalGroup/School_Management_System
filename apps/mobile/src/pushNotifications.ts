import { PermissionsAndroid, Platform } from "react-native";
import { AuthorizationStatus, getMessaging, getToken, onTokenRefresh, requestPermission } from "@react-native-firebase/messaging";
import { deleteDeviceToken, registerDeviceToken } from "@figbloom/shared";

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
    await saveToken(token);
    onTokenRefresh(messaging, (next: string) => { void saveToken(next); });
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
