import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  backendKindFrom, initBackend, initSupabase, loadFilesService, loadFunctionsService, setApiAuthHandlers, setApiTokenStore,
} from "@figbloom/shared";
import { API_URL, BACKEND, SUPABASE_ANON_KEY, SUPABASE_URL } from "../env";
import { buildApiAuthHandlers } from "./apiSessionEnd";
import { phoneSessionStore } from "./signInHold";

/**
 * The build chooses the backend (FIG-1907): BACKEND=api in .env, with API_URL, is the new API; anything else (nothing at
 * all, today's builds) is Supabase, set up exactly as before.
 */
export const client = backendKindFrom(BACKEND) === "api" ? startApi() : startSupabase();

/**
 * The API build. The token lives in the keychain (keychainTokenStore.ts), which is read asynchronously: App.tsx waits for
 * `prepareApiSession` (apiSwitch.ts) before its first API call. Supabase, the files service and the functions service are
 * not started: an API build has no use for them.
 */
function startApi(): null {
  initBackend({ kind: "api", apiUrl: API_URL });
  // The keychain store with the sign-in hold in front of it (signInHold.ts): a sign-in with steps left is kept in memory only.
  setApiTokenStore(phoneSessionStore());
  setApiAuthHandlers(buildApiAuthHandlers());
  return null;
}

/**
 * Same factory as web, RN's own storage adapter and no URL session
 * detection (there is no URL on a phone to read a session out of).
 */
function startSupabase() {
  const supabase = initSupabase({
    url: SUPABASE_URL,
    anonKey: SUPABASE_ANON_KEY,
    storage: AsyncStorage,
    detectSessionInUrl: false,
  });

  // Where files are kept (Supabase Storage or S3: the database's files_service row), looked up straight away so public file
  // addresses are right from the first screen. A failure is retried by the first file operation.
  void loadFilesService().catch(() => {});
  // Where the edge functions are (the server's edge runtime or AWS Lambda: the database's functions_service row). A call made
  // before this is read goes the old way, which works too.
  void loadFunctionsService().catch(() => {});
  return supabase;
}
