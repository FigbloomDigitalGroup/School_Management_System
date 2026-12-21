import { initBackend, setApiAuthHandlers, setApiTokenStore } from "@figbloom/shared";
import { API_URL } from "../env";
import { buildApiAuthHandlers } from "./apiSessionEnd";
import { phoneSessionStore } from "./signInHold";

/**
 * Starts the API client: App.tsx imports this for its side effect. The token lives in the keychain (keychainTokenStore.ts), which
 * is read asynchronously: App.tsx waits for `prepareApiSession` (apiSwitch.ts) before its first API call.
 */
initBackend({ kind: "api", apiUrl: API_URL });
// The keychain store with the sign-in hold in front of it (signInHold.ts): a sign-in with steps left is kept in memory only.
setApiTokenStore(phoneSessionStore());
setApiAuthHandlers(buildApiAuthHandlers());
