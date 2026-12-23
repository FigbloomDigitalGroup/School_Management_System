import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppPool, Db } from "../../db/pool.js";
import { withIdentityAccess, withIdentityUserScope } from "../../db/identityAccess.js";
import { recordSecurityEvent } from "../../modules/audit/audit.js";
import { assertRecentAuth } from "../../modules/auth/reauth.js";
import { paymentReceiptTextsOn } from "../../modules/finance/paymentReceipt.js";
import { hasPermission, requirePermission } from "../../modules/rbac/authorize.js";
import {
  buildSmsConnectionProvider,
  currentSmsCredentialsConfig,
  decryptSmsConnectionKeys,
  encryptSmsSecret,
  getSmsProvider,
  listSmsMessages,
  smsConnectionsAvailable,
  smsStatus,
  type ConnectionOutcome,
  type SmsProviderName,
  type SmsPurpose,
} from "../../modules/sms/index.js";
import { AppError, conflict, notFound, validationError } from "../errors.js";
import { pageFromKeysetRows, parseListQuery } from "../pagination.js";
import { assertUuid, inTenant } from "../routeKit.js";
import { uuidString } from "../schemas.js";
import { parseOrThrow } from "../validation.js";
import { requireBillingActor } from "./platformBilling.js";

/**
 * Text messages (docs/SMS.md). School: the status (`GET /sms`), the log (`GET /sms/messages`) and the school's own choices
 * (`GET`/`PUT /sms/preferences`: payment receipt texts on or off, migration 207). Platform: every school's limit and
 * usage (`GET /v1/platform/sms`) and the audited limit change (`PUT /v1/platform/schools/{schoolId}/sms-limit`), and a school's OWN SMS
 * account (`GET`/`PUT`/`DELETE /v1/platform/schools/{schoolId}/sms-connection`, `POST .../test`: docs/SMS-SCHOOL-ACCOUNTS.md, migration 211).
 * The sending itself is the SMS service, called by the feature that sends (invoices, announcements, invitations).
 */
const P = "/v1/tenants/:tenantId/sms";
/** Anyone who can send a kind of text may see whether the school can send and how many texts are left. */
const STATUS_PERMISSIONS = ["resource.announcement.write", "resource.finance.write", "identity.accounts.manage"] as const;
/** The log shows what was texted to whom: school administrators only. */
const LOG_PERMISSION = "identity.accounts.manage" as const;
/** The school's own text choices (they spend the school's texts): full school administrators only. */
const PREFERENCES_WRITE_PERMISSION = "identity.accounts.manage" as const;
const PURPOSES = ["announcement", "invoice", "invitation", "payment"] as const;

const LimitBody = z.strictObject({ monthly_limit: z.number().int().min(0).max(10_000_000) });
const PreferencesBody = z.strictObject({ payment_receipts: z.boolean() });
// Values are trimmed. The same limits as the openapi PlatformSmsConnectionRequest; a failure never echoes a submitted value.
const ConnectionBody = z.strictObject({
  provider: z.enum(["celcom", "onfon"]),
  sender_id: z.string().trim().min(1).max(11).regex(/^[A-Za-z0-9 ._-]+$/),
  api_key: z.string().trim().min(8).max(512),
  account_id: z.string().trim().min(1).max(128),
});
const NOT_AVAILABLE = "This system cannot keep schools' own SMS keys right now";

interface ConnectionRowDb {
  provider: SmsProviderName;
  sender_id: string;
  api_key_enc: string | null;
  account_id_enc: string | null;
  connected: boolean;
  verified_at: Date | null;
  last_test_outcome: ConnectionOutcome | null;
  last_tested_at: Date | null;
  updated_at: Date;
  version: string;
}

interface OwnAccountRow {
  tenant_id: string;
  provider: SmsProviderName;
  sender_id: string;
  verified: boolean;
  last_test_outcome: ConnectionOutcome | null;
  used_this_month: number;
}

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

/** `PlatformSmsConnection` of openapi. There is no field that could hold a key or its ciphertext. */
function connectionOf(row: ConnectionRowDb | null) {
  if (!row || !row.connected) return null;
  return {
    provider: row.provider,
    sender_id: row.sender_id,
    verified: row.verified_at !== null,
    verified_at: iso(row.verified_at),
    last_test_outcome: row.last_test_outcome,
    last_tested_at: iso(row.last_tested_at),
    updated_at: row.updated_at.toISOString(),
  };
}

/** The school's stored row (keys still encrypted), through the super-administrator definer; 404 for an unknown school. */
async function readConnectionRow(db: Db, schoolId: string): Promise<ConnectionRowDb | null> {
  try {
    const r = await db.query<ConnectionRowDb>(`SELECT * FROM public.platform_sms_connection_get($1::uuid)`, [schoolId]);
    return r.rows[0] ?? null;
  } catch (err) {
    if ((err as { code?: string } | null)?.code === "P0002") throw notFound("School not found");
    throw err;
  }
}

function connectionState(row: ConnectionRowDb | null) {
  return { available: smsConnectionsAvailable(currentSmsCredentialsConfig()), connection: connectionOf(row) };
}

function schoolIdOf(request: { params: unknown }): string {
  const { schoolId } = request.params as { schoolId: string };
  if (!uuidString.safeParse(schoolId).success) throw validationError("schoolId must be a UUID");
  return schoolId.toLowerCase();
}

interface OverviewRow {
  tenant_id: string;
  tenant_name: string;
  monthly_limit: number;
  used_this_month: number;
}

/** `PlatformSmsOwnAccountSummary` of openapi, or null for a school on Figbloom's account. */
function ownAccountOf(row: OwnAccountRow | undefined) {
  return row
    ? { provider: row.provider, sender_id: row.sender_id, verified: row.verified, last_test_outcome: row.last_test_outcome, used_this_month: row.used_this_month }
    : null;
}

export async function registerSmsRoutes(app: FastifyInstance, pool: AppPool): Promise<void> {
  const opts = () => ({ acquireTimeoutMs: app.appConfig.poolAcquireTimeoutMs });

  app.get(P, async (request) => {
    const params = request.params as { tenantId: string };
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      let allowed = false;
      for (const permission of STATUS_PERMISSIONS) {
        if (await hasPermission(tx, auth.authz, permission)) {
          allowed = true;
          break;
        }
      }
      if (!allowed) await requirePermission(tx, auth.authz, STATUS_PERMISSIONS[0], { ip, deferAudit: true });
      return smsStatus(tx, params.tenantId);
    });
  });

  // Migration 207: the school's own choices. Readable by the same people as the status (so a sending screen can say whether a receipt
  // will be texted); changed only by a full school administrator, audited (the old and new value, nothing else).
  app.get(`${P}/preferences`, async (request) => {
    const params = request.params as { tenantId: string };
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      let allowed = false;
      for (const permission of STATUS_PERMISSIONS) {
        if (await hasPermission(tx, auth.authz, permission)) {
          allowed = true;
          break;
        }
      }
      if (!allowed) await requirePermission(tx, auth.authz, STATUS_PERMISSIONS[0], { ip, deferAudit: true });
      return { payment_receipts: await paymentReceiptTextsOn(tx, params.tenantId) };
    });
  });

  app.put(`${P}/preferences`, async (request) => {
    const params = request.params as { tenantId: string };
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, PREFERENCES_WRITE_PERMISSION, { ip, deferAudit: true });
      const body = parseOrThrow(PreferencesBody, request.body, "payment_receipts (true or false) is required");
      const before = await paymentReceiptTextsOn(tx, params.tenantId);
      if (before === body.payment_receipts) return { changed: false, payment_receipts: before };
      await tx.query(
        `INSERT INTO sms_school_preferences (tenant_id, payment_receipts, updated_by, updated_at) VALUES ($1, $2, $3, now())
         ON CONFLICT (tenant_id) DO UPDATE SET payment_receipts = EXCLUDED.payment_receipts, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [params.tenantId, body.payment_receipts, auth.user.id],
      );
      await recordSecurityEvent(tx, {
        eventType: "sms.preferences.updated",
        actorUserId: auth.user.id,
        tenantId: params.tenantId,
        detail: { paymentReceipts: body.payment_receipts, previousPaymentReceipts: before },
        ip,
      });
      return { changed: true, payment_receipts: body.payment_receipts };
    });
  });

  app.get(`${P}/messages`, async (request) => {
    const params = request.params as { tenantId: string };
    assertUuid(params.tenantId, "tenantId");
    const query = request.query as Record<string, unknown>;
    let purpose: SmsPurpose | null = null;
    if (typeof query.purpose === "string" && query.purpose !== "") {
      if (!(PURPOSES as readonly string[]).includes(query.purpose)) throw validationError("purpose must be announcement, invoice, invitation or payment");
      purpose = query.purpose as SmsPurpose;
    }
    const list = parseListQuery(query, {
      sort: "created_desc",
      filter: { resource: "sms_messages", tenantId: params.tenantId, purpose },
      keySpecs: [{ kind: "timestamptz_micros" }, { kind: "uuid" }],
    });
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, LOG_PERMISSION, { ip, deferAudit: true });
      const rows = await listSmsMessages(tx, { tenantId: params.tenantId, limit: list.limit, cursorKeys: list.cursor?.k ?? null, purpose });
      const page = pageFromKeysetRows(rows, { limit: list.limit, sort: list.sort, fingerprint: list.fingerprint, keysOf: (row) => [row.sort_created, row.id] });
      return {
        messages: page.items.map(({ sort_created: _sort, phone, ...row }) => ({ ...row, phone_masked: phone })),
        page: page.page,
      };
    });
  });

  app.get("/v1/platform/sms", async (request) => {
    const actor = await withIdentityAccess(pool, (db) => requireBillingActor(db, request, "platform.billing.read"), opts());
    const query = request.query as Record<string, unknown>;
    const { limit, cursor, fingerprint, sort } = parseListQuery(query, {
      sort: "school_name",
      filter: { scope: "platform_sms" },
      keySpecs: [{ kind: "uuid" }],
    });
    const { rows, own } = await withIdentityUserScope(pool, actor.userId, async (db) => {
      if (cursor) {
        const anchor = await db.query(`SELECT 1 FROM public.tenants WHERE id = $1::uuid`, [cursor.k[0]]);
        if (anchor.rowCount !== 1) throw validationError("cursor is no longer valid; start again from the first page");
      }
      const r = await db.query<OverviewRow>(`SELECT * FROM public.platform_sms_overview($1::uuid, $2::integer)`, [cursor ? cursor.k[0]! : null, limit + 1]);
      // the schools that send through their own account (migration 211): one more read for the schools on this page
      const ownRows = await db.query<OwnAccountRow>(`SELECT * FROM public.platform_sms_connections($1::uuid[])`, [r.rows.map((row) => row.tenant_id)]);
      return { rows: r.rows, own: new Map(ownRows.rows.map((row) => [row.tenant_id, row])) };
    }, opts());
    // Celcom is asked outside any transaction; if it cannot be read the balance is null, never an error.
    const provider = getSmsProvider();
    let balance: number | null = null;
    if (provider.configured) {
      try {
        balance = await provider.balance();
      } catch {
        balance = null;
      }
    }
    const paged = pageFromKeysetRows(rows, { limit, sort, fingerprint, keysOf: (row) => [row.tenant_id] });
    return {
      configured: provider.configured,
      balance,
      schools: paged.items.map((row) => ({
        school_id: row.tenant_id,
        name: row.tenant_name,
        monthly_limit: row.monthly_limit,
        used_this_month: row.used_this_month,
        own_account: ownAccountOf(own.get(row.tenant_id)),
      })),
      page: paged.page,
    };
  });

  app.put("/v1/platform/schools/:schoolId/sms-limit", async (request) => {
    const actor = await withIdentityAccess(pool, (db) => requireBillingActor(db, request, "platform.billing.manage"), opts());
    const { schoolId } = request.params as { schoolId: string };
    if (!uuidString.safeParse(schoolId).success) throw validationError("schoolId must be a UUID");
    const body = parseOrThrow(LimitBody, request.body, "monthly_limit is required (a whole number from 0 to 10000000)");
    const changed = await withIdentityUserScope(pool, actor.userId, async (db) => {
      await assertRecentAuth(db, app.appConfig, actor.sessionId);
      try {
        const r = await db.query<{ changed: boolean }>(`SELECT public.platform_sms_limit_set($1::uuid, $2::integer) AS changed`, [schoolId.toLowerCase(), body.monthly_limit]);
        return r.rows[0]?.changed === true;
      } catch (err) {
        if ((err as { code?: string } | null)?.code === "P0002") throw notFound("School not found");
        throw err;
      }
    }, opts());
    return { changed, monthly_limit: body.monthly_limit };
  });

  // A school's OWN SMS account (migration 211, docs/SMS-SCHOOL-ACCOUNTS.md). Super administrators only; the keys are written encrypted through
  // definer functions and are never returned, logged or put in an audit event or an error.
  app.get("/v1/platform/schools/:schoolId/sms-connection", async (request) => {
    const actor = await withIdentityAccess(pool, (db) => requireBillingActor(db, request, "platform.billing.read"), opts());
    const schoolId = schoolIdOf(request);
    const row = await withIdentityUserScope(pool, actor.userId, (db) => readConnectionRow(db, schoolId), opts());
    return connectionState(row);
  });

  app.put("/v1/platform/schools/:schoolId/sms-connection", async (request) => {
    const actor = await withIdentityAccess(pool, (db) => requireBillingActor(db, request, "platform.billing.manage"), opts());
    const schoolId = schoolIdOf(request);
    const body = parseOrThrow(ConnectionBody, request.body, "provider, sender_id, api_key and account_id are required");
    const row = await withIdentityUserScope(pool, actor.userId, async (db) => {
      await assertRecentAuth(db, app.appConfig, actor.sessionId);
      const config = currentSmsCredentialsConfig();
      if (!smsConnectionsAvailable(config)) throw new AppError(503, "not_configured", NOT_AVAILABLE);
      const sealed = {
        apiKey: encryptSmsSecret(config, { tenantId: schoolId, field: "api_key" }, body.api_key),
        accountId: encryptSmsSecret(config, { tenantId: schoolId, field: "account_id" }, body.account_id),
      };
      try {
        await db.query(`SELECT public.platform_sms_connection_save($1::uuid, $2::text, $3::text, $4::text, $5::text)`, [
          schoolId,
          body.provider,
          body.sender_id,
          sealed.apiKey,
          sealed.accountId,
        ]);
      } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        if (code === "P0002") throw notFound("School not found");
        if (code === "22023") throw validationError("The SMS account details are not valid");
        throw err;
      }
      return readConnectionRow(db, schoolId);
    }, opts());
    return connectionState(row);
  });

  app.delete("/v1/platform/schools/:schoolId/sms-connection", async (request) => {
    const actor = await withIdentityAccess(pool, (db) => requireBillingActor(db, request, "platform.billing.manage"), opts());
    const schoolId = schoolIdOf(request);
    const disconnected = await withIdentityUserScope(pool, actor.userId, async (db) => {
      await assertRecentAuth(db, app.appConfig, actor.sessionId);
      const school = await db.query(`SELECT 1 FROM public.tenants WHERE id = $1::uuid`, [schoolId]);
      if (school.rowCount !== 1) throw notFound("School not found");
      const r = await db.query<{ disconnected: boolean }>(`SELECT public.platform_sms_connection_disconnect($1::uuid) AS disconnected`, [schoolId]);
      return r.rows[0]?.disconnected === true;
    }, opts());
    return { disconnected };
  });

  // Three steps, so that no database transaction is open while the provider is called: read the saved row and decrypt it, ask the provider
  // for the balance, record the outcome against the version that was read (a save or a disconnect meanwhile makes it `recorded: false`).
  app.post("/v1/platform/schools/:schoolId/sms-connection/test", async (request) => {
    const actor = await withIdentityAccess(pool, (db) => requireBillingActor(db, request, "platform.billing.manage"), opts());
    const schoolId = schoolIdOf(request);
    if (!smsConnectionsAvailable(currentSmsCredentialsConfig())) throw new AppError(503, "not_configured", NOT_AVAILABLE);
    const row = await withIdentityUserScope(pool, actor.userId, (db) => readConnectionRow(db, schoolId), opts());
    if (!row || !row.connected) throw conflict("This school has no SMS account of its own to test");
    const keys = decryptSmsConnectionKeys(schoolId, row);
    if (!keys) throw conflict("The saved SMS keys can no longer be read. Save them again.");

    let check: { outcome: ConnectionOutcome; balance: number | null };
    try {
      check = await buildSmsConnectionProvider(row.provider, keys, row.sender_id).checkConnection();
    } catch {
      check = { outcome: "unreachable", balance: null };
    }

    const { recorded, after } = await withIdentityUserScope(pool, actor.userId, async (db) => {
      const r = await db.query<{ recorded: boolean }>(`SELECT public.platform_sms_connection_tested($1::uuid, $2::text, $3::text) AS recorded`, [
        schoolId,
        row.version,
        check.outcome,
      ]);
      return { recorded: r.rows[0]?.recorded === true, after: await readConnectionRow(db, schoolId) };
    }, opts());
    return { outcome: check.outcome, balance: check.balance, recorded, connection: connectionOf(after) };
  });
}
