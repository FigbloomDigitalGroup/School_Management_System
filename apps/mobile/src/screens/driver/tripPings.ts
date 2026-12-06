import { enqueueLocationPing, isApiError, newIdempotencyKey, pingLocation, type LocationPingInput } from "@figbloom/shared";
import { queue } from "../../storage";

/**
 * What the driver's phone does with each GPS fix of a live trip (FIG-1907): send it, or keep it on the phone when it cannot go.
 *
 * Every fix gets its idempotency key HERE, once, and the live attempt and the held copy both carry it, so a ping the server took but
 * whose answer the phone never saw is the same request when it is tried again (shared/queue.ts keeps it with the held ping; a restart or a
 * crash does not change it). Nothing is ever dropped: a ping that cannot be sent is held, whatever the reason.
 */

/** Said when the server ends the session in the middle of a trip. The trip itself is still on the road: only the phone's tracking stops. */
export const SIGNED_OUT_MID_TRIP =
  "You have been signed out, so this bus is no longer being tracked. Tap Sign out, then sign in again to carry on with the trip. "
  + "Location updates already taken are saved on this phone and go out once you are back in.";

export type PingOutcome =
  /** The server has it. */
  | "sent"
  /** It could not go (no signal, a server in trouble): held on the phone, and tried again later with the same key. */
  | "held"
  /** The session is gone (a 401): held, and nothing else is tried, because every later call would be refused the same way. The screen stops tracking. */
  | "signed-out";

/** The server (or the client, with no token to send) said this phone is not signed in. */
export function isSessionGone(err: unknown): boolean {
  return isApiError(err) && err.status === 401;
}

export interface PingDeps {
  ping(input: LocationPingInput): Promise<void>;
  hold(input: LocationPingInput): Promise<unknown>;
}

const phoneDeps: PingDeps = {
  ping: pingLocation,
  hold: (input) => enqueueLocationPing(queue, input),
};

/**
 * Sends one fix, or holds it. Does not throw for a ping that failed, only for a phone that cannot even save it. The caller sends what
 * is held afterwards (`queue.flush()`), except after "signed-out": that would only be refused again.
 */
export async function sendOrHoldPing(fix: LocationPingInput, deps: PingDeps = phoneDeps): Promise<PingOutcome> {
  const input: LocationPingInput = { ...fix, idempotencyKey: newIdempotencyKey() };
  try {
    await deps.ping(input);
    return "sent";
  } catch (err) {
    await deps.hold(input);
    return isSessionGone(err) ? "signed-out" : "held";
  }
}

/** Keeps a fix that arrived after the session ended: no call is made, and it gets a key like any other. */
export function holdPing(fix: LocationPingInput, deps: Pick<PingDeps, "hold"> = phoneDeps): Promise<unknown> {
  return deps.hold({ ...fix, idempotencyKey: newIdempotencyKey() });
}
