import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import type { AppConfig } from "../../config.js";
import type { Tx } from "../../db/sql.js";
import { AppError, conflict, validationError } from "../../http/errors.js";
import { logWarn } from "../../log.js";
import { recordSecurityEvent } from "../audit/audit.js";
import { DarajaProvider, mpesaProviderFromConfig, UnconfiguredProvider, type AccessCheck, type MpesaProvider, type MpesaSettings } from "./mpesaProvider.js";

/**
 * Each school's OWN M-Pesa (Safaricom Daraja) connection (migration 176, docs/MPESA-SCHOOL-CONNECTION.md).
 *
 * A school enters its paybill and the three secrets of its Daraja app. They are stored encrypted with AES-256-GCM:
 *   * the key comes from MPESA_CREDENTIALS_KEY (never from the database), through HKDF with a label of its own;
 *   * each value is bound to its school and its column (additional authenticated data), so a stolen or copied value cannot be
 *     moved to another school or another column and still decrypt;
 *   * the secrets are never returned, logged, put in an audit event or put in an error. The API says "connected" or not.
 * The provider is built per school, per request, inside that school's own transaction (RLS applies), and only the short database
 * read happens there: the call to Safaricom is made afterwards, between transactions, as before.
 */

/** What the connection needs from the configuration: a subset of AppConfig, so the worker can supply it too. */
export type ConnectionSettings = Pick<AppConfig, "paymentProvider" | "mpesaCredentialsKey" | "mpesaCallbackUrl" | "mpesaCallbackSecret" | "mpesaHttpTimeoutMs" | "appEnv">;

export type ConnectionEnvironment = "sandbox" | "production";
export type TestOutcome = AccessCheck;

// ---------------------------------------------------------------------------------------------------- encryption

const FORMAT = "v1";
const HKDF_SALT = Buffer.from("figbloom-mpesa-connections", "utf8");
const HKDF_INFO = Buffer.from("mpesa-connection-secret:v1", "utf8");
export type ConnectionField = "consumer_key" | "consumer_secret" | "passkey";

function derivedKey(config: Pick<AppConfig, "mpesaCredentialsKey">): Buffer {
  if (!config.mpesaCredentialsKey) throw new Error("M-Pesa credentials key is not configured");
  return Buffer.from(hkdfSync("sha256", Buffer.from(config.mpesaCredentialsKey, "utf8"), HKDF_SALT, HKDF_INFO, 32));
}

const aad = (tenantId: string, field: ConnectionField) => Buffer.from(`${tenantId}|${field}`, "utf8");

export function encryptConnectionSecret(config: Pick<AppConfig, "mpesaCredentialsKey">, where: { tenantId: string; field: ConnectionField }, plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", derivedKey(config), iv);
  cipher.setAAD(aad(where.tenantId, where.field));
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return [FORMAT, iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), ct.toString("base64url")].join(".");
}

/** Throws a plain Error (with no value in it) when the value is not ours, was moved, or the key is wrong. */
export function decryptConnectionSecret(config: Pick<AppConfig, "mpesaCredentialsKey">, where: { tenantId: string; field: ConnectionField }, stored: string): string {
  const [format, iv, tag, ct] = stored.split(".");
  if (format !== FORMAT || !iv || !tag || !ct) throw new Error("unreadable connection secret");
  try {
    const decipher = createDecipheriv("aes-256-gcm", derivedKey(config), Buffer.from(iv, "base64url"));
    decipher.setAAD(aad(where.tenantId, where.field));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(ct, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("unreadable connection secret");
  }
}

// ---------------------------------------------------------------------------------------------------- the row

interface ConnectionRow {
  tenant_id: string;
  shortcode_kind: "paybill";
  shortcode: string;
  environment: ConnectionEnvironment;
  consumer_key_enc: string | null;
  consumer_secret_enc: string | null;
  passkey_enc: string | null;
  verified_at: Date | null;
  last_test_outcome: TestOutcome | null;
  last_tested_at: Date | null;
  disconnected_at: Date | null;
  updated_at: Date;
  /** `updated_at` as text: a JavaScript Date loses the microseconds, so the version is compared as text. */
  version: string;
}

const COLS = `tenant_id, shortcode_kind, shortcode, environment, consumer_key_enc, consumer_secret_enc, passkey_enc, verified_at,
  last_test_outcome, last_tested_at, disconnected_at, updated_at, updated_at::text AS version`;

async function readRow(tx: Tx, tenantId: string, lock = false): Promise<ConnectionRow | null> {
  const res = await tx.query<ConnectionRow>(`SELECT ${COLS} FROM finance_mpesa_connections WHERE tenant_id = $1${lock ? " FOR UPDATE" : ""}`, [tenantId]);
  return res.rows[0] ?? null;
}

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

/** What the API returns about a school's connection. There is no field that could hold a secret. */
export interface PublicConnection {
  /** This deployment can keep schools' M-Pesa credentials (Daraja is the gateway and the key is configured). */
  available: boolean;
  connected: boolean;
  shortcode_kind: "paybill" | null;
  shortcode: string | null;
  environment: ConnectionEnvironment | null;
  /** The key and secret have been proved with Safaricom since the credentials were last changed. Prompts need this. */
  verified: boolean;
  verified_at: string | null;
  last_test_outcome: TestOutcome | null;
  last_tested_at: string | null;
  updated_at: string | null;
}

export function connectionsAvailable(config: Pick<AppConfig, "paymentProvider" | "mpesaCredentialsKey">): boolean {
  return config.paymentProvider === "daraja" && Boolean(config.mpesaCredentialsKey);
}

function toPublic(row: ConnectionRow | null, available: boolean): PublicConnection {
  const connected = Boolean(row && !row.disconnected_at);
  return {
    available,
    connected,
    shortcode_kind: connected && row ? row.shortcode_kind : null,
    shortcode: connected && row ? row.shortcode : null,
    environment: connected && row ? row.environment : null,
    verified: connected && Boolean(row?.verified_at),
    verified_at: connected && row ? iso(row.verified_at) : null,
    last_test_outcome: connected && row ? row.last_test_outcome : null,
    last_tested_at: connected && row ? iso(row.last_tested_at) : null,
    updated_at: connected && row ? iso(row.updated_at) : null,
  };
}

export async function getConnection(tx: Tx, tenantId: string, config: Pick<AppConfig, "paymentProvider" | "mpesaCredentialsKey">): Promise<PublicConnection> {
  return toPublic(await readRow(tx, tenantId), connectionsAvailable(config));
}

export interface SaveConnectionInput {
  shortcode: string;
  environment: ConnectionEnvironment;
  consumer_key: string;
  consumer_secret: string;
  passkey: string;
}

/** A shortcode or environment may not change while a prompt is still in flight: its status could no longer be asked of Safaricom. */
async function assertNoPendingPrompt(tx: Tx, tenantId: string): Promise<void> {
  const pending = await tx.query(`SELECT 1 FROM finance_payments WHERE tenant_id = $1 AND method = 'mpesa' AND status = 'pending' LIMIT 1`, [tenantId]);
  if (pending.rows.length > 0) throw conflict("A payment prompt is still in progress. Try again in a few minutes.");
}

/**
 * Save (connect or replace) the school's credentials. ANY save clears the proof: the connection must be tested again before a
 * prompt can be sent. The caller has already checked the permission and the recent sign-in.
 */
export async function saveConnection(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; ip?: string | null; config: ConnectionSettings; connection: SaveConnectionInput },
): Promise<PublicConnection> {
  if (!connectionsAvailable(input.config)) throw new AppError(503, "not_configured", "Connecting M-Pesa is not available right now");
  if (input.connection.environment === "production" && input.config.appEnv !== "production") {
    throw validationError("The production environment can only be used on the live system");
  }
  const existing = await readRow(tx, input.tenantId, true);
  if (existing && (existing.shortcode !== input.connection.shortcode || existing.environment !== input.connection.environment)) {
    await assertNoPendingPrompt(tx, input.tenantId);
  }
  const enc = (field: ConnectionField, value: string) => encryptConnectionSecret(input.config, { tenantId: input.tenantId, field }, value);
  const res = await tx.query<ConnectionRow>(
    `INSERT INTO finance_mpesa_connections
       (tenant_id, shortcode_kind, shortcode, environment, consumer_key_enc, consumer_secret_enc, passkey_enc, created_by, updated_by)
     VALUES ($1, 'paybill', $2, $3, $4, $5, $6, $7, $7)
     ON CONFLICT (tenant_id) DO UPDATE SET
       shortcode = EXCLUDED.shortcode,
       environment = EXCLUDED.environment,
       consumer_key_enc = EXCLUDED.consumer_key_enc,
       consumer_secret_enc = EXCLUDED.consumer_secret_enc,
       passkey_enc = EXCLUDED.passkey_enc,
       verified_at = NULL,
       last_test_outcome = NULL,
       last_tested_at = NULL,
       disconnected_at = NULL,
       disconnected_by = NULL,
       updated_by = EXCLUDED.updated_by,
       updated_at = now()
     RETURNING ${COLS}`,
    [
      input.tenantId,
      input.connection.shortcode,
      input.connection.environment,
      enc("consumer_key", input.connection.consumer_key),
      enc("consumer_secret", input.connection.consumer_secret),
      enc("passkey", input.connection.passkey),
      input.actorUserId,
    ],
  );
  await recordSecurityEvent(tx, {
    eventType: "finance.mpesa.connection_saved",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    // the paybill is the school's public number; no secret, and no hint of one, goes in the event
    detail: { shortcode: input.connection.shortcode, environment: input.connection.environment, replaced: Boolean(existing && !existing.disconnected_at) },
    ip: input.ip,
  });
  return toPublic(res.rows[0] as ConnectionRow, true);
}

/** Record what "Test connection" saw. `version` is the version the test started from: a save in between makes this refuse. */
export async function recordTestOutcome(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; ip?: string | null; version: string; outcome: TestOutcome; config: Pick<AppConfig, "paymentProvider" | "mpesaCredentialsKey"> },
): Promise<PublicConnection> {
  // ok proves the key and secret; Safaricom refusing them withdraws the proof; a failure to reach Safaricom proves nothing either way
  const res = await tx.query<ConnectionRow>(
    `UPDATE finance_mpesa_connections SET
       last_test_outcome = $3::text,
       last_tested_at = now(),
       verified_at = CASE WHEN $3::text = 'ok' THEN now() WHEN $3::text = 'auth_failed' THEN NULL ELSE verified_at END
     WHERE tenant_id = $1 AND disconnected_at IS NULL AND updated_at::text = $2
     RETURNING ${COLS}`,
    [input.tenantId, input.version, input.outcome],
  );
  if (!res.rows[0]) throw conflict("The M-Pesa connection changed while it was being tested. Test it again.");
  await recordSecurityEvent(tx, {
    eventType: "finance.mpesa.connection_tested",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { outcome: input.outcome },
    ip: input.ip,
  });
  return toPublic(res.rows[0], connectionsAvailable(input.config));
}

/** Disconnect: the three secrets are wiped. The row stays (finance tables are never deleted from) for the audit trail. */
export async function disconnectConnection(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; ip?: string | null; config: Pick<AppConfig, "paymentProvider" | "mpesaCredentialsKey"> },
): Promise<PublicConnection> {
  const existing = await readRow(tx, input.tenantId, true);
  if (!existing || existing.disconnected_at) return toPublic(existing, connectionsAvailable(input.config));
  await assertNoPendingPrompt(tx, input.tenantId);
  const res = await tx.query<ConnectionRow>(
    `UPDATE finance_mpesa_connections SET
       consumer_key_enc = NULL, consumer_secret_enc = NULL, passkey_enc = NULL,
       verified_at = NULL, last_test_outcome = NULL, last_tested_at = NULL,
       disconnected_at = now(), disconnected_by = $2, updated_by = $2, updated_at = now()
     WHERE tenant_id = $1
     RETURNING ${COLS}`,
    [input.tenantId, input.actorUserId],
  );
  await recordSecurityEvent(tx, {
    eventType: "finance.mpesa.connection_removed",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { shortcode: existing.shortcode, environment: existing.environment },
    ip: input.ip,
  });
  return toPublic(res.rows[0] as ConnectionRow, connectionsAvailable(input.config));
}

// ---------------------------------------------------------------------------------------------------- which provider

export interface ConnectionTester {
  /** The version of the connection this tester was built from (pass it back to recordTestOutcome). */
  readonly version: string;
  check(): Promise<AccessCheck>;
}

/**
 * Where a school's M-Pesa provider comes from. The routes and the worker never read credentials themselves: they ask this, inside the
 * school's own transaction, and get a provider (or an unconfigured one, whose calls throw "not configured", as before).
 */
export interface MpesaProviderSource {
  /** Schools can keep their own M-Pesa credentials on this deployment. */
  available(): boolean;
  /** To SEND a new prompt: only a connection that was tested since it was last changed. */
  forPrompt(tx: Tx, tenantId: string): Promise<MpesaProvider>;
  /** To ASK about a prompt that was already sent (callback, settle job, "check"): any connection that is still there. */
  forQuery(tx: Tx, tenantId: string): Promise<MpesaProvider>;
  /** Whether forPrompt would give a working provider, without decrypting anything (the school's own read uses this). */
  promptAvailable(tx: Tx, tenantId: string): Promise<boolean>;
  /** For "Test connection": null when the school has no connection or this deployment keeps none. */
  forConnectionTest(tx: Tx, tenantId: string): Promise<ConnectionTester | null>;
}

/** One provider for every school: PayHero (a platform account) or a fixed provider injected by a test. */
export class FixedProviderSource implements MpesaProviderSource {
  constructor(private readonly provider: MpesaProvider) {}
  available(): boolean {
    return false;
  }
  async forPrompt(): Promise<MpesaProvider> {
    return this.provider;
  }
  async forQuery(): Promise<MpesaProvider> {
    return this.provider;
  }
  async promptAvailable(): Promise<boolean> {
    return this.provider.configured;
  }
  async forConnectionTest(): Promise<ConnectionTester | null> {
    return null;
  }
}

const UNCONFIGURED = new UnconfiguredProvider();
const CACHE_LIMIT = 500;

/** Daraja, with the credentials the school itself entered. */
export class SchoolDarajaSource implements MpesaProviderSource {
  private readonly cache = new Map<string, { version: string; provider: DarajaProvider }>();

  /** `fetchImpl` is for tests only (a stubbed Safaricom). */
  constructor(
    private readonly config: ConnectionSettings,
    private readonly fetchImpl?: typeof fetch,
  ) {}

  available(): boolean {
    return connectionsAvailable(this.config);
  }

  private callbackReady(): boolean {
    return Boolean(this.config.mpesaCallbackUrl && this.config.mpesaCallbackSecret);
  }

  /** A row this deployment may use at all: connected, and not a production connection on a deployment that is not production. */
  private usable(row: ConnectionRow | null): row is ConnectionRow {
    if (!row || row.disconnected_at || !this.available()) return false;
    return !(row.environment === "production" && this.config.appEnv !== "production");
  }

  private settingsOf(row: ConnectionRow): MpesaSettings | null {
    try {
      const where = (field: ConnectionField) => ({ tenantId: row.tenant_id, field });
      return {
        mpesaEnv: row.environment,
        mpesaConsumerKey: decryptConnectionSecret(this.config, where("consumer_key"), row.consumer_key_enc ?? ""),
        mpesaConsumerSecret: decryptConnectionSecret(this.config, where("consumer_secret"), row.consumer_secret_enc ?? ""),
        mpesaShortcode: row.shortcode,
        mpesaPasskey: decryptConnectionSecret(this.config, where("passkey"), row.passkey_enc ?? ""),
        mpesaCallbackUrl: this.config.mpesaCallbackUrl,
        mpesaCallbackSecret: this.config.mpesaCallbackSecret,
        mpesaHttpTimeoutMs: this.config.mpesaHttpTimeoutMs,
      };
    } catch {
      // wrong key, a value moved from another school, or a damaged value: the school's M-Pesa is off until it connects again
      logWarn("mpesa_connection_unreadable", { tenant_id: row.tenant_id, outcome: "undecryptable" });
      return null;
    }
  }

  private providerOf(row: ConnectionRow): DarajaProvider | null {
    const cached = this.cache.get(row.tenant_id);
    if (cached && cached.version === row.version) return cached.provider;
    const settings = this.settingsOf(row);
    if (!settings) return null;
    const provider = new DarajaProvider(settings, this.fetchImpl);
    this.cache.delete(row.tenant_id);
    if (this.cache.size >= CACHE_LIMIT) this.cache.delete(this.cache.keys().next().value as string);
    this.cache.set(row.tenant_id, { version: row.version, provider });
    return provider;
  }

  async forPrompt(tx: Tx, tenantId: string): Promise<MpesaProvider> {
    if (!this.callbackReady()) return UNCONFIGURED;
    const row = await readRow(tx, tenantId);
    if (!this.usable(row) || !row.verified_at) return UNCONFIGURED;
    return this.providerOf(row) ?? UNCONFIGURED;
  }

  async forQuery(tx: Tx, tenantId: string): Promise<MpesaProvider> {
    const row = await readRow(tx, tenantId);
    if (!this.usable(row)) return UNCONFIGURED;
    return this.providerOf(row) ?? UNCONFIGURED;
  }

  async promptAvailable(tx: Tx, tenantId: string): Promise<boolean> {
    if (!this.callbackReady()) return false;
    const row = await readRow(tx, tenantId);
    return this.usable(row) && Boolean(row.verified_at);
  }

  async forConnectionTest(tx: Tx, tenantId: string): Promise<ConnectionTester | null> {
    const row = await readRow(tx, tenantId);
    if (!this.usable(row)) return null;
    const settings = this.settingsOf(row);
    if (!settings) return null;
    // a fresh provider (never the cached one): the test must ask Safaricom with exactly the stored key and secret
    const provider = new DarajaProvider(settings, this.fetchImpl);
    return { version: row.version, check: () => provider.checkAccess() };
  }
}

/**
 * The source for a deployment. PayHero is a platform account, so it stays one provider for everyone. With Daraja every school brings its
 * own connection: the platform-wide MPESA_CONSUMER_KEY, MPESA_CONSUMER_SECRET, MPESA_SHORTCODE and MPESA_PASSKEY are no longer read,
 * so a school that has not connected can never send a prompt through someone else's paybill.
 */
export function mpesaProviderSourceFromConfig(config: ConnectionSettings & MpesaSettings): MpesaProviderSource {
  if (config.paymentProvider === "payhero") return new FixedProviderSource(mpesaProviderFromConfig(config));
  return new SchoolDarajaSource(config);
}
