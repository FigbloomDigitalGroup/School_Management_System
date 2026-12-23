/**
 * How a member of staff is invited to sign in on the new API (apps/api migration 204). A driver can be invited by text message as well
 * as by e-mail; everyone else by e-mail only.
 */
export type StaffInviteMethod = "email" | "sms";

/** The methods offered for this member of staff, in the order the card shows them. */
export function staffInviteMethods(role: string): StaffInviteMethod[] {
  return role === "driver" ? ["sms", "email"] : ["email"];
}

/**
 * The method the card opens on. A driver opens on a text message unless their record has an e-mail address and no phone number: most
 * drivers have a phone and no e-mail, which is why they can be invited by text at all.
 */
export function defaultStaffInviteMethod(staff: { role: string; email: string | null; phone: string | null }): StaffInviteMethod {
  if (staff.role !== "driver") return "email";
  const hasEmail = Boolean(staff.email?.trim());
  const hasPhone = Boolean(staff.phone?.trim());
  return hasEmail && !hasPhone ? "email" : "sms";
}

/** What the card says once the text went. */
export function textedInviteNote(phoneHint: string | null, endsOn: string): string {
  return `Invitation texted to ${phoneHint ?? "their phone"}. It ends on ${endsOn}. Sending it again replaces this one.`;
}
