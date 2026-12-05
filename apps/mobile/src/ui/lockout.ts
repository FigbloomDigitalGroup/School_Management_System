/**
 * The lock-out countdown, as plain functions (no React Native, so Vitest runs them in Node).
 *
 * What it is based on. apps/api answers a throttled two-step or password attempt with HTTP 429, the code `rate_limited`
 * and a `Retry-After` header in whole seconds (apps/api/src/modules/auth/mfaPolicy.ts: after 10 wrong codes in 15
 * minutes it is the time left in that window; the burst limit, 5 attempts then one a minute, says how long until the next
 * token). packages/shared turns that header into `ApiError.retryAfterSeconds`. There is no body field for it. So the
 * countdown starts from `retryAfterSeconds`; only when a 429 arrives without the header is a fixed wait used instead.
 */

/** Used when the server throttled the attempt but did not say for how long. */
export const LOCKOUT_FALLBACK_SECONDS = 30;

/** No wait is trusted beyond this: the server's longest real wait is the 15-minute window, and a wrong header must not strand a person. */
export const LOCKOUT_MAX_SECONDS = 15 * 60;

/** How long to wait, from an error thrown by the API client: null when the error is not a throttle. */
export function lockoutSecondsFrom(err: unknown): number | null {
  if (typeof err !== "object" || err === null) return null;
  const { code, retryAfterSeconds } = err as { code?: unknown; retryAfterSeconds?: unknown };
  if (code !== "rate_limited") return null;
  const said = typeof retryAfterSeconds === "number" && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0;
  return Math.min(said ? Math.ceil(retryAfterSeconds as number) : LOCKOUT_FALLBACK_SECONDS, LOCKOUT_MAX_SECONDS);
}

/** Whole seconds left until `endsAt`, rounded up so the display reads 0:01 until the last moment and never 0:00 while still locked. */
export function secondsUntil(endsAt: number, now: number): number {
  return Math.max(0, Math.ceil((endsAt - now) / 1000));
}

/** `0:42`, `1:05`, `12:00`: for a button label and a line of text. */
export function formatCountdown(seconds: number): string {
  const whole = Math.max(0, Math.ceil(seconds));
  const m = Math.floor(whole / 60);
  const s = whole % 60;
  return `${m}:${s < 10 ? "0" : ""}${s}`;
}

/** `42 seconds`, `1 minute 5 seconds`, `2 minutes`: for a screen reader, which reads `0:42` as a time of day. */
export function spokenCountdown(seconds: number): string {
  const whole = Math.max(0, Math.ceil(seconds));
  const m = Math.floor(whole / 60);
  const s = whole % 60;
  const minutes = m === 1 ? "1 minute" : `${m} minutes`;
  const secs = s === 1 ? "1 second" : `${s} seconds`;
  if (m === 0) return secs;
  return s === 0 ? minutes : `${minutes} ${secs}`;
}
