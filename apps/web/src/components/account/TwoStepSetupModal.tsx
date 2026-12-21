import { useRef, useState, type FormEvent } from "react";
import { apiMfaEnroll, apiMfaVerify, isApiError, userMessage, type MfaEnrolment } from "@figbloom/shared";
import { QrCodeSvg } from "../../api/QrCodeSvg";
import { Button } from "../ui/Button";
import { TextField } from "../ui/Field";
import { Modal } from "../ui/Modal";

/** The key in groups of four, to read out and type. */
export function groupKey(secret: string): string {
  return secret.replace(/(.{4})/g, "$1 ").trim();
}

/**
 * Turns two-step verification on from the account page, where the server makes it optional (`enforcement: "optional"`): a new key and eight
 * recovery codes, then the first code from the authenticator app. Nothing is on until that first code is accepted, so closing the window
 * before it changes nothing. The password prompt is the app's own (ApiSessionGuard): the enrol call is retried once it is confirmed.
 * (At sign-in, where the server forces it, the same steps are `EnrolStep` in `api/ApiSignIn.tsx`.)
 */
export function TwoStepSetupModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [enrolment, setEnrolment] = useState<MfaEnrolment | null>(null);
  const [saved, setSaved] = useState(false);
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // Setting up replaces the key and the recovery codes, so it runs on a click, never on its own (React runs effects twice in dev).
  const starting = useRef(false);

  async function start() {
    if (starting.current) return;
    starting.current = true;
    setError("");
    setBusy(true);
    try {
      setEnrolment(await apiMfaEnroll());
    } catch (err) {
      setError(isApiError(err) && err.code === "reauth_required" ? "Your password was not confirmed, so nothing changed." : userMessage(err));
    } finally {
      starting.current = false;
      setBusy(false);
    }
  }

  async function verify(e: FormEvent) {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      await apiMfaVerify(code.trim());
    } catch (err) {
      setError(isApiError(err) && err.code === "unauthorized" ? "That code is not right. Wait for the next one and try again." : userMessage(err));
      setBusy(false);
      return;
    }
    setBusy(false);
    onDone();
  }

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Two-step verification"
      title="Turn on two-step verification"
      width={480}
      blurb={enrolment ? "Use any authenticator app (Google Authenticator, Microsoft Authenticator, Authy)." : "A 6-digit code from an authenticator app on your phone, asked for each time you sign in."}
    >
      {!enrolment ? (
        <div className="grid gap-3.5">
          <p className="text-[12.5px] leading-relaxed text-ink-muted">
            You will be shown a key to add to the app and eight recovery codes for a lost phone. It is not on until you give the first code
            from the app. Devices where you are already signed in will ask for a code the next time you use them.
          </p>
          {error && <p role="alert" className="text-[12.5px] text-warn-ink">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={onClose} disabled={busy}>Cancel</Button>
            <Button type="button" variant="primary" disabled={busy} onClick={() => void start()}>{busy ? "Starting…" : "Start"}</Button>
          </div>
        </div>
      ) : (
        <ol className="grid gap-4 text-body">
          <li>
            <p className="font-semibold">1. Scan the QR code or add the key</p>
            <p className="mt-1 text-[12.5px] text-ink-muted">Scan this QR code with your authenticator app, or choose “enter a setup key” (time-based) and type the key below.</p>
            <div className="mt-3 flex justify-center">
              <QrCodeSvg value={enrolment.otpauthUri} />
            </div>
            <p data-testid="mfa-secret" className="mt-2 select-all break-all rounded-md border border-line bg-page px-3 py-2 font-mono text-[14px] tracking-wider">{groupKey(enrolment.secret)}</p>
          </li>
          <li>
            <p className="font-semibold">2. Keep your recovery codes</p>
            <p className="mt-1 text-[12.5px] text-ink-muted">Each one works once, if you lose your phone. They are shown only now. Write them down or save them somewhere safe.</p>
            <ul data-testid="mfa-recovery" className="mt-2 grid grid-cols-2 gap-1.5 rounded-md border border-line bg-page p-3 font-mono text-[13px]">
              {enrolment.recoveryCodes.map((c) => <li key={c} className="select-all">{c}</li>)}
            </ul>
            <label className="mt-2 flex items-start gap-2 text-[12.5px]">
              <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} className="mt-0.5" />
              I have saved my recovery codes.
            </label>
          </li>
          <li>
            <p className="font-semibold">3. Enter the first code</p>
            <form onSubmit={(e) => void verify(e)} className="mt-2 grid gap-3">
              <TextField
                id="acct-setup-code" label="6-digit code from your app" mono inputMode="numeric" autoComplete="one-time-code" maxLength={6}
                value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} error={error || undefined}
              />
              <div className="flex justify-end gap-2">
                <Button type="button" onClick={onClose} disabled={busy}>Cancel</Button>
                <Button type="submit" variant="primary" disabled={busy || !saved || code.length !== 6}>{busy ? "Checking…" : "Turn on"}</Button>
              </div>
            </form>
          </li>
        </ol>
      )}
    </Modal>
  );
}
