import type { MfaStatus } from "@figbloom/shared";

/** What the account page's "Two-step verification" card shows and offers, worked out from `GET /v1/auth/mfa/status` (no screen code). */
export interface TwoStepView {
  /** "On" when a factor is set up. Otherwise "Off" where two-step is optional, "Not set up" where the role decides. */
  badge: "On" | "Off" | "Not set up";
  text: string;
  /** The person may turn it on from this page (only where the server makes it optional: otherwise it is set up at sign-in). */
  canSetUp: boolean;
  canTurnOff: boolean;
  canMakeNewCodes: boolean;
}

/**
 * Under `MFA_ENFORCEMENT=optional` nobody is forced and a person who has it set up is asked for the code at every sign-in, so the card
 * offers "Set up" to anyone without it and "Turn off" to anyone with it. Under `enforce` it is as it was: the server asks the people their
 * role needs it of, sets it up at their sign-in, and only lets the others turn it off (docs/web-on-api/account-and-access.md, finding 18).
 */
export function twoStepView(status: Pick<MfaStatus, "required" | "enrolled" | "enforcement">): TwoStepView {
  const optional = status.enforcement === "optional";
  if (!status.enrolled) {
    if (optional) {
      return {
        badge: "Off",
        text: "Two-step verification is optional. If you turn it on, you are asked for a 6-digit code from an authenticator app each time you sign in. Devices where you are already signed in ask for a code the next time you use them.",
        canSetUp: true,
        canTurnOff: false,
        canMakeNewCodes: false,
      };
    }
    return {
      badge: "Not set up",
      text: status.required
        ? "Your role needs it. You will be asked to set it up the next time you sign in."
        : "Your role is not asked for a second step, so there is nothing to set up. If you are given an admin area that handles money (Fees), you will be asked to set it up when you next sign in.",
      canSetUp: false,
      canTurnOff: false,
      canMakeNewCodes: false,
    };
  }
  if (optional) {
    return {
      badge: "On",
      text: "You turned it on, so you are asked for a 6-digit code each time you sign in. If you lose your phone, use a recovery code, then make new codes here. You can turn it off here.",
      canSetUp: false,
      canTurnOff: true,
      canMakeNewCodes: true,
    };
  }
  return {
    badge: "On",
    text: status.required
      ? "Your role needs it, so it cannot be turned off. If you lose your phone, use a recovery code, then make new codes here."
      : "You have it set up, but your role is not asked for the code when you sign in.",
    canSetUp: false,
    canTurnOff: !status.required,
    canMakeNewCodes: true,
  };
}
