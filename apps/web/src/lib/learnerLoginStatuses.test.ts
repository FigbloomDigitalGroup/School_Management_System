import { describe, expect, it, vi } from "vitest";
import { createLoginStatusStore } from "./learnerLoginStatuses";

/** A reader the test settles by hand, so the order of "read started", "page changed", "read finished" is under its control. */
function manualReader() {
  const calls: { ids: string[]; resolve: (m: Map<string, string | null>) => void; reject: (e: unknown) => void }[] = [];
  const readMany = vi.fn((ids: string[]) => new Promise<Map<string, string | null>>((resolve, reject) => { calls.push({ ids, resolve, reject }); }));
  /** The nth read the store has asked for (fails the test if there is none, instead of a possibly-undefined). */
  const call = (n: number) => {
    const c = calls[n];
    if (!c) throw new Error(`no read number ${n} was asked for (${calls.length} were)`);
    return c;
  };
  return { readMany, calls, call };
}
const login = (ids: string[], haveLogin: string[] = []) => new Map(ids.map((id) => [id, haveLogin.includes(id) ? `ST-${id}` : null] as const));
const flush = () => new Promise<void>((done) => setTimeout(done, 0));

describe("the learner login store (People page)", () => {
  it("reads each learner on screen once, and not again when the page asks for the same ones while the reads are still out", () => {
    const { readMany, call } = manualReader();
    const store = createLoginStatusStore(readMany);
    store.want("t1:0", ["a", "b", "c"]);
    // the roster refreshing in the background, or a second effect run, asks for the same learners again
    store.want("t1:0", ["a", "b", "c"]);
    store.want("t1:0", ["a", "b", "c"]);
    expect(readMany).toHaveBeenCalledTimes(1);
    expect(call(0).ids).toEqual(["a", "b", "c"]);
  });

  it("keeps what a read brings back after the person has moved on, and never reads those learners again", async () => {
    const { readMany, calls, call } = manualReader();
    const store = createLoginStatusStore(readMany);
    store.want("t1:0", ["a", "b"]);
    store.want("t1:0", ["c", "d"]); // paged on before the first read came back
    expect(calls.map((c) => c.ids)).toEqual([["a", "b"], ["c", "d"]]);
    call(0).resolve(login(["a", "b"], ["a"]));
    await flush();
    expect(store.getSnapshot().logins.get("a")).toBe("ST-a");
    expect(store.getSnapshot().logins.get("b")).toBeNull();
    store.want("t1:0", ["a", "b"]); // and back again
    expect(readMany).toHaveBeenCalledTimes(2);
  });

  it("asks only for the learners nobody has read or is reading when two pages share some", async () => {
    const { readMany, call } = manualReader();
    const store = createLoginStatusStore(readMany);
    store.want("t1:0", ["a", "b"]);
    call(0).resolve(login(["a", "b"]));
    await flush();
    store.want("t1:0", ["b", "c"]);
    expect(call(1).ids).toEqual(["c"]);
    store.want("t1:0", ["b", "c", "d"]);
    expect(call(2).ids).toEqual(["d"]);
  });

  it("starts over in a new scope and ignores what the old scope's reads bring back", async () => {
    const { readMany, call } = manualReader();
    const store = createLoginStatusStore(readMany);
    store.want("t1:0", ["a"]);
    call(0).resolve(login(["a"], ["a"]));
    await flush();
    expect(store.getSnapshot().logins.get("a")).toBe("ST-a");
    store.want("t1:0", ["b"]);
    store.want("t1:1", ["a", "b"]); // a learner changed (reload): everything is stale
    expect(store.getSnapshot().scope).toBe("t1:1");
    expect(store.getSnapshot().logins.size).toBe(0);
    expect(call(2).ids).toEqual(["a", "b"]);
    call(1).resolve(login(["b"], ["b"])); // the old scope's read lands late
    await flush();
    expect(store.getSnapshot().logins.size).toBe(0);
    call(2).resolve(login(["a", "b"], ["b"]));
    await flush();
    expect([...store.getSnapshot().logins]).toEqual([["a", null], ["b", "ST-b"]]);
  });

  it("does not let an old read finish a new read's bookkeeping when the scope text comes back", async () => {
    const { readMany, calls, call } = manualReader();
    const store = createLoginStatusStore(readMany);
    store.want("t1:0", ["a"]);
    store.want("t2:0", ["x"]);
    store.want("t1:0", ["a"]); // back to the first school: a fresh read is needed
    expect(calls).toHaveLength(3);
    call(0).resolve(login(["a"], ["a"])); // the very first read lands now
    await flush();
    expect(store.getSnapshot().logins.size).toBe(0);
    store.want("t1:0", ["a"]); // the third read is still out: no fourth
    expect(readMany).toHaveBeenCalledTimes(3);
  });

  it("shows an error for a failed read of what is on screen, and 'try again' reads only what is still unknown", async () => {
    const { readMany, call } = manualReader();
    const store = createLoginStatusStore(readMany);
    store.want("t1:0", ["a", "b"]);
    call(0).reject(new Error("rate limited"));
    await flush();
    expect(store.getSnapshot().error).toBe("rate limited");
    store.retry();
    expect(store.getSnapshot().error).toBeNull();
    expect(call(1).ids).toEqual(["a", "b"]);
    call(1).resolve(login(["a", "b"]));
    await flush();
    store.retry(); // nothing is unknown any more
    expect(readMany).toHaveBeenCalledTimes(2);
  });

  it("says something generic when the failure is not an Error", async () => {
    const { readMany, call } = manualReader();
    const store = createLoginStatusStore(readMany);
    store.want("t1:0", ["a"]);
    call(0).reject("nope");
    await flush();
    expect(store.getSnapshot().error).toBe("Could not load learner login details.");
  });

  it("stays quiet about a failed read for a page the person has already left", async () => {
    const { readMany, call } = manualReader();
    const store = createLoginStatusStore(readMany);
    store.want("t1:0", ["a"]);
    store.want("t1:0", ["b"]);
    call(0).reject(new Error("boom"));
    await flush();
    expect(store.getSnapshot().error).toBeNull();
    // ...and coming back to that page reads it again, because it is still unknown
    store.want("t1:0", ["a"]);
    expect(call(2).ids).toEqual(["a"]);
  });

  it("clears the error when the page changes, and when the column is hidden", async () => {
    const { readMany, call } = manualReader();
    const store = createLoginStatusStore(readMany);
    store.want("t1:0", ["a"]);
    call(0).reject(new Error("boom"));
    await flush();
    expect(store.getSnapshot().error).toBe("boom");
    store.want("t1:0", []);
    expect(store.getSnapshot().error).toBeNull();
    expect(readMany).toHaveBeenCalledTimes(1);
  });

  it("turns a reader that throws straight away into the same error", async () => {
    const store = createLoginStatusStore(() => { throw new Error("no client"); });
    store.want("t1:0", ["a"]);
    await flush();
    expect(store.getSnapshot().error).toBe("no client");
  });

  it("hands React the same snapshot until something changed, and tells listeners when it did", async () => {
    const { readMany, call } = manualReader();
    const store = createLoginStatusStore(readMany);
    const listener = vi.fn();
    const stop = store.subscribe(listener);
    store.want("t1:0", ["a"]);
    const first = store.getSnapshot();
    store.want("t1:0", ["a"]);
    expect(store.getSnapshot()).toBe(first);
    const callsBefore = listener.mock.calls.length;
    call(0).resolve(login(["a"], ["a"]));
    await flush();
    expect(store.getSnapshot()).not.toBe(first);
    expect(listener.mock.calls.length).toBe(callsBefore + 1);
    stop();
    store.want("t1:1", ["a"]);
    expect(listener.mock.calls.length).toBe(callsBefore + 1);
  });
});
