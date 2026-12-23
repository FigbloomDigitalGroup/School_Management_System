import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import {
  apiAcceptGuardianInvitation, apiAcceptInvitation, apiPasswordProblem, apiPreviewGuardianInvitation, hasSession, isApiError, userMessage,
  type GuardianInvitationPreview,
} from "@figbloom/shared";
import { AuthLayout, type Scene } from "../components/AuthLayout";
import { Button } from "../components/ui/Button";
import { TextField } from "../components/ui/Field";
import { guardianInviteWords, PhoneAccountDone } from "../screens/accept/GuardianInviteViews";

const WELCOME: Scene = {
  art: "/portals/welcome.webp", tint: "#E3F0E8", accent: "#17402A", accentDeep: "#123420",
  headline: "One school, everyone in it.",
  tagline: "Accept your school invitation and set a password only you know.",
};

/** The shortest a staff link token or a guardian code can be (the server refuses anything shorter). */
const MIN_CODE_LENGTH = 20;

/**
 * What the page is doing. A code is either a staff invitation token (from the link the school e-mailed) or a guardian invitation
 * code (handed over by the school: it carries no address), and nothing in the text tells them apart, so the guardian preview
 * decides: a live guardian code goes to the guardian form, anything else to the staff form (whose own accept call says if the token
 * is no good).
 */
type Stage =
  | { kind: "code" }
  | { kind: "checking" }
  | { kind: "staff" }
  | { kind: "guardian"; preview: GuardianInvitationPreview };

/**
 * `/accept-invite` (and `/invite`) on API builds (FIG-1890).
 * Reads `?token=...` from the invitation link, or asks for the code, then:
 *  - a staff invitation: the invitee sets their name and password (`POST /v1/invitations/accept`);
 *  - a guardian invitation: the invitee types back the e-mail address or phone number the school has for them, confirms the
 *    relationship and, for a new account, sets a password (`POST /v1/guardian-invitations/accept`).
 * Either way they are then sent to `/signin?invited=1`.
 */
export function ApiAcceptInvite() {
  const [params] = useSearchParams();
  const urlToken = params.get("token")?.trim() ?? "";
  const [token, setToken] = useState(urlToken);
  const [stage, setStage] = useState<Stage>(urlToken ? { kind: "checking" } : { kind: "code" });
  const [error, setError] = useState("");

  const check = useCallback(async (code: string) => {
    const trimmed = code.trim();
    if (trimmed.length < MIN_CODE_LENGTH) {
      setError(urlToken && trimmed === urlToken
        ? "This invitation link is missing or incomplete. Ask your school office for a fresh link."
        : "That code is too short. Check that you copied all of it.");
      setStage({ kind: "code" });
      return;
    }
    setError("");
    setStage({ kind: "checking" });
    try {
      const preview = await apiPreviewGuardianInvitation(trimmed);
      setStage(preview ? { kind: "guardian", preview } : { kind: "staff" });
    } catch (err) {
      setError(userMessage(err));
      setStage({ kind: "code" });
    }
  }, [urlToken]);

  useEffect(() => {
    if (urlToken) void check(urlToken);
  }, [urlToken, check]);

  function askForAnotherCode() {
    setError("");
    setStage({ kind: "code" });
  }

  return (
    <AuthLayout scene={WELCOME} subtitle="ACCEPT INVITATION">
      <div className="animate-rise">
        {stage.kind === "guardian" ? (
          <GuardianInvite token={token.trim()} preview={stage.preview} onOtherCode={askForAnotherCode} />
        ) : stage.kind === "staff" ? (
          <StaffInvite token={token.trim()} onOtherCode={askForAnotherCode} />
        ) : (
          <>
            <h2 className="text-[22px] font-semibold tracking-tight">Accept your invitation</h2>
            <p className="mt-1 text-body text-ink-muted">
              {stage.kind === "checking" ? "Checking your invitation…" : "Enter the invitation code you were given to get started."}
            </p>
            {stage.kind === "code" && (
              <div className="mt-5 rounded-xl border border-line bg-white p-5">
                <form onSubmit={(e) => { e.preventDefault(); void check(token); }} className="grid gap-3.5">
                  <TextField
                    id="invite-token"
                    label="Invitation code"
                    mono
                    value={token}
                    onChange={(e) => setToken(e.target.value)}
                    placeholder="Paste the code from your invitation"
                    error={error || undefined}
                  />
                  <Button type="submit" variant="primary" block disabled={!token.trim()}>Continue</Button>
                </form>
                <FooterLinks />
              </div>
            )}
          </>
        )}
      </div>
    </AuthLayout>
  );
}

function FooterLinks() {
  return (
    <p className="mt-4 text-[12px] text-ink-faint">
      Already accepted?{" "}
      <Link to="/signin" className="font-medium text-forest hover:underline">Sign in</Link>
    </p>
  );
}

/**
 * A member of staff: sets their name and password. A driver invited by text message (apps/api migration 204) gets an account with no
 * e-mail address: the page then shows their driver login ID and the school code once, as for a parent invited by text.
 */
function StaffInvite({ token, onOtherCode }: { token: string; onOtherCode: () => void }) {
  const nav = useNavigate();
  const [done, setDone] = useState<{ loginId: string; schoolCode: string; texted: boolean } | null>(null);
  const [fullName, setFullName] = useState("");
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const problem = apiPasswordProblem(password);
    if (problem) {
      setError(problem);
      return;
    }
    if (password !== again) {
      setError("The two passwords do not match.");
      return;
    }
    setError("");
    setBusy(true);
    try {
      const r = await apiAcceptInvitation({ token, password, fullName });
      if (r.loginId) {
        setPassword("");
        setAgain("");
        setDone({ loginId: r.loginId, schoolCode: r.schoolCode ?? "", texted: r.loginIdTexted === true });
      } else {
        nav("/signin?invited=1", { replace: true });
      }
    } catch (err) {
      setError(
        isApiError(err) && err.code === "unauthorized"
          ? "This invitation link is invalid, expired, or has already been used."
          : userMessage(err),
      );
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return <PhoneAccountDone {...done} onSignIn={() => nav("/signin?invited=1", { replace: true })} />;
  }

  return (
    <>
      <h2 className="text-[22px] font-semibold tracking-tight">Accept your invitation</h2>
      <p className="mt-1 text-body text-ink-muted">Set a password for your school account to get started.</p>
      <div className="mt-5 rounded-xl border border-line bg-white p-5">
        <form onSubmit={(e) => void submit(e)} className="grid gap-3.5">
          <TextField
            id="invite-name"
            label="Full name (optional)"
            autoComplete="name"
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
          />
          <TextField
            id="invite-password"
            label="New password"
            type="password"
            showToggle
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <TextField
            id="invite-again"
            label="New password again"
            type="password"
            showToggle
            autoComplete="new-password"
            value={again}
            onChange={(e) => setAgain(e.target.value)}
            error={error || undefined}
          />
          <Button type="submit" variant="primary" block disabled={busy || !password || !again}>
            {busy ? "Activating…" : "Accept and continue"}
          </Button>
        </form>
        <p className="mt-4 text-[12px] text-ink-faint">
          Not the right invitation?{" "}
          <button type="button" onClick={onOtherCode} className="font-medium text-forest hover:underline">Use a different code</button>
        </p>
        <FooterLinks />
      </div>
    </>
  );
}

/**
 * A parent or guardian. The school hands over a code and the page shows what it is for (the school and the relationship), then asks
 * for three things: the e-mail address or phone number the school has for them (proof that the person holding the code is the person
 * the school meant), a tick confirming the relationship, and, for a new account, a password. An e-mail that already has an account,
 * and a phone code the office handed over, joins an account the person is already signed in to. A phone invitation whose link was
 * TEXTED makes a new account: the page then shows the parent login ID and school code (docs/SMS.md).
 */
function GuardianInvite({ token, preview, onOtherCode }: { token: string; preview: GuardianInvitationPreview; onOtherCode: () => void }) {
  const nav = useNavigate();
  const byEmail = preview.contactMethod === "email";
  const relationship = preview.relationship.trim().toLowerCase();
  const [done, setDone] = useState<{ loginId: string; schoolCode: string; texted: boolean } | null>(null);
  const [contact, setContact] = useState("");
  const [fullName, setFullName] = useState("");
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [signedIn, setSignedIn] = useState<boolean | null>(preview.existingAccount ? null : false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!preview.existingAccount) return;
    let live = true;
    void hasSession().then((v) => { if (live) setSignedIn(v); }, () => { if (live) setSignedIn(false); });
    return () => { live = false; };
  }, [preview.existingAccount]);

  const needsSignIn = preview.existingAccount && signedIn === false;
  const words = guardianInviteWords(preview, signedIn);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (contact.trim().length < 3) {
      setError(byEmail ? "Type the e-mail address the school has for you." : "Type the phone number the school has for you.");
      return;
    }
    if (!preview.existingAccount) {
      const problem = apiPasswordProblem(password);
      if (problem) {
        setError(problem.replace("The new password", "Your password"));
        return;
      }
      if (password !== again) {
        setError("The two passwords do not match.");
        return;
      }
    }
    setError("");
    setBusy(true);
    try {
      const r = await apiAcceptGuardianInvitation({
        token,
        contact,
        ...(preview.existingAccount ? {} : { password, fullName }),
      });
      if (r.loginId) {
        // A phone-only account was made: show the login ID once (the password is what the person just chose).
        setPassword("");
        setAgain("");
        setDone({ loginId: r.loginId, schoolCode: r.schoolCode ?? "", texted: r.loginIdTexted === true });
      } else {
        nav("/signin?invited=1", { replace: true });
      }
    } catch (err) {
      if (isApiError(err) && err.code === "unauthorized") {
        setError("Sign in to your existing account first, then come back to this page and enter your code again.");
      } else if (isApiError(err) && err.code === "validation_error" && /invitation/i.test(err.message)) {
        setError(
          `That did not work. Check that you typed ${byEmail ? "the e-mail address" : "the phone number"} exactly as the school has it, `
          + "and that the code is complete. A code works once and can run out; the school office can make you a new one.",
        );
      } else {
        setError(userMessage(err));
      }
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return <PhoneAccountDone schoolName={preview.schoolName} {...done} onSignIn={() => nav("/signin?invited=1", { replace: true })} />;
  }

  return (
    <>
      <h2 className="text-[22px] font-semibold tracking-tight">Join {preview.schoolName}</h2>
      <p className="mt-1 text-body text-ink-muted">{words.intro}</p>
      <div className="mt-5 rounded-xl border border-line bg-white p-5">
        {needsSignIn && words.signInNote && (
          <div role="status" className="mb-3.5 rounded-lg border border-line bg-page p-3 text-[12.5px] text-ink-muted">
            {words.signInNote}{" "}
            <Link to="/signin" className="font-medium text-forest hover:underline">Sign in</Link>
          </div>
        )}
        <form onSubmit={(e) => void submit(e)} className="grid gap-3.5">
          <TextField
            id="guardian-contact"
            label={words.contactLabel}
            hint={words.contactHint}
            type={byEmail ? "email" : "tel"}
            autoComplete={byEmail ? "email" : "tel"}
            value={contact}
            onChange={(e) => setContact(e.target.value)}
          />
          {!preview.existingAccount && (
            <>
              <TextField
                id="guardian-name"
                label={words.makesPhoneAccount ? "Your full name" : "Your full name (optional)"}
                hint={words.makesPhoneAccount ? "Check that this is your name: it is how you appear to the school." : undefined}
                autoComplete="name"
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
              />
              <TextField
                id="guardian-password"
                label="New password"
                hint="At least 10 characters, with letters and numbers."
                type="password"
                showToggle
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
              <TextField
                id="guardian-again"
                label="New password again"
                type="password"
                showToggle
                autoComplete="new-password"
                value={again}
                onChange={(e) => setAgain(e.target.value)}
              />
            </>
          )}
          <label className="flex items-start gap-2 text-[12.5px]">
            <input
              id="guardian-confirm"
              type="checkbox"
              checked={confirmed}
              onChange={(e) => setConfirmed(e.target.checked)}
              className="mt-0.5"
            />
            <span>
              {relationship ? `I am this learner's ${relationship}` : "I am this learner's guardian"}, and I want my account linked to them at {preview.schoolName}.
            </span>
          </label>
          {error && (
            <p role="alert" className="flex items-start gap-1.5 text-[11.5px] leading-snug text-warn-ink">
              <span aria-hidden>✕</span>{error}
            </p>
          )}
          <Button
            type="submit"
            variant="primary"
            block
            disabled={busy || !confirmed || !contact.trim() || (!preview.existingAccount && (!password || !again)) || needsSignIn || signedIn === null}
          >
            {busy ? "Joining…" : "Accept and continue"}
          </Button>
        </form>
        <p className="mt-4 text-[12px] text-ink-faint">
          Not the right invitation?{" "}
          <button type="button" onClick={onOtherCode} className="font-medium text-forest hover:underline">Use a different code</button>
        </p>
        <FooterLinks />
      </div>
    </>
  );
}
