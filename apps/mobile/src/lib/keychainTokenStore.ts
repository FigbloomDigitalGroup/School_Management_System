import * as Keychain from "react-native-keychain";
import { isStoredSession, type StoredSession, type TokenStore } from "@figbloom/shared";

/**
 * Where the phone keeps the API session's bearer token (FIG-1907): the device's keychain, not AsyncStorage.
 *
 * The shared `TokenStore` is synchronous (the client reads the token on every call) and the keychain is not, so the
 * session lives in memory and is written through to the keychain. The app calls `load()` once at start-up and waits
 * for it before its first API call (apiSession.ts `prepareApiSession`). Until then `get()` is null.
 *
 * `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`: the driver's background location task reads the token with the screen locked,
 * and the token must not travel to another phone in a backup or a device transfer.
 */

/** Names the one keychain entry that holds the session. Nothing else in the app uses it. */
export const KEYCHAIN_SERVICE = "com.figbloom.schools.apiSession";
/** The keychain wants a user name for a generic password; the entry is "the session", not a person's name. */
const KEYCHAIN_USER = "session";

/**
 * What `load()` found: nothing usable ("none": no entry, an unreadable one, or the keychain failed), a session now in
 * memory ("loaded"), or a session whose own expiry had already passed ("expired": counts as none, and is removed).
 */
export type LoadOutcome = "none" | "loaded" | "expired";

export interface KeychainTokenStore extends TokenStore {
  /** Reads the kept session into memory. Resolves once, never rejects, and the same answer to every later call. */
  load(): Promise<LoadOutcome>;
  /** Resolves when every change made so far has reached the keychain (or been given up on). Sign-out waits for it. */
  flush(): Promise<void>;
}

export function createKeychainTokenStore(options: { now?: () => number } = {}): KeychainTokenStore {
  const now = options.now ?? (() => Date.now());
  const listeners = new Set<() => void>();
  const notify = () => { for (const l of [...listeners]) l(); };

  let value: StoredSession | null = null;
  /** True once set() or clear() ran: a read of the keychain that finishes after that must not overwrite it. */
  let changed = false;
  let loading: Promise<LoadOutcome> | null = null;

  // ---------------------------------------------------------------- writing through
  // One writer at a time, always writing what is in memory when its turn comes: two quick set() calls end with the second
  // one's session in the keychain, and a clear() that follows a set() still in flight ends with the entry removed.
  let version = 0;
  let written = 0;
  let draining: Promise<void> | null = null;

  /** Two tries, then give up quietly: memory still holds the token, so the person stays signed in until the app closes. */
  async function persist(snapshot: StoredSession | null): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (snapshot) {
          // Only the session's own three fields are written, whatever else the object carries.
          const { token, expiresAt, userId } = snapshot;
          const ok = await Keychain.setGenericPassword(KEYCHAIN_USER, JSON.stringify(userId === undefined ? { token, expiresAt } : { token, expiresAt, userId }), {
            service: KEYCHAIN_SERVICE,
            accessible: Keychain.ACCESSIBLE.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
          });
          if (ok !== false) return;
        } else {
          await Keychain.resetGenericPassword({ service: KEYCHAIN_SERVICE });
          return;
        }
      } catch {
        // try once more
      }
    }
  }

  async function drain(): Promise<void> {
    try {
      while (written !== version) {
        const target = version;
        await persist(value);
        written = target;
      }
    } finally {
      draining = null;
    }
  }

  function schedule(): void {
    version += 1;
    if (!draining) draining = drain();
  }

  // ---------------------------------------------------------------- reading at start-up
  async function readKept(): Promise<LoadOutcome> {
    let raw: string | null = null;
    try {
      const found = await Keychain.getGenericPassword({ service: KEYCHAIN_SERVICE });
      raw = found ? found.password : null;
    } catch {
      // The keychain cannot be read right now: no session for this launch. Nothing is removed, so a good entry survives.
      return "none";
    }
    if (raw === null || changed) return "none";

    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { parsed = undefined; }
    if (!isStoredSession(parsed)) {
      schedule(); // memory is null: this removes the unreadable entry
      return "none";
    }
    if (Date.parse(parsed.expiresAt) <= now()) {
      schedule();
      return "expired";
    }
    value = parsed;
    notify();
    return "loaded";
  }

  return {
    get: () => value,
    set(session) {
      changed = true;
      value = session;
      notify();
      schedule();
    },
    clear() {
      changed = true;
      const had = value !== null;
      value = null;
      if (had) notify();
      // Even with nothing in memory: the keychain may still hold an entry this launch could not read.
      schedule();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    load() {
      loading ??= readKept();
      return loading;
    },
    flush: () => draining ?? Promise.resolve(),
  };
}

let phoneStore: KeychainTokenStore | null = null;

/** The phone's one token store, made on first use. */
export function phoneTokenStore(): KeychainTokenStore {
  phoneStore ??= createKeychainTokenStore();
  return phoneStore;
}
