import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Keychain from "react-native-keychain";
import {
  ApiError, initBackend, resetApiClient, setApiActiveTenant, setApiAuthHandlers, setApiTokenStore, type QueuedWrite,
} from "@figbloom/shared";
import { KEYCHAIN_SERVICE, createKeychainTokenStore, type KeychainTokenStore } from "../../lib/keychainTokenStore";
import { queue } from "../../storage";
import { holdPing, isSessionGone, sendOrHoldPing, SIGNED_OUT_MID_TRIP } from "./tripPings";

// FIG-1907: the driver's pings on an API build. The whole path is real from the keychain to the queue: only the network (fetch) and
// the phone's native storage are stand-ins. What is checked is what the server would see: the token, the school, and the key.

const T = "11111111-1111-4111-8111-111111111111";
const TRIP = "e1111111-1111-4111-8111-111111111111";
const V1 = "a1111111-1111-4111-8111-111111111111";
const PINGS = `https://api.test/v1/tenants/${T}/trips/${TRIP}/driver-location`;
const SESSION = { token: "keychain-token-1", expiresAt: "2099-01-01T00:00:00Z", userId: "driver-1" };

const fix = (over: Record<string, unknown> = {}) => ({ tenantId: T, vehicleId: V1, tripId: TRIP, lat: -1.2921, lng: 36.8219, recordedAt: new Date().toISOString(), ...over });

interface Seen { url: string; headers: Record<string, string>; body: Record<string, unknown> }
let seen: Seen[];
/** What the server answers, call by call; the last answer repeats. */
let answers: (Response | Error)[];
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ok = () => json(201, { location: {}, replayed: false });

let store: KeychainTokenStore;
const signedOut = jest.fn();

async function keychainHolds(session: typeof SESSION | null) {
  await Keychain.resetGenericPassword({ service: KEYCHAIN_SERVICE });
  if (session) await Keychain.setGenericPassword("session", JSON.stringify(session), { service: KEYCHAIN_SERVICE });
}

beforeEach(async () => {
  seen = [];
  answers = [ok()];
  signedOut.mockReset();
  globalThis.fetch = jest.fn(async (url: string, init?: RequestInit) => {
    seen.push({ url, headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
    const next = answers.length > 1 ? answers.shift()! : answers[0]!;
    if (next instanceof Error) throw next;
    return next.clone();
  }) as unknown as typeof fetch;
  await keychainHolds(SESSION);
  store = createKeychainTokenStore();
  expect(await store.load()).toBe("loaded");
  initBackend({ kind: "api", apiUrl: "https://api.test" });
  resetApiClient();
  setApiTokenStore(store);
  setApiAuthHandlers({ onSignedOut: signedOut });
  setApiActiveTenant(T);
  queue.setUser("driver-1");
  for (const w of [...(await queue.pending()), ...(await queue.rejected())]) await queue.discard(w.id);
});

afterEach(() => {
  initBackend({ kind: "supabase" });
  resetApiClient();
});

const offline = () => new TypeError("Network request failed");

describe("a ping sent live on an API build", () => {
  it("goes out with the token from the keychain, the school, and a key made for this fix", async () => {
    expect(await sendOrHoldPing(fix())).toBe("sent");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(PINGS);
    expect(seen[0]!.headers.Authorization).toBe("Bearer keychain-token-1");
    expect(seen[0]!.headers["X-Tenant-Id"]).toBe(T);
    expect(seen[0]!.headers["Idempotency-Key"]).toMatch(/^[A-Za-z0-9._:-]{8,128}$/);
    expect(seen[0]!.body).toMatchObject({ lat: -1.2921, lng: 36.8219 });
    expect(await queue.pending()).toEqual([]);
  });

  it("gets a different key for each fix", async () => {
    await sendOrHoldPing(fix());
    await sendOrHoldPing(fix({ lat: -1.3 }));
    expect(seen[0]!.headers["Idempotency-Key"]).not.toBe(seen[1]!.headers["Idempotency-Key"]);
  });
});

describe("a ping that cannot be sent (no signal)", () => {
  it("is held on the phone with the key of the attempt that failed, and goes out later with that same key, once", async () => {
    answers = [offline()];
    expect(await sendOrHoldPing(fix())).toBe("held");
    const liveKey = seen[0]!.headers["Idempotency-Key"];

    const held = await queue.pending();
    expect(held).toHaveLength(1);
    expect(held[0]!.idempotencyKey).toBe(liveKey);
    expect(held[0]!.api).toMatchObject({ op: "driver-location", params: { tenantId: T, tripId: TRIP }, idempotencyKey: liveKey });

    // Still no signal on the next drain: the same key again. Then the signal returns.
    expect(await queue.flush()).toEqual({ sent: 0, remaining: 1 });
    answers = [ok()];
    expect(await queue.flush()).toEqual({ sent: 1, remaining: 0 });
    expect(seen.map((s) => s.headers["Idempotency-Key"])).toEqual([liveKey, liveKey, liveKey]);
    // Sent, so nothing is left to send twice.
    expect(await queue.flush()).toEqual({ sent: 0, remaining: 0 });
    expect(seen).toHaveLength(3);
  });

  it("is held when the server is in trouble too, and keeps its original time", async () => {
    answers = [json(503, { error: { code: "service_unavailable", message: "busy" } })];
    expect(await sendOrHoldPing(fix({ recordedAt: "2026-12-06T05:40:00.000Z" }))).toBe("held");
    expect((await queue.pending())[0]!.api!.body).toMatchObject({ recorded_at: "2026-12-06T05:40:00.000Z" });
  });

  it("is the same write after the app is closed and opened again", async () => {
    answers = [offline()];
    await sendOrHoldPing(fix());
    const liveKey = seen[0]!.headers["Idempotency-Key"];
    // A restart reads the disk again: the key is the one stored.
    const stored = JSON.parse((await AsyncStorage.getItem("figbloom.queue.v1"))!) as QueuedWrite[];
    expect(stored[0]!.idempotencyKey).toBe(liveKey);
  });
});

describe("a ping when the session is gone (a 401)", () => {
  it("is held, says the driver is signed out, and nothing else is asked of the server", async () => {
    answers = [json(401, { error: { code: "unauthorized", message: "Session expired" } })];
    expect(await sendOrHoldPing(fix())).toBe("signed-out");
    expect(seen).toHaveLength(1);
    expect(await queue.pending()).toHaveLength(1);
    // The client has ended the session (the keychain entry goes with it) and told the app.
    expect(signedOut).toHaveBeenCalledWith("unauthorized");
    expect(store.get()).toBeNull();
  });

  it("with no token at all (cleared, or never loaded) is the same: held, signed out, and no call made", async () => {
    store.clear();
    expect(await sendOrHoldPing(fix())).toBe("signed-out");
    expect(seen).toHaveLength(0);
    expect(await queue.pending()).toHaveLength(1);
  });

  it("goes out after the driver signs in again, with the key it was held with", async () => {
    answers = [json(401, { error: { code: "unauthorized", message: "Session expired" } })];
    await sendOrHoldPing(fix());
    const liveKey = seen[0]!.headers["Idempotency-Key"];

    // Signed in again: a new token in the same store, and the queue drains.
    store.set({ token: "keychain-token-2", expiresAt: "2099-01-01T00:00:00Z", userId: "driver-1" });
    answers = [ok()];
    expect(await queue.flush()).toEqual({ sent: 1, remaining: 0 });
    expect(seen[1]!.headers.Authorization).toBe("Bearer keychain-token-2");
    expect(seen[1]!.headers["Idempotency-Key"]).toBe(liveKey);
  });

  it("keeps a fix that arrives after the session ended, without calling the server", async () => {
    store.clear();
    await holdPing(fix());
    expect(seen).toHaveLength(0);
    const held = await queue.pending();
    expect(held).toHaveLength(1);
    expect(held[0]!.idempotencyKey).toMatch(/^[A-Za-z0-9._:-]{8,128}$/);
  });

  it("says it in plain words", () => {
    expect(SIGNED_OUT_MID_TRIP).toMatch(/signed out/);
    expect(SIGNED_OUT_MID_TRIP).toMatch(/sign in again/);
  });
});

describe("what counts as a gone session", () => {
  it("is a 401, and nothing else", () => {
    expect(isSessionGone(new ApiError({ status: 401, code: "unauthorized", message: "x" }))).toBe(true);
    for (const status of [0, 400, 403, 409, 429, 503]) expect(isSessionGone(new ApiError({ status, code: "validation_error", message: "x" }))).toBe(false);
    expect(isSessionGone(new TypeError("Network request failed"))).toBe(false);
    expect(isSessionGone("401")).toBe(false);
  });
});
