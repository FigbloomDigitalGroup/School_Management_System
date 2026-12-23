import type { GuardianInvitationPreview } from "@figbloom/shared";
import { Button } from "../../components/ui/Button";

/**
 * The parts of the `/accept-invite` guardian page that are plain words and plain markup, so they can be tested without a router.
 *
 * Three kinds of guardian invitation reach this page:
 *  - e-mail: the person types the e-mail back; a new account is their e-mail address;
 *  - a phone invitation whose link was TEXTED (apps/api/docs/SMS.md): `existingAccount` is false, the person types the phone number
 *    back, chooses a password, and is shown (and texted) a parent login ID and the school code to sign in with;
 *  - a phone invitation whose code the office handed over: it only joins an account the person is already signed in to.
 */
export interface GuardianInviteWords {
  intro: string;
  contactLabel: string;
  contactHint: string;
  /** Shown above the form when the person must sign in to an existing account first; null when they need not. */
  signInNote: string | null;
  /** True when this acceptance will make a phone-only account (so the page ends on the login ID). */
  makesPhoneAccount: boolean;
}

export function guardianInviteWords(preview: GuardianInvitationPreview, signedIn: boolean | null): GuardianInviteWords {
  const byEmail = preview.contactMethod === "email";
  const relationship = preview.relationship.trim().toLowerCase();
  const as = relationship ? ` as their ${relationship}` : "";
  const makesPhoneAccount = !byEmail && !preview.existingAccount;
  const intro = `${preview.schoolName} has invited you to follow a learner's school life${as}. ${
    preview.existingAccount
      ? "Confirm below to add the school to your account."
      : makesPhoneAccount
        ? "Confirm below and choose a password. You will then get a login ID to sign in with."
        : "Confirm below and choose a password."
  }`;
  const signInNote = preview.existingAccount && signedIn === false
    ? `${byEmail ? "This e-mail address already has an account." : "This invitation was made for a phone number, so it joins an account you already have."} Sign in to it first, then come back to this page and enter your code again.${
        byEmail ? "" : " If you do not have an account yet, ask the school office to text you a new invitation."
      }`
    : null;
  return {
    intro,
    contactLabel: byEmail ? "Your e-mail address" : "Your phone number",
    contactHint: byEmail
      ? "The e-mail address the school has for you. It is what you will sign in with."
      : makesPhoneAccount
        ? "The phone number this invitation was texted to."
        : "The phone number the school has for you, written the way the school wrote it.",
    signInNote,
    makesPhoneAccount,
  };
}

/** What the page says when the acceptance made a phone-only account: the login ID and school code, once, and a way to sign in. */
export function PhoneAccountDone({ schoolName, loginId, schoolCode, texted, onSignIn }: {
  /** Unknown on a driver's invitation (the staff accept call does not name the school): the heading then says "You are in". */
  schoolName?: string;
  loginId: string;
  schoolCode: string;
  texted: boolean;
  onSignIn: () => void;
}) {
  return (
    <>
      <h2 className="text-[22px] font-semibold tracking-tight">{schoolName ? `You are in at ${schoolName}` : "You are in"}</h2>
      <div className="mt-5 rounded-xl border border-line bg-white p-5">
        <p data-testid="phone-account-ids" className="text-body">
          Your login ID: <strong className="font-mono">{loginId}</strong> · School code: <strong className="font-mono">{schoolCode}</strong>
        </p>
        <p className="mt-2 text-[12.5px] text-ink-muted">
          Sign in with the school code, this login ID and the password you just chose.{" "}
          {texted ? "We have also texted the login ID to your phone." : "We could not text the login ID to your phone, so write it down."}
        </p>
        <div className="mt-4">
          <Button type="button" variant="primary" block onClick={onSignIn}>Sign in</Button>
        </div>
      </div>
    </>
  );
}
