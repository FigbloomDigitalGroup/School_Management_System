import type { MpesaConnection, MpesaConnectionInput, MpesaTestOutcome } from "./api/mpesaConnectionApi";
import { isApiError, userMessage } from "./api/errors";

/**
 * The words and the rules of the "Connect M-Pesa" screen (admin, API build): no I/O here, so the web and the phone say the same things and the
 * rules can be tested alone. What the school types is checked against the same patterns the API uses (apps/api `MpesaConnectionBody`), so a
 * mistake is said on the field and not as a refused save.
 */

export type MpesaEnvironment = MpesaConnectionInput["environment"];

export const MPESA_ENVIRONMENTS: ReadonlyArray<{ value: MpesaEnvironment; label: string; hint: string }> = [
  { value: "production", label: "Live (production)", hint: "Real payments from real phones. This is the one to use once Safaricom has approved your Daraja app." },
  { value: "sandbox", label: "Testing (sandbox)", hint: "Safaricom's practice system, for trying things out. It can still take real money from a real phone." },
];

export function environmentLabel(environment: string | null | undefined): string {
  return MPESA_ENVIRONMENTS.find((e) => e.value === environment)?.label ?? "";
}

// ---------------------------------------------------------------------------------------------------- status

/** Where a school stands, in the order it gets there: unavailable, not connected, saved but untested (or refused), ready. */
export type ConnectionStage = "unavailable" | "not_connected" | "needs_test" | "refused" | "ready";

export interface ConnectionStatus {
  stage: ConnectionStage;
  /** The badge's tone: ok, warn, info or muted. */
  tone: "ok" | "warn" | "info" | "muted";
  label: string;
  detail: string;
}

export function connectionStatus(c: MpesaConnection): ConnectionStatus {
  if (!c.available) {
    return {
      stage: "unavailable",
      tone: "muted",
      label: "Not available yet",
      detail: "Connecting M-Pesa is not switched on for this system yet. Parents still see how to pay by paybill. Ask Figbloom to switch it on.",
    };
  }
  if (!c.connected) {
    return {
      stage: "not_connected",
      tone: "muted",
      label: "Not connected",
      detail: "Parents see how to pay by paybill and send proof. Connect your paybill to let them pay with a prompt on their phone instead.",
    };
  }
  const where = `paybill ${c.shortcode ?? ""}${c.environment ? ` (${environmentLabel(c.environment).toLowerCase()})` : ""}`;
  if (c.verified) {
    return {
      stage: "ready",
      tone: "ok",
      label: "Ready",
      detail: `Parents can pay with M-Pesa. The money goes straight to ${where}.`,
    };
  }
  if (c.last_test_outcome === "auth_failed") {
    return {
      stage: "refused",
      tone: "warn",
      label: "Safaricom refused the keys",
      detail: `Safaricom did not accept the consumer key or secret saved for ${where}. Enter them again below and save.`,
    };
  }
  return {
    stage: "needs_test",
    tone: "info",
    label: "Saved, not tested yet",
    detail: `Your keys for ${where} are saved. Test the connection before parents can pay with M-Pesa.`,
  };
}

/** What "Test connection" found, in a sentence. */
export function testOutcomeMessage(outcome: MpesaTestOutcome): { tone: "ok" | "warn"; text: string } {
  switch (outcome) {
    case "ok":
      return { tone: "ok", text: "Safaricom accepted your consumer key and secret. Parents can now pay with M-Pesa." };
    case "auth_failed":
      return { tone: "warn", text: "Safaricom refused your consumer key or secret. Check them against your Daraja app, then enter them again and save." };
    case "unreachable":
      return { tone: "warn", text: "Could not reach Safaricom just now. That says nothing about your keys. Try again in a minute." };
  }
}

/** Shown under the status once the connection is ready: what the test does and does not prove. */
export const MPESA_FIRST_PAYMENT_NOTE =
  "The test proves your consumer key and secret. It cannot prove your paybill and passkey: only a real payment does. The first time, ask the bursar to pay KES 1 from their own phone.";

// ---------------------------------------------------------------------------------------------------- the form

export interface MpesaConnectionForm {
  shortcode: string;
  environment: MpesaEnvironment;
  consumer_key: string;
  consumer_secret: string;
  passkey: string;
}

export type MpesaFormErrors = Partial<Record<keyof MpesaConnectionForm, string>>;

export const EMPTY_MPESA_FORM: MpesaConnectionForm = { shortcode: "", environment: "production", consumer_key: "", consumer_secret: "", passkey: "" };

const PRINTABLE_NO_SPACE = /^[\x21-\x7E]+$/;

function secretError(value: string, name: string, max: number): string | undefined {
  if (!value) return `Enter the ${name}.`;
  if (value.length < 8) return `That is too short for a ${name}. Copy it in full from Safaricom.`;
  if (value.length > max) return `That is too long for a ${name}.`;
  if (!PRINTABLE_NO_SPACE.test(value)) return `Copy the ${name} exactly as Safaricom shows it: no spaces or line breaks inside it.`;
  return undefined;
}

/**
 * Checks the form against the API's own rules. Spaces and line breaks around a pasted value are removed (they are a copy-and-paste accident, not a
 * different key); one inside a value is an error. `input` is the body to send, or null when anything is wrong.
 */
export function validateMpesaForm(form: MpesaConnectionForm): { input: MpesaConnectionInput | null; errors: MpesaFormErrors } {
  const trimmed = {
    shortcode: form.shortcode.trim(),
    consumer_key: form.consumer_key.trim(),
    consumer_secret: form.consumer_secret.trim(),
    passkey: form.passkey.trim(),
  };
  const errors: MpesaFormErrors = {};
  if (!/^[0-9]{5,7}$/.test(trimmed.shortcode)) errors.shortcode = "A paybill number is 5 to 7 digits, with no spaces.";
  const key = secretError(trimmed.consumer_key, "consumer key", 256);
  if (key) errors.consumer_key = key;
  const secret = secretError(trimmed.consumer_secret, "consumer secret", 256);
  if (secret) errors.consumer_secret = secret;
  const pass = secretError(trimmed.passkey, "passkey", 512);
  if (pass) errors.passkey = pass;
  if (Object.keys(errors).length > 0) return { input: null, errors };
  return { input: { ...trimmed, environment: form.environment }, errors };
}

// ---------------------------------------------------------------------------------------------------- what went wrong

export type ConnectionAction = "load" | "save" | "test" | "disconnect";

/**
 * The sentence for a failed call. The API's own messages for a refusal it explains (a prompt still in progress, the production environment on a test
 * system) are written for people and used as they are; the rest are ours. A cancelled password confirmation changed nothing, and says so.
 */
export function connectionErrorMessage(err: unknown, action: ConnectionAction): string {
  if (isApiError(err)) {
    if (err.code === "reauth_required") return "Your password was not confirmed, so nothing changed.";
    if (err.code === "forbidden") return "Only the school's finance administrator can connect M-Pesa.";
  }
  const verb = action === "load" ? "load the M-Pesa connection" : action === "save" ? "save the connection" : action === "test" ? "test the connection" : "disconnect M-Pesa";
  return `Could not ${verb}: ${userMessage(err)}`;
}

/** True when the caller is not allowed to see the connection at all (not the school's finance administrator). */
export function isConnectionForbidden(err: unknown): boolean {
  return isApiError(err) && err.code === "forbidden";
}

// ---------------------------------------------------------------------------------------------------- dates

/** "14 Dec, 11:05" in Nairobi time (the schools are in Kenya), or "" for a time that is missing or not a date. */
export function formatTestedAt(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Nairobi", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false }).format(d);
}
