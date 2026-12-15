import { useRef, useState } from "react";
import { ScrollView, Text, TextInput } from "react-native";
import { apiChangePassword, apiPasswordProblem, isApiError, onApi, setMyPassword, userMessage } from "@figbloom/shared";
import { fontSize } from "../theme";
import { Button } from "../ui/Button";
import { Field } from "../ui/Field";
import { useTheme } from "../ui/ThemeContext";

/** Which field an error belongs to, so it is shown under that field and not as a line of its own. */
type Problem = { on: "current" | "password" | "confirm" | "form"; text: string };

/**
 * The password the school handed over is only for getting in the first
 * time: until the person chooses their own, this is the only screen.
 * Every account created on someone's behalf starts with
 * must_change_password set (supabase/functions/_shared/tempPassword.ts).
 *
 * On an API build (FIG-1907) this is a step of the sign-in (ApiSignIn.tsx): the API wants the password that was handed out
 * as well as the new one (POST /v1/auth/password/change), enforces its own rule (10 characters, letters and numbers), ends the
 * person's OTHER sessions and keeps this one, so `onDone` just asks what comes next.
 *
 * `onLeave` is the way out ("Not you? Sign out"): App passes the phone's sign-out for an opened session, the API sign-in passes its
 * own (a half sign-in is not an opened session). It is a prop and not an import of lib/signOut.ts because that module pulls in the
 * push-notification service, which would drag the native messaging module into everything that imports the sign-in screen.
 */
export function ChoosePassword({ profileId, fullName, loginId, onDone, onLeave }: {
  profileId: string;
  fullName: string;
  loginId: string | null;
  onDone: () => void | Promise<void>;
  onLeave: () => void | Promise<void>;
}) {
  const { t, s } = useTheme();
  const api = onApi();
  const [current, setCurrent] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [problem, setProblem] = useState<Problem | null>(null);
  const [busy, setBusy] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const passwordRef = useRef<TextInput>(null);
  const confirmRef = useRef<TextInput>(null);

  async function leave() {
    setLeaving(true);
    try { await onLeave(); } finally { setLeaving(false); }
  }

  async function submit() {
    setProblem(null);
    if (api) return submitToApi();
    if (password.length < 8) { setProblem({ on: "password", text: "At least 8 characters." }); return; }
    if (password !== confirm) { setProblem({ on: "confirm", text: "The passwords don't match." }); return; }
    setBusy(true);
    try {
      await setMyPassword(profileId, password);
      onDone();
    } catch (err) {
      setProblem({ on: "form", text: err instanceof Error ? err.message : "Could not set the password." });
    } finally {
      setBusy(false);
    }
  }

  /** The API's change: the given password and the new one. A wrong given password is a 401 that keeps the session. */
  async function submitToApi() {
    const weak = apiPasswordProblem(password);
    if (weak) { setProblem({ on: "password", text: weak }); return; }
    if (password === current) { setProblem({ on: "password", text: "Choose a password different from the one you were given." }); return; }
    if (password !== confirm) { setProblem({ on: "confirm", text: "The passwords don't match." }); return; }
    setBusy(true);
    try {
      await apiChangePassword(current, password);
    } catch (err) {
      setProblem(isApiError(err) && err.code === "unauthorized"
        ? { on: "current", text: "The password you were given is not right." }
        : { on: "form", text: userMessage(err) });
      setBusy(false);
      return;
    }
    try {
      await onDone();
    } catch (err) {
      setProblem({ on: "form", text: userMessage(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <ScrollView
      style={s.screen}
      contentContainerStyle={{ flexGrow: 1, justifyContent: "center", padding: 24 }}
      keyboardShouldPersistTaps="handled"
    >
      <Text style={{ fontSize: fontSize.header, fontWeight: "700", textAlign: "center", color: t.appSurface.ink }}>Welcome, {fullName.split(" ")[0]}</Text>
      <Text style={[s.small, { textAlign: "center", marginTop: 4, marginBottom: 24 }]}>
        The password you were given is only for signing in the first time. Choose one only you know
        {loginId ? ` — you'll use it with ${loginId} from now on.` : "."}
      </Text>

      {api && (
        <Field
          label="The password you were given"
          secret
          autoComplete="current-password"
          returnKeyType="next"
          submitBehavior="submit"
          value={current}
          onChangeText={(v) => { setCurrent(v); if (problem?.on === "current") setProblem(null); }}
          onSubmitEditing={() => passwordRef.current?.focus()}
          error={problem?.on === "current" ? problem.text : undefined}
          style={{ marginBottom: 14 }}
        />
      )}

      <Field
        ref={passwordRef}
        label="New password"
        secret
        autoComplete="new-password"
        returnKeyType="next"
        submitBehavior="submit"
        value={password}
        onChangeText={(v) => { setPassword(v); if (problem?.on === "password") setProblem(null); }}
        onSubmitEditing={() => confirmRef.current?.focus()}
        hint={api ? "At least 10 characters, with letters and numbers." : "At least 8 characters."}
        error={problem?.on === "password" ? problem.text : undefined}
      />

      <Field
        ref={confirmRef}
        label="Type it again"
        secret
        autoComplete="new-password"
        returnKeyType="go"
        value={confirm}
        onChangeText={(v) => { setConfirm(v); if (problem?.on === "confirm") setProblem(null); }}
        onSubmitEditing={() => { if (password && confirm && (!api || current) && !busy) void submit(); }}
        error={problem?.on === "confirm" ? problem.text : undefined}
        style={{ marginTop: 14 }}
      />

      {problem?.on === "form" && (
        <Text accessibilityLiveRegion="polite" style={{ fontSize: fontSize.caption, color: t.status.warnInk, marginTop: 8 }}>{problem.text}</Text>
      )}

      <Button label="Save and continue" loading={busy} disabled={!password || !confirm || (api && !current)} onPress={submit} style={{ marginTop: 20 }} />

      <Button variant="quiet" tint={t.appSurface.inkMuted} label="Not you? Sign out" loading={leaving} onPress={leave} style={{ alignSelf: "center", marginTop: 12 }} />
    </ScrollView>
  );
}
