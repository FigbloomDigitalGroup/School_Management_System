import { useEffect, useRef, useState } from "react";
import { Platform, ScrollView, Text, TextInput, View } from "react-native";
import {
  apiLoginWithLoginId, apiLogout, apiLookupSchool, apiMe, apiRequestPasswordReset, apiSearchSchools, continueSignIn, forgetApiSchools, isApiError,
  PUBLIC_SCHOOL_SEARCH_MIN_CHARS, schoolFromInput, signInWithEmail, signOutReasonNotice, userMessage, viewOfMe,
  type PublicSchoolHit, type SignOutReason,
} from "@figbloom/shared";
import { Tap } from "../ui/Tap";
import { allSchoolsSuspended, isNoSignal, signInErrorMessage } from "../lib/signInErrors";
import { commitSignIn, discardSignIn, holdSignIn } from "../lib/signInHold";
import { readLastLogin, saveLastLogin } from "../lib/lastLogin";
import { fontSize } from "../theme";
import { Button } from "../ui/Button";
import { Field } from "../ui/Field";
import { formatCountdown, lockoutSecondsFrom } from "../ui/lockout";
import { LockoutNotice } from "../ui/LockoutNotice";
import { SuspendedNotice } from "../ui/SuspendedNotice";
import { useLockout } from "../ui/useLockout";
import { useTheme } from "../ui/ThemeContext";
import { ChoosePassword } from "./ChoosePassword";
import { MfaChallenge } from "./auth/MfaChallenge";
import { MfaEnrol } from "./auth/MfaEnrol";

export interface ApiSignInProps {
  /** Set by App when an open session found its school suspended and signed this phone out. */
  suspendedAtStart?: boolean;
  /** Set by App when the account that was signed in has no screens in this app (yet) and was signed out. */
  unsupportedAtStart?: boolean;
  /** Set by App when the server (or the token's own expiry) ended the session. Says so, and fills in who last signed in. */
  endedAtStart?: SignOutReason | null;
}

/** "form": the password. The rest are what the server asks for before the session can do anything (signInFlow.ts), and "retry": it could not be asked. */
type Stage = "form" | "retry" | "change-password" | "mfa-enroll" | "mfa-challenge";

interface FoundSchool {
  tenantId: string;
  name: string;
  slug: string;
}

interface Who {
  id: string;
  fullName: string;
  loginId: string | null;
}

/**
 * Sign-in on an API build (FIG-1907). The same two ways in as the Supabase screen: a school with a login ID and a password (every
 * role but a school admin), or an e-mail and a password (school admins, organization and platform administrators). Two things
 * differ, because the API differs: it has no school search (a school is found by its exact address, the `alliance` of
 * `/s/alliance`, so the person types it; the API answers an address it does not know, and one that is suspended, the same way),
 * and no login-ID look-up (the ID is sent with the password and a wrong one is the same answer as a wrong password).
 *
 * After a valid password `continueSignIn()` (packages/shared/src/api/signInFlow.ts) says what stands between the person and their
 * screens, and this shows each step in turn: a password the school handed out is changed (ChoosePassword), two-step verification
 * is set up (MfaEnrol, with its recovery codes) or answered (MfaChallenge), and each ends by asking again, until the answer is
 * "open". Until then the token is only HELD in memory (lib/signInHold.ts): nothing is written to the keychain and the app does
 * not open on a half sign-in. On "open" it is committed, which is what opens the app (App.tsx `onSessionChange`); this screen
 * never navigates. A refusal (the account has no school, an organization with none) ends the session and says why.
 *
 * Not here: signing in again over an open screen when the server asks for the password or a code mid-session (the re-authentication
 * handlers of lib/apiSessionEnd.ts), and a password reset for an ID (the school office does that; the API has no request for it).
 */
export function ApiSignIn({ suspendedAtStart = false, unsupportedAtStart = false, endedAtStart = null }: ApiSignInProps = {}) {
  const { t, s } = useTheme();
  const [stage, setStage] = useState<Stage>("form");
  const [who, setWho] = useState<Who | null>(null);
  // Why this screen is showing: the session ended, the school is suspended, the account has no screens, or the server refused the sign-in.
  const [suspended, setSuspended] = useState(suspendedAtStart);
  const [unsupported, setUnsupported] = useState(unsupportedAtStart);
  const [ended, setEnded] = useState(endedAtStart);
  const [refusal, setRefusal] = useState("");

  // "id": school address + login ID. "email": a school admin's (or an organization's) e-mail.
  const [mode, setMode] = useState<"id" | "email">("id");
  const [email, setEmail] = useState("");
  const [schoolText, setSchoolText] = useState("");
  const [school, setSchool] = useState<FoundSchool | null>(null);
  const [schoolHits, setSchoolHits] = useState<PublicSchoolHit[]>([]);
  const [searching, setSearching] = useState(false);
  const searchSeq = useRef(0);
  const [finding, setFinding] = useState(false);
  const [schoolError, setSchoolError] = useState("");
  const [loginId, setLoginId] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [forgot, setForgot] = useState(false);
  const [forgotSent, setForgotSent] = useState(false);
  const [retryError, setRetryError] = useState("");
  const [retrying, setRetrying] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const lock = useLockout();

  const passwordRef = useRef<TextInput>(null);
  // Set when the last login filled the school and ID in: the password is the only thing left to type, so it takes focus.
  const wantPassword = useRef(false);

  // The screen going away (the app opened, or the session ended and this screen was rebuilt) drops a half sign-in held in memory.
  // After a commit there is nothing held and this does nothing.
  useEffect(() => () => discardSignIn(), []);

  // The session ended on its own: fill in the school and ID (or e-mail) of the last sign-in, so only the password is left to type.
  // Never the password or the token (lib/lastLogin.ts). Skipped if the person has already started typing.
  useEffect(() => {
    if (!endedAtStart) return;
    let current = true;
    void readLastLogin().then((last) => {
      if (!current || !last) return;
      if (last.kind === "email") {
        setMode("email");
        setEmail((typed) => typed || last.email);
        return;
      }
      setSchool((picked) => picked ?? { tenantId: last.school.id, name: last.school.name, slug: last.school.slug });
      setLoginId((typed) => typed || last.loginId);
      wantPassword.current = true;
    });
    return () => { current = false; };
  }, [endedAtStart]);

  useEffect(() => {
    if (school && loginId && wantPassword.current) {
      wantPassword.current = false;
      passwordRef.current?.focus();
    }
  }, [school, loginId]);

  useEffect(() => {
    if (mode !== "id" || school || lock.locked) {
      searchSeq.current += 1;
      setSchoolHits([]);
      setSearching(false);
      return;
    }
    const trimmed = schoolText.trim();
    if (trimmed.length < PUBLIC_SCHOOL_SEARCH_MIN_CHARS) {
      searchSeq.current += 1;
      setSchoolHits([]);
      setSearching(false);
      return;
    }
    const seq = ++searchSeq.current;
    setSearching(true);
    const timer = setTimeout(() => {
      void apiSearchSchools(trimmed)
        .then((hits) => {
          if (searchSeq.current === seq) setSchoolHits(hits);
        })
        .catch(() => {
          if (searchSeq.current === seq) setSchoolHits([]);
        })
        .finally(() => {
          if (searchSeq.current === seq) setSearching(false);
        });
    }, 300);
    return () => clearTimeout(timer);
  }, [mode, school, schoolText, lock.locked]);

  function pickFoundSchool(hit: { tenantId: string; name: string; slug: string }) {
    searchSeq.current += 1;
    setSchool(hit);
    setSchoolText("");
    setSchoolHits([]);
    setSearching(false);
    setSchoolError("");
    setLoginId("");
    setPassword("");
    setError("");
  }

  // ---------------------------------------------------------------- the school
  async function findSchool() {
    const text = schoolText.trim();
    if (!text || finding || lock.locked) return;
    setSchoolError("");
    setSuspended(false);
    setFinding(true);
    try {
      const found = await apiLookupSchool(text);
      const asked = schoolFromInput(text);
      const slug = asked && "slug" in asked ? asked.slug : found.tenantId;
      setSchool({ tenantId: found.tenantId, name: found.name ?? slug, slug });
      setSchoolText("");
      setLoginId("");
      setPassword("");
      setError("");
    } catch (err) {
      const wait = lockoutSecondsFrom(err);
      if (wait !== null) lock.lock(wait);
      else setSchoolError(signInErrorMessage(err, "id"));
    } finally {
      setFinding(false);
    }
  }

  function changeSchool() {
    setSuspended(false);
    setSchool(null);
    setLoginId("");
    setPassword("");
    setError("");
  }

  function switchMode(to: "id" | "email") {
    setMode(to);
    setForgot(false);
    setForgotSent(false);
    setError("");
    setPassword("");
    setSuspended(false);
    setUnsupported(false);
  }

  // ---------------------------------------------------------------- the password, then whatever the server asks next
  async function submit() {
    if (busy || lock.locked || !password) return;
    if (mode === "email" ? !email.trim() : !school || !loginId.trim()) return;
    const how = mode === "email" ? "email" : "id";
    setError("");
    setSuspended(false);
    setUnsupported(false);
    setEnded(null);
    setRefusal("");
    setBusy(true);
    // The token comes back at once but the session may have steps left: keep it in memory until the server says it is complete.
    holdSignIn();
    const deviceClient = { kind: "device" as const, label: Platform.OS === "ios" ? "iPhone" : "Android phone" };
    try {
      if (mode === "email") await signInWithEmail(email.trim(), password, deviceClient);
      else await apiLoginWithLoginId(school!.tenantId, loginId.trim(), password, deviceClient);
    } catch (err) {
      discardSignIn();
      const wait = lockoutSecondsFrom(err);
      if (wait !== null) {
        lock.lock(wait);
        setPassword("");
      } else {
        setError(signInErrorMessage(err, how));
      }
      setBusy(false);
      return;
    }
    // Keep the school and ID (never the password) to fill in this screen if the session later ends by itself.
    const last = mode === "email"
      ? { kind: "email" as const, email: email.trim() }
      : { kind: "id" as const, school: { id: school!.tenantId, name: school!.name, slug: school!.slug, county: null }, loginId: loginId.trim() };
    void saveLastLogin(last).catch(() => {});
    setPassword("");
    try {
      await proceed();
    } finally {
      setBusy(false);
    }
  }

  /**
   * Asks the server what comes next and shows it. Safe to call again after each step. "open": everything is settled, so the
   * session is committed and the app opens itself. A call that fails for want of signal leaves the person on a retry screen
   * (the session is still good); a 401 means the server ended it, and the shared client has already told the app.
   */
  async function proceed(): Promise<void> {
    try {
      const me = viewOfMe(await apiMe());
      if (allSchoolsSuspended(me)) {
        await endHalfSession();
        setSuspended(true);
        return;
      }
      setWho({ id: me.user.id, fullName: me.user.full_name, loginId: me.memberships[0]?.loginId ?? null });
      const out = await continueSignIn();
      if (out.kind === "open") {
        commitSignIn();
        return;
      }
      if (out.kind === "refused") {
        // continueSignIn has already ended the session.
        discardSignIn();
        setRefusal(out.message);
        setStage("form");
        return;
      }
      setRetryError("");
      setStage(out.step);
    } catch (err) {
      if (isApiError(err) && err.code === "unauthorized") {
        discardSignIn();
        setStage("form");
        return;
      }
      setRetryError(isNoSignal(err) ? "Can't reach the server. Check your connection and try again." : userMessage(err));
      setStage("retry");
    }
  }

  /** Ends the half sign-in on the server and here. Never throws (apiLogout forgets the session whatever the server says). */
  async function endHalfSession() {
    await apiLogout();
    forgetApiSchools();
    discardSignIn();
    setStage("form");
    setPassword("");
  }

  async function startAgain() {
    setLeaving(true);
    try {
      await endHalfSession();
      setRefusal("");
    } finally {
      setLeaving(false);
    }
  }

  async function tryAgain() {
    setRetrying(true);
    try { await proceed(); } finally { setRetrying(false); }
  }

  async function askForReset() {
    if (!email.trim() || busy || lock.locked) return;
    setError("");
    setBusy(true);
    try {
      await apiRequestPasswordReset(email.trim());
      setForgotSent(true);
    } catch (err) {
      const wait = lockoutSecondsFrom(err);
      if (wait !== null) lock.lock(wait);
      else setError(userMessage(err));
    } finally {
      setBusy(false);
    }
  }

  // ---------------------------------------------------------------- the steps
  if (stage === "change-password" && who) {
    return <ChoosePassword profileId={who.id} fullName={who.fullName} loginId={who.loginId} onDone={proceed} onLeave={startAgain} />;
  }
  if (stage === "mfa-enroll") return <MfaEnrol onDone={proceed} onCancel={startAgain} />;
  if (stage === "mfa-challenge") return <MfaChallenge onDone={proceed} onCancel={startAgain} />;
  if (stage === "retry") {
    return (
      <ScrollView style={s.screen} contentContainerStyle={{ flexGrow: 1, justifyContent: "center", padding: 24 }}>
        <Text style={{ fontSize: fontSize.header, fontWeight: "700", textAlign: "center", color: t.appSurface.ink }}>Almost there</Text>
        <Text accessibilityLiveRegion="polite" style={[s.small, { textAlign: "center", marginTop: 8, marginBottom: 20, color: t.status.warnInk }]}>{retryError}</Text>
        <Button label="Try again" loading={retrying} onPress={tryAgain} />
        <Button variant="quiet" tint={t.appSurface.inkMuted} label="Sign out and start again" loading={leaving} disabled={retrying} onPress={startAgain} style={{ alignSelf: "center", marginTop: 8 }} />
      </ScrollView>
    );
  }

  // ---------------------------------------------------------------- the form
  const idReady = mode === "email" ? !!email.trim() : !!school && !!loginId.trim();
  const signInLabel = lock.locked ? `Try again in ${formatCountdown(lock.secondsLeft)}` : "Sign in";

  return (
    // A scroll, not a centred View: with the keyboard up on a small phone the form is taller than what is left.
    <ScrollView
      style={s.screen}
      contentContainerStyle={{ flexGrow: 1, justifyContent: "center", padding: 24 }}
      keyboardShouldPersistTaps="handled"
    >
      <Text style={{ fontSize: fontSize.header, fontWeight: "700", textAlign: "center", color: t.appSurface.ink }}>Figbloom</Text>
      <Text style={[s.small, { textAlign: "center", marginTop: 4, marginBottom: 24 }]}>
        {mode === "email" ? "School admins sign in with the email they were set up with." : "Sign in with the login your school gave you."}
      </Text>

      {suspended && <SuspendedNotice style={{ marginBottom: 16 }} />}
      {!!refusal && (
        <View
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          testID="sign-in-refused-notice"
          style={{ borderWidth: 1, borderColor: t.status.warnInk, borderRadius: t.radius.lg, backgroundColor: t.status.warnBg, padding: 14, marginBottom: 16 }}
        >
          <Text style={{ fontSize: fontSize.lead, fontWeight: "700", color: t.status.warnInk }}>Could not sign you in</Text>
          <Text style={{ fontSize: 14, lineHeight: 20, marginTop: 4, color: t.status.warnInk }}>{refusal}</Text>
        </View>
      )}
      {ended && (
        <View
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          testID="session-ended-notice"
          style={{ borderWidth: 1, borderColor: t.status.warnInk, borderRadius: t.radius.lg, backgroundColor: t.status.warnBg, padding: 14, marginBottom: 16 }}
        >
          <Text style={{ fontSize: fontSize.lead, fontWeight: "700", color: t.status.warnInk }}>Signed out</Text>
          <Text style={{ fontSize: 14, lineHeight: 20, marginTop: 4, color: t.status.warnInk }}>{signOutReasonNotice(ended)}</Text>
        </View>
      )}
      {unsupported && (
        <View
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          style={{ borderWidth: 1, borderColor: t.status.warnInk, borderRadius: t.radius.lg, backgroundColor: t.status.warnBg, padding: 14, marginBottom: 16 }}
        >
          <Text style={{ fontSize: fontSize.lead, fontWeight: "700", color: t.status.warnInk }}>Not on the phone yet</Text>
          <Text style={{ fontSize: 14, lineHeight: 20, marginTop: 4, color: t.status.warnInk }}>
            This app doesn't have screens for your account yet. Use the web console instead.
          </Text>
        </View>
      )}
      {lock.locked && <LockoutNotice secondsLeft={lock.secondsLeft} style={{ marginBottom: 16 }} />}

      {mode === "email" ? null : school ? (
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", borderWidth: 1, borderColor: t.appSurface.line, borderRadius: t.radius.lg, backgroundColor: t.appSurface.card, paddingLeft: 14, paddingVertical: 4 }}>
          <View style={{ flex: 1 }}>
            <Text style={{ fontSize: fontSize.micro, fontWeight: "700", color: t.appSurface.inkFaint, letterSpacing: 0.6 }}>SCHOOL</Text>
            <Text style={{ fontSize: fontSize.lead, fontWeight: "600", color: t.appSurface.ink }}>{school.name}</Text>
          </View>
          <Button variant="quiet" label="Change" accessibilityHint="Use a different school" onPress={changeSchool} style={{ paddingVertical: 10 }} />
        </View>
      ) : (
        <>
          <Field
            label="School address"
            placeholder="e.g. alliance"
            autoCapitalize="none"
            autoComplete="off"
            autoCorrect={false}
            spellCheck={false}
            returnKeyType="go"
            value={schoolText}
            onChangeText={(v) => { setSchoolText(v); if (schoolError) setSchoolError(""); }}
            onSubmitEditing={() => void findSchool()}
            hint="Type your school's name to search, or enter its address after /s/."
            error={schoolError || undefined}
          />
          {searching && <Text style={[s.faint, { marginTop: 8 }]}>Searching…</Text>}
          {!searching && schoolHits.length > 0 && (
            <View style={{ marginTop: 8, borderWidth: 1, borderColor: t.appSurface.line, borderRadius: t.radius.md, backgroundColor: t.appSurface.card, overflow: "hidden" }}>
              {schoolHits.map((hit, i) => (
                <Tap
                  key={hit.tenantId}
                  accessibilityRole="button"
                  accessibilityLabel={`Select ${hit.name}`}
                  onPress={() => pickFoundSchool(hit)}
                  style={{
                    minHeight: 48,
                    paddingHorizontal: 14,
                    paddingVertical: 10,
                    borderTopWidth: i ? 1 : 0,
                    borderTopColor: t.appSurface.lineSoft,
                    justifyContent: "center",
                  }}
                >
                  <Text style={{ fontSize: fontSize.body, fontWeight: "600", color: t.appSurface.ink }}>{hit.name}</Text>
                  <Text style={s.faint}>{hit.slug}</Text>
                </Tap>
              ))}
            </View>
          )}
          <Button
            label={lock.locked ? `Try again in ${formatCountdown(lock.secondsLeft)}` : "Find my school"}
            loading={finding}
            disabled={!schoolText.trim() || lock.locked}
            onPress={findSchool}
            style={{ marginTop: 14 }}
          />
        </>
      )}

      {mode === "id" && school && (
        <Field
          label="Your ID"
          placeholder="e.g. PT-0029"
          autoCapitalize="characters"
          autoComplete="username"
          autoCorrect={false}
          returnKeyType={forgot ? "done" : "next"}
          submitBehavior={forgot ? "blurAndSubmit" : "submit"}
          value={loginId}
          onChangeText={(v) => { setLoginId(v); setSuspended(false); if (error) setError(""); }}
          onSubmitEditing={() => { if (!forgot) passwordRef.current?.focus(); }}
          style={{ marginTop: 14 }}
        />
      )}

      {mode === "email" && (
        <Field
          label="Email"
          placeholder="you@school.sc.ke"
          keyboardType="email-address"
          autoCapitalize="none"
          autoComplete="email"
          autoCorrect={false}
          returnKeyType={forgot ? "done" : "next"}
          value={email}
          onChangeText={(v) => { setEmail(v); setError(""); setSuspended(false); setUnsupported(false); }}
          onSubmitEditing={() => { if (!forgot) passwordRef.current?.focus(); }}
          style={{ marginTop: 14 }}
        />
      )}

      {(mode === "email" || school) && !forgot && (
        <Field
          ref={passwordRef}
          label="Password"
          placeholder="••••••••"
          secret
          autoComplete="current-password"
          returnKeyType="go"
          value={password}
          onChangeText={(v) => { setPassword(v); if (error) setError(""); }}
          onSubmitEditing={() => { if (password && !busy) void submit(); }}
          error={error || undefined}
          style={{ marginTop: 14 }}
        />
      )}

      {forgot && !!error && <Text accessibilityLiveRegion="polite" style={{ fontSize: fontSize.caption, color: t.status.warnInk, marginTop: 8 }}>{error}</Text>}

      {forgot ? (
        mode === "email" ? (
          forgotSent ? (
            <Text accessibilityLiveRegion="polite" style={[s.small, { marginTop: 20, color: t.status.okInk, lineHeight: 19 }]}>
              If that email has an account, a link to choose a new password is on its way.
            </Text>
          ) : (
            <>
              <Text style={[s.faint, { marginTop: 14, lineHeight: 17 }]}>We'll email you a link to choose a new password.</Text>
              <Button
                label={lock.locked ? `Try again in ${formatCountdown(lock.secondsLeft)}` : "Email me a link"}
                loading={busy}
                disabled={!email.trim() || lock.locked}
                onPress={askForReset}
                style={{ marginTop: 14 }}
              />
            </>
          )
        ) : (
          // The API has no password-reset request for a login ID, and these accounts have no mailbox: the school office sets a new one.
          <Text accessibilityLiveRegion="polite" style={[s.small, { marginTop: 20, lineHeight: 19 }]}>
            Ask your school office for a new password. They can set one for you, and you will be asked to choose your own when you sign in.
          </Text>
        )
      ) : (
        <Button label={signInLabel} loading={busy} disabled={!idReady || !password || lock.locked} onPress={submit} style={{ marginTop: 20 }} />
      )}

      <Button
        variant="quiet"
        label={forgot ? "Back to sign in" : "Forgot password?"}
        onPress={() => { setForgot((on) => !on); setForgotSent(false); setError(""); setPassword(""); }}
        style={{ alignSelf: "center", marginTop: 8 }}
      />
      <Button
        variant="quiet"
        label={mode === "email" ? "Sign in with your school ID instead" : "School admin? Sign in with your email"}
        onPress={() => switchMode(mode === "email" ? "id" : "email")}
        style={{ alignSelf: "center" }}
      />
    </ScrollView>
  );
}
