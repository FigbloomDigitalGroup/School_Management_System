import AsyncStorage from "@react-native-async-storage/async-storage";
import { SAVED_SESSION_KEY, type AuthHandlers, type SignOutReason } from "@figbloom/shared";
import { phoneSessionStore } from "./signInHold";
import { requestStepUp } from "./stepUp";

/**
 * What the phone does when the API ends the session by itself (FIG-1907): the server answered 401 to a signed-in call
 * (it is idle past its limit, or the token is gone), or the token's own expiry passed. The shared client has already
 * dropped the token (and so the keychain entry) when it calls `onSignedOut`; this module forgets who the phone last
 * opened as, and tells the app why, so the sign-in screen can say so.
 *
 * Nothing here is a sign-out the person asked for: unsent writes and the family's cached figures are left alone (they
 * are kept per person, and signing out on purpose is what deletes them: signOut.ts).
 */

/** Removes the saved identities the phone opens from with no signal. Idempotent. */
export async function forgetSavedSessions(): Promise<void> {
  const keys = await AsyncStorage.getAllKeys();
  const saved = keys.filter((key) => key.startsWith(`${SAVED_SESSION_KEY}.`));
  if (saved.length > 0) await AsyncStorage.multiRemove(saved);
}

// ---------------------------------------------------------------- why the person is looking at the sign-in screen

let ended: SignOutReason | null = null;
const listeners = new Set<() => void>();

/** Why the session ended since the person last signed in, or null. Read by the app for the sign-in notice. */
export const sessionEndedReason = (): SignOutReason | null => ended;

export function subscribeSessionEnded(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Safe to call any number of times: several calls refused together, or a refusal and the expiry timer, change nothing the second time. */
export function noteSessionEnded(reason: SignOutReason): void {
  if (ended === reason) return;
  ended = reason;
  for (const l of [...listeners]) l();
}

/** Forgets the reason: the person is signed in again (the app calls this once it opens their screens), or signed out on purpose. */
export function clearSessionEnded(): void {
  if (ended === null) return;
  ended = null;
  for (const l of [...listeners]) l();
}

// ---------------------------------------------------------------- the handlers registered with the shared client

/**
 * The one place the phone's API auth handlers are built (client.ts registers them with the shared client).
 *
 * `onReauthRequired` and `onMfaRequired` hand a refused call ("confirm your password", "answer the two-step challenge") to the
 * StepUpHost sheet over the open screen (lib/stepUp.ts); the client sends the call again once when the answer is true. While a
 * sign-in is in progress (its token is held in memory, see signInHold.ts) they answer false: the sign-in screens run their own
 * sheets (ApiSignIn, MfaEnrol), and a refusal then is theirs to handle.
 */
export function buildApiAuthHandlers(): AuthHandlers {
  const stepUp = (kind: "reauth" | "mfa") => (phoneSessionStore().holding() ? Promise.resolve(false) : requestStepUp(kind));
  return {
    onSignedOut(reason) {
      noteSessionEnded(reason);
      void forgetSavedSessions().catch(() => {});
    },
    onReauthRequired: () => stepUp("reauth"),
    onMfaRequired: () => stepUp("mfa"),
  };
}
