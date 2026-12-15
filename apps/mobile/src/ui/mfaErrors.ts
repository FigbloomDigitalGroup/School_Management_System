import { isApiError, userMessage } from "@figbloom/shared";

/** What was being answered: a 6-digit code, a recovery code or the account password. */
export type Answer = "code" | "recovery" | "password";

const WRONG: Record<Answer, string> = {
  code: "That code is not right. Wait for the next one and try again.",
  recovery: "That recovery code is not right, or was used already.",
  password: "That password is not right.",
};

/**
 * The sentence for a failed answer, from what the API said. A 401 on these calls means the answer was wrong (the client keeps
 * the session: `keepSessionOn401`), so it gets our wording and never the server's "Invalid MFA code". A throttle is handled by the
 * caller's countdown before it gets here; everything else (offline, a busy server, a fault) is `userMessage`.
 */
export function wrongAnswerMessage(err: unknown, what: Answer): string {
  return isApiError(err) && err.code === "unauthorized" ? WRONG[what] : userMessage(err);
}
