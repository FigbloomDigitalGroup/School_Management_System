import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { apiDeleteOwnAccount, userMessage } from "@figbloom/shared";
import { Button } from "../ui/Button";
import { TextArea, TextField } from "../ui/Field";
import { Modal } from "../ui/Modal";
import { AccountCard } from "./AccountCard";

/**
 * Self-service account deletion on the API build (FIG-1877). Explains clearly what is scrubbed vs kept by
 * the school, opens a confirmation modal requiring `DELETE` (plus optional reason), runs step-up reauth/MFA
 * transparently through the API client's handlers, and sends the user back to `/signin`.
 */
export function DeleteAccountCard() {
  const nav = useNavigate();
  const [open, setOpen] = useState(false);

  return (
    <AccountCard
      id="delete-account"
      title="Delete account"
      lead="Permanently disable your sign-in and remove your personal contact details from your profile."
    >
      <div className="grid gap-3">
        <p className="text-[12.5px] leading-relaxed text-ink-muted">
          Your sign-in, saved sessions, and profile contact details are permanently removed. School records that
          the school is legally required to keep (such as fee receipts, attendance registers, and exam marks) remain
          with the school.
        </p>
        <div>
          <Button variant="danger" onClick={() => setOpen(true)}>
            Delete my account…
          </Button>
        </div>
      </div>
      {open && (
        <DeleteAccountModal
          onClose={() => setOpen(false)}
          onDeleted={() => {
            setOpen(false);
            nav("/signin", { replace: true });
          }}
        />
      )}
    </AccountCard>
  );
}

export function DeleteAccountModal({
  onClose,
  onDeleted,
}: {
  onClose: () => void;
  onDeleted: () => void;
}) {
  const [confirmation, setConfirmation] = useState("");
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const ready = confirmation.trim() === "DELETE";

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!ready || busy) return;
    setError("");
    setBusy(true);
    try {
      await apiDeleteOwnAccount(reason);
      onDeleted();
    } catch (err) {
      setError(userMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      onClose={busy ? () => {} : onClose}
      eyebrow="PERMANENT ACTION"
      title="Delete your account?"
      blurb="This disables your login immediately and signs you out on every device. You may be asked to confirm your password or two-step code."
      width={460}
      actions={
        <>
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            form="delete-own-account-form"
            variant="danger"
            disabled={!ready || busy}
          >
            {busy ? "Deleting…" : "Delete my account"}
          </Button>
        </>
      }
    >
      <form id="delete-own-account-form" onSubmit={(e) => void submit(e)} className="grid gap-3.5">
        <TextField
          id="acct-delete-confirm"
          label="Type DELETE to confirm"
          placeholder="DELETE"
          autoCapitalize="characters"
          autoComplete="off"
          spellCheck={false}
          value={confirmation}
          onChange={(e) => setConfirmation(e.target.value)}
          error={error || undefined}
        />
        <TextArea
          id="acct-delete-reason"
          label="Reason (optional)"
          placeholder="Tell us why you are leaving (optional)"
          maxLength={500}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </form>
    </Modal>
  );
}
