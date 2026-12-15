/**
 * Which learners on the People page already have a login (the API build reads one `student-account` per visible learner).
 *
 * This is kept outside the page's effects on purpose. The page re-renders its row list whenever the roster is refreshed
 * in the background, and an effect that cancels itself on every change threw away reads that were still on their way and
 * started them all again (two reads per learner when you came back to the page). The store keeps three rules instead:
 *   - a learner already read, or being read, in this scope is never asked for again;
 *   - a read that finishes after the person moved to another page is kept (it is still true), not thrown away;
 *   - a read that fails only shows an error when it was for something still on screen, and "try again" asks for just
 *     the learners that are still unknown.
 * A scope is one school at one reload (`tenantId:reloadKey`); moving to another scope forgets everything and ignores
 * whatever the old one's reads bring back.
 */

export type LoginStatusSnapshot = {
  scope: string;
  /** Login id by learner id; null means the learner has no login. A learner that is missing has not been read yet. */
  logins: ReadonlyMap<string, string | null>;
  error: string | null;
};

export type LoginStatusStore = {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => LoginStatusSnapshot;
  /** What is on screen now. An empty list (nothing to show, or the column is hidden) clears any error. */
  want: (scope: string, ids: readonly string[]) => void;
  /** Asks again for the learners on screen that are still unknown, after a failed read. */
  retry: () => void;
};

const NO_LOGINS: ReadonlyMap<string, string | null> = new Map();

export function createLoginStatusStore(
  readMany: (ids: string[]) => Promise<Map<string, string | null>>,
): LoginStatusStore {
  let scope = "";
  // Counts the times the scope changed, so a read from before a change is told apart even if the scope text comes back.
  let generation = 0;
  let wanted: readonly string[] = [];
  let known: ReadonlyMap<string, string | null> = NO_LOGINS;
  let error: string | null = null;
  const inFlight = new Set<string>();
  const listeners = new Set<() => void>();
  let snapshot: LoginStatusSnapshot = { scope, logins: known, error };

  function publish(): void {
    snapshot = { scope, logins: known, error };
    for (const listener of [...listeners]) listener();
  }

  function startReads(): void {
    const ids = wanted.filter((id) => !known.has(id) && !inFlight.has(id));
    if (ids.length === 0) return;
    const startedIn = generation;
    for (const id of ids) inFlight.add(id);
    const settle = (): boolean => {
      // Another scope's reads are not this scope's business: drop them without touching anything.
      if (generation !== startedIn) return false;
      for (const id of ids) inFlight.delete(id);
      return true;
    };
    let read: Promise<Map<string, string | null>>;
    try { read = readMany(ids); } catch (err) { read = Promise.reject(err); }
    void read.then(
      (statuses) => {
        if (!settle()) return;
        known = new Map([...known, ...statuses]);
        publish();
      },
      (err: unknown) => {
        if (!settle()) return;
        // A failure for learners the person has already paged away from is not worth interrupting them with.
        if (!ids.some((id) => wanted.includes(id))) return;
        error = err instanceof Error ? err.message : "Could not load learner login details.";
        publish();
      },
    );
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => snapshot,
    want(nextScope, ids) {
      let changed = false;
      if (nextScope !== scope) {
        scope = nextScope;
        generation += 1;
        known = NO_LOGINS;
        inFlight.clear();
        changed = true;
      }
      wanted = ids;
      if (error !== null) { error = null; changed = true; }
      startReads();
      if (changed) publish();
    },
    retry() {
      if (error !== null) { error = null; publish(); }
      startReads();
    },
  };
}
