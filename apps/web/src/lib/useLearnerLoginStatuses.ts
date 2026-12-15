import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createLoginStatusStore, type LoginStatusStore } from "./learnerLoginStatuses";

const NO_LOGINS: ReadonlyMap<string, string | null> = new Map();

/**
 * The login of each learner on screen, read once per learner per scope (see learnerLoginStatuses.ts for why this is not a
 * plain effect). `scope` is what makes a cached answer stale (school + reload counter); `ids` are the learners on screen;
 * `enabled` is false when the column is hidden, which asks for nothing.
 */
export function useLearnerLoginStatuses(opts: {
  enabled: boolean;
  scope: string;
  ids: readonly string[];
  readMany: (ids: string[]) => Promise<Map<string, string | null>>;
}): { logins: ReadonlyMap<string, string | null>; error: string | null; retry: () => void } {
  const { enabled, scope, ids, readMany } = opts;
  // The store lives as long as the page and always calls the newest reader, so the caller can pass an inline function.
  const readerRef = useRef(readMany);
  useEffect(() => { readerRef.current = readMany; });
  const [store] = useState<LoginStatusStore>(() => createLoginStatusStore((toRead) => readerRef.current(toRead)));
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);

  // A string key keeps the effect from firing on every render for a list that is equal but is a new array.
  const key = enabled ? ids.join("\n") : "";
  useEffect(() => {
    store.want(scope, key === "" ? [] : key.split("\n"));
  }, [store, scope, key]);

  // On the render where the scope has just changed, the store still holds the old scope's answers: show none of them.
  return { logins: snapshot.scope === scope ? snapshot.logins : NO_LOGINS, error: snapshot.error, retry: store.retry };
}
