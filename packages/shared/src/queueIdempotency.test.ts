import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./api/client";
import { createMemoryTokenStore } from "./api/tokenStore";
import { initBackend } from "./backend";
import { enqueueLocationPing, enqueueRiderMark, pingLocation } from "./fleet";
import { WriteQueue, type KeyValueStore, type QueuedWrite } from "./queue";
import { sendQueuedWrite } from "./queueSend";
import { BASE, createFakeApi, type FakeApi } from "./testing/fakeApi";

// FIG-1907: every write the phone holds for later carries ONE idempotency key, made when it is held, stored with it, and sent on every
// attempt: a retry, a retry after the app restarted, and a retry after the server took the write but the phone never removed it.

const T = "11111111-1111-4111-8111-111111111111";
const TRIP = "e1111111-1111-4111-8111-111111111111";
const V1 = "v1111111-1111-4111-8111-111111111111";
const L1 = "51111111-1111-4111-8111-111111111111";
const LOCATION = `POST /v1/tenants/${T}/trips/${TRIP}/driver-location`;
const EVENT = `POST /v1/tenants/${T}/trips/${TRIP}/events`;
const KEY_FORMAT = /^[A-Za-z0-9._:-]{8,128}$/;

/** What is on the phone's disk: survives a "restart", which is a new WriteQueue on the same disk. */
function disk() {
  const m = new Map<string, string>();
  const store: KeyValueStore & { raw(): string | null; writes: number; failNextWrite: boolean } = {
    getItem: async (k) => m.get(k) ?? null,
    setItem: async (k, v) => {
      if (store.failNextWrite) { store.failNextWrite = false; throw new Error("disk full"); }
      store.writes += 1;
      m.set(k, v);
    },
    raw: () => m.get("figbloom.queue.v1") ?? null,
    writes: 0,
    failNextWrite: false,
  };
  return store;
}
const stored = (d: { raw(): string | null }): QueuedWrite[] => JSON.parse(d.raw() ?? "[]") as QueuedWrite[];

let fake: FakeApi;
function boot() {
  fake = createFakeApi({});
  vi.stubGlobal("fetch", fake.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  setApiTokenStore(createMemoryTokenStore({ token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: "driver" }));
  setApiActiveTenant(T);
}

beforeEach(boot);
afterEach(() => { vi.unstubAllGlobals(); initBackend({ kind: "supabase" }); });

const ping = (over: Record<string, unknown> = {}) => ({ tenantId: T, vehicleId: V1, tripId: TRIP, lat: -1.2, lng: 36.8, recordedAt: "2026-11-24T05:40:00.000Z", ...over });

describe("where the key is made", () => {
  it("is made when a write is held, stored with it, and has the format the API takes", async () => {
    const d = disk();
    const q = new WriteQueue(d, sendQueuedWrite);
    const held = await enqueueLocationPing(q, ping()) as QueuedWrite;
    expect(held.idempotencyKey).toMatch(KEY_FORMAT);
    // On the phone's disk, not only in memory, and the API call carries the same value.
    expect(stored(d)).toHaveLength(1);
    expect(stored(d)[0]!.idempotencyKey).toBe(held.idempotencyKey);
    expect(stored(d)[0]!.api!.idempotencyKey).toBe(held.idempotencyKey);
  });

  it("gives a Supabase-shaped write a key too, held on the disk like the other", async () => {
    const d = disk();
    const q = new WriteQueue(d, sendQueuedWrite);
    const held = await q.enqueue("attendance", [{ student_id: "s1" }]);
    expect(held.idempotencyKey).toMatch(KEY_FORMAT);
    expect(stored(d)[0]!.idempotencyKey).toBe(held.idempotencyKey);
  });

  it("gives two different writes two different keys, and the same position held twice is two writes", async () => {
    const q = new WriteQueue(disk(), sendQueuedWrite);
    const a = await enqueueLocationPing(q, ping()) as QueuedWrite;
    const b = await enqueueLocationPing(q, ping({ lat: -1.3 })) as QueuedWrite;
    const c = await enqueueRiderMark(q, { tenantId: T, tripId: TRIP, studentId: L1, stopId: null, status: "boarded", markedAt: "2026-11-24T05:50:00Z" }) as QueuedWrite;
    const d = await q.enqueue("attendance", [{}]);
    expect(new Set([a, b, c, d].map((w) => w.idempotencyKey)).size).toBe(4);
  });

  it("keeps the key a caller already used for the live attempt, so the held copy is the same request as the one that got no answer", async () => {
    const q = new WriteQueue(disk(), sendQueuedWrite);
    const held = await enqueueLocationPing(q, ping({ idempotencyKey: "fix-0001-live-attempt" })) as QueuedWrite;
    expect(held.idempotencyKey).toBe("fix-0001-live-attempt");
    expect(held.api!.idempotencyKey).toBe("fix-0001-live-attempt");
    const mark = await enqueueRiderMark(q, { tenantId: T, tripId: TRIP, studentId: L1, stopId: null, status: "alighted", markedAt: "2026-11-24T05:50:00Z", idempotencyKey: "mark-0001-live-attempt" }) as QueuedWrite;
    expect(mark.idempotencyKey).toBe("mark-0001-live-attempt");
  });

  it("sends the live attempt's key as the header, and nothing when there is none (the old calls are unchanged)", async () => {
    fake.on(LOCATION, { status: 201, body: { location: {}, replayed: false } });
    await pingLocation(ping({ idempotencyKey: "fix-0002-live-attempt" }));
    await pingLocation(ping());
    const [keyed, plain] = fake.callsTo(LOCATION);
    expect(keyed!.headers["idempotency-key"]).toBe("fix-0002-live-attempt");
    expect(plain!.headers["idempotency-key"]).toBeUndefined();
  });
});

describe("the same key on every attempt", () => {
  it("is the same on each retry after the server could not be reached", async () => {
    const q = new WriteQueue(disk(), sendQueuedWrite);
    q.setUser("driver");
    await enqueueLocationPing(q, ping());
    fake.on(LOCATION, { networkError: true });
    expect(await q.flush()).toEqual({ sent: 0, remaining: 1 });
    fake.on(LOCATION, { status: 503, body: { error: { code: "service_unavailable", message: "busy" } } });
    expect(await q.flush()).toEqual({ sent: 0, remaining: 1 });
    fake.on(LOCATION, { status: 201, body: { location: {}, replayed: false } });
    expect(await q.flush()).toEqual({ sent: 1, remaining: 0 });
    const keys = fake.callsTo(LOCATION).map((c) => c.headers["idempotency-key"]);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toMatch(KEY_FORMAT);
  });

  it("is the same after the app is closed and opened again", async () => {
    const d = disk();
    const first = new WriteQueue(d, sendQueuedWrite);
    first.setUser("driver");
    const held = await enqueueRiderMark(first, { tenantId: T, tripId: TRIP, studentId: L1, stopId: null, status: "boarded", markedAt: "2026-11-24T05:50:00Z" }) as QueuedWrite;
    fake.on(EVENT, { networkError: true });
    await first.flush();

    const reopened = new WriteQueue(d, sendQueuedWrite); // a new process, the same disk
    reopened.setUser("driver");
    expect((await reopened.pending())[0]!.idempotencyKey).toBe(held.idempotencyKey);
    fake.on(EVENT, { status: 201, body: { event: {}, replayed: false } });
    expect(await reopened.flush()).toEqual({ sent: 1, remaining: 0 });
    expect(fake.callsTo(EVENT).map((c) => c.headers["idempotency-key"])).toEqual([held.idempotencyKey, held.idempotencyKey]);
  });

  it("is the same after a crash between 'the server took it' and 'the phone removed it', and the server does the write once", async () => {
    const d = disk();
    const q = new WriteQueue(d, sendQueuedWrite);
    q.setUser("driver");
    await enqueueRiderMark(q, { tenantId: T, tripId: TRIP, studentId: L1, stopId: null, status: "boarded", markedAt: "2026-11-24T05:50:00Z" });
    // A server that keeps what it has seen by key, as the API does where it reads the header.
    const effects = new Set<string>();
    fake.on(EVENT, (call) => {
      const key = call.headers["idempotency-key"]!;
      const replayed = effects.has(key);
      effects.add(key);
      return { status: replayed ? 200 : 201, body: { event: {}, replayed } };
    });
    // The server answers, then the phone dies before it can write the removal to its disk.
    d.failNextWrite = true;
    await expect(q.flush()).rejects.toThrow("disk full");
    expect(stored(d)).toHaveLength(1);

    const restarted = new WriteQueue(d, sendQueuedWrite);
    restarted.setUser("driver");
    expect(await restarted.flush()).toEqual({ sent: 1, remaining: 0 });
    const keys = fake.callsTo(EVENT).map((c) => c.headers["idempotency-key"]);
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    expect(effects.size).toBe(1);
  });

  it("does not send a write twice when a second drain is asked for while one runs", async () => {
    const q = new WriteQueue(disk(), sendQueuedWrite);
    q.setUser("driver");
    await enqueueLocationPing(q, ping());
    fake.on(LOCATION, async () => { await new Promise((r) => setTimeout(r, 10)); return { status: 201, body: { location: {}, replayed: false } }; });
    await Promise.all([q.flush(), q.flush(), q.flush()]);
    expect(fake.callsTo(LOCATION)).toHaveLength(1);
  });
});

describe("a write an older build held", () => {
  const legacy = (id: string): QueuedWrite => ({ id, table: "attendance", rows: [{ student_id: "s1" }], queuedAt: "2026-11-01T06:00:00Z", attempts: 0 });

  it("gets a key the first time the queue is read, keeps it, and the same one is read after a restart", async () => {
    const d = disk();
    await d.setItem("figbloom.queue.v1", JSON.stringify([legacy("attendance-1-aaaaaa"), legacy("attendance-2-bbbbbb")]));
    d.writes = 0;
    expect(stored(d).every((w) => w.idempotencyKey === undefined)).toBe(true);

    const q = new WriteQueue(d, async () => { throw new Error("no signal"); });
    const first = await q.pending();
    expect(first.map((w) => w.idempotencyKey)).toEqual([expect.stringMatching(KEY_FORMAT), expect.stringMatching(KEY_FORMAT)]);
    expect(first[0]!.idempotencyKey).not.toBe(first[1]!.idempotencyKey);
    // stored: a restart finds the same keys, a failed send does not change them
    await q.flush();
    const again = new WriteQueue(d, async () => { throw new Error("no signal"); });
    expect((await again.pending()).map((w) => w.idempotencyKey)).toEqual(first.map((w) => w.idempotencyKey));
    expect(stored(d).map((w) => w.idempotencyKey)).toEqual(first.map((w) => w.idempotencyKey));
  });

  it("is given its key once: a list that has all its keys is not written again by a read", async () => {
    const d = disk();
    const q = new WriteQueue(d, sendQueuedWrite);
    await q.enqueue("attendance", [{}]);
    const writes = d.writes;
    await q.pending();
    await q.rejected();
    await q.unsentFor("nobody");
    expect(d.writes).toBe(writes);
    const reopened = new WriteQueue(d, sendQueuedWrite);
    await reopened.pending();
    expect(d.writes).toBe(writes);
  });

  it("reaches the send with its key already in place", async () => {
    const d = disk();
    await d.setItem("figbloom.queue.v1", JSON.stringify([legacy("attendance-3-cccccc")]));
    const seen: (string | undefined)[] = [];
    const q = new WriteQueue(d, async (w) => { seen.push(w.idempotencyKey); throw new Error("no signal"); });
    await q.flush();
    await q.flush();
    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatch(KEY_FORMAT);
    expect(seen[1]).toBe(seen[0]);
  });

  it("an API call stored before the key moved up to the write keeps the key it had", async () => {
    const d = disk();
    const held: QueuedWrite = {
      id: "vehicle_locations-1-dddddd", table: "vehicle_locations", rows: [], queuedAt: "2026-11-24T05:40:00Z", attempts: 0,
      api: { op: "driver-location", params: { tenantId: T, tripId: TRIP }, body: { lat: 1, lng: 2, recorded_at: "2026-11-24T05:40:00.000Z" }, idempotencyKey: "key-eeeeeeee-5" },
    };
    await d.setItem("figbloom.queue.v1", JSON.stringify([held]));
    fake.on(LOCATION, { status: 201, body: { location: {}, replayed: false } });
    const q = new WriteQueue(d, sendQueuedWrite);
    expect((await q.pending())[0]!.idempotencyKey).toBe("key-eeeeeeee-5");
    await q.flush();
    expect(fake.callsTo(LOCATION)[0]!.headers["idempotency-key"]).toBe("key-eeeeeeee-5");
  });
});

describe("what the API answers to a replay", () => {
  it("counts a 200 'replayed' as sent, and a position older than the server's newest as done with, not refused", async () => {
    const q = new WriteQueue(disk(), sendQueuedWrite);
    q.setUser("driver");
    await enqueueLocationPing(q, ping());
    fake.on(LOCATION, { status: 200, body: { location: {}, replayed: true } });
    expect(await q.flush()).toEqual({ sent: 1, remaining: 0 });

    await enqueueLocationPing(q, ping({ recordedAt: "2026-11-24T05:41:00.000Z" }));
    fake.on(LOCATION, { status: 409, body: { error: { code: "conflict", message: "Out-of-order location fix refused: a newer fix was already recorded" } } });
    expect(await q.flush()).toEqual({ sent: 1, remaining: 0 });
    expect(await q.rejected()).toEqual([]);
  });

  it("still sets aside a position for a trip that has ended (the other 409)", async () => {
    const q = new WriteQueue(disk(), sendQueuedWrite);
    q.setUser("driver");
    await enqueueLocationPing(q, ping());
    fake.on(LOCATION, { status: 409, body: { error: { code: "conflict", message: "The trip is not active" } } });
    await q.flush();
    expect((await q.rejected()).map((w) => w.rejected?.message)).toEqual(["The trip is not active"]);
  });
});

describe("the Supabase send path", () => {
  it("is not touched: a held write is upserted on its natural key, with no key sent anywhere", async () => {
    vi.resetModules();
    const upsert = vi.fn(async () => ({ error: null, status: 201 }));
    const from = vi.fn(() => ({ upsert }));
    vi.doMock("./supabase", () => ({ supabase: () => ({ from }) }));
    const backend = await import("./backend");
    backend.initBackend({ kind: "supabase" });
    const { sendQueuedWrite: send } = await import("./queueSend");
    const { WriteQueue: Queue } = await import("./queue");
    const q = new Queue(disk(), send);
    await q.enqueue("attendance", [{ student_id: "s1", taken_on: "2026-11-24" }]);
    expect(await q.flush()).toEqual({ sent: 1, remaining: 0 });
    expect(from).toHaveBeenCalledWith("attendance");
    expect(upsert).toHaveBeenCalledWith([{ student_id: "s1", taken_on: "2026-11-24" }], { onConflict: "student_id,taken_on" });
    expect(fake.calls).toHaveLength(0);
    vi.doUnmock("./supabase");
  });
});
