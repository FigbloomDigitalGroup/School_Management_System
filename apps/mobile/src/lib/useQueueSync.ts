import { useEffect } from "react";
import { AppState } from "react-native";
import { onApi, startPolling } from "@figbloom/shared";
import { queue } from "../storage";

/** How often to try again while something is waiting and the phone still believes it has signal. */
const RETRY_MS = 60_000;

/**
 * Ties the queue to the signed-in teacher and keeps it draining: once now (a
 * register held from an earlier session goes out as soon as the app opens, not
 * only when a screen that uses the queue is visited), whenever the app comes
 * back to the foreground, and every minute for the "has signal but the server
 * isn't answering" case that raises no event.
 *
 * On an API build the minute is the shared poll (api/poll.ts, FIG-1907): it waits for one drain to end before it
 * counts the minute again, so a slow server never gets a second drain on top of the first, and it pauses while the app
 * is in the background (AppState, lib/pollEnv.ts) and drains once when the app is in front again. A background drain
 * would use the network, and every request counts as activity to the API's idle timer. The driver's pings do not
 * depend on this: the trip's own tracker sends and drains from the background service (screens/driver/Trip.tsx).
 * A Supabase build keeps its plain timer exactly as it was.
 */
export function useQueueSync(userId: string): void {
  // Set while rendering, not in the effect below: a screen's own flush-on-mount
  // effect runs before this component's, and must already see who is signed in.
  queue.setUser(userId);
  useEffect(() => {
    const drain = () => { void queue.flush().catch(() => {}); };
    drain();
    const sub = AppState.addEventListener("change", (state) => { if (state === "active") drain(); });
    if (onApi()) {
      const stop = startPolling(() => queue.flush(), { intervalMs: RETRY_MS });
      return () => { sub.remove(); stop(); };
    }
    const timer = setInterval(drain, RETRY_MS);
    return () => { sub.remove(); clearInterval(timer); };
  }, [userId]);
}
