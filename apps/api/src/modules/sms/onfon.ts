import type { SmsProvider, SmsProviderMessage, SmsProviderResult } from "./celcom.js";
import type { ConnectionCheck } from "./celcom.js";

/**
 * The Onfon Media provider (docs/SMS-SCHOOL-ACCOUNTS.md, "Onfon"). Never throws from a send: every failure comes back as a failed
 * result with a short error code. The API key is only ever put in the `AccessKey` header, the request body and the balance query
 * string; nothing here logs or returns it (no result, error code or log field ever holds a value from the request).
 *
 * Built from search-engine extracts of Onfon's documentation (its site served an expired certificate on 23 Dec 2026) and one
 * unofficial client library: test with a real Onfon account before a school relies on it.
 */
export const ONFON_DEFAULT_BASE_URL = "https://api.onfonmedia.co.ke/v1/sms";
export const ONFON_BULK_CHUNK = 100;
export const ONFON_TIMEOUT_MS = 15_000;

export interface OnfonConfig {
  apiKey: string;
  /** Onfon's client ID. */
  clientId: string;
  senderId: string;
  baseUrl?: string;
}

export interface OnfonEntry {
  code: number | null;
  description: string | null;
  mobile: string | null;
  messageId: string | null;
}

export interface OnfonAnswer {
  code: number | null;
  description: string | null;
  data: OnfonEntry[] | null;
}

/** Codes come as numbers or as strings (`0`, `"000"`): compared as integers. */
export function onfonCode(value: unknown): number | null {
  if (typeof value === "number") return Number.isInteger(value) ? value : null;
  if (typeof value === "string" && /^\s*\d{1,6}\s*$/.test(value)) return Number(value.trim());
  return null;
}

const scalar = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : null);

export function parseOnfonAnswer(json: unknown): OnfonAnswer | null {
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  const o = json as Record<string, unknown>;
  const list = o.Data;
  const data = Array.isArray(list)
    ? list.map((raw): OnfonEntry => {
        const e = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
        return {
          code: onfonCode(e.MessageErrorCode),
          description: scalar(e.MessageErrorDescription),
          mobile: scalar(e.MobileNumber),
          messageId: scalar(e.MessageId),
        };
      })
    : null;
  return { code: onfonCode(o.ErrorCode), description: scalar(o.ErrorDescription), data };
}

export function mapOnfonCode(code: number | null, description: string | null): { ok: boolean; errorCode: string | null; retryable: boolean } {
  if (code === 0) return { ok: true, errorCode: null, retryable: false };
  if (code === null) return { ok: false, errorCode: "bad_response", retryable: false };
  if (code === 7 || code === 15) return { ok: false, errorCode: "configuration", retryable: false };
  if (code === 13) return { ok: false, errorCode: "invalid_number", retryable: false };
  if (description && /credit|balance/i.test(description)) return { ok: false, errorCode: "low_credit", retryable: false };
  return { ok: false, errorCode: `onfon_${code}`, retryable: false };
}

/** `Credits` comes like "KSh1,234.5600": the number in it. */
export function parseOnfonBalance(json: unknown): number | null {
  if (!json || typeof json !== "object") return null;
  const list = (json as { Data?: unknown }).Data;
  if (!Array.isArray(list)) return null;
  const entries = list.filter((e): e is Record<string, unknown> => !!e && typeof e === "object" && "Credits" in (e as object));
  const pick = entries.find((e) => typeof e.PluginType === "string" && /sms/i.test(e.PluginType)) ?? entries[0];
  if (!pick) return null;
  const raw = pick.Credits;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== "string") return null;
  const n = Number(raw.replace(/[^0-9.-]/g, ""));
  return raw.replace(/[^0-9]/g, "") !== "" && Number.isFinite(n) ? n : null;
}

const digits = (s: string): string => s.replace(/\D/g, "");

function failed(clientId: string, errorCode: string, retryable: boolean): SmsProviderResult {
  return { clientId, ok: false, providerMessageId: null, errorCode, retryable };
}

type Called = { ok: true; status: number; json: unknown } | { ok: false; errorCode: string; retryable: boolean };

export class OnfonSmsProvider implements SmsProvider {
  readonly configured = true;
  private readonly baseUrl: string;
  constructor(
    private readonly config: OnfonConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.baseUrl = (config.baseUrl ?? ONFON_DEFAULT_BASE_URL).replace(/\/+$/, "");
  }

  /** HTTP 429 and 5xx, a timeout and a network error are retryable failures; any other status comes back with its body (or null). */
  private async call(method: "GET" | "POST", path: string, body?: unknown): Promise<Called> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/${path}`, {
        method,
        headers: { "Content-Type": "application/json", Accept: "application/json", AccessKey: this.config.apiKey },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(ONFON_TIMEOUT_MS),
      });
    } catch {
      return { ok: false, errorCode: "network_error", retryable: true };
    }
    if (res.status >= 500 || res.status === 429) return { ok: false, errorCode: `http_${res.status}`, retryable: true };
    const json: unknown = await res.json().catch(() => null);
    return { ok: true, status: res.status, json };
  }

  async send(message: SmsProviderMessage): Promise<SmsProviderResult> {
    return (await this.sendChunk([message]))[0]!;
  }

  async sendBulk(messages: SmsProviderMessage[]): Promise<SmsProviderResult[]> {
    const results: SmsProviderResult[] = [];
    for (let i = 0; i < messages.length; i += ONFON_BULK_CHUNK) {
      results.push(...(await this.sendChunk(messages.slice(i, i + ONFON_BULK_CHUNK))));
    }
    return results;
  }

  private async sendChunk(chunk: SmsProviderMessage[]): Promise<SmsProviderResult[]> {
    const out = await this.call("POST", "SendBulkSMS", {
      SenderId: this.config.senderId,
      MessageParameters: chunk.map((m) => ({ Number: m.to, Text: m.message })),
      ApiKey: this.config.apiKey,
      ClientId: this.config.clientId,
    });
    if (!out.ok) return chunk.map((m) => failed(m.clientId, out.errorCode, out.retryable));
    const answer = parseOnfonAnswer(out.json);
    if (!answer) {
      return chunk.map((m) => failed(m.clientId, out.json === null && out.status >= 400 ? `http_${out.status}` : "bad_response", false));
    }
    // A non-zero overall code is Onfon refusing the whole request.
    if (answer.code !== 0) {
      const mapped = mapOnfonCode(answer.code, answer.description);
      return chunk.map((m) => failed(m.clientId, mapped.errorCode ?? "bad_response", mapped.retryable));
    }
    const data = answer.data ?? [];
    const used = new Set<number>();
    return chunk.map((m, i): SmsProviderResult => {
      let entry: OnfonEntry | undefined;
      if (data.length === chunk.length) {
        entry = data[i];
      } else {
        const want = digits(m.to);
        const at = data.findIndex((e, n) => !used.has(n) && e.mobile !== null && digits(e.mobile) === want);
        if (at >= 0) {
          used.add(at);
          entry = data[at];
        }
      }
      if (!entry) return failed(m.clientId, "no_response", false);
      const mapped = mapOnfonCode(entry.code, entry.description);
      return { clientId: m.clientId, ok: mapped.ok, providerMessageId: mapped.ok ? entry.messageId : null, errorCode: mapped.errorCode, retryable: mapped.retryable };
    });
  }

  /** Remaining credit, or null when Onfon's answer cannot be read. Never throws. */
  async balance(): Promise<number | null> {
    return (await this.checkConnection()).balance;
  }

  /**
   * Asks for the balance with the saved keys; no text is sent and the sender name is not checked. `ok` (ErrorCode 0), `rejected` (code 7, an
   * HTTP 401/403, or any other answer that is not a success), `unreachable` (no answer, a timeout, 429 or 5xx, or an answer that is not JSON).
   */
  async checkConnection(): Promise<ConnectionCheck> {
    const query = new URLSearchParams({ ApiKey: this.config.apiKey, ClientId: this.config.clientId });
    const out = await this.call("GET", `Balance?${query.toString()}`);
    if (!out.ok) return { outcome: "unreachable", balance: null };
    if (out.status === 401 || out.status === 403) return { outcome: "rejected", balance: null };
    const answer = parseOnfonAnswer(out.json);
    if (!answer) return { outcome: out.json === null && out.status < 400 ? "unreachable" : "rejected", balance: null };
    if (answer.code === 0) return { outcome: "ok", balance: parseOnfonBalance(out.json) };
    return { outcome: "rejected", balance: null };
  }
}
