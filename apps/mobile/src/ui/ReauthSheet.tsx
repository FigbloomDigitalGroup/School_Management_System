import { useRef, useState } from "react";
import { Text } from "react-native";
import { apiReauth } from "@figbloom/shared";
import { Button } from "./Button";
import { Field } from "./Field";
import { formatCountdown, lockoutSecondsFrom } from "./lockout";
import { LockoutNotice } from "./LockoutNotice";
import { wrongAnswerMessage } from "./mfaErrors";
import { Sheet } from "./Sheet";
import { useLockout } from "./useLockout";
import { useTheme } from "./ThemeContext";

export interface ReauthSheetProps {
  visible: boolean;
  /**
   * The server has confirmed the password. `validForSeconds` is how long its window for sensitive actions stays open
   * (the API's `valid_for_seconds`). The password has already been cleared from here; do the action, or resolve the
   * client's `onReauthRequired` promise with true, from this.
   */
  onConfirmed: (validForSeconds: number) => void;
  /** The close control, the backdrop, the back button and Cancel: nothing was confirmed. Resolve `onReauthRequired` with false. */
  onCancel: () => void;
  /** What the password is for, as the end of "Confirm your password ...": "to set up two-step verification". */
  reason?: string;
}

/**
 * A sheet that asks for the account password to confirm a sensitive action (POST /v1/auth/reauth). It is the phone's
 * version of the web's ReauthModal in ApiSessionGuard: a wrong password says so under the field and keeps the sheet open
 * (the session is kept: the API client's `keepSessionOn401`); a throttled attempt shows the time to wait and keeps the button off until
 * it has passed. While the check runs the sheet cannot be dismissed. It is built fresh each time it opens, so a password
 * typed earlier is never still here.
 */
export function ReauthSheet(props: ReauthSheetProps) {
  return props.visible ? <OpenReauthSheet {...props} /> : null;
}

function OpenReauthSheet({ onConfirmed, onCancel, reason }: ReauthSheetProps) {
  const { s } = useTheme();
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const lock = useLockout();

  async function submit() {
    if (running.current || lock.locked || !password) return;
    running.current = true;
    setError("");
    setBusy(true);
    let validFor: number;
    try {
      validFor = (await apiReauth(password)).valid_for_seconds;
    } catch (err) {
      const wait = lockoutSecondsFrom(err);
      if (wait !== null) lock.lock(wait);
      else setError(wrongAnswerMessage(err, "password"));
      running.current = false;
      setBusy(false);
      return;
    }
    setPassword("");
    running.current = false;
    setBusy(false);
    onConfirmed(validFor);
  }

  const label = lock.locked ? `Try again in ${formatCountdown(lock.secondsLeft)}` : "Confirm";

  return (
    <Sheet
      visible
      title="Confirm your password"
      onClose={onCancel}
      dismissable={!busy}
      footer={
        <>
          <Button label={label} loading={busy} disabled={!password || lock.locked} onPress={() => void submit()} />
          <Button variant="secondary" label="Cancel" disabled={busy} onPress={onCancel} />
        </>
      }
    >
      <Text style={[s.body, { marginBottom: 14 }]}>
        {reason ? `Confirm your password ${reason}.` : "This needs your password confirmed again before it goes on."}
      </Text>
      <Field
        label="Password"
        secret
        autoFocus
        autoComplete="current-password"
        textContentType="password"
        autoCapitalize="none"
        returnKeyType="go"
        value={password}
        onChangeText={(v) => { setPassword(v); if (error) setError(""); }}
        onSubmitEditing={() => void submit()}
        editable={!busy}
        error={error || undefined}
      />
      {lock.locked && <LockoutNotice secondsLeft={lock.secondsLeft} style={{ marginTop: 14 }} />}
    </Sheet>
  );
}
