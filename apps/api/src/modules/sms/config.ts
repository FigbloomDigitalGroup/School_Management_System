import type { AppEnvironment } from "../../config.js";

/**
 * Celcom Africa SMS configuration (docs/SMS.md). The API key never appears in a log, an error message or a response:
 * nothing here ever formats a value.
 */
export interface SmsConfig {
  apiKey: string;
  partnerId: string;
  senderId: string;
  baseUrl: string;
}

export const CELCOM_DEFAULT_BASE_URL = "https://isms.celcomafrica.com/api/services";

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Celcom's base URL: `CELCOM_BASE_URL` when it is usable (https; http only in local and test), else Celcom's own. */
export function celcomBaseUrlFromEnv(env: NodeJS.ProcessEnv, appEnv: AppEnvironment): string {
  return baseUrlFrom(env.CELCOM_BASE_URL, appEnv);
}

function baseUrlFrom(raw: string | undefined, appEnv: AppEnvironment): string {
  const value = raw?.trim();
  if (!value) return CELCOM_DEFAULT_BASE_URL;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return CELCOM_DEFAULT_BASE_URL;
  }
  const local = appEnv === "local" || appEnv === "test";
  // Outside local/test only https is honoured: a plain-http override would send the API key in the clear.
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) return CELCOM_DEFAULT_BASE_URL;
  return value.replace(/\/+$/, "");
}

/**
 * `CELCOM_SMS_CONFIG` (JSON `{apiKey, partnerId, senderId}`, from Secrets Manager) wins when it is set; otherwise
 * `CELCOM_API_KEY` / `CELCOM_PARTNER_ID` / `SMS_SENDER_ID`. Returns null (SMS off) unless all three values are non-empty.
 */
export function smsConfigFromEnv(env: NodeJS.ProcessEnv, appEnv: AppEnvironment): SmsConfig | null {
  let apiKey: string;
  let partnerId: string;
  let senderId: string;
  const json = env.CELCOM_SMS_CONFIG?.trim();
  if (json) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const o = parsed as Record<string, unknown>;
    apiKey = text(o.apiKey);
    partnerId = text(o.partnerId);
    senderId = text(o.senderId);
  } else {
    apiKey = text(env.CELCOM_API_KEY);
    partnerId = text(env.CELCOM_PARTNER_ID);
    senderId = text(env.SMS_SENDER_ID);
  }
  if (!apiKey || !partnerId || !senderId) return null;
  return { apiKey, partnerId, senderId, baseUrl: baseUrlFrom(env.CELCOM_BASE_URL, appEnv) };
}
