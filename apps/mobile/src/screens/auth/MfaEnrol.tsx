import { useRef, useState } from "react";
import { Linking, ScrollView, Text, View } from "react-native";
import { ShieldCheck, ExternalLink } from "lucide-react-native";
import { apiMfaEnroll, apiMfaVerify, isApiError, userMessage, type MfaEnrolment } from "@figbloom/shared";
import { fontSize } from "../../theme";
import { Button } from "../../ui/Button";
import { ConfirmSheet } from "../../ui/ConfirmSheet";
import { CopyButton } from "../../ui/CopyButton";
import { Field } from "../../ui/Field";
import { formatCountdown, lockoutSecondsFrom } from "../../ui/lockout";
import { LockoutNotice } from "../../ui/LockoutNotice";
import { digitsOnly, groupSecret, isCompleteCode, spellOut } from "../../ui/mfaCode";
import { wrongAnswerMessage } from "../../ui/mfaErrors";
import { QrCode } from "../../ui/QrCode";
import { ReauthSheet } from "../../ui/ReauthSheet";
import { RecoveryCodes } from "../../ui/RecoveryCodes";
import { themedStyles, useTheme } from "../../ui/ThemeContext";
import { useLockout } from "../../ui/useLockout";

export interface MfaEnrolProps {
  /**
   * The code was right and two-step verification is on. Look at the session again (`continueSignIn()`) and go where it says.
   * Only ever called after the person has confirmed they saved the recovery codes. Should not throw: if it does, the error
   * is shown here and the person can press the button again.
   */
  onDone: () => void | Promise<void>;
  /**
   * The way out. On sign-in this signs the person out so they can start again (the web's `abandon`). Once the key and the
   * codes are on screen the person is asked first, because those are shown only once. Not called until they confirm.
   */
  onCancel: () => void | Promise<void>;
  /** The label of the way out. Defaults to the sign-in wording. */
  cancelLabel?: string;
}

/**
 * Two-step verification at sign-in, set up (the server asked for it: `apiMfaStatus().next === "enroll"`). The same steps as the
 * web's EnrolStep. It starts on a press, never on its own, because starting replaces the key and the recovery codes. Then:
 * the setup key and a link into the authenticator app (and a QR code, for a second device), the recovery codes with the "I have
 * saved these" box, and the first code, which turns it on. The code button stays off until the box is ticked.
 *
 * Starting needs the password confirmed recently: when the API says so (`reauth_required`) the ReauthSheet opens, and on success
 * the start is retried once. (If the app registers its own `onReauthRequired` handler on the API client the call is retried by
 * the client and this never sees it; both paths end in the same place.) A throttled attempt (HTTP 429) counts down the
 * `Retry-After` the server sent. The key, the link and the codes live in this component's state only: never logged, never an
 * error message, never a navigation parameter, gone when the screen is.
 */
export function MfaEnrol({ onDone, onCancel, cancelLabel = "Sign out and start again" }: MfaEnrolProps) {
  const { t, s } = useTheme();
  const styles = useStyles();
  const [enrolment, setEnrolment] = useState<MfaEnrolment | null>(null);
  const [saved, setSaved] = useState(false);
  const [code, setCode] = useState("");
  const [needPassword, setNeedPassword] = useState(false);
  const [error, setError] = useState("");
  const [openNote, setOpenNote] = useState("");
  const [starting, setStarting] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const running = useRef(false);
  const lock = useLockout();

  async function start() {
    if (running.current || lock.locked) return;
    running.current = true;
    setError("");
    setStarting(true);
    try {
      setEnrolment(await apiMfaEnroll());
      setNeedPassword(false);
    } catch (err) {
      const wait = lockoutSecondsFrom(err);
      if (isApiError(err) && err.code === "reauth_required") setNeedPassword(true);
      else if (wait !== null) lock.lock(wait);
      else setError(userMessage(err));
    } finally {
      running.current = false;
      setStarting(false);
    }
  }

  async function verify() {
    if (running.current || lock.locked || !saved || !isCompleteCode(code)) return;
    running.current = true;
    setError("");
    setVerifying(true);
    try {
      await apiMfaVerify(code);
    } catch (err) {
      const wait = lockoutSecondsFrom(err);
      if (wait !== null) {
        lock.lock(wait);
        setCode("");
      } else {
        setError(wrongAnswerMessage(err, "code"));
      }
      running.current = false;
      setVerifying(false);
      return;
    }
    try {
      await onDone();
    } catch (err) {
      setError(userMessage(err));
    } finally {
      running.current = false;
      setVerifying(false);
    }
  }

  async function openInAuthenticator(uri: string) {
    setOpenNote("");
    try {
      await Linking.openURL(uri);
    } catch {
      setOpenNote("No authenticator app opened. Copy the setup key and add it by hand.");
    }
  }

  async function leave() {
    setLeaving(true);
    try { await onCancel(); } catch (err) { setError(userMessage(err)); } finally { setLeaving(false); setConfirmLeave(false); }
  }

  const header = (
    <>
      <View style={styles.tile}>
        <ShieldCheck size={28} color={t.appSurface.inkMuted} />
      </View>
      <Text accessibilityRole="header" style={styles.title}>
        {enrolment ? "Add this account to your authenticator app" : "Set up two-step verification"}
      </Text>
    </>
  );

  const leaveButton = (
    <Button
      variant="quiet"
      tint={t.appSurface.inkMuted}
      label={cancelLabel}
      loading={leaving}
      disabled={starting || verifying}
      onPress={() => (enrolment ? setConfirmLeave(true) : void leave())}
      style={styles.center}
    />
  );

  const reauth = (
    <ReauthSheet
      visible={needPassword}
      reason="to set up two-step verification"
      onConfirmed={() => { setNeedPassword(false); void start(); }}
      onCancel={() => setNeedPassword(false)}
    />
  );

  if (!enrolment) {
    return (
      <ScrollView style={s.screen} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        {header}
        <Text style={[s.small, styles.lead]}>
          Your account needs a second step when you sign in: a 6-digit code from an authenticator app on your phone, such as
          Google Authenticator or Microsoft Authenticator.
        </Text>
        {!!error && <Text accessibilityLiveRegion="polite" style={styles.error}>{error}</Text>}
        {lock.locked && <LockoutNotice secondsLeft={lock.secondsLeft} style={styles.gap} />}
        <Button
          label={lock.locked ? `Try again in ${formatCountdown(lock.secondsLeft)}` : "Start"}
          loading={starting}
          disabled={lock.locked}
          onPress={() => void start()}
          style={styles.gap}
        />
        {leaveButton}
        {reauth}
      </ScrollView>
    );
  }

  const codeReady = isCompleteCode(code);

  return (
    <ScrollView style={s.screen} contentContainerStyle={styles.setup} keyboardShouldPersistTaps="handled">
      {header}
      <Text style={[s.small, styles.lead]}>Use any authenticator app, such as Google Authenticator, Microsoft Authenticator or Authy.</Text>

      <Text accessibilityRole="header" style={styles.step}>1. Add the account</Text>
      <Text style={s.small}>
        Open the app and add this account with the setup key (choose “enter a setup key”, time-based), or tap the button to
        have your authenticator app add it for you.
      </Text>
      <Button variant="secondary" icon={ExternalLink} label="Open in my authenticator app" onPress={() => void openInAuthenticator(enrolment.otpauthUri)} style={styles.gapSmall} />
      {!!openNote && <Text accessibilityLiveRegion="polite" style={styles.error}>{openNote}</Text>}
      <Text style={styles.keyLabel}>Setup key</Text>
      <Text selectable accessibilityLabel={`Setup key: ${spellOut(enrolment.secret)}`} testID="mfa-secret" style={styles.key}>
        {groupSecret(enrolment.secret)}
      </Text>
      <CopyButton label="Copy setup key" copiedNotice="Setup key copied" text={enrolment.secret} />
      <View style={styles.gapSmall}>
        <CopyButton label="Copy link" copiedNotice="Link copied" text={enrolment.otpauthUri} />
      </View>
      <View style={styles.qr}>
        <QrCode
          value={enrolment.otpauthUri}
          label="QR code for your authenticator app. If you cannot scan it, use the setup key."
          fallback={<Text style={s.small}>The QR code could not be drawn. Use the setup key.</Text>}
        />
      </View>
      <Text style={[s.faint, styles.qrNote]}>To scan this from another phone or tablet, point its authenticator app at the code.</Text>

      <Text accessibilityRole="header" style={styles.step}>2. Keep your recovery codes</Text>
      <Text style={styles.stepBody}>
        Each one works once, if you lose your phone. They are shown only now: write them down or save them somewhere safe.
      </Text>
      <RecoveryCodes codes={enrolment.recoveryCodes} saved={saved} onSavedChange={setSaved} />

      <Text accessibilityRole="header" style={styles.step}>3. Enter the first code</Text>
      <Field
        label="6-digit code"
        value={code}
        onChangeText={(v) => { setCode(digitsOnly(v)); if (error) setError(""); }}
        autoComplete="one-time-code"
        textContentType="oneTimeCode"
        keyboardType="number-pad"
        autoCorrect={false}
        returnKeyType="go"
        onSubmitEditing={() => void verify()}
        editable={!verifying}
        error={error || undefined}
      />
      {lock.locked && <LockoutNotice secondsLeft={lock.secondsLeft} style={styles.gap} />}
      {!saved && <Text style={[s.faint, styles.qrNote]}>Tick “I have saved my recovery codes” in step 2 to go on.</Text>}
      <Button
        label={lock.locked ? `Try again in ${formatCountdown(lock.secondsLeft)}` : "Turn on and continue"}
        loading={verifying}
        disabled={!saved || !codeReady || lock.locked}
        accessibilityHint={saved ? undefined : "Confirm you saved your recovery codes first."}
        onPress={() => void verify()}
        style={styles.gap}
      />
      {leaveButton}

      <ConfirmSheet
        visible={confirmLeave}
        title="Leave set-up?"
        body="The key and the recovery codes on this screen are shown only once. If you leave now you will get new ones the next time you set this up."
        confirmLabel="Leave"
        cancelLabel="Stay"
        tone="destructive"
        loading={leaving}
        onConfirm={() => void leave()}
        onCancel={() => setConfirmLeave(false)}
      />
      {reauth}
    </ScrollView>
  );
}

const useStyles = themedStyles(({ t }) => ({
  content: { flexGrow: 1, justifyContent: "center", padding: 24 },
  setup: { padding: 24, paddingBottom: 40 },
  tile: { alignSelf: "center", width: 56, height: 56, borderRadius: 28, alignItems: "center", justifyContent: "center", backgroundColor: t.appSurface.lineSoft },
  title: { marginTop: 14, fontSize: fontSize.header, fontWeight: "700", textAlign: "center", color: t.appSurface.ink },
  lead: { textAlign: "center", marginTop: 4, marginBottom: 20 },
  step: { marginTop: 24, marginBottom: 6, fontSize: fontSize.title, fontWeight: "600", color: t.appSurface.ink },
  stepBody: { marginBottom: 12, fontSize: fontSize.small, lineHeight: 20, color: t.appSurface.inkMuted },
  keyLabel: { marginTop: 16, marginBottom: 6, fontSize: fontSize.small, fontWeight: "600", color: t.appSurface.ink },
  key: {
    marginBottom: 12, padding: 14, borderRadius: t.radius.lg, borderWidth: 1, borderColor: t.appSurface.line, backgroundColor: t.appSurface.lineSoft,
    fontFamily: "monospace", fontSize: fontSize.title, letterSpacing: 1, color: t.appSurface.ink,
  },
  qr: { alignItems: "center", marginTop: 16 },
  qrNote: { marginTop: 8, textAlign: "center" },
  error: { marginTop: 8, fontSize: fontSize.caption, lineHeight: 17, color: t.status.warnInk },
  gap: { marginTop: 16 },
  gapSmall: { marginTop: 8 },
  center: { alignSelf: "center", marginTop: 8 },
}));
