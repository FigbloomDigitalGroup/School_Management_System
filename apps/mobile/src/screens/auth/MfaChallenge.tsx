import { useRef, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { ShieldCheck } from "lucide-react-native";
import { apiMfaChallenge, userMessage } from "@figbloom/shared";
import { fontSize } from "../../theme";
import { Button } from "../../ui/Button";
import { Field } from "../../ui/Field";
import { formatCountdown, lockoutSecondsFrom } from "../../ui/lockout";
import { LockoutNotice } from "../../ui/LockoutNotice";
import { cleanRecoveryCode, digitsOnly, isCompleteCode, isRecoveryCodeReady } from "../../ui/mfaCode";
import { wrongAnswerMessage } from "../../ui/mfaErrors";
import { themedStyles, useTheme } from "../../ui/ThemeContext";
import { useLockout } from "../../ui/useLockout";

export interface MfaChallengeProps {
  /**
   * The server accepted the code. Look at the session again (`continueSignIn()`) and go where it says. Should not throw: if it
   * does, the error is shown here and the person can press Continue again.
   */
  onDone: () => void | Promise<void>;
  /**
   * The way out. On sign-in this signs the person out so they can start again (the web's `abandon`); in a step-up prompt over
   * a screen it is "cancel" (resolve the client's `onMfaRequired` with false). Nothing is called until the person presses it.
   */
  onCancel: () => void | Promise<void>;
  /** The label of that button. Defaults to the sign-in wording. */
  cancelLabel?: string;
}

/**
 * Two-step verification at sign-in, answered: the 6-digit code from the authenticator app, or (from a link under the field)
 * one of the recovery codes. It calls `apiMfaChallenge` itself and says nothing about the session beyond that: the caller
 * decides what comes next in `onDone`. A wrong answer keeps the screen and says so; a throttled attempt (HTTP 429) turns the
 * button off and counts down the `Retry-After` the server sent (see ui/lockout.ts). Neither the code nor the answer is
 * logged, put in an error message or passed on as a navigation parameter.
 */
export function MfaChallenge({ onDone, onCancel, cancelLabel = "Sign out and start again" }: MfaChallengeProps) {
  const { t, s } = useTheme();
  const styles = useStyles();
  const [useRecovery, setUseRecovery] = useState(false);
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const running = useRef(false);
  const lock = useLockout();

  const ready = useRecovery ? isRecoveryCodeReady(code) : isCompleteCode(code);

  function type(text: string) {
    setCode(useRecovery ? cleanRecoveryCode(text) : digitsOnly(text));
    if (error) setError("");
  }

  function switchMode() {
    setUseRecovery((v) => !v);
    setCode("");
    setError("");
  }

  async function submit() {
    if (running.current || lock.locked || !ready) return;
    running.current = true;
    setError("");
    setBusy(true);
    try {
      await apiMfaChallenge(useRecovery ? { recoveryCode: code } : { code });
    } catch (err) {
      const wait = lockoutSecondsFrom(err);
      if (wait !== null) {
        // A code from the app is stale by the time the wait is over, and a recovery code was just refused: start the field clean.
        lock.lock(wait);
        setCode("");
      } else {
        setError(wrongAnswerMessage(err, useRecovery ? "recovery" : "code"));
      }
      running.current = false;
      setBusy(false);
      return;
    }
    try {
      await onDone();
    } catch (err) {
      setError(userMessage(err));
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  async function leave() {
    setLeaving(true);
    try { await onCancel(); } catch (err) { setError(userMessage(err)); } finally { setLeaving(false); }
  }

  return (
    <ScrollView style={s.screen} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <View style={styles.tile}>
        <ShieldCheck size={28} color={t.appSurface.inkMuted} />
      </View>
      <Text accessibilityRole="header" style={styles.title}>Two-step verification</Text>
      <Text style={[s.small, styles.lead]}>
        {useRecovery ? "Enter one of your recovery codes. Each one works once." : "Enter the 6-digit code from your authenticator app."}
      </Text>

      <Field
        key={useRecovery ? "recovery" : "code"}
        label={useRecovery ? "Recovery code" : "6-digit code"}
        value={code}
        onChangeText={type}
        autoFocus
        autoComplete="one-time-code"
        textContentType="oneTimeCode"
        keyboardType={useRecovery ? "default" : "number-pad"}
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        returnKeyType="go"
        onSubmitEditing={() => void submit()}
        editable={!busy}
        error={error || undefined}
      />

      {lock.locked && <LockoutNotice secondsLeft={lock.secondsLeft} style={styles.gap} />}

      <Button
        label={lock.locked ? `Try again in ${formatCountdown(lock.secondsLeft)}` : "Continue"}
        loading={busy}
        disabled={!ready || lock.locked}
        onPress={() => void submit()}
        style={styles.gap}
      />

      <Button
        variant="quiet"
        tint={t.appSurface.inkMuted}
        label={useRecovery ? "Use the code from my app instead" : "I can't use my app: use a recovery code"}
        disabled={busy}
        onPress={switchMode}
        style={styles.center}
      />
      <Button variant="quiet" tint={t.appSurface.inkMuted} label={cancelLabel} loading={leaving} disabled={busy} onPress={() => void leave()} style={styles.center} />
    </ScrollView>
  );
}

const useStyles = themedStyles(({ t }) => ({
  content: { flexGrow: 1, justifyContent: "center", padding: 24 },
  tile: { alignSelf: "center", width: 56, height: 56, borderRadius: 28, alignItems: "center", justifyContent: "center", backgroundColor: t.appSurface.lineSoft },
  title: { marginTop: 14, fontSize: fontSize.header, fontWeight: "700", textAlign: "center", color: t.appSurface.ink },
  lead: { textAlign: "center", marginTop: 4, marginBottom: 24 },
  gap: { marginTop: 16 },
  center: { alignSelf: "center", marginTop: 8 },
}));
