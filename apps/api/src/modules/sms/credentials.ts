import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

/**
 * Encryption of a school's own SMS keys (migration 211, docs/SMS-SCHOOL-ACCOUNTS.md). The scheme of finance/mpesaCredentials.ts:
 * AES-256-GCM, `v1.<iv>.<tag>.<ciphertext>` (base64url), the value bound to its school and its column (additional authenticated data
 * `<tenantId>|<field>`), so a copied value cannot be moved to another school or column and still decrypt. The derivation label is this
 * module's own (a different HKDF salt and info), so an M-Pesa value never decrypts as an SMS value even though both use the same
 * `MPESA_CREDENTIALS_KEY` (already given to the API and the worker). Nothing here ever puts a value in an error or a log.
 */
const FORMAT = "v1";
const HKDF_SALT = Buffer.from("figbloom-sms-connections", "utf8");
const HKDF_INFO = Buffer.from("sms-connection-secret:v1", "utf8");

/** `api_key` is the account's API key; `account_id` is Celcom's partner ID or Onfon's client ID. */
export type SmsSecretField = "api_key" | "account_id";

/** The part of the configuration the keys need (the same field the M-Pesa connection uses). */
export interface SmsCredentialsConfig {
  mpesaCredentialsKey?: string | undefined;
}

export const SMS_CREDENTIALS_MIN_KEY_LENGTH = 32;

/** The key from the environment (`MPESA_CREDENTIALS_KEY`). Read when used, never cached: the API and the worker share one source. */
export function smsCredentialsConfig(env: NodeJS.ProcessEnv = process.env): SmsCredentialsConfig {
  return { mpesaCredentialsKey: env.MPESA_CREDENTIALS_KEY || undefined };
}

/** No key, or one shorter than 32 characters: schools cannot keep their own SMS accounts on this deployment. */
export function smsConnectionsAvailable(config: SmsCredentialsConfig): boolean {
  return typeof config.mpesaCredentialsKey === "string" && config.mpesaCredentialsKey.length >= SMS_CREDENTIALS_MIN_KEY_LENGTH;
}

function derivedKey(config: SmsCredentialsConfig): Buffer {
  if (!smsConnectionsAvailable(config)) throw new Error("SMS credentials key is not configured");
  return Buffer.from(hkdfSync("sha256", Buffer.from(config.mpesaCredentialsKey as string, "utf8"), HKDF_SALT, HKDF_INFO, 32));
}

const aad = (tenantId: string, field: SmsSecretField) => Buffer.from(`${tenantId}|${field}`, "utf8");

export function encryptSmsSecret(config: SmsCredentialsConfig, where: { tenantId: string; field: SmsSecretField }, plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", derivedKey(config), iv);
  cipher.setAAD(aad(where.tenantId, where.field));
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return [FORMAT, iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), ct.toString("base64url")].join(".");
}

/** Throws a plain Error (with no value in it) when the value is not ours, was moved, or the key is wrong. */
export function decryptSmsSecret(config: SmsCredentialsConfig, where: { tenantId: string; field: SmsSecretField }, stored: string): string {
  const [format, iv, tag, ct] = stored.split(".");
  if (format !== FORMAT || !iv || !tag || !ct) throw new Error("unreadable SMS secret");
  try {
    const decipher = createDecipheriv("aes-256-gcm", derivedKey(config), Buffer.from(iv, "base64url"));
    decipher.setAAD(aad(where.tenantId, where.field));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(ct, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("unreadable SMS secret");
  }
}
