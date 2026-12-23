import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppPool } from "../../db/pool.js";
import { withIdentityAccess, withIdentityUserScope } from "../../db/identityAccess.js";
import { recordSecurityEvent } from "../../modules/audit/audit.js";
import { assertRecentAuth } from "../../modules/auth/reauth.js";
import { paymentReceiptTextsOn } from "../../modules/finance/paymentReceipt.js";
import { hasPermission, requirePermission } from "../../modules/rbac/authorize.js";
import { getSmsProvider, listSmsMessages, smsStatus, type SmsPurpose } from "../../modules/sms/index.js";
import { notFound, validationError } from "../errors.js";
import { pageFromKeysetRows, parseListQuery } from "../pagination.js";
import { assertUuid, inTenant } from "../routeKit.js";
import { uuidString } from "../schemas.js";
import { parseOrThrow } from "../validation.js";
import { requireBillingActor } from "./platformBilling.js";

/**
 * Text messages (docs/SMS.md). School: the status (`GET /sms`), the log (`GET /sms/messages`) and the school's own choices
 * (`GET`/`PUT /sms/preferences`: payment receipt texts on or off, migration 207). Platform: every school's limit and
 * usage (`GET /v1/platform/sms`) and the audited limit change (`PUT /v1/platform/schools/{schoolId}/sms-limit`).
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

interface OverviewRow {
  tenant_id: string;
  tenant_name: string;
  monthly_limit: number;
  used_this_month: number;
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
    const rows = await withIdentityUserScope(pool, actor.userId, async (db) => {
      if (cursor) {
        const anchor = await db.query(`SELECT 1 FROM public.tenants WHERE id = $1::uuid`, [cursor.k[0]]);
        if (anchor.rowCount !== 1) throw validationError("cursor is no longer valid; start again from the first page");
      }
      const r = await db.query<OverviewRow>(`SELECT * FROM public.platform_sms_overview($1::uuid, $2::integer)`, [cursor ? cursor.k[0]! : null, limit + 1]);
      return r.rows;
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
}
