import { apiClient } from "./api/client";
import { ApiError } from "./api/errors";
import { onApi } from "./backend";
import type { KeyValueStore } from "./queue";
import { supabase } from "./supabase";

/**
 * This phone's notification token on the signed-in person's account (device_tokens): what the phone app keeps current so the
 * school's notices reach it (FIG-1489 takes it off again at sign-out).
 *
 * On the API (apps/api) the phone registers with `POST /v1/me/device-tokens` and takes the token off with
 * `POST /v1/me/device-tokens/{tokenId}/revoke`. The API answers a new id for the token and never says the token back, and a
 * delete needs that id, so the phone keeps "notification token -> API id" in its own storage (initDeviceTokenStore): a
 * sign-out after the app was closed and opened again still finds it.
 */

// ---------------------------------------------------------------- the phone's memory of the API's ids

const IDS_KEY = "figbloom.deviceTokenIds";

let idStore: KeyValueStore | null = null;
/** Used when the app gave no storage (tests, the web): ids are then kept for this run only. */
let memoryIds: Record<string, string> = {};

/** The phone gives its storage (AsyncStorage) here once, before the first register. Without it the ids live in memory only. */
export function initDeviceTokenStore(store: KeyValueStore | null): void {
  idStore = store;
}

/** For tests: forgets what was kept in memory and the injected storage. */
export function resetDeviceTokenStore(): void {
  idStore = null;
  memoryIds = {};
  inFlight.clear();
}

async function readIds(): Promise<Record<string, string>> {
  if (!idStore) return { ...memoryIds };
  try {
    const raw = await idStore.getItem(IDS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [token, id] of Object.entries(parsed as Record<string, unknown>)) if (typeof id === "string" && id) out[token] = id;
    return out;
  } catch {
    // Unreadable storage is the same as nothing kept: the next register writes it fresh.
    return {};
  }
}

async function writeIds(ids: Record<string, string>): Promise<void> {
  if (!idStore) { memoryIds = { ...ids }; return; }
  try { await idStore.setItem(IDS_KEY, JSON.stringify(ids)); } catch { /* push is additive: a full disk must not stop the app */ }
}

// ---------------------------------------------------------------- registering

const inFlight = new Map<string, Promise<void>>();

/**
 * Puts a phone's notification token on the signed-in person's account (or moves it here if another account held it).
 * Does nothing when nobody is signed in. The database's answer is not checked, as before: push is additive, never a gate.
 *
 * On the API a failed call throws (the caller already swallows it); the same token asked twice at once is one call. The API
 * keeps one row per token (it replaces the row and answers a new id each time), so there is never a second row to clean; the
 * id kept here is always the latest. Any OTHER token kept here belongs to a token Firebase has since replaced: its row is
 * revoked once the new one is in.
 */
export async function registerDeviceToken(token: string, platform: "android" | "ios"): Promise<void> {
  if (onApi()) return registerOnApi(token, platform);
  const { data: { user } } = await supabase().auth.getUser();
  if (!user) return;
  await supabase().from("device_tokens").upsert(
    { profile_id: user.id, token, platform },
    { onConflict: "token" },
  );
}

function registerOnApi(token: string, platform: "android" | "ios"): Promise<void> {
  const running = inFlight.get(token);
  if (running) return running;
  const run = (async () => {
    // Nobody signed in: nothing to register (the Supabase path does nothing here too).
    if (!apiClient().session()) return;
    const res = await apiClient().post("/v1/me/device-tokens", { body: { token, platform }, tenantId: null });
    const id = res.device_token.id;
    const ids = await readIds();
    const stale = Object.entries(ids).filter(([other]) => other !== token);
    const kept: Record<string, string> = { [token]: id };
    // Rows of earlier tokens: best effort, and one that cannot be revoked now (no signal) stays in the list for next time.
    for (const [other, otherId] of stale) {
      try { await revokeId(otherId); } catch { kept[other] = otherId; }
    }
    await writeIds(kept);
  })().finally(() => { inFlight.delete(token); });
  inFlight.set(token, run);
  return run;
}

/** Revokes one row. A row that is already gone (404: revoked, deleted, or held by another person now) counts as done. */
async function revokeId(id: string): Promise<void> {
  try {
    await apiClient().post("/v1/me/device-tokens/{tokenId}/revoke", { path: { tokenId: id }, tenantId: null });
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return;
    throw err;
  }
}

// ---------------------------------------------------------------- taking it off

/**
 * Takes a phone's notification token off the signed-in person's account, so the school stops sending their notifications
 * there. Needs the login (the database only lets a person delete their own row). Throws when it cannot (no signal).
 *
 * On the API a token this phone never registered (no id kept) is nothing to do, not an error; an id the API no longer knows
 * (404) is done too. Any other failure throws and keeps the id.
 */
export async function deleteDeviceToken(token: string): Promise<void> {
  if (onApi()) return deleteOnApi(token);
  const { error } = await supabase().from("device_tokens").delete().eq("token", token);
  if (error) throw new Error(error.message);
}

async function deleteOnApi(token: string): Promise<void> {
  // A register still on its way finishes first: its id is the one to revoke.
  await inFlight.get(token)?.catch(() => {});
  const ids = await readIds();
  const id = ids[token];
  if (!id) return;
  await revokeId(id);
  delete ids[token];
  await writeIds(ids);
}
