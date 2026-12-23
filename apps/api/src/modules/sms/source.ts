import { resolveAppEnvironment } from "../../config.js";
import type { Tx } from "../../db/sql.js";
import { logWarn } from "../../log.js";
import { CelcomSmsProvider, getSmsProvider, NotConfiguredSmsProvider, type SmsProvider } from "./celcom.js";
import { celcomBaseUrlFromEnv } from "./config.js";
import { decryptSmsSecret, smsConnectionsAvailable, smsCredentialsConfig, type SmsCredentialsConfig } from "./credentials.js";
import { OnfonSmsProvider } from "./onfon.js";

/**
 * Whose SMS account a school's texts go through (docs/SMS-SCHOOL-ACCOUNTS.md, migration 211). Asked inside the school's own tenant
 * transaction (RLS applies: a school sees only its own row).
 *
 *  - No connected row: Figbloom's account (`getSmsProvider()`), under the school's monthly limit.
 *  - A connected row: the school's OWN account, and ONLY it. Until a test has succeeded (`verified_at`), or when the saved keys cannot be
 *    read, the provider is a NotConfiguredSmsProvider: the texts are recorded `not_configured`, never sent through Figbloom's account.
 */
export type SmsAccount = "figbloom" | "school";
export type SmsProviderName = "celcom" | "onfon";

export interface SmsSource {
  provider: SmsProvider;
  account: SmsAccount;
  /** The provider asked to send the text: the school's provider on its own account (even before it is tested), Celcom on Figbloom's. Null when nothing is set up. */
  providerName: SmsProviderName | null;
  /** The school's own sender name; null on Figbloom's account. */
  senderId: string | null;
}

export interface SmsConnectionRow {
  provider: SmsProviderName;
  sender_id: string;
  api_key_enc: string | null;
  account_id_enc: string | null;
  verified_at: Date | null;
  /** `updated_at` in UTC text, microseconds: changes only when the keys are saved or disconnected. */
  version: string;
}

const CACHE_LIMIT = 500;
const cache = new Map<string, { version: string; provider: SmsProvider }>();
let connectionFetch: typeof fetch | null = null;
let credentialsConfig: SmsCredentialsConfig | null = null;

/** Tests route the providers built from a school's saved keys to a stubbed fetch (or null to use the network). Never call a real provider from a test. */
export function setSmsConnectionFetchForTesting(fetchImpl: typeof fetch | null): void {
  connectionFetch = fetchImpl;
  cache.clear();
}

/** Tests may fix the credentials key without touching the environment (null goes back to `MPESA_CREDENTIALS_KEY`). */
export function setSmsCredentialsConfigForTesting(config: SmsCredentialsConfig | null): void {
  credentialsConfig = config;
  cache.clear();
}

export function currentSmsCredentialsConfig(): SmsCredentialsConfig {
  return credentialsConfig ?? smsCredentialsConfig();
}

/** The school's connected row, if any (the keys still encrypted). */
export async function readSmsConnection(tx: Tx, tenantId: string): Promise<SmsConnectionRow | null> {
  const r = await tx.query<SmsConnectionRow>(
    `SELECT provider, sender_id, api_key_enc, account_id_enc, verified_at,
            to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') AS version
       FROM sms_connections WHERE tenant_id = $1 AND disconnected_at IS NULL`,
    [tenantId],
  );
  return r.rows[0] ?? null;
}

export interface SmsConnectionKeys {
  apiKey: string;
  accountId: string;
}

/** The school's two keys, decrypted; null when they cannot be read (no key on this deployment, the wrong key, a value moved from another school, a damaged value). */
export function decryptSmsConnectionKeys(tenantId: string, row: Pick<SmsConnectionRow, "api_key_enc" | "account_id_enc">): SmsConnectionKeys | null {
  const config = currentSmsCredentialsConfig();
  try {
    if (!smsConnectionsAvailable(config)) throw new Error("no key");
    return {
      apiKey: decryptSmsSecret(config, { tenantId, field: "api_key" }, row.api_key_enc ?? ""),
      accountId: decryptSmsSecret(config, { tenantId, field: "account_id" }, row.account_id_enc ?? ""),
    };
  } catch {
    // the school's texts are off until the keys are saved again (nothing from the row goes in the log)
    logWarn("sms_connection_unusable", { tenant_id: tenantId, outcome: smsConnectionsAvailable(config) ? "undecryptable" : "key_missing" });
    return null;
  }
}

/** A real provider for a school's own account (never cached here). It can also check the keys (`checkConnection`). */
export function buildSmsConnectionProvider(provider: SmsProviderName, keys: SmsConnectionKeys, senderId: string): CelcomSmsProvider | OnfonSmsProvider {
  return provider === "onfon"
    ? new OnfonSmsProvider({ apiKey: keys.apiKey, clientId: keys.accountId, senderId }, connectionFetch ?? undefined)
    : new CelcomSmsProvider(
        { apiKey: keys.apiKey, partnerId: keys.accountId, senderId, baseUrl: celcomBaseUrlFromEnv(process.env, resolveAppEnvironment(process.env)) },
        connectionFetch ?? undefined,
      );
}

/** The provider built from the school's decrypted keys (cached per school and version), or null when they cannot be read. */
function providerOf(tenantId: string, row: SmsConnectionRow): SmsProvider | null {
  const cached = cache.get(tenantId);
  if (cached && cached.version === row.version) return cached.provider;
  const keys = decryptSmsConnectionKeys(tenantId, row);
  if (!keys) return null;
  const provider = buildSmsConnectionProvider(row.provider, keys, row.sender_id);
  cache.delete(tenantId);
  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
  cache.set(tenantId, { version: row.version, provider });
  return provider;
}

/**
 * `figbloom` is Figbloom's provider for a school with no own account (tests pass a fake; otherwise the configured Celcom). It is never
 * used for a school that HAS an own account.
 */
export async function smsForTenant(tx: Tx, tenantId: string, figbloom?: SmsProvider): Promise<SmsSource> {
  const row = await readSmsConnection(tx, tenantId);
  if (!row) {
    const provider = figbloom ?? getSmsProvider();
    return { provider, account: "figbloom", providerName: provider.configured ? "celcom" : null, senderId: null };
  }
  const provider = row.verified_at ? (providerOf(tenantId, row) ?? new NotConfiguredSmsProvider()) : new NotConfiguredSmsProvider();
  return { provider, account: "school", providerName: row.provider, senderId: row.sender_id };
}
