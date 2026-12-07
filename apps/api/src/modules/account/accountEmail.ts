import type { AccountMessage } from "./notifier.js";
import { INVITATION_TTL_HOURS, ORG_SIGNUP_SETUP_TTL_DAYS, ORG_SIGNUP_VERIFY_TTL_HOURS, RESET_TTL_MINUTES } from "./service.js";
import { GUARDIAN_INVITATION_TTL_HOURS } from "./guardianLinking.js";

export interface AccountEmail {
  subject: string;
  text: string;
  html: string;
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function render(subject: string, lead: string, action: string, link: string, after: string): AccountEmail {
  const text = `${lead}\n\n${action}:\n${link}\n\n${after}\n\nFigBloom School Management`;
  const html =
    `<p>${escapeHtml(lead)}</p>` +
    `<p><a href="${escapeHtml(link)}">${escapeHtml(action)}</a></p>` +
    `<p>If the button does not work, copy this address into your browser:<br>${escapeHtml(link)}</p>` +
    `<p>${escapeHtml(after)}</p>` +
    `<p>FigBloom School Management</p>`;
  return { subject, text, html };
}

/** The e-mail for one account message, or null when this kind is not sent by e-mail. */
export function accountEmail(message: AccountMessage, linkBaseUrl: string): AccountEmail | null {
  const token = encodeURIComponent(message.token);
  switch (message.kind) {
    case "invitation":
      return render(
        "You're invited to FigBloom",
        "You have been invited to FigBloom School Management.",
        "Accept the invitation and choose your password",
        `${linkBaseUrl}/accept-invite?token=${token}`,
        `The link works once and expires in ${INVITATION_TTL_HOURS} hours. If you did not expect this e-mail, you can ignore it.`,
      );
    case "password_reset":
      return render(
        "Reset your FigBloom password",
        "We received a request to reset the password for this e-mail address.",
        "Choose a new password",
        `${linkBaseUrl}/reset-password?token=${token}`,
        `The link works once and expires in ${RESET_TTL_MINUTES} minutes. If you did not ask for this, ignore this e-mail: your password stays the same.`,
      );
    case "guardian_invitation":
      // The single-invitation route sends no address (the school hands the code or QR over), and `send` answers `not_configured`
      // for an empty address before it gets here, so it is unchanged. The bulk route (docs/BULK-INVITATIONS.md) sends the
      // guardian's own e-mail address; the page behind the link asks the guardian to type that address back and to confirm.
      // No learner, school or person name is in the message.
      return render(
        "You're invited to FigBloom",
        "Your school has invited you to FigBloom School Management, to see your child's school information.",
        "Open the invitation",
        `${linkBaseUrl}/accept-invite?token=${token}`,
        `You will be asked to type this e-mail address and to confirm that you are the learner's parent or guardian. The link works once and expires in ${GUARDIAN_INVITATION_TTL_HOURS} hours. If you did not expect this e-mail, you can ignore it.`,
      );
    // The three organisation sign-up messages carry no text typed by the person (no name, no organisation): the address alone says who.
    case "org_signup_verify":
      return render(
        "Confirm your e-mail address for FigBloom",
        "Someone asked to register an organisation on FigBloom School Management with this e-mail address.",
        "Confirm this e-mail address",
        `${linkBaseUrl}/signup/verify?token=${token}`,
        `The link works once and expires in ${ORG_SIGNUP_VERIFY_TTL_HOURS} hours. After you confirm, our team reviews the request and writes to you again. If this was not you, ignore this e-mail: nothing is created until you confirm.`,
      );
    case "org_signup_approved":
      return render(
        "Your FigBloom organisation is approved",
        "Your request to register an organisation on FigBloom School Management has been approved.",
        "Choose your password",
        `${linkBaseUrl}/reset-password?token=${token}`,
        `The link works once and expires in ${ORG_SIGNUP_SETUP_TTL_DAYS} days. After you choose a password, sign in with this e-mail address.`,
      );
    case "org_signup_rejected": {
      const lead = "Thank you for asking to register an organisation on FigBloom School Management. We could not approve the request.";
      const after = "If you think this is a mistake, reply to the e-mail you have from us or write to the FigBloom team.";
      return {
        subject: "About your FigBloom organisation request",
        text: `${lead}\n\n${after}\n\nFigBloom School Management`,
        html: `<p>${escapeHtml(lead)}</p><p>${escapeHtml(after)}</p><p>FigBloom School Management</p>`,
      };
    }
  }
}
