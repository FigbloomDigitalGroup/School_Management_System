import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  apiFigbloomExchange,
  continueSignIn,
  safeReturnPath,
  userMessage,
} from "@figbloom/shared";
import { AuthLayout, type Scene } from "../components/AuthLayout";

const WELCOME: Scene = {
  art: "/portals/welcome.webp",
  tint: "#E3F0E8",
  accent: "#17402A",
  accentDeep: "#123420",
  headline: "One school, everyone in it.",
  tagline: "Completing your Figbloom sign-in…",
};

/**
 * `/auth/figbloom/callback`: receives `#exchange=<opaque-code>` from `apps/api`, immediately
 * strips the fragment from browser history, exchanges it for a Schools bearer session,
 * and continues through MFA / destination resolution.
 */
export function ApiFigbloomCallback() {
  const nav = useNavigate();
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    const hash = window.location.hash.startsWith("#")
      ? window.location.hash.slice(1)
      : window.location.hash;
    const params = new URLSearchParams(hash);
    const code = params.get("exchange")?.trim() ?? "";

    // Scrub single-use code from URL bar and history immediately.
    window.history.replaceState(null, "", "/auth/figbloom/callback");

    if (!code) {
      setError("Sign-in did not complete cleanly. Please try again.");
      return;
    }

    void (async () => {
      try {
        const exchange = await apiFigbloomExchange(code);
        if (!alive) return;
        const out = await continueSignIn();
        if (!alive) return;
        if (out.kind === "open") {
          const dest = safeReturnPath(exchange.next, out.path) ?? out.path;
          nav(dest, { replace: true });
          return;
        }
        if (out.kind === "refused") {
          setError(out.message);
          return;
        }
        // Pending MFA enrolment/challenge: ApiSignIn reads the stored session and displays that step.
        nav(`/signin?next=${encodeURIComponent(exchange.next)}`, { replace: true });
      } catch (err) {
        if (!alive) return;
        setError(userMessage(err));
      }
    })();

    return () => {
      alive = false;
    };
  }, [nav]);

  return (
    <AuthLayout scene={WELCOME} subtitle="FIGBLOOM SIGN-IN">
      <div className="animate-rise rounded-xl border border-line bg-white p-5">
        {error ? (
          <>
            <p role="alert" className="text-body text-warn-ink">{error}</p>
            <p className="mt-4 text-body">
              <Link to="/signin" className="font-medium text-forest hover:underline">
                Back to sign in
              </Link>
            </p>
          </>
        ) : (
          <p role="status" className="text-body text-ink-muted">
            Completing your Figbloom sign-in…
          </p>
        )}
      </div>
    </AuthLayout>
  );
}
