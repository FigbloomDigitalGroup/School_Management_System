import { AppState, type AppStateStatus } from "react-native";
import { onApi, POLL_MS, setDefaultPollEnvironment, type PollEnvironment } from "@figbloom/shared";

/**
 * How long the phone waits between asks on the API build, which has no push channel (apps/api: no websocket, no server-sent events), so
 * a screen that was live on Supabase asks again. The values are the owner's in Linear FIG-1907: buses every 10 s, an open chat every 5 s,
 * lists every 30-60 s. They come from the shared POLL_MS (api/poll.ts) because the shared `subscribe*` functions use those same
 * numbers on the web too; src/lib/pollEnv.test.ts pins them to the note. Why not faster: every ask counts as activity to the API's idle
 * timer (15 min for staff, 30 for guardians, `apps/api/docs/PHONE-SESSIONS.md`) and costs battery and data.
 */
export const PHONE_POLL_MS = {
  /** Bus positions, a parent's view of their child's bus, the gate: 10 s. */
  bus: POLL_MS.live,
  /** A chat that is open on screen: 4.5 s (the note says 5 s; this is the web's value, and it is under it). */
  chat: POLL_MS.thread,
  /** Lists someone has open: announcements, visits, alerts: 30 s. */
  list: POLL_MS.list,
  /** Badges on a screen that is always mounted (unread counts): 60 s, the long end of "30-60 s". */
  badge: POLL_MS.badge,
} as const;

/**
 * A recheck that a screen runs of its own beside the shared `subscribe*` helpers: `supabaseMs` is the phone's old safety-net wait (behind
 * realtime), `apiMs` the wait on the API build, where asking is the only way news arrives. Supabase builds keep their old number.
 */
export function recheckMs(supabaseMs: number, apiMs: number): number {
  return onApi() ? apiMs : supabaseMs;
}

/** What polling needs from AppState: the real one in the app, a stand-in in tests. */
export interface AppStateLike {
  currentState: AppStateStatus;
  addEventListener(type: "change", listener: (state: AppStateStatus) => void): { remove(): void };
}

/** In front of the person: "active", or "unknown" before the first report (better one ask too many than a screen that never refreshes). */
const inFront = (state: AppStateStatus): boolean => state === "active" || state === "unknown";

/**
 * The phone's answer to "can a person see the app": polls pause while it is backgrounded or inactive (iOS: the app switcher, the
 * notification shade, a call) and do one catch-up ask the moment it is in front again (api/poll.ts does the asking; this only says when).
 * There is no `onInput`: a phone has no key, pointer or scroll events to hear without a handler at the root of the app, so the web's
 * pause after ten minutes with no input is off here (an owner question, PHONE-SESSIONS.md).
 *
 * One AppState listener however many polls there are: the first poll adds it, the last one out removes it.
 */
export function createPhonePollEnvironment(appState: AppStateLike = AppState): PollEnvironment {
  const subscribers = new Set<() => void>();
  let subscription: { remove(): void } | null = null;
  let current: AppStateStatus = appState.currentState;
  return {
    now: () => Date.now(),
    after: (fn, ms) => {
      const handle = setTimeout(fn, ms);
      return () => clearTimeout(handle);
    },
    // While a listener is attached the state it reported is the truth; before that, ask AppState.
    visible: () => inFront(subscription ? current : appState.currentState),
    onVisibility: (cb) => {
      const entry = () => cb();
      subscribers.add(entry);
      if (!subscription) {
        current = appState.currentState;
        subscription = appState.addEventListener("change", (state) => {
          current = state;
          for (const s of [...subscribers]) s();
        });
      }
      return () => {
        subscribers.delete(entry);
        if (subscribers.size === 0 && subscription) { subscription.remove(); subscription = null; }
      };
    },
  };
}

/** Makes every poll that passes no `env` of its own (all the shared `subscribe*` helpers, the screens' own) pause in the background. Call once, at start-up. */
export function installPhonePollEnvironment(appState: AppStateLike = AppState): PollEnvironment {
  const env = createPhonePollEnvironment(appState);
  setDefaultPollEnvironment(env);
  return env;
}
