import { useEffect, useState } from "react";
import {
  apiInviteGuardian, apiRevokeGuardianInvitation, apiSetGuardianEmail, apiSmsStatus, guardianEmailProblem, guardianInviteMethod, smsCanSendNow, userMessage,
  type GuardianInvitation, type InvitationSent, type LearnerGuardianContact, type SmsInviteReason,
} from "@figbloom/shared";
import { Button } from "../ui/Button";
import { TextField } from "../ui/Field";
import type { ToastFn } from "../ui/Toast";

const shortDate = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

/** A one-time value (a code or a link) shown to the person who made it, with a copy button. It is not shown again. */
export function OneTimeValue({ label, value, note }: { label: string; value: string; note?: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      // Blocked clipboard: the value is selectable, so it can still be copied by hand.
    }
  }
  return (
    <div className="rounded-lg border border-line bg-page p-3">
      <div className="mb-1 text-[11.5px] font-semibold">{label}</div>
      <p data-testid="one-time-value" className="select-all break-all rounded-md border border-line bg-white px-2.5 py-1.5 font-mono text-[12.5px]">{value}</p>
      <div className="mt-2 flex items-center gap-3">
        <Button onClick={() => void copy()}>{copied ? "Copied" : "Copy"}</Button>
        {note && <span className="text-[11.5px] text-ink-faint">{note}</span>}
      </div>
    </div>
  );
}

/**
 * "Add e-mail" for a guardian the school knows only by phone number (or by nothing): an account cannot be made from a phone number, so
 * the school records an e-mail address and then invites them by e-mail. Saves with `PATCH .../guardians/{id}`; the list reloads and the
 * invite button then offers e-mail.
 */
function AddGuardianEmail({ tenantId, guardian, onSaved, toast }: {
  tenantId: string;
  guardian: LearnerGuardianContact;
  onSaved: () => void;
  toast: ToastFn;
}) {
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");

  async function save() {
    const bad = guardianEmailProblem(email);
    if (bad) {
      setProblem(bad);
      return;
    }
    setProblem("");
    setBusy(true);
    try {
      await apiSetGuardianEmail(tenantId, guardian.profile_id, email);
      toast(`E-mail saved for ${guardian.full_name}. You can invite them by e-mail now.`);
      setOpen(false);
      setEmail("");
      onSaved();
    } catch (err) {
      setProblem(userMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (!open) return <Button onClick={() => setOpen(true)} aria-label={`Add an e-mail address for ${guardian.full_name}`}>Add e-mail</Button>;
  return (
    <span className="flex flex-wrap items-start gap-2">
      <TextField
        id={`guardian-email-${guardian.profile_id}`}
        label={`E-mail for ${guardian.full_name}`}
        type="email"
        autoComplete="off"
        value={email}
        onChange={(e) => setEmail(e.target.value)}
        error={problem || undefined}
      />
      <span className="flex items-center gap-2 pt-[22px]">
        <Button disabled={busy || !email.trim()} onClick={() => void save()}>{busy ? "Saving…" : "Save e-mail"}</Button>
        <Button disabled={busy} onClick={() => { setOpen(false); setProblem(""); }}>Cancel</Button>
      </span>
    </span>
  );
}

/** Why a text did not go, in words for the school office. */
export function smsReasonText(reason: SmsInviteReason | undefined): string {
  switch (reason) {
    case "refused_limit": return "The school has used all its texts for this month.";
    case "invalid_number": return "The phone number on file is not a Kenyan mobile number.";
    case "failed": return "The text could not be sent.";
    default: return "Texts are not set up on this system.";
  }
}

type SentInvite = InvitationSent & { method: "email" | "sms"; phoneHint?: string | null; smsReason?: SmsInviteReason };

/** What the office sees right after inviting: where the invitation went, or the one-time code to hand over. Never a code for a texted link. */
export function SentNotice({ sent, origin }: { sent: SentInvite; origin: string }) {
  if (sent.delivery === "sms_sent") {
    return (
      <span role="status" data-testid="texted-notice" className="text-[12px] text-ink-muted">
        Texted to {sent.phoneHint ?? "their phone"}. They open the link, choose a password and are texted a login ID. It works once and ends {shortDate(sent.expiresAt)}. There is no code to hand over.
      </span>
    );
  }
  if (sent.delivery === "sent") {
    return (
      <span role="status" className="text-[12px] text-ink-muted">
        Sent by {sent.method === "email" ? "e-mail" : "SMS"}. It works once and ends {shortDate(sent.expiresAt)}.
      </span>
    );
  }
  return (
    <span className="grid gap-1.5">
      <span role="status" className="text-[12px] text-warn-ink">
        {sent.method === "sms" ? smsReasonText(sent.smsReason) : sent.delivery === "failed" ? "The message could not be sent." : "Messages are not set up on this system, so nothing was sent."} Give them this code yourself.
        {" "}They enter it at {`${origin}/accept-invite`}, with {sent.method === "email" ? "the e-mail address" : "the phone number"} you have for them.
        {sent.method === "sms" && " A code handed over like this only works for someone who already has an account and is signed in."}
      </span>
      {sent.token && <OneTimeValue label="Invitation code" value={sent.token} note={`Works once, ends ${shortDate(sent.expiresAt)}. Shown only now.`} />}
    </span>
  );
}

/** The note under the invite button for a guardian known only by phone. */
export function SmsOnlyNote({ name, smsOn }: { name: string; smsOn: boolean }) {
  return (
    <span data-testid="sms-only-note" className="text-[12px] text-ink-faint">
      {smsOn
        ? `Only a phone number is on file for ${name}. The invitation link is texted to it; they open it, choose a password and are texted a login ID to sign in with. No e-mail address is needed.`
        : `Only a phone number is on file for ${name}, and texts are off or used up here. A code handed over by hand can only be accepted by someone who already has an account. Add an e-mail address so they can be invited to make one.`}
    </span>
  );
}

/** True when this school can send texts now (SMS is set up and the month's texts are not all used). */
function useSmsOn(tenantId: string, wanted: boolean): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    void apiSmsStatus(tenantId).then((s) => { if (live) setOn(smsCanSendNow(s)); }, () => { if (live) setOn(false); });
    return () => { live = false; };
  }, [tenantId, wanted]);
  return on;
}

/**
 * Invite one guardian of one learner to sign in (the new API: an invitation per guardian record and learner, by e-mail or SMS),
 * send it again (a new invitation replaces the open one) or cancel the open one. When the message could not be sent (no provider
 * set up, or it failed) the server gives the single-use code once, and it is shown here for the school to hand over.
 * Nothing is sent from a local API.
 */
export function GuardianInviteControl({ tenantId, learnerId, guardian, pending, onChanged, toast }: {
  tenantId: string;
  learnerId: string;
  /** `profile_id` is the guardian record's id on the API. */
  guardian: LearnerGuardianContact;
  pending: GuardianInvitation | undefined;
  onChanged: () => void;
  toast: ToastFn;
}) {
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<SentInvite | null>(null);
  const method = guardianInviteMethod(guardian);
  const smsOn = useSmsOn(tenantId, method === "sms");

  async function send() {
    if (!method) return;
    setBusy(true);
    try {
      setSent(await apiInviteGuardian({ tenantId, guardianId: guardian.profile_id, learnerId, method }));
      onChanged();
    } catch (err) {
      toast(`Could not invite ${guardian.full_name}: ${userMessage(err)}`, "error");
    } finally {
      setBusy(false);
    }
  }

  async function cancel() {
    if (!pending) return;
    setBusy(true);
    try {
      await apiRevokeGuardianInvitation(tenantId, pending.id);
      setSent(null);
      toast(`Invitation for ${guardian.full_name} cancelled.`);
      onChanged();
    } catch (err) {
      toast(`Could not cancel: ${userMessage(err)}`, "error");
    } finally {
      setBusy(false);
    }
  }

  if (!method) {
    return (
      <span className="flex flex-wrap items-center gap-2">
        <span className="text-[12px] text-ink-faint">No e-mail or phone to send an invitation to.</span>
        <AddGuardianEmail tenantId={tenantId} guardian={guardian} onSaved={onChanged} toast={toast} />
      </span>
    );
  }

  return (
    <span className="grid gap-1.5">
      <span className="flex flex-wrap items-center gap-2">
        {pending && !sent && (
          <span className="text-[12px] text-ink-muted">
            {pending.method === "sms" && pending.deliveryStatus === "sent" ? `Texted to ${pending.contactHint}` : `Invited (${pending.contactHint})`}, open until {shortDate(pending.expiresAt)}.
          </span>
        )}
        <Button disabled={busy} onClick={() => void send()} aria-label={`${pending ? "Send again to" : "Invite"} ${guardian.full_name}`}>
          {busy ? "Sending…" : pending ? "Send again" : `Invite by ${method === "email" ? "e-mail" : "SMS"}`}
        </Button>
        {pending && <Button disabled={busy} onClick={() => void cancel()}>Cancel invitation</Button>}
      </span>
      {method === "sms" && (
        <span className="grid gap-1.5">
          <SmsOnlyNote name={guardian.full_name} smsOn={smsOn} />
          {!smsOn && <AddGuardianEmail tenantId={tenantId} guardian={guardian} onSaved={onChanged} toast={toast} />}
        </span>
      )}
      {sent && <SentNotice sent={sent} origin={window.location.origin} />}
    </span>
  );
}
