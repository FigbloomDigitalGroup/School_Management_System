import { useState, type FormEvent } from "react";
import { setMyPassword } from "@figbloom/shared";
import { Button } from "./ui/Button";
import { TextField } from "./ui/Field";

export function PasswordForm({ profileId, submitLabel, onDone }: { profileId: string; submitLabel: string; onDone: () => void }) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError("");
    if (password.length < 8) { setError("At least 8 characters."); return; }
    if (password !== confirm) { setError("The passwords don't match."); return; }
    setBusy(true);
    try {
      await setMyPassword(profileId, password);
      setPassword(""); setConfirm("");
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not set the password.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="grid gap-3.5">
      <TextField id="new-pw" label="New password" type="password" showToggle autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} hint="At least 8 characters." />
      <TextField id="new-pw2" label="Type it again" type="password" autoComplete="new-password" value={confirm} error={error} onChange={(e) => setConfirm(e.target.value)} />
      <Button type="submit" variant="primary" block disabled={busy}>{busy ? "Saving…" : submitLabel}</Button>
    </form>
  );
}
