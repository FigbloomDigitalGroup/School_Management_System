import { resolveAppEnvironment } from "../../config.js";
import { smsConfigFromEnv, type SmsConfig } from "./config.js";

/**
 * The Celcom Africa provider (docs/SMS.md). Never throws from a send: every failure comes back as a failed result with a
 * short error code. The API key is only ever put in the request body; nothing here logs or returns it.
 */
export interface SmsProviderMessage {
  /** Our id for the text (the sms_messages row id); Celcom echoes it back as `clientsmsid` on a bulk send. */
  clientId: string;
  /** `2547XXXXXXXX` / `2541XXXXXXXX`. */
  to: string;
  message: string;
}

export interface SmsProviderResult {
  clientId: string;
  ok: boolean;
  providerMessageId: string | null;
  /** Short code: low_credit, provider_busy, invalid_number, configuration, network_error, http_<status>, ... */
  errorCode: string | null;
  /** True when the provider asked to try again later (Celcom 4090, a 5xx, a timeout). A failed text is never retried automatically. */
  retryable: boolean;
}

export interface SmsProvider {
  readonly configured: boolean;
  send(message: SmsProviderMessage): Promise<SmsProviderResult>;
  /** Sends in chunks of at most 100. Returns one result per message, in the same order. */
  sendBulk(messages: SmsProviderMessage[]): Promise<SmsProviderResult[]>;
  /** Remaining credit, or null when Celcom's answer cannot be read. Never throws. */
  balance(): Promise<number | null>;
}

/**
 * What "Test connection" asks of a provider (not part of the `SmsProvider` interface, so test fakes are untouched): are the saved keys
 * accepted? `ok` the provider answered with the account's balance (or a plain success), `rejected` it refused the keys, `unreachable` no
 * answer, a timeout, a 5xx or an answer that cannot be read (nothing is proved either way). No text is sent.
 */
export type ConnectionOutcome = "ok" | "rejected" | "unreachable";
export interface ConnectionCheck {
  outcome: ConnectionOutcome;
  balance: number | null;
}

export const CELCOM_BULK_CHUNK = 100;
export const CELCOM_TIMEOUT_MS = 15_000;

export interface CelcomEntry {
  code: number | null;
  mobile: string | null;
  messageId: string | null;
  clientSmsId: string | null;
}

/** Celcom spells the key `respose-code` in its own sample; accept both spellings. */
export function parseCelcomResponses(json: unknown): CelcomEntry[] | null {
  if (!json || typeof json !== "object") return null;
  const list = (json as { responses?: unknown }).responses;
  if (!Array.isArray(list)) return null;
  return list.map((raw) => {
    const e = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const codeRaw = e["respose-code"] ?? e["response-code"];
    const code = typeof codeRaw === "number" ? codeRaw : typeof codeRaw === "string" && /^\d+$/.test(codeRaw.trim()) ? Number(codeRaw.trim()) : null;
    const scalar = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : typeof v === "number" ? String(v) : null);
    return {
      code,
      mobile: scalar(e.mobile),
      messageId: scalar(e.messageid ?? e.messageId),
      clientSmsId: scalar(e.clientsmsid ?? e.clientSmsId),
    };
  });
}

export function mapCelcomCode(code: number | null): { ok: boolean; errorCode: string | null; retryable: boolean } {
  if (code === 200) return { ok: true, errorCode: null, retryable: false };
  switch (code) {
    case 1004:
      return { ok: false, errorCode: "low_credit", retryable: false };
    case 4090:
      return { ok: false, errorCode: "provider_busy", retryable: true };
    case 1003:
      return { ok: false, errorCode: "invalid_number", retryable: false };
    case 1001:
    case 1006:
    case 4091:
    case 4092:
      return { ok: false, errorCode: "configuration", retryable: false };
    case 1002:
      return { ok: false, errorCode: "network_not_allowed", retryable: false };
    case null:
      return { ok: false, errorCode: "bad_response", retryable: false };
    default:
      return { ok: false, errorCode: `celcom_${code}`, retryable: code === 1005 || code === 1007 };
  }
}

function failed(clientId: string, errorCode: string, retryable: boolean): SmsProviderResult {
  return { clientId, ok: false, providerMessageId: null, errorCode, retryable };
}

function fromEntry(clientId: string, entry: CelcomEntry | undefined): SmsProviderResult {
  if (!entry) return failed(clientId, "no_response", false);
  const mapped = mapCelcomCode(entry.code);
  return { clientId, ok: mapped.ok, providerMessageId: mapped.ok ? entry.messageId : null, errorCode: mapped.errorCode, retryable: mapped.retryable };
}

/** Numbers hide in many keys; look for the first finite number under a balance-like key (Celcom does not document the shape). */
export function parseCelcomBalance(json: unknown): number | null {
  const seen = new Set<unknown>();
  const visit = (node: unknown, depth: number): number | null => {
    if (depth > 4 || node === null || typeof node !== "object" || seen.has(node)) return null;
    seen.add(node);
    const entries = Array.isArray(node) ? node.map((v, i) => [String(i), v] as const) : Object.entries(node as Record<string, unknown>);
    for (const [key, value] of entries) {
      if (/(balance|credit)/i.test(key)) {
        const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value.replace(/,/g, "")) : NaN;
        if (Number.isFinite(n)) return n;
      }
    }
    for (const [, value] of entries) {
      const found = visit(value, depth + 1);
      if (found !== null) return found;
    }
    return null;
  };
  return visit(json, 0);
}

export class CelcomSmsProvider implements SmsProvider {
  readonly configured = true;
  constructor(
    private readonly config: SmsConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async post(path: string, body: unknown): Promise<{ ok: true; json: unknown } | { ok: false; errorCode: string; retryable: boolean }> {
    try {
      const res = await this.fetchImpl(`${this.config.baseUrl}/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(CELCOM_TIMEOUT_MS),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok && json === null) return { ok: false, errorCode: `http_${res.status}`, retryable: res.status >= 500 || res.status === 429 };
      if (json === null) return { ok: false, errorCode: "bad_response", retryable: false };
      return { ok: true, json };
    } catch {
      return { ok: false, errorCode: "network_error", retryable: true };
    }
  }

  async send(message: SmsProviderMessage): Promise<SmsProviderResult> {
    const out = await this.post("sendsms/", {
      apikey: this.config.apiKey,
      partnerID: this.config.partnerId,
      message: message.message,
      shortcode: this.config.senderId,
      mobile: message.to,
      pass_type: "plain",
    });
    if (!out.ok) return failed(message.clientId, out.errorCode, out.retryable);
    return fromEntry(message.clientId, parseCelcomResponses(out.json)?.[0]);
  }

  async sendBulk(messages: SmsProviderMessage[]): Promise<SmsProviderResult[]> {
    const results: SmsProviderResult[] = [];
    for (let i = 0; i < messages.length; i += CELCOM_BULK_CHUNK) {
      results.push(...(await this.sendChunk(messages.slice(i, i + CELCOM_BULK_CHUNK))));
    }
    return results;
  }

  private async sendChunk(chunk: SmsProviderMessage[]): Promise<SmsProviderResult[]> {
    const out = await this.post("sendbulk", {
      count: chunk.length,
      smslist: chunk.map((m) => ({
        partnerID: this.config.partnerId,
        apikey: this.config.apiKey,
        pass_type: "plain",
        clientsmsid: m.clientId,
        mobile: m.to,
        message: m.message,
        shortcode: this.config.senderId,
      })),
    });
    if (!out.ok) return chunk.map((m) => failed(m.clientId, out.errorCode, out.retryable));
    const entries = parseCelcomResponses(out.json);
    if (!entries) return chunk.map((m) => failed(m.clientId, "bad_response", false));
    // One entry that is not about a single text (no clientsmsid) and is not a success is Celcom refusing the whole request.
    if (entries.length === 1 && chunk.length > 1 && !entries[0]!.clientSmsId && entries[0]!.code !== 200) {
      return chunk.map((m) => fromEntry(m.clientId, entries[0]));
    }
    const byClient = new Map<string, CelcomEntry>();
    for (const e of entries) if (e.clientSmsId) byClient.set(e.clientSmsId, e);
    return chunk.map((m, i) => fromEntry(m.clientId, byClient.get(m.clientId) ?? (byClient.size === 0 ? entries[i] : undefined)));
  }

  async balance(): Promise<number | null> {
    const out = await this.post("getbalance/", { apikey: this.config.apiKey, partnerID: this.config.partnerId });
    return out.ok ? parseCelcomBalance(out.json) : null;
  }

  /**
   * Asks for the balance with these keys (no text is sent; the sender name is not checked). A balance, or a plain success code, is `ok`;
   * an HTTP 401/403 or one of Celcom's configuration codes (1001, 1006, 4091, 4092) is `rejected`; no answer, a 5xx, or an answer with no
   * balance and no code we know proves nothing: `unreachable`. Celcom's answer is never copied into the result.
   */
  async checkConnection(): Promise<ConnectionCheck> {
    const out = await this.post("getbalance/", { apikey: this.config.apiKey, partnerID: this.config.partnerId });
    if (!out.ok) return { outcome: out.errorCode === "http_401" || out.errorCode === "http_403" ? "rejected" : "unreachable", balance: null };
    const top = (out.json && typeof out.json === "object" ? out.json : {}) as Record<string, unknown>;
    const codeRaw = top["respose-code"] ?? top["response-code"];
    const code = typeof codeRaw === "number" ? codeRaw : typeof codeRaw === "string" && /^\d+$/.test(codeRaw.trim()) ? Number(codeRaw.trim()) : null;
    if (code !== null && !mapCelcomCode(code).ok && mapCelcomCode(code).errorCode === "configuration") return { outcome: "rejected", balance: null };
    const balance = parseCelcomBalance(out.json);
    if (balance !== null || code === 200) return { outcome: "ok", balance };
    return { outcome: "unreachable", balance: null };
  }
}

/** SMS is off: nothing is ever sent, every text is recorded as not_configured. */
export class NotConfiguredSmsProvider implements SmsProvider {
  readonly configured = false;
  async send(message: SmsProviderMessage): Promise<SmsProviderResult> {
    return failed(message.clientId, "not_configured", false);
  }
  async sendBulk(messages: SmsProviderMessage[]): Promise<SmsProviderResult[]> {
    return messages.map((m) => failed(m.clientId, "not_configured", false));
  }
  async balance(): Promise<number | null> {
    return null;
  }
}

let testProvider: SmsProvider | null = null;
/** Tests install a fake (or null to go back to the environment). Never call the real Celcom API from a test. */
export function setSmsProviderForTesting(p: SmsProvider | null): void {
  testProvider = p;
}

export function getSmsProvider(env: NodeJS.ProcessEnv = process.env): SmsProvider {
  if (testProvider) return testProvider;
  const config = smsConfigFromEnv(env, resolveAppEnvironment(env));
  return config ? new CelcomSmsProvider(config) : new NotConfiguredSmsProvider();
}
