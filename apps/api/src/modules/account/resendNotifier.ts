import { logError, logInfo } from "../../log.js";
import { accountEmail, type AccountEmail } from "./accountEmail.js";
import type { AccountMessage, AccountNotifier, DeliveryResult } from "./notifier.js";

export { accountEmail, type AccountEmail };

/**
 * Account e-mail (invitations and password resets) through Resend (https://resend.com).
 *
 * Contract with the routes (src/http/routes/accounts.ts): "sent" means the person got a link and the API does NOT
 * hand the token to the issuer; "not_configured" means the issuer gets the token once to deliver by hand. A failed
 * send therefore answers "not_configured": the invitation is still usable through its issuer instead of being lost.
 *
 * Tokens and addresses are never logged (src/log.ts cannot represent them); only the kind and the HTTP status are.
 */
export interface ResendNotifierOptions {
  apiKey: string;
  /** e.g. `FigBloom <no-reply@figbloom.org>`; the domain must be verified in Resend. */
  from: string;
  /** The web app's origin; links are `${linkBaseUrl}/accept-invite?token=...` and `/reset-password?token=...`. */
  linkBaseUrl: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export function createResendNotifier(opts: ResendNotifierOptions): AccountNotifier {
  const doFetch = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  return {
    configured: true,
    async send(message): Promise<DeliveryResult> {
      const email = message.email.trim();
      if (!email) return "not_configured";
      const content = accountEmail(message, opts.linkBaseUrl);
      if (!content) return "not_configured";
      try {
        const res = await doFetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { Authorization: `Bearer ${opts.apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ from: opts.from, to: [email], subject: content.subject, text: content.text, html: content.html }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.ok) {
          logInfo("account_email_sent", { outcome: message.kind });
          return "sent";
        }
        logError("account_email_failed", { outcome: message.kind, status: res.status });
        return "not_configured";
      } catch (err) {
        logError("account_email_failed", { outcome: message.kind, error_class: err instanceof Error ? err.name : typeof err });
        return "not_configured";
      }
    },
  };
}

/**
 * Builds the notifier from the environment, or returns null (the not-configured default) when e-mail is off.
 *   RESEND_API_KEY          Resend key ("re_..."). Anything else, including a placeholder, leaves e-mail off.
 *   ACCOUNT_EMAIL_FROM      sender, e.g. `FigBloom <no-reply@figbloom.org>`
 *   ACCOUNT_LINK_BASE_URL   the web app's origin (https outside local/test)
 * Errors name the variable, never a value.
 */
export function resendNotifierFromEnv(env: NodeJS.ProcessEnv, appEnv: string): AccountNotifier | null {
  const apiKey = env.RESEND_API_KEY?.trim() ?? "";
  if (!apiKey.startsWith("re_")) return null;
  const from = env.ACCOUNT_EMAIL_FROM?.trim() ?? "";
  if (!/^[^<>@\s]+@[^<>@\s]+\.[^<>@\s]+$|^[^<>]*<[^<>@\s]+@[^<>@\s]+\.[^<>@\s]+>$/.test(from)) {
    throw new Error("Invalid API config: ACCOUNT_EMAIL_FROM must be an address or `Name <address>` when RESEND_API_KEY is set.");
  }
  const rawBase = env.ACCOUNT_LINK_BASE_URL?.trim() ?? "";
  let base: URL;
  try {
    base = new URL(rawBase);
  } catch {
    throw new Error("Invalid API config: ACCOUNT_LINK_BASE_URL must be the web app's origin when RESEND_API_KEY is set.");
  }
  if (base.origin !== rawBase.replace(/\/$/, "")) {
    throw new Error("Invalid API config: ACCOUNT_LINK_BASE_URL must be an origin only (scheme://host[:port], no path or query).");
  }
  if (appEnv !== "local" && appEnv !== "test" && base.protocol !== "https:") {
    throw new Error("Invalid API config: ACCOUNT_LINK_BASE_URL must be https outside local and test.");
  }
  return createResendNotifier({ apiKey, from, linkBaseUrl: base.origin });
}
