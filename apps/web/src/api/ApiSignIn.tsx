import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import {
  apiChangePassword, apiFigbloomConfig, apiLoginWithEmail, apiLoginWithSchool, apiLogout, apiMfaChallenge, apiMfaEnroll, apiMfaVerify, apiPasswordProblem, apiReauth,
  apiSearchSchools, continueSignIn, figbloomStartUrl, forgetApiSchools, hasSession, isApiError, PUBLIC_SCHOOL_SEARCH_MIN_CHARS, safeReturnPath, SchoolNotFoundError,
  shouldAttemptFigbloomAutoSignIn, signedInRole, signOutReasonNotice, userMessage,
  type FigbloomAuthConfig, type MfaEnrolment, type PublicSchoolHit, type SignInStep,
} from "@figbloom/shared";
import { AuthLayout } from "../components/AuthLayout";
import { PortalPicker } from "../components/PortalPicker";
import { portalById, WELCOME, wrongPortalMessage, type Portal, type PortalInfo } from "../lib/portals";
import { Button } from "../components/ui/Button";
import { TextField } from "../components/ui/Field";
import { QrCodeSvg } from "./QrCodeSvg";

const AUTO_TRIED_STORAGE_KEY = "figbloom.signin.auto_tried";
const AUTO_TRIED_TTL_MS = 5 * 60_000;

function figbloomErrorNotice(code: string | null): string {
  if (code === "no_account") {
    return "Your Figbloom account does not have access to Schools. Ask your school administrator to add you.";
  }
  if (code === "use_school_login") {
    return "Learners and parents sign in using the School login ID tab.";
  }
  if (code === "sign_in_failed") {
    return "Figbloom sign-in could not be completed. Try again.";
  }
  return "";
}

type Stage = "checking" | "credentials" | SignInStep;

/**
 * Sign-in on the new API. It starts with a portal choice (Admin, Teacher, Student, Parent, Driver, Other staff: the same first step as the
 * Supabase build), then asks for email and password, or the school's address with a login ID and password (a learner's `ST-0001`, or any
 * login ID the school office hands out; schoolLookupApi.ts turns the address into the school), then whatever the server asks before
 * it lets the session do anything (a new password if the office handed one out, two-step verification), then the school's page.
 *
 * A portal is a front door, not a permission: which console someone lands in comes from their real role, and an account that came in
 * through the wrong portal is signed straight out and told which one is theirs (the role is read right after the password is accepted,
 * before any password change or two-step is asked of them). A session kept from earlier, or a Figbloom sign-in, carries on without a choice.
 *
 * Where the person is comes from the server each time (continueSignIn), so a reload in the middle of a step, or a
 * session kept from earlier, lands on the right step.
 */
export function ApiSignIn() {
  const nav = useNavigate();
  const [searchParams] = useSearchParams();
  const nextParam = searchParams.get("next");
  const figbloomError = searchParams.get("figbloom_error");
  const initialNotice = searchParams.get("invited") === "1"
    ? "Invitation accepted. Sign in with your email and new password."
    : figbloomErrorNotice(figbloomError) || signOutReasonNotice(searchParams.get("reason"));
  const [stage, setStage] = useState<Stage>("checking");
  const [notice, setNotice] = useState(initialNotice);
  const [portalId, setPortalId] = useState<Portal | null>(null);
  const [figbloomCfg, setFigbloomCfg] = useState<FigbloomAuthConfig>({
    cognitoSignIn: false,
    passwordSignIn: true,
    autoSignIn: false,
    barEnabled: false,
    portalUrl: "",
    startUrl: null,
  });

  const proceed = useCallback(async () => {
    try {
      const out = await continueSignIn();
      if (out.kind === "open") {
        const destination = safeReturnPath(nextParam, out.path) ?? out.path;
        nav(destination, { replace: true });
        return;
      }
      if (out.kind === "refused") { setNotice(out.message); setStage("credentials"); return; }
      setNotice("");
      setStage(out.step);
    } catch (err) {
      // 401: the server dropped the session (the client has forgotten it); anything else is shown, and the person can retry.
      if (!(isApiError(err) && err.code === "unauthorized")) setNotice(userMessage(err));
      setStage("credentials");
    }
  }, [nav, nextParam]);

  // A session kept from earlier: carry on from where it stands. Without one, check portal auto-sign-in or show the form.
  useEffect(() => {
    let alive = true;
    void Promise.all([hasSession(), apiFigbloomConfig().catch(() => null)]).then(([has, cfg]) => {
      if (!alive) return;
      if (cfg) setFigbloomCfg(cfg);
      if (has) {
        void proceed();
        return;
      }
      if (
        cfg &&
        cfg.cognitoSignIn &&
        cfg.autoSignIn &&
        cfg.startUrl &&
        !figbloomError &&
        shouldAttemptFigbloomAutoSignIn(window.location.search)
      ) {
        let alreadyTried = false;
        try {
          const raw = window.sessionStorage.getItem(AUTO_TRIED_STORAGE_KEY);
          if (raw) {
            const parsed = JSON.parse(raw) as { at?: number };
            if (typeof parsed.at === "number" && Date.now() - parsed.at < AUTO_TRIED_TTL_MS) {
              alreadyTried = true;
            }
          }
          if (!alreadyTried) {
            window.sessionStorage.setItem(AUTO_TRIED_STORAGE_KEY, JSON.stringify({ at: Date.now() }));
          }
        } catch {
          // Blocked storage: proceed cleanly with server-side loop cookie guard.
        }
        if (!alreadyTried) {
          window.location.assign(figbloomStartUrl(cfg.startUrl, { auto: true, next: nextParam }));
          return;
        }
      }
      setStage("credentials");
    });
    return () => { alive = false; };
  }, [proceed, figbloomError, nextParam]);

  async function abandon() {
    await apiLogout();
    forgetApiSchools();
    setNotice("");
    setPortalId(null);
    setStage("credentials");
  }

  const portal = portalById(portalId);

  return (
    <AuthLayout scene={portal ?? WELCOME} subtitle={portal ? `${portal.label.toUpperCase()} PORTAL` : "SIGN IN"}>
      <div className="animate-rise">
        {notice && (
          <p role="alert" className="mb-4 rounded-lg border border-orange-line bg-warn-bg px-4 py-3 text-body text-warn-ink">{notice}</p>
        )}
        {stage === "checking" && <p role="status" className="text-body text-ink-muted">Checking your sign-in…</p>}
        {stage === "credentials" && !portal && <PortalPicker onPick={(id) => { setNotice(""); setPortalId(id); }} />}
        {stage === "credentials" && portal && (
          <CredentialsStep portal={portal} onBack={() => { setNotice(""); setPortalId(null); }} onSignedIn={proceed} figbloomCfg={figbloomCfg} nextParam={nextParam} />
        )}
        {stage === "change-password" && <ChangePasswordStep onDone={proceed} onCancel={abandon} />}
        {stage === "mfa-enroll" && <EnrolStep onDone={proceed} onCancel={abandon} />}
        {stage === "mfa-challenge" && <ChallengeStep onDone={proceed} onCancel={abandon} />}
        {stage === "credentials" && (
          <p className="mt-5 text-center text-small text-ink-muted">
            New organization? <Link to="/signup" className="font-medium text-forest hover:underline">Get started</Link>
          </p>
        )}
      </div>
    </AuthLayout>
  );
}

function Card({ title, lead, above, children }: { title: string; lead?: string; above?: ReactNode; children: ReactNode }) {
  return (
    <>
      {above}
      <h2 className="text-[22px] font-semibold tracking-tight">{title}</h2>
      {lead && <p className="mt-1 text-body text-ink-muted">{lead}</p>}
      <div className="mt-5 rounded-xl border border-line bg-white p-5">{children}</div>
    </>
  );
}

function CancelLink({ onCancel }: { onCancel: () => void }) {
  return (
    <button type="button" onClick={onCancel} className="mt-4 text-[12px] font-medium text-forest hover:underline">
      Sign out and start again
    </button>
  );
}

// ---------------------------------------------------------------- email and password

type SignInMode = "email" | "school";

function CredentialsStep({
  portal,
  onBack,
  onSignedIn,
  figbloomCfg,
  nextParam,
}: {
  portal: PortalInfo;
  onBack: () => void;
  onSignedIn: () => Promise<void>;
  figbloomCfg: FigbloomAuthConfig;
  nextParam: string | null;
}) {
  // Administrators sign in by email; everyone else with the ID their school gave them (TC-0001, ST-0001, ...). Either way is a tab away.
  const [mode, setMode] = useState<SignInMode>(portal.id === "admin" ? "email" : "school");
  const [email, setEmail] = useState("");
  const [school, setSchool] = useState("");
  const [schoolHits, setSchoolHits] = useState<PublicSchoolHit[]>([]);
  const [schoolSearching, setSchoolSearching] = useState(false);
  const [schoolSearched, setSchoolSearched] = useState(false);
  const [schoolPicked, setSchoolPicked] = useState<string | null>(null);
  const schoolSearchSeq = useRef(0);
  const [loginId, setLoginId] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const bySchool = mode === "school";
  const showCognito = !bySchool && figbloomCfg.cognitoSignIn && !!figbloomCfg.startUrl;
  const showPasswordForm = bySchool || figbloomCfg.passwordSignIn || !showCognito;
  const ready = bySchool ? !!school.trim() && !!loginId.trim() && !!password : !!email.trim() && !!password;

  useEffect(() => {
    if (!bySchool) return;
    const trimmed = school.trim();
    if (trimmed.length < PUBLIC_SCHOOL_SEARCH_MIN_CHARS || schoolPicked === trimmed) {
      schoolSearchSeq.current += 1;
      setSchoolHits([]);
      setSchoolSearching(false);
      setSchoolSearched(false);
      return;
    }
    const seq = ++schoolSearchSeq.current;
    setSchoolSearching(true);
    const timer = window.setTimeout(() => {
      void apiSearchSchools(trimmed)
        .then((hits) => {
          if (schoolSearchSeq.current !== seq) return;
          setSchoolHits(hits);
          setSchoolSearched(true);
        })
        .catch(() => {
          if (schoolSearchSeq.current !== seq) return;
          // Rate limits or transient errors never block direct slug submission.
          setSchoolHits([]);
          setSchoolSearched(false);
        })
        .finally(() => {
          if (schoolSearchSeq.current === seq) setSchoolSearching(false);
        });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [bySchool, school, schoolPicked]);

  function pick(next: SignInMode) {
    setMode(next);
    setError("");
    setPassword("");
  }

  function pickSchoolHit(hit: PublicSchoolHit) {
    schoolSearchSeq.current += 1;
    setSchool(hit.slug);
    setSchoolPicked(hit.slug);
    setSchoolHits([]);
    setSchoolSearching(false);
    setSchoolSearched(false);
    setError("");
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!ready) return;
    setError("");
    setBusy(true);
    try {
      if (bySchool) await apiLoginWithSchool(school, loginId, password);
      else await apiLoginWithEmail(email.trim(), password);
    } catch (err) {
      // A wrong email, login ID or password is the same answer either way; throttling and outages say what they are.
      if (err instanceof SchoolNotFoundError) setError(err.message);
      else setError(isApiError(err) && err.code === "unauthorized" ? (bySchool ? "Check the school address, the login ID and the password." : "Check the email and password.") : userMessage(err));
      setBusy(false);
      return;
    }
    setPassword("");
    // Before any password change or two-step: an account that came in through the wrong portal is signed out and pointed to its own.
    // If the role cannot be read just now, carry on: the steps after this ask again and say what is wrong.
    let wrongPortal: string | null = null;
    try {
      const role = await signedInRole();
      wrongPortal = role ? wrongPortalMessage(portal, role) : null;
    } catch { /* nothing to check against yet */ }
    if (wrongPortal) {
      await apiLogout();
      forgetApiSchools();
      setError(wrongPortal);
      setBusy(false);
      return;
    }
    try { await onSignedIn(); } finally { setBusy(false); }
  }

  return (
    <Card
      title={`${portal.label} sign in`}
      above={
        <button type="button" onClick={onBack} className="mb-4 text-[12px] font-medium text-forest hover:underline">
          ← Choose a different portal
        </button>
      }
      lead={
        bySchool
          ? "Use the school address, login ID and password the school office gave you."
          : showCognito && !showPasswordForm
            ? "Staff and administrators sign in with their Figbloom account."
            : "Use the email and password you were given."
      }
    >
      <div role="group" aria-label="How you sign in" className="mb-4 grid grid-cols-2 gap-1 rounded-lg bg-page p-1 text-[12.5px] font-semibold">
        {([["email", "Email"], ["school", "School login ID"]] as const).map(([m, label]) => (
          <button
            key={m} type="button" aria-pressed={mode === m} onClick={() => pick(m)}
            className={`rounded-md px-3 py-1.5 ${mode === m ? "bg-white text-forest shadow-sm" : "text-ink-muted hover:text-ink"}`}
          >
            {label}
          </button>
        ))}
      </div>
      {showCognito && (
        <div className="mb-4 grid gap-3">
          <Button
            type="button"
            variant="primary"
            block
            onClick={() => window.location.assign(figbloomStartUrl(figbloomCfg.startUrl!, { next: nextParam }))}
          >
            Sign in with Figbloom
          </Button>
          {showPasswordForm && (
            <div className="flex items-center gap-2 text-[11.5px] text-ink-faint">
              <div className="h-px flex-1 bg-line" />
              <span>or email and password</span>
              <div className="h-px flex-1 bg-line" />
            </div>
          )}
        </div>
      )}
      {showPasswordForm ? (
        <form onSubmit={(e) => void submit(e)} className="grid gap-3.5">
          {bySchool ? (
            <>
              <div className="relative">
                <TextField
                  id="api-school" label="School name or address" autoComplete="organization" autoCapitalize="none" spellCheck={false} autoFocus
                  hint="Type your school's name to search, or enter its address (for example alliance)."
                  value={school}
                  onChange={(e) => { setSchoolPicked(null); setSchool(e.target.value); }}
                />
                {(schoolSearching || schoolHits.length > 0 || (schoolSearched && schoolHits.length === 0)) && (
                  <div className="mt-1.5 rounded-lg border border-line bg-white shadow-sm">
                    {schoolSearching && (
                      <p className="px-3 py-2 text-[12px] text-ink-muted">Searching schools…</p>
                    )}
                    {!schoolSearching && schoolHits.length > 0 && (
                      <ul role="listbox" aria-label="Matching schools" className="max-h-48 divide-y divide-line overflow-auto">
                        {schoolHits.map((hit) => (
                          <li key={hit.tenantId}>
                            <button
                              type="button"
                              role="option"
                              aria-selected={false}
                              onClick={() => pickSchoolHit(hit)}
                              className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-[13px] hover:bg-page"
                            >
                              <span className="font-medium text-ink">{hit.name}</span>
                              <span className="font-mono text-[11.5px] text-ink-faint">{hit.slug}</span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                    {!schoolSearching && schoolSearched && schoolHits.length === 0 && (
                      <p className="px-3 py-2 text-[12px] text-ink-muted">No matching school found. Check the name or address.</p>
                    )}
                  </div>
                )}
              </div>
              <TextField id="api-login-id" label="Login ID" placeholder={portal.idHint} autoComplete="username" autoCapitalize="characters" spellCheck={false} mono value={loginId} onChange={(e) => setLoginId(e.target.value)} />
            </>
          ) : (
            <TextField id="api-email" label="Email" type="email" autoComplete="username" autoFocus={!showCognito} value={email} onChange={(e) => setEmail(e.target.value)} />
          )}
          <TextField
            id="api-password" label="Password" type="password" showToggle autoComplete="current-password"
            value={password} onChange={(e) => setPassword(e.target.value)} error={error || undefined}
          />
          <Button type="submit" variant={showCognito ? "secondary" : "primary"} block disabled={busy || !ready}>
            {busy ? "Signing in…" : "Sign in"}
          </Button>
        </form>
      ) : null}
      <p className="mt-4 text-[12px] leading-relaxed text-ink-faint">
        {bySchool
          ? "Forgot your password or login ID? Ask the school office: they can give you a new one."
          : showCognito && !showPasswordForm
            ? "Use your Figbloom account password. Forgot it? Reset it on the Figbloom sign-in page."
            : <Link to="/forgot-password" className="font-medium text-forest hover:underline">Forgot your password?</Link>}
      </p>
    </Card>
  );
}

// ---------------------------------------------------------------- a password an admin handed out

function ChangePasswordStep({ onDone, onCancel }: { onDone: () => Promise<void>; onCancel: () => void }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (next !== again) { setError("The two new passwords are not the same."); return; }
    if (next === current) { setError("Choose a password different from the one you were given."); return; }
    const weak = apiPasswordProblem(next);
    if (weak) { setError(weak); return; }
    setError("");
    setBusy(true);
    try {
      await apiChangePassword(current, next);
    } catch (err) {
      setError(isApiError(err) && err.code === "unauthorized" ? "The password you were given is not right." : userMessage(err));
      setBusy(false);
      return;
    }
    try { await onDone(); } finally { setBusy(false); }
  }

  return (
    <Card title="Choose your own password" lead="The one you were given was set by someone else. Pick one only you know.">
      <form onSubmit={(e) => void submit(e)} className="grid gap-3.5">
        <TextField id="api-current" label="Password you were given" type="password" showToggle autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
        <TextField id="api-new" label="New password" type="password" showToggle autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />
        <TextField id="api-again" label="New password again" type="password" showToggle autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} error={error || undefined} />
        <Button type="submit" variant="primary" block disabled={busy || !current || !next || !again}>{busy ? "Saving…" : "Save and continue"}</Button>
      </form>
      <CancelLink onCancel={onCancel} />
    </Card>
  );
}

// ---------------------------------------------------------------- two-step verification: set up

function groupKey(secret: string): string {
  return secret.replace(/(.{4})/g, "$1 ").trim();
}

function EnrolStep({ onDone, onCancel }: { onDone: () => Promise<void>; onCancel: () => void }) {
  const [enrolment, setEnrolment] = useState<MfaEnrolment | null>(null);
  const [saved, setSaved] = useState(false);
  const [code, setCode] = useState("");
  const [needPassword, setNeedPassword] = useState(false);
  const [password, setPassword] = useState("");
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
      setNeedPassword(false);
    } catch (err) {
      if (isApiError(err) && err.code === "reauth_required") setNeedPassword(true);
      else setError(userMessage(err));
    } finally {
      starting.current = false;
      setBusy(false);
    }
  }

  async function confirmPassword(e: FormEvent) {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      await apiReauth(password);
      setPassword("");
    } catch (err) {
      setError(isApiError(err) && err.code === "unauthorized" ? "That password is not right." : userMessage(err));
      setBusy(false);
      return;
    }
    setBusy(false);
    await start();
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
    try { await onDone(); } finally { setBusy(false); }
  }

  if (needPassword) {
    return (
      <Card title="Confirm it's you" lead="Setting up two-step verification needs your password again.">
        <form onSubmit={(e) => void confirmPassword(e)} className="grid gap-3.5">
          <TextField id="api-reauth" label="Password" type="password" showToggle autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} error={error || undefined} />
          <Button type="submit" variant="primary" block disabled={busy || !password}>Continue</Button>
        </form>
        <CancelLink onCancel={onCancel} />
      </Card>
    );
  }

  if (!enrolment) {
    return (
      <Card title="Set up two-step verification" lead="Your account needs a second step at sign-in: a 6-digit code from an authenticator app on your phone.">
        {error && <p role="alert" className="mb-3 text-[12.5px] text-warn-ink">{error}</p>}
        <Button variant="primary" block disabled={busy} onClick={() => void start()}>{busy ? "Starting…" : "Start"}</Button>
        <CancelLink onCancel={onCancel} />
      </Card>
    );
  }

  return (
    <Card title="Add this account to your authenticator app" lead="Use any authenticator app (Google Authenticator, Microsoft Authenticator, Authy).">
      <ol className="grid gap-4 text-body">
        <li>
          <p className="font-semibold">1. Scan the QR code or add the key</p>
          <p className="mt-1 text-[12.5px] text-ink-muted">Scan this QR code with your authenticator app, or choose “enter a setup key” (time-based) and type the key below.</p>
          <div className="mt-3 flex justify-center">
            <QrCodeSvg value={enrolment.otpauthUri} />
          </div>
          <p data-testid="mfa-secret" className="mt-2 select-all break-all rounded-md border border-line bg-page px-3 py-2 font-mono text-[14px] tracking-wider">{groupKey(enrolment.secret)}</p>
          <a className="mt-1 inline-block text-[12px] font-medium text-forest underline" href={enrolment.otpauthUri}>On this phone? Open it in your authenticator app</a>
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
            <TextField id="api-mfa-code" label="6-digit code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} mono value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} error={error || undefined} />
            <Button type="submit" variant="primary" block disabled={busy || !saved || code.length !== 6}>{busy ? "Checking…" : "Turn on and continue"}</Button>
          </form>
        </li>
      </ol>
      <CancelLink onCancel={onCancel} />
    </Card>
  );
}

// ---------------------------------------------------------------- two-step verification: answer

function ChallengeStep({ onDone, onCancel }: { onDone: () => Promise<void>; onCancel: () => void }) {
  const [useRecovery, setUseRecovery] = useState(false);
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      await apiMfaChallenge(useRecovery ? { recoveryCode: code.trim() } : { code: code.trim() });
    } catch (err) {
      setError(isApiError(err) && err.code === "unauthorized" ? (useRecovery ? "That recovery code is not right, or was used already." : "That code is not right. Wait for the next one and try again.") : userMessage(err));
      setBusy(false);
      return;
    }
    try { await onDone(); } finally { setBusy(false); }
  }

  return (
    <Card title="Two-step verification" lead={useRecovery ? "Enter one of your recovery codes. It works once." : "Enter the 6-digit code from your authenticator app."}>
      <form onSubmit={(e) => void submit(e)} className="grid gap-3.5">
        <TextField
          id="api-mfa-answer" label={useRecovery ? "Recovery code" : "6-digit code"} mono autoFocus
          inputMode={useRecovery ? "text" : "numeric"} autoComplete="one-time-code" maxLength={useRecovery ? 64 : 6}
          value={code} onChange={(e) => setCode(useRecovery ? e.target.value : e.target.value.replace(/\D/g, ""))} error={error || undefined}
        />
        <Button type="submit" variant="primary" block disabled={busy || (useRecovery ? code.trim().length < 6 : code.length !== 6)}>{busy ? "Checking…" : "Continue"}</Button>
      </form>
      <button type="button" onClick={() => { setUseRecovery((v) => !v); setCode(""); setError(""); }} className="mt-4 block text-[12px] font-medium text-forest hover:underline">
        {useRecovery ? "Use the code from my app instead" : "I can't use my app: use a recovery code"}
      </button>
      <CancelLink onCancel={onCancel} />
    </Card>
  );
}
