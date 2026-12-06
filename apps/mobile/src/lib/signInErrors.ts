import { isApiError, SchoolNotFoundError, userMessage, type MeView } from "@figbloom/shared";

/**
 * What the sign-in screen of an API build says when something goes wrong, in plain words (FIG-1907). The API deliberately
 * answers a wrong password, an unknown login ID, a disabled account and a suspended school with the same 401, and an
 * unknown or suspended school address with the same 404 (apps/api: no enumeration), so the screen cannot tell those apart
 * and does not pretend to. What it can tell: a throttle (429: "locked out", with the seconds to wait, handled by the
 * screen's countdown, ui/lockout.ts), no signal, a busy server.
 */

/** How the person is signing in, for the wording of a wrong answer. */
export type SignInHow = "email" | "id";

/** "Check the email and password." and "Check your ID and password." are the words of the Supabase sign-in too. */
export function signInErrorMessage(err: unknown, how: SignInHow): string {
  if (err instanceof SchoolNotFoundError) return err.message;
  if (isApiError(err) && err.code === "unauthorized") return how === "email" ? "Check the email and password." : "Check your ID and password.";
  return userMessage(err);
}

/** The server could not be reached at all (no signal, or it did not answer in time): a retry may work, nothing is wrong with the answer. */
export function isNoSignal(err: unknown): boolean {
  return isApiError(err) && (err.code === "network_error" || err.code === "timeout");
}

/**
 * Every school the person belongs to is suspended (and they are not a platform user): the only way an API sign-in tells a
 * suspended school, because the school's own address and login ID answer like ones that do not exist. A suspended school
 * refuses every call but the sign-in ones, so the screen says so instead of failing the next three requests.
 */
export function allSchoolsSuspended(me: Pick<MeView, "memberships" | "user">): boolean {
  if (me.user.platform_role) return false;
  return me.memberships.length > 0 && me.memberships.every((m) => m.tenantStatus === "suspended");
}
