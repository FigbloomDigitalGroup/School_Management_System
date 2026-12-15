import type { StoredSession, TokenStore } from "@figbloom/shared";
import { phoneTokenStore } from "./keychainTokenStore";

/**
 * A sign-in that is not finished yet must not look like a sign-in (FIG-1907).
 *
 * The API gives a token the moment the password is right, but the session can do almost nothing until a password the school
 * handed out is changed and two-step verification is set up or answered. The shared sign-in calls store the token as soon as
 * they get it, and the app opens its screens when the store changes (`onSessionChange` -> App.tsx `load`): with the token
 * stored early the app would open on a half sign-in, find every call refused, and replace the sign-in steps with "No
 * connection". So the sign-in screen asks this store to HOLD the next token: it is kept in memory only, which is all the steps
 * (and `continueSignIn`) need, nothing is written to the keychain and nobody is told. When the server says the sign-in is
 * complete the screen COMMITS it: the token is written through to the keychain and the change is announced, which is what
 * opens the app. A sign-in given up (or one the app is closed in the middle of) leaves nothing behind on the phone.
 *
 * Outside a hold this is the keychain store: every call goes straight to it.
 */
export interface HoldingTokenStore extends TokenStore {
  /** From now on a stored session is kept in memory only, until `commit` or `discard`. */
  hold(): void;
  /** Writes the held session through to the underlying store (which announces it) and stops holding. False when nothing was held. */
  commit(): boolean;
  /** Forgets whatever was held and stops holding. The server's own session is not ended here (sign-out does that). */
  discard(): void;
  holding(): boolean;
}

export function createHoldingTokenStore(inner: TokenStore): HoldingTokenStore {
  let on = false;
  let held: StoredSession | null = null;
  return {
    get: () => (on && held ? held : inner.get()),
    set(session) {
      if (on) held = session;
      else inner.set(session);
    },
    clear() {
      // The client clears the store when the server ends the session or the token's own expiry passes: that ends a held one too.
      held = null;
      inner.clear();
    },
    subscribe: (listener) => inner.subscribe(listener),
    hold() {
      on = true;
      held = null;
    },
    commit() {
      const session = held;
      on = false;
      held = null;
      if (!session) return false;
      inner.set(session);
      return true;
    },
    discard() {
      on = false;
      held = null;
    },
    holding: () => on,
  };
}

let phoneHold: HoldingTokenStore | null = null;

/** The store the API client of the phone is given (lib/client.ts): the keychain store, with the hold in front of it. */
export function phoneSessionStore(): HoldingTokenStore {
  phoneHold ??= createHoldingTokenStore(phoneTokenStore());
  return phoneHold;
}

/** Called by the sign-in screen before the password is sent. */
export const holdSignIn = (): void => phoneSessionStore().hold();
/** The server says the sign-in is complete: keep the session and let the app open. */
export const commitSignIn = (): boolean => phoneSessionStore().commit();
/** The sign-in was refused, abandoned or the screen went away. */
export const discardSignIn = (): void => phoneSessionStore().discard();
