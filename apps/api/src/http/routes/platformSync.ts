import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppPool } from "../../db/pool.js";
import { withIdentityAccess } from "../../db/identityAccess.js";
import { logError } from "../../log.js";
import { PlatformTokenClient, platformTokenConfigFrom } from "../../platform/platformClient.js";
import {
  backfillPreview,
  processPlatformSyncQueue,
  reconcilePlatformDecisions,
  verifyPlatformWebhookSignature,
} from "../../platform/platformSync.js";
import { constantTimeSecretMatch } from "./platformConsoleSchools.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ORG_STATUSES = new Set(["pending", "active", "suspended", "rejected"]);

function syncKeyFrom(request: FastifyRequest): string | undefined {
  const xKey = request.headers["x-platform-sync-key"];
  if (typeof xKey === "string" && xKey.trim()) return xKey.trim();
  const auth = request.headers.authorization;
  if (typeof auth === "string" && /^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, "").trim();
  return undefined;
}

function headerStr(request: FastifyRequest, name: string): string | undefined {
  const v = request.headers[name];
  return typeof v === "string" ? v : undefined;
}

export async function registerPlatformSyncRoutes(app: FastifyInstance, pool: AppPool): Promise<void> {
  app.post("/v1/internal/platform-sync", async (request, reply) => {
    const presented = syncKeyFrom(request);
    if (!constantTimeSecretMatch(presented, app.appConfig.platformSyncKey)) {
      return reply.status(401).send({ error: { code: "unauthorized", message: "The platform sync key is missing or wrong." } });
    }

    const body = (request.body ?? {}) as Record<string, unknown>;
    const action = typeof body.action === "string" ? body.action : "sync";
    const limit = typeof body.limit === "number" ? body.limit : 50;

    if (action === "backfill" && body.dry_run !== false) {
      const counts = await backfillPreview(pool);
      return reply.status(200).send({ dry_run: true, ...counts });
    }

    const tokenCfg = platformTokenConfigFrom(app.appConfig);
    if (!tokenCfg || !tokenCfg.apiUrl) {
      return reply.status(503).send({
        error: {
          code: "platform_not_configured",
          message: "Set PLATFORM_CLIENT_ID, PLATFORM_CLIENT_SECRET, PLATFORM_TOKEN_URL and PLATFORM_API_URL first.",
        },
      });
    }
    const client = new PlatformTokenClient(tokenCfg);

    try {
      if (action === "sync") {
        const report = await processPlatformSyncQueue(pool, client, {
          limit,
          decisionsEnabled: app.appConfig.platformDecisionsEnabled,
        });
        return reply.status(200).send(report);
      }
      if (action === "reconcile") {
        const report = await reconcilePlatformDecisions(pool, client, {
          limit,
          decisionsEnabled: app.appConfig.platformDecisionsEnabled,
        });
        return reply.status(200).send(report);
      }
      if (action === "backfill") {
        const orgs = await pool.query<{ id: string }>(`SELECT id FROM organizations ORDER BY created_at, id LIMIT 500`);
        const tenants = await pool.query<{ id: string }>(`SELECT id FROM tenants ORDER BY created_at, id LIMIT 500`);
        await withIdentityAccess(
          pool,
          async (db) => {
            for (const o of orgs.rows) {
              await db.query(`SELECT public.platform_sync_enqueue('organization', $1::uuid, NULL, '{}'::jsonb)`, [o.id]);
            }
            for (const t of tenants.rows) {
              await db.query(`SELECT public.platform_sync_enqueue('school', NULL, $1::uuid, '{}'::jsonb)`, [t.id]);
            }
          },
          { acquireTimeoutMs: app.appConfig.poolAcquireTimeoutMs },
        );
        const report = await processPlatformSyncQueue(pool, client, {
          limit: Math.max(limit, orgs.rows.length + tenants.rows.length),
          decisionsEnabled: app.appConfig.platformDecisionsEnabled,
        });
        return reply.status(200).send({ dry_run: false, enqueued: orgs.rows.length + tenants.rows.length, ...report });
      }
      return reply.status(400).send({ error: { code: "unknown_action", message: "Unknown platform-sync action." } });
    } catch (err) {
      logError("platform_sync_failed", { error_class: err instanceof Error ? err.name : typeof err });
      return reply.status(500).send({ error: { code: "internal_error", message: "Platform sync failed." } });
    }
  });

  await app.register(async (webhookApp) => {
    webhookApp.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => {
      done(null, body);
    });

    webhookApp.post("/v1/internal/platform-decisions", async (request, reply) => {
      const rawBody = typeof request.body === "string" ? request.body : "";
      const ok = verifyPlatformWebhookSignature({
        secret: app.appConfig.platformWebhookSecret ?? "",
        rawBody,
        signatureHeader: headerStr(request, "x-figbloom-signature"),
        timestampHeader: headerStr(request, "x-figbloom-timestamp"),
      });
      if (!ok) {
        return reply.status(401).send({ error: { code: "unauthorized", message: "The signature is missing or wrong, or the timestamp is too old." } });
      }

      const event = headerStr(request, "x-figbloom-event") ?? "organization.status_changed";
      if (event !== "organization.status_changed") {
        return reply.status(202).send({ ok: true, applied: false, ignored: event });
      }
      const delivery = (headerStr(request, "x-figbloom-delivery") ?? "").trim();
      if (!delivery || delivery.length > 100) {
        return reply.status(400).send({ error: { code: "invalid_delivery", message: "x-figbloom-delivery is required." } });
      }
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        return reply.status(400).send({ error: { code: "invalid_json", message: "The body must be JSON." } });
      }
      const org = body?.organization as Record<string, unknown> | undefined;
      const localId = org?.local_id;
      const status = org?.status;
      if (typeof localId !== "string" || !UUID.test(localId)) {
        return reply.status(400).send({ error: { code: "invalid_organization", message: "organization.local_id must be a UUID." } });
      }
      if (typeof status !== "string" || !ORG_STATUSES.has(status)) {
        return reply.status(400).send({
          error: { code: "invalid_status", message: "organization.status must be pending, active, suspended or rejected." },
        });
      }

      if (!app.appConfig.platformDecisionsEnabled) {
        await pool.query(`SELECT public.platform_webhook_record_delivery($1::text, $2::text, false)`, [delivery, event]);
        return reply.status(200).send({ ok: true, applied: false, reason: "decisions_not_enabled" });
      }

      const reason = typeof org?.status_reason === "string" ? org.status_reason.slice(0, 500) : null;
      const decidedBy = typeof body.decided_by === "string" ? body.decided_by.slice(0, 200) : "platform";
      const decidedAt =
        typeof body.decided_at === "string" && !Number.isNaN(Date.parse(body.decided_at))
          ? new Date(body.decided_at).toISOString()
          : null;

      const res = await pool.query<{ result: { outcome: string; status?: string } }>(
        `SELECT public.platform_org_decision_apply($1::uuid, $2::text, $3::text, $4::text, $5::timestamptz, $6::text) AS result`,
        [localId, status, reason, decidedBy, decidedAt, delivery],
      );
      const out = res.rows[0]?.result;
      if (out?.outcome === "not_found") {
        return reply.status(404).send({ error: { code: "organization_not_found", message: "Organization not found." } });
      }
      return reply.status(200).send({ ok: true, applied: out?.outcome === "applied" || out?.outcome === "unchanged", outcome: out?.outcome });
    });

    webhookApp.post("/v1/internal/platform-events", async (request, reply) => {
      const rawBody = typeof request.body === "string" ? request.body : "";
      const ok = verifyPlatformWebhookSignature({
        secret: app.appConfig.platformWebhookSecret ?? "",
        rawBody,
        signatureHeader: headerStr(request, "x-figbloom-signature"),
        timestampHeader: headerStr(request, "x-figbloom-timestamp"),
      });
      if (!ok) {
        return reply.status(401).send({ error: { code: "unauthorized", message: "The signature is missing or wrong, or the timestamp is too old." } });
      }
      const delivery = (headerStr(request, "x-figbloom-delivery") ?? "").trim();
      if (!delivery || delivery.length > 200) {
        return reply.status(400).send({ error: { code: "invalid_delivery", message: "x-figbloom-delivery is required." } });
      }
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        return reply.status(400).send({ error: { code: "invalid_json", message: "The body must be JSON." } });
      }
      const ev = body?.event as Record<string, unknown> | undefined;
      const type = typeof ev?.type === "string" ? ev.type : headerStr(request, "x-figbloom-event") ?? "";

      if (type !== "hr.employee.left") {
        await pool.query(`SELECT public.platform_webhook_record_delivery($1::text, $2::text, false)`, [delivery, type || "unknown"]);
        return reply.status(202).send({ ok: true, applied: false, ignored: type });
      }

      const tenantId = ev?.tenant_local_id;
      const data = ev?.data as Record<string, unknown> | undefined;
      const personId = data?.external_id;
      const employeeNumber = typeof data?.employee_number === "string" ? data.employee_number : "";
      if (typeof tenantId !== "string" || !UUID.test(tenantId) || typeof personId !== "string" || !UUID.test(personId)) {
        return reply.status(400).send({ error: { code: "invalid_event", message: "tenant_local_id and data.external_id must be UUIDs." } });
      }
      const res = await pool.query<{ result: { outcome: string } }>(
        `SELECT public.platform_staff_left_apply($1::uuid, $2::uuid, $3::text, $4::text) AS result`,
        [tenantId, personId, employeeNumber, delivery],
      );
      const out = res.rows[0]?.result;
      if (out?.outcome === "not_found") {
        return reply.status(404).send({ error: { code: "person_not_found", message: "Staff member not found in school." } });
      }
      return reply.status(200).send({ ok: true, applied: out?.outcome === "applied", outcome: out?.outcome });
    });
  });
}
