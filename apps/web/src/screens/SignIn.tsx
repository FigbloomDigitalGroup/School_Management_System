import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import {
  DEMO_LOGINS, fetchHomeDestination, fetchSignInProfile, homeRouteFor, isBannedAuthError, isSchoolSuspendedError, mySchoolSuspended,
  passwordResetRequestedMessage, requestPasswordReset, resolveLoginId, searchSchools, sendPasswordResetEmail, signInWithEmail, signOutHere,
  type ResolvedLogin, type SchoolSearchResult,
} from "@figbloom/shared";
import { AuthLayout } from "../components/AuthLayout";
import { PortalPicker } from "../components/PortalPicker";
import { portalById, WELCOME, wrongPortalMessage, type Portal } from "../lib/portals";
import { SuspendedNotice } from "../components/SuspendedNotice";
import { Button } from "../components/ui/Button";
import { TextField } from "../components/ui/Field";

type Mode = "id" | "email";

/** Set (sessionStorage) by the console when an open session finds its school suspended; shown once, here. */
export const SUSPENDED_NOTICE_KEY = "figbloom.suspendedNotice";

function suspendedNoticePending(): boolean {
  try { return sessionStorage.getItem(SUSPENDED_NOTICE_KEY) === "1"; } catch { return false; }
}

/**
 * Sign-in starts with a portal choice (Admin, Teacher, Student, Parent,
 * Driver, Other staff), then asks for credentials. Two entry modes, chosen by MECHANISM
 * (FIG-396/402): "email" (org owners, Figbloom staff, and school admins
 * provisioned by email -- offered under the Admin portal only) and "id" (pick
 * a school, then a school-assigned login_id like "TC-0001", no SMS OTP).
 * Neither the portal nor the mode is an identity claim: which pages someone
 * lands on is resolved after authentication from their real profile.role,
 * and an account signing in through the wrong portal is signed straight out.
 */
export function SignIn() {
  const nav = useNavigate();
  const location = useLocation();
  const [portal, setPortal] = useState<Portal | null>(null);
  const [mode, setMode] = useState<Mode>("id");

  const [school, setSchool] = useState<SchoolSearchResult | null>(null);
  const [loginId, setLoginId] = useState("");
  const [resolved, setResolved] = useState<ResolvedLogin | null>(null);
  const [resolving, setResolving] = useState(false);
  const [idHint, setIdHint] = useState("");

  const [email, setEmail] = useState("");

  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [resetSent, setResetSent] = useState(false);
  const [resetBusy, setResetBusy] = useState(false);
  // The school is suspended: said by Auth (user_banned), by resolve-login-id
  // (school_suspended), or by the console that sent an open session here.
  const [suspended, setSuspended] = useState(() => !!(location.state as { suspended?: boolean } | null)?.suspended || suspendedNoticePending());
  // shown once: a later visit to sign-in in this tab starts clean
  useEffect(() => { try { sessionStorage.removeItem(SUSPENDED_NOTICE_KEY); } catch { /* nothing to clear */ } }, []);
  // "Forgot password?" for a school ID: there's no mailbox, so it asks the school instead.
  const [forgot, setForgot] = useState(false);
  const [forgotSent, setForgotSent] = useState(false);

  function choosePortal(p: Portal | null) {
    setPortal(p);
    setMode("id");
    setError("");
    setResetSent(false);
    setForgot(false);
    setForgotSent(false);
    setPassword("");
    setResolved(null);
    setLoginId("");
    setIdHint("");
  }

  function switchMode(m: Mode) {
    setMode(m);
    setError("");
    setResetSent(false);
    setForgot(false);
    setForgotSent(false);
  }

  function toggleForgot(on: boolean) {
    setForgot(on);
    setForgotSent(false);
    setError("");
    setPassword("");
  }

  function selectSchool(s: SchoolSearchResult) {
    setSuspended(false);
    setSchool(s);
    setResolved(null);
    setLoginId("");
    setIdHint("");
  }

  function clearSchool() {
    setSuspended(false);
    setSchool(null);
    setResolved(null);
    setLoginId("");
    setIdHint("");
  }

  async function resolveId() {
    if (!school || !loginId.trim()) return;
    setResolving(true);
    try {
      const r = await resolveLoginId(school.id, loginId.trim());
      setResolved(r);
      setIdHint("");
    } catch (err) {
      setResolved(null);
      if (isSchoolSuspendedError(err)) { setIdHint(""); setSuspended(true); return; }
      setIdHint(err instanceof Error ? err.message : "Could not find that ID.");
    } finally {
      setResolving(false);
    }
  }

  async function sendReset() {
    if (!email.trim()) { setError("Enter your email first."); return; }
    setError("");
    setResetBusy(true);
    try {
      await sendPasswordResetEmail(email.trim(), `${window.location.origin}/reset-password`);
      setResetSent(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send the reset link.");
    } finally {
      setResetBusy(false);
    }
  }

  async function askSchoolForReset() {
    if (!school || !loginId.trim()) { setError("Pick your school and enter your ID first."); return; }
    setError("");
    setResetBusy(true);
    try {
      await requestPasswordReset(school.id, loginId.trim());
      setForgotSent(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send the request. Try again, or ask the school office.");
    } finally {
      setResetBusy(false);
    }
  }

  async function submit() {
    setError("");
    setSuspended(false);
    setBusy(true);
    try {
      const signInEmail = mode === "email" ? email.trim() : resolved?.email;
      if (!signInEmail) { setError("Enter your ID and wait for it to be recognized first."); return; }

      let userId: string | null;
      try {
        userId = await signInWithEmail(signInEmail, password);
      } catch (err) {
        // Auth's own answer for a banned account: it already says the account exists, so this adds nothing to that
        if (isBannedAuthError(err)) { setSuspended(true); return; }
        setError(mode === "email" ? "Check the email and password." : "Check your ID and password.");
        return;
      }
      if (!userId) { setError("Something went wrong signing you in."); return; }

      // Route by the account's REAL school, not a hardcoded one — every
      // school onboarded after "alliance" needs this to ever reach its console.
      const profile = await fetchSignInProfile(userId);
      if (!profile) { setError("Your account isn't fully set up yet. Contact the school office."); return; }

      const chosen = portalById(portal);
      const wrongPortal = chosen ? wrongPortalMessage(chosen, profile.role) : null;
      if (wrongPortal) {
        await signOutHere();
        setError(wrongPortal);
        return;
      }

      // An org_admin has no school: one organization goes straight there, several land on the workspace picker.
      const home = await fetchHomeDestination(userId, profile);
      if (home.pickOrganization) { nav("/org-picker"); return; }
      const destSlug = home.slug;
      // Signed in, but the school can't be read: suspended in the moment since the ban (my_tenant() hides it).
      if (profile.tenant_id && !destSlug && await mySchoolSuspended()) {
        await signOutHere();
        setSuspended(true);
        return;
      }
      if (profile.role !== "super_admin" && !destSlug) {
        setError(profile.role === "org_admin" ? "Could not find your organization. Contact Figbloom support." : "Could not find your school. Contact Figbloom support.");
        return;
      }
      nav(homeRouteFor(profile.role, destSlug, home.institutionType));
    } finally {
      setBusy(false);
    }
  }

  const activePortal = portalById(portal);
  const canSubmit = mode === "email" ? !!email.trim() && !!password : !!resolved && !!password;

  return (
    <AuthLayout scene={activePortal ?? WELCOME} subtitle={activePortal ? `${activePortal.label.toUpperCase()} PORTAL` : "SIGN IN"}>
        {suspended && <SuspendedNotice className="mb-4" />}
        {!activePortal ? (
          <PortalPicker onPick={choosePortal} />
        ) : (
        <div key={activePortal.id} className="animate-rise">
          <button
            type="button"
            onClick={() => choosePortal(null)}
            className="mb-4 text-[12px] font-medium text-forest hover:underline"
          >
            ← Choose a different portal
          </button>
          <h2 className="text-[22px] font-semibold tracking-tight">{activePortal.label} sign in</h2>
          <p className="mt-1 text-body text-ink-muted">{activePortal.tagline}</p>
        <div className="mt-5 rounded-xl border border-line bg-white p-5">
          {mode === "id" && forgot ? (
            <div className="grid gap-3.5">
              <div>
                <p className="text-body font-semibold">Forgot your password?</p>
                <p className="mt-1 text-[12.5px] leading-relaxed text-ink-muted">
                  Your account has no email to send a link to, so we'll ask your school to set you a new temporary password.
                </p>
              </div>
              {forgotSent ? (
                <p role="status" className="rounded-lg border border-ok-ink/30 bg-ok-ink/5 px-3 py-2.5 text-[12.5px] leading-relaxed text-ok-ink">
                  {passwordResetRequestedMessage(activePortal.roles[0])}
                </p>
              ) : (
                <>
                  <SchoolPicker selected={school} onSelect={selectSchool} onClear={clearSchool} />
                  {school && (
                    <TextField
                      id="forgot-login-id" label="Your ID" mono placeholder={activePortal.idHint}
                      value={loginId} error={error || undefined}
                      onChange={(e) => { setLoginId(e.target.value); setResolved(null); setIdHint(""); }}
                    />
                  )}
                  <Button variant="primary" block disabled={resetBusy || !school || !loginId.trim()} onClick={() => void askSchoolForReset()}>
                    {resetBusy ? "Sending…" : "Ask for a new password"}
                  </Button>
                </>
              )}
              <button type="button" onClick={() => toggleForgot(false)} className="text-left text-[12px] font-medium text-forest hover:underline">
                ← Back to sign in
              </button>
            </div>
          ) : mode === "id" ? (
            <div className="grid gap-3.5">
              <SchoolPicker selected={school} onSelect={selectSchool} onClear={clearSchool} />
              {school && (
                <TextField
                  id="login-id" label="Your ID" mono placeholder={activePortal.idHint}
                  value={loginId}
                  onChange={(e) => { setLoginId(e.target.value); setResolved(null); setIdHint(""); setSuspended(false); }}
                  onBlur={() => void resolveId()}
                  hint={resolving ? "Checking…" : resolved ? `Signing in as ${resolved.display_name}` : undefined}
                  error={!resolving && idHint ? idHint : undefined}
                />
              )}
              {resolved && (
                <TextField
                  id="pw-id" label="Password" type="password" showToggle
                  value={password} error={error} onChange={(e) => setPassword(e.target.value)}
                />
              )}
              <button type="button" onClick={() => toggleForgot(true)} className="text-left text-[12px] font-medium text-forest hover:underline">
                Forgot password?
              </button>
            </div>
          ) : (
            <div className="grid gap-3.5">
              <TextField id="email" label="Email" type="email" placeholder="you@school.sc.ke" value={email} onChange={(e) => setEmail(e.target.value)} />
              <TextField id="pw" label="Password" type="password" showToggle value={password} error={error} onChange={(e) => setPassword(e.target.value)} />
              {resetSent ? (
                <p className="text-[12px] leading-relaxed text-ok-ink">
                  If that email has an account, a reset link is on its way.
                </p>
              ) : (
                <button
                  type="button"
                  onClick={() => void sendReset()}
                  disabled={resetBusy}
                  className="text-left text-[12px] font-medium text-forest hover:underline disabled:opacity-50"
                >
                  {resetBusy ? "Sending…" : "Forgot password? We'll email you a link"}
                </button>
              )}
            </div>
          )}

          {!(mode === "id" && forgot) && (
            <Button variant="primary" block disabled={busy || !canSubmit} onClick={submit} className="mt-3.5">
              {busy ? "One moment…" : "Sign in"}
            </Button>
          )}

          {activePortal.id === "admin" && (
            <button
              type="button"
              onClick={() => switchMode(mode === "id" ? "email" : "id")}
              className="mt-3 w-full text-center text-[12px] font-medium text-forest hover:underline"
            >
              {mode === "id" ? (forgot ? "Signed in with an email? Get a reset link by email instead" : "Sign in with email instead") : "Sign in with your school and ID instead"}
            </button>
          )}
        </div>
        </div>
        )}

        <p className="mt-5 text-center text-small text-ink-muted">
          New organization? <Link to="/signup" className="font-medium text-forest hover:underline">Get started</Link>
        </p>

        {/* Seeded accounts only exist in local dev — never list them in a production build. */}
        {import.meta.env.DEV && (
        <details className="mt-4 rounded-xl border border-line bg-white p-4">
          <summary className="cursor-pointer text-small font-semibold">Development logins</summary>
          <table className="mt-3 w-full text-[12px]">
            <tbody>
              {DEMO_LOGINS.map((l) => (
                <tr key={l.role} className="border-t border-line-soft">
                  <td className="py-1.5 pr-3 text-ink-muted">
                    {l.role}
                    {"school" in l && <span className="block text-[10.5px] text-ink-faint">{l.school}</span>}
                  </td>
                  <td className="py-1.5 font-mono">{"email" in l ? l.email : l.login_id}</td>
                  <td className="py-1.5 pl-3 font-mono text-ink-faint">{l.password}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
        )}
    </AuthLayout>
  );
}

/** The "type your school's name" step — a live search against the
 *  anonymous search-schools function, since there's no account yet to
 *  scope a normal query by. Collapses to a read-only chip once a school is
 *  picked, with a "Change" link back to search again. */
function SchoolPicker({ selected, onSelect, onClear }: {
  selected: SchoolSearchResult | null;
  onSelect: (s: SchoolSearchResult) => void;
  onClear: () => void;
}) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SchoolSearchResult[]>([]);
  const [open, setOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function onDocClick(e: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [open]);

  useEffect(() => {
    const q = query.trim();
    setFailed(false);
    if (q.length < 2) { setResults([]); setSearching(false); setOpen(false); return; }
    // Open straight away so "Searching…" shows while the request runs, not only once it has answered.
    setSearching(true);
    setOpen(true);
    // A slow answer to an earlier keystroke must not overwrite the answer to the current one.
    let current = true;
    const t = setTimeout(() => {
      searchSchools(q)
        .then((schools) => { if (current) setResults(schools); })
        .catch((err) => { if (current) { console.error("School search failed:", err); setResults([]); setFailed(true); } })
        .finally(() => { if (current) setSearching(false); });
    }, 250);
    return () => { current = false; clearTimeout(t); };
  }, [query, retry]);

  if (selected) {
    return (
      <div className="flex items-center justify-between rounded-md border border-[#D3DAD5] bg-page px-3 py-2.5">
        <div>
          <div className="text-[10.5px] font-semibold tracking-wide text-ink-faint">SCHOOL</div>
          <div className="text-body font-medium">{selected.name}</div>
        </div>
        <button type="button" onClick={onClear} className="text-[12px] font-medium text-forest hover:underline">
          Change
        </button>
      </div>
    );
  }

  return (
    <div ref={wrapRef} className="relative">
      <TextField
        id="school-search" label="School" placeholder="Start typing your school's name"
        value={query} onChange={(e) => setQuery(e.target.value)}
        onFocus={() => results.length > 0 && setOpen(true)}
        autoComplete="off"
      />
      {open && (
        <div className="absolute left-0 right-0 top-full z-20 mt-1 overflow-hidden rounded-lg border border-line bg-white py-1 shadow-lg">
          {searching ? (
            <div className="px-3 py-2 text-[12.5px] text-ink-faint">Searching…</div>
          ) : failed ? (
            <div className="px-3 py-2 text-[12.5px] text-warn-ink">
              We couldn't search just now. Check your connection, then{" "}
              <button type="button" onClick={() => setRetry((n) => n + 1)} className="font-semibold underline">try again</button>.
            </div>
          ) : results.length === 0 ? (
            <div className="px-3 py-2 text-[12.5px] text-ink-faint">No school matches that name. Check the spelling, or ask the school office.</div>
          ) : (
            results.map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => { onSelect(s); setOpen(false); setQuery(""); }}
                className="block w-full px-3 py-2 text-left text-[13px] hover:bg-page"
              >
                <div className="font-medium">{s.name}</div>
                {s.county && <div className="text-[11.5px] text-ink-faint">{s.county}</div>}
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}
